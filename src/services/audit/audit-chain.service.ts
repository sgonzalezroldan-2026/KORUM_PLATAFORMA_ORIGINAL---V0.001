import { CHAIN_GENESIS, sealRow, verifyRow, type AuditChainProblem, type AuditChainRow } from '@/core/audit/audit-chain';
import { AUDIT_CHAIN_LOCK, withAuditChainLock } from '@/core/audit/audit-chain-lock';
import { mergeRanges, subtractRanges, type SeqRanges } from '@/core/audit/seq-ranges';
import { raiseAlert, resolveAlert } from '@/core/jobs/ops-alerts';
import { dataHmac, safeEqual } from '@/core/security/data-hmac';
import type { Db } from '@/lib/db';
import { logServerError, logServerNotice } from '@/lib/server-log';

/**
 * Sellado y comprobación de la cadena de huellas de la auditoría (Sprint 5.11a, P18, `QA-SEC16`). Lo hace la conciliación diaria (`PSP_RECONCILIATION`), antes
 * de hablar con Paycomet, para que un fallo de Paycomet no la deje sin hacer:
 *
 * 1. **Sellar** las filas nuevas, de la más antigua a la más nueva, con el número siguiente de la cadena. Una a la vez (un bloqueo de la base), sin tocar a quien
 *    escribe en la auditoría: las 79 escrituras viven dentro de transacciones de dinero y no esperan a nadie. Una fila que se confirma tarde (su transacción
 *    tardó) se sella en la ejecución siguiente con un número posterior: la cadena sigue el orden del sellado, no el del `id`.
 * 2. **Comprobar** la cadena por tramos, desde donde se quedó la última vez hasta el final, y vuelta a empezar: con el volumen del piloto, entera cada día.
 * 3. **Avisar:** una fila sellada que cambió o un número que falta abren `AUDIT_CHAIN_BROKEN` (crítica; la cierra una persona tras investigarla). Cada número
 *    roto se avisa una sola vez (`audit.chainReportedBreaks`, por tramos y firmada con el HMAC: quien escriba en la base sin el secreto no la puede ampliar
 *    para silenciar lo que va a tocar; si la firma no cuadra, se vuelve a avisar de todo): la fila no se puede arreglar, y si la comprobación de cada día
 *    volviera a abrir la alerta por ella, quien la investigó no podría cerrarla. Un número roto nuevo la abre otra vez y, si sigue abierta, se suma a lo que ya
 *    decía. Si una ejecución no llega a sellarlo todo (tope de filas o de tiempo, o un fallo), otra alerta lo dice (aviso; se cierra sola cuando una ejecución
 *    termina de sellar). Si el sellado o la comprobación fallan (p. ej. una fila puesta en la base que no se puede leer), una alerta crítica lo dice y se
 *    cierra sola cuando una ejecución las termina sin fallos: una fila envenenada no deja la cadena sin comprobar con solo un aviso.
 * 4. **El último eslabón, firmado** (`audit.chainHead`): antes de sellar se comprueba que sigue ahí y sin cambiar. Así se ve que alguien borró las últimas
 *    filas (sin eso, el sellado volvería a dar sus números a filas nuevas y la cadena parecería entera).
 * 5. **Dejar constancia fuera de la base:** el número y el comienzo de la huella del último eslabón van al registro del servidor, para comparar después.
 *
 * Todo esto tiene su propio presupuesto de tiempo dentro de la conciliación (`AUDIT_CHAIN_BUDGET_MS`), para que lo que queda de ella (Paycomet y el libro
 * mayor) tenga siempre su tiempo.
 */

export { AUDIT_CHAIN_LOCK };
/** Hasta dónde llegó la última comprobación (número de la cadena): la siguiente sigue desde ahí y, al llegar al final, vuelve a empezar. */
export const VERIFY_CURSOR_KEY = 'audit.chainVerifiedThrough';
/** Los números de la cadena ya avisados como rotos: no se vuelven a avisar. */
export const REPORTED_BREAKS_KEY = 'audit.chainReportedBreaks';
/** El último eslabón sellado, con su firma: lo que se comprueba antes de sellar más. */
export const HEAD_KEY = 'audit.chainHead';
/** Tiempo de la cadena dentro de la conciliación diaria: lo que sobre de los 240 s de la llamada queda para Paycomet y el libro mayor. */
export const AUDIT_CHAIN_BUDGET_MS = 90_000;
/** Lo más que puede gastar el sellado de ese tiempo: el resto es de la comprobación, que nunca se queda sin hacer por un montón de filas por sellar. */
export const AUDIT_CHAIN_SEAL_SHARE_MS = 45_000;
const SEAL_BATCH = 500;
const VERIFY_BATCH = 2_000;
const MAX_SEAL_PER_RUN = 50_000;
const MAX_VERIFY_PER_RUN = 500_000;
const MAX_LISTED = 20;
const TAMPERED_KEY = 'AUDIT_CHAIN_BROKEN:TAMPERED';
const BACKLOG_KEY = 'AUDIT_CHAIN_BROKEN:BACKLOG';
const UNCHECKED_KEY = 'AUDIT_CHAIN_BROKEN:UNCHECKED';
const PURPOSE = { reported: 'audit-chain-reported', head: 'audit-chain-head', cursor: 'audit-chain-cursor' } as const;

const ROW_SELECT = {
  id: true,
  occurredAt: true,
  actorType: true,
  actorUserId: true,
  organizationId: true,
  action: true,
  targetType: true,
  targetId: true,
  ipHash: true,
  userAgent: true,
  metadataJson: true,
  requestId: true
} as const;

const SEALED_SELECT = {
  ...ROW_SELECT,
  chainSeq: true,
  chainHash: true,
  personDigest: true,
  networkDigest: true,
  personNonce: true,
  networkNonce: true
} as const;

interface RunLimits {
  /** Instante (ms desde 1970) pasado el cual no se empieza otro tramo. */
  deadline?: number;
  maxRows?: number;
}

/** El mayor número que cabe en la columna `chainSeq` (entero de 32 bits). */
const MAX_CHAIN_SEQ = 2_147_483_647;

export interface SealResult {
  sealed: number;
  headSeq: number;
  headHash: string;
  hasMore: boolean;
}

/** Sella las filas sin sellar, por tramos de 500, cada tramo en su transacción y con el bloqueo de la cadena. */
export async function sealAuditChain(db: Db, secret: string, now: Date, limits: RunLimits = {}): Promise<SealResult> {
  const maxRows = limits.maxRows ?? MAX_SEAL_PER_RUN;
  let sealed = 0;
  let head = { seq: 0, hash: CHAIN_GENESIS };
  for (;;) {
    const requested = Math.min(SEAL_BATCH, maxRows - sealed);
    const batch = await withAuditChainLock(db, async (tx) => {
      const last = await tx.auditLog.findFirst({
        where: { chainSeq: { not: null } },
        orderBy: { chainSeq: 'desc' },
        select: { chainSeq: true, chainHash: true }
      });
      // Nunca por debajo del último eslabón firmado: si alguien borró las últimas filas, sus números quedan como huecos (que la comprobación avisa) y no se
      // dan a filas nuevas, que si no quedarían tapadas por lo ya avisado.
      const anchor = await readHead(tx, secret);
      let seq = Math.max(last?.chainSeq ?? 0, anchor === 'UNTRUSTED' || anchor === null ? 0 : anchor.seq);
      let hash = last?.chainHash ?? CHAIN_GENESIS;
      // Con el candado de la cadena, que también toman las purgas de la auditoría: ninguna cambia estas filas entre que se leen y se sellan.
      const rows = await tx.auditLog.findMany({
        where: { chainSeq: null },
        orderBy: { id: 'asc' },
        take: requested,
        select: ROW_SELECT
      });
      // Un número por encima del mayor posible no se intenta escribir: el error dejaría a medias la transacción de quien llama, y la comprobación debe seguir.
      if (seq + rows.length > MAX_CHAIN_SEQ) throw new Error(`La cadena no tiene números para sellar ${rows.length} filas desde ${seq}: alguien selló una fila fuera de su sitio`);
      for (const row of rows) {
        seq += 1;
        const seal = sealRow(secret, row, seq, hash);
        await tx.auditLog.update({
          where: { id: row.id },
          data: { ...seal, sealedAt: now }
        });
        hash = seal.chainHash;
      }
      if (rows.length > 0) await writeHead(tx, secret, seq, hash);
      return { count: rows.length, seq, hash };
    });
    sealed += batch.count;
    head = { seq: batch.seq, hash: batch.hash };
    if (batch.count < requested) return { sealed, headSeq: head.seq, headHash: head.hash, hasMore: false };
    if (sealed >= maxRows || (limits.deadline !== undefined && Date.now() > limits.deadline)) return { sealed, headSeq: head.seq, headHash: head.hash, hasMore: true };
  }
}

export interface ChainFinding {
  seq: number;
  /** `null` si falta la fila con ese número. */
  id: number | null;
  problems: Array<AuditChainProblem | 'GAP'>;
  /** Cuántos números seguidos faltan desde `seq` (solo un hueco; 1 si no se dice): un hueco enorme es un solo hallazgo, no uno por número. */
  span?: number;
}

const spanOf = (finding: ChainFinding) => finding.span ?? 1;

export interface VerifyResult {
  verified: number;
  findings: ChainFinding[];
  /** Se llegó al último eslabón: la siguiente comprobación empieza por el principio. */
  completed: boolean;
}

/** Hasta dónde se comprobó, firmado: sin una firma válida (alguien lo adelantó para saltarse filas) se empieza desde el principio. */
async function readCursor(db: Db, secret: string): Promise<number> {
  const setting = await db.platformSetting.findUnique({ where: { key: VERIFY_CURSOR_KEY } });
  const value = setting?.valueJson as { seq?: unknown; mac?: unknown } | null | undefined;
  return value && isSeq(value.seq) && typeof value.mac === 'string' && safeEqual(dataHmac(secret, PURPOSE.cursor, String(value.seq)), value.mac) ? value.seq : 0;
}

const isSeq = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

/** Los números ya avisados. Sin firma válida (alguien la tocó, o cambió el secreto) no vale ninguno: se vuelve a avisar de todo. */
async function readReportedBreaks(db: Db, secret: string): Promise<{ ranges: SeqRanges; untrusted: boolean }> {
  const setting = await db.platformSetting.findUnique({
    where: { key: REPORTED_BREAKS_KEY }
  });
  if (!setting) return { ranges: [], untrusted: false };
  const value = setting.valueJson as { ranges?: unknown; mac?: unknown } | null;
  const ranges = Array.isArray(value?.ranges) ? value.ranges : null;
  const valid =
    ranges !== null &&
    typeof value?.mac === 'string' &&
    ranges.every((range): range is [number, number] => Array.isArray(range) && range.length === 2 && isSeq(range[0]) && isSeq(range[1]) && range[0] <= range[1]) &&
    safeEqual(dataHmac(secret, PURPOSE.reported, JSON.stringify(ranges)), value.mac);
  return valid ? { ranges: ranges as SeqRanges, untrusted: false } : { ranges: [], untrusted: true };
}

async function writeReportedBreaks(db: Db, secret: string, ranges: SeqRanges): Promise<void> {
  const valueJson = {
    ranges,
    mac: dataHmac(secret, PURPOSE.reported, JSON.stringify(ranges))
  };
  await db.platformSetting.upsert({
    where: { key: REPORTED_BREAKS_KEY },
    create: { key: REPORTED_BREAKS_KEY, valueJson },
    update: { valueJson }
  });
}

function headMac(secret: string, seq: number, hash: string): string {
  return dataHmac(secret, PURPOSE.head, `${seq}:${hash}`);
}

async function writeHead(db: Db, secret: string, seq: number, hash: string): Promise<void> {
  const valueJson = { seq, hash, mac: headMac(secret, seq, hash) };
  await db.platformSetting.upsert({
    where: { key: HEAD_KEY },
    create: { key: HEAD_KEY, valueJson },
    update: { valueJson }
  });
}

/**
 * ¿Sigue ahí, sin cambiar, el último eslabón que se selló la vez anterior? Si faltan las últimas filas, el número que falta; si cambió (o se tocó su firma, o
 * desapareció habiendo filas selladas), el eslabón que hay ahora.
 */
/** El último eslabón firmado; `null` si aún no hay ninguno y `UNTRUSTED` si su firma no cuadra. */
async function readHead(db: Db, secret: string): Promise<{ seq: number; hash: string } | null | 'UNTRUSTED'> {
  const setting = await db.platformSetting.findUnique({ where: { key: HEAD_KEY } });
  if (!setting) return null;
  const value = setting.valueJson as { seq?: unknown; hash?: unknown; mac?: unknown } | null;
  return value && isSeq(value.seq) && typeof value.hash === 'string' && typeof value.mac === 'string' && safeEqual(headMac(secret, value.seq, value.hash), value.mac)
    ? { seq: value.seq, hash: value.hash }
    : 'UNTRUSTED';
}

export async function checkChainHead(db: Db, secret: string): Promise<ChainFinding[]> {
  const head = await readHead(db, secret);
  const current = await db.auditLog.findFirst({
    where: { chainSeq: { not: null } },
    orderBy: { chainSeq: 'desc' },
    select: { id: true, chainSeq: true }
  });
  if (head === null || head === 'UNTRUSTED') {
    // Sin ningún eslabón sellado todavía, no hay nada que comprobar (la primera vez); con eslabones y sin una firma válida, alguien la tocó o la borró.
    return current?.chainSeq ? [{ seq: current.chainSeq, id: current.id, problems: ['HASH'] }] : [];
  }
  const findings: ChainFinding[] = [];
  const anchored = await db.auditLog.findUnique({ where: { chainSeq: head.seq }, select: { id: true, chainHash: true } });
  if (!anchored) findings.push({ seq: head.seq, id: null, problems: ['GAP'] });
  else if (anchored.chainHash !== head.hash) findings.push({ seq: head.seq, id: anchored.id, problems: ['HASH'] });
  // La conciliación escribe la cabeza en la misma transacción que cada sello: tras ella, nada queda por encima. Una fila sellada por encima la selló otro.
  if (current?.chainSeq && current.chainSeq > head.seq) findings.push({ seq: current.chainSeq, id: current.id, problems: ['HASH'] });
  return findings;
}

async function writeCursor(db: Db, secret: string, seq: number): Promise<void> {
  const valueJson = { seq, mac: dataHmac(secret, PURPOSE.cursor, String(seq)) };
  await db.platformSetting.upsert({ where: { key: VERIFY_CURSOR_KEY }, create: { key: VERIFY_CURSOR_KEY, valueJson }, update: { valueJson } });
}

/** Comprueba la cadena desde donde se quedó la última vez, por tramos, hasta el final o hasta el límite de esta ejecución. */
export async function verifyAuditChain(db: Db, secret: string, now: Date, limits: RunLimits = {}): Promise<VerifyResult> {
  const maxRows = limits.maxRows ?? MAX_VERIFY_PER_RUN;
  const start = await readCursor(db, secret);
  const headRow = await db.auditLog.findFirst({
    where: { chainSeq: { not: null } },
    orderBy: { chainSeq: 'desc' },
    select: { chainSeq: true }
  });
  const headSeq = headRow?.chainSeq ?? 0;
  // Si la cadena es más corta que donde se quedó (alguien borró las últimas filas, que ya ve `checkChainHead`), se empieza de nuevo.
  let from = start > headSeq ? 0 : start;
  const previous =
    from === 0
      ? null
      : await db.auditLog.findUnique({
          where: { chainSeq: from },
          select: { chainHash: true }
        });
  let previousHash = from === 0 ? CHAIN_GENESIS : (previous?.chainHash ?? CHAIN_GENESIS);
  const findings: ChainFinding[] = [];
  let verified = 0;
  while (from < headSeq) {
    if (verified >= maxRows || (limits.deadline !== undefined && Date.now() > limits.deadline)) {
      await writeCursor(db, secret, from);
      return { verified, findings, completed: false };
    }
    const rows = await db.auditLog.findMany({
      where: { chainSeq: { gt: from } },
      orderBy: { chainSeq: 'asc' },
      take: VERIFY_BATCH,
      select: SEALED_SELECT
    });
    if (rows.length === 0) break;
    for (const row of rows) {
      const seq = row.chainSeq!;
      if (seq > from + 1) findings.push({ seq: from + 1, id: null, problems: ['GAP'], span: seq - from - 1 });
      const sealed = row.chainHash !== null && row.personDigest !== null && row.networkDigest !== null;
      const problems: AuditChainProblem[] = sealed
        ? verifiedOrBroken(
            secret,
            {
              ...(row as AuditChainRow),
              chainSeq: seq,
              chainHash: row.chainHash!,
              personDigest: row.personDigest!,
              networkDigest: row.networkDigest!,
              personNonce: row.personNonce,
              networkNonce: row.networkNonce
            },
            previousHash,
            now
          )
        : ['HASH'];
      if (problems.length > 0) findings.push({ seq, id: row.id, problems });
      previousHash = row.chainHash ?? previousHash;
      from = seq;
      verified += 1;
    }
  }
  await writeCursor(db, secret, 0);
  return { verified, findings, completed: true };
}

/** Una fila que hace fallar la comprobación (p. ej. una fecha imposible puesta en la base) cuenta como cambiada, sin parar las demás. */
function verifiedOrBroken(...args: Parameters<typeof verifyRow>): AuditChainProblem[] {
  try {
    return verifyRow(...args);
  } catch {
    return ['HASH'];
  }
}

export interface AuditChainCheck {
  sealed: number;
  verified: number;
  problems: number;
  /** Los números rotos que no se habían avisado antes: los que abren la alerta. */
  newProblems: number;
  /** Filas que quedaron sin sellar porque la ejecución llegó a su tope (0 si lo selló todo). */
  unsealed: number;
  headSeq: number;
}

function countOf(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/** Abre la alerta de lo roto o, si sigue abierta (aún sin investigar), le suma lo nuevo: lo que ya decía no se pierde. */
async function raiseTampered(db: Db, fresh: ChainFinding[], now: Date): Promise<void> {
  // Un hueco cuenta tantas anotaciones como números le faltan.
  const count = (problem: AuditChainProblem | 'GAP') => fresh.filter((finding) => finding.problems.includes(problem)).reduce((total, finding) => total + spanOf(finding), 0);
  const rows = fresh.reduce((total, finding) => total + spanOf(finding), 0);
  const open = await db.opsAlert.findFirst({
    where: { dedupeKey: TAMPERED_KEY, status: 'OPEN' },
    select: { detailJson: true }
  });
  const before = (open?.detailJson ?? {}) as Record<string, unknown>;
  const previousSeqs = Array.isArray(before.seqs) ? before.seqs.filter(isSeq) : [];
  const seqs = [...new Set([...previousSeqs, ...fresh.map((finding) => finding.seq)])].sort((a, b) => a - b);
  const firstSeq = seqs[0]!;
  await raiseAlert(
    db,
    {
      type: 'AUDIT_CHAIN_BROKEN',
      severity: 'CRITICAL',
      dedupeKey: TAMPERED_KEY,
      // El número de la cadena, no el id de una fila: si falta la fila, no hay id al que apuntar.
      targetType: 'AuditLogChainSeq',
      targetId: String(firstSeq),
      detail: {
        kind: 'TAMPERED',
        rows: countOf(before.rows) + rows,
        changed: countOf(before.changed) + count('HASH'),
        person: countOf(before.person) + count('PERSON'),
        network: countOf(before.network) + count('NETWORK'),
        missing: countOf(before.missing) + count('GAP'),
        firstSeq,
        seqs: seqs.slice(0, MAX_LISTED)
      }
    },
    now
  );
}

/** Quedan filas sin sellar (la ejecución llegó a su tope o falló): cuántas y desde cuándo. Se cierra sola cuando una ejecución lo sella todo. */
export async function raiseAuditBacklog(db: Db, now: Date): Promise<number> {
  const oldest = await db.auditLog.findFirst({
    where: { chainSeq: null },
    orderBy: { id: 'asc' },
    select: { occurredAt: true }
  });
  const unsealed = await db.auditLog.count({ where: { chainSeq: null } });
  await raiseAlert(
    db,
    {
      type: 'AUDIT_CHAIN_BROKEN',
      severity: 'WARNING',
      dedupeKey: BACKLOG_KEY,
      detail: {
        kind: 'BACKLOG',
        rows: unsealed,
        oldestAt: oldest && Number.isFinite(oldest.occurredAt.getTime()) ? oldest.occurredAt.toISOString() : null
      }
    },
    now
  );
  return unsealed;
}

/** El sellado o la comprobación de la cadena han fallado: crítica, porque una fila puesta en la base para que fallen dejaría la cadena sin comprobar. */
export async function raiseAuditUnchecked(db: Db, now: Date, step: 'SEAL' | 'VERIFY' | 'RUN'): Promise<void> {
  await raiseAlert(db, { type: 'AUDIT_CHAIN_BROKEN', severity: 'CRITICAL', dedupeKey: UNCHECKED_KEY, detail: { kind: 'UNCHECKED', step } }, now);
}

/** Paso de la conciliación diaria: comprueba el último eslabón, sella, comprueba la cadena, avisa y deja la cabeza en el registro del servidor. */
export async function checkAuditChain(db: Db, secret: string, now: Date, deadline?: number): Promise<AuditChainCheck> {
  const budget = Math.min(deadline ?? Number.POSITIVE_INFINITY, Date.now() + AUDIT_CHAIN_BUDGET_MS);
  // Con el candado de la cadena: otra conciliación a la vez no la sella entre que se lee la cabeza y el último eslabón (sería una alerta falsa).
  const headFindings = await withAuditChainLock(db, (tx) => checkChainHead(tx, secret));
  // Si el sellado falla (p. ej. alguien selló una fila con un número que no deja seguir), la comprobación se hace igual y lo que vea abre la alerta.
  let seal: SealResult;
  let sealError: unknown = null;
  try {
    seal = await sealAuditChain(db, secret, now, { deadline: Math.min(budget, Date.now() + AUDIT_CHAIN_SEAL_SHARE_MS) });
  } catch (error) {
    sealError = error;
    seal = { sealed: 0, headSeq: 0, headHash: CHAIN_GENESIS, hasMore: true };
  }
  let result: VerifyResult;
  let verifyError: unknown = null;
  try {
    result = await verifyAuditChain(db, secret, now, { deadline: budget });
  } catch (error) {
    verifyError = error;
    result = { verified: 0, findings: [], completed: false };
  }

  // Lo que ve la comprobación, más lo del último eslabón que no cubra ya: un número cuenta una sola vez, aunque esté dentro de un hueco.
  const covers = (finding: ChainFinding, seq: number) => seq >= finding.seq && seq < finding.seq + spanOf(finding);
  const findings = [...result.findings, ...headFindings.filter((head) => !result.findings.some((finding) => covers(finding, head.seq)))].sort((a, b) => a.seq - b.seq);
  const numbers = (list: ChainFinding[]) => list.reduce((total, finding) => total + spanOf(finding), 0);
  const reported = findings.length > 0 ? await readReportedBreaks(db, secret) : { ranges: [] as SeqRanges, untrusted: false };
  // Lo nuevo son los números aún no avisados: un hueco que se amplía desde un número ya avisado avisa de los que le faltan ahora.
  const fresh = findings.flatMap((finding): ChainFinding[] =>
    subtractRanges([finding.seq, finding.seq + spanOf(finding) - 1], reported.ranges).map(([from, to]) =>
      from === finding.seq && to - from + 1 === spanOf(finding) ? finding : { seq: from, id: null, problems: finding.problems, span: to - from + 1 }
    )
  );
  if (fresh.length > 0) {
    await raiseTampered(db, fresh, now);
    await writeReportedBreaks(db, secret, mergeRanges(reported.ranges, fresh.map((finding): [number, number] => [finding.seq, finding.seq + spanOf(finding) - 1])));
  }

  if (sealError) await logServerError('Cadena de la auditoría: no se ha podido sellar; la comprobación se ha hecho igual', sealError instanceof Error ? sealError.message : String(sealError));
  if (verifyError) await logServerError('Cadena de la auditoría: la comprobación no ha podido terminar', verifyError instanceof Error ? verifyError.message : String(verifyError));
  // Una comprobación que no ha llegado a mirar ninguna fila (sin tiempo) tampoco ha comprobado nada: es crítica, no un aviso.
  const starved = !result.completed && result.verified === 0;
  if (sealError || verifyError || starved) await raiseAuditUnchecked(db, now, sealError ? 'SEAL' : 'VERIFY');
  else if (result.completed) await resolveAlert(db, UNCHECKED_KEY, now);
  let unsealed = 0;
  if (seal.hasMore) unsealed = await raiseAuditBacklog(db, now);
  else await resolveAlert(db, BACKLOG_KEY, now);

  // Fuera de la base: quien compare más tarde el registro con la cadena verá si se rehízo desde aquí.
  await logServerNotice(
    `Cadena de la auditoría: eslabón ${seal.headSeq}, huella ${seal.headHash.slice(0, 16)}; sellados ${seal.sealed}, comprobados ${result.verified}, con problemas ${numbers(findings)}` +
      (reported.untrusted ? '; la lista de lo ya avisado no tenía una firma válida y se ha vuelto a avisar de todo' : '')
  );
  return {
    sealed: seal.sealed,
    verified: result.verified,
    problems: numbers(findings),
    newProblems: numbers(fresh),
    unsealed,
    headSeq: seal.headSeq
  };
}
