import { ExemptionLotsConcurrencyError, lockOrganizationRow } from '@/core/finance/exemption-lots';
import type { Keyring } from '@/core/security/crypto';
import { SIGNER_ROLES } from '@/core/security/double-check-evaluation';
import { inTransaction, type Db } from '@/lib/db';
import type { KorumPrismaClient } from '@/lib/prisma';
import { authorizeTenant, ResourceNotFoundError, type SessionActor } from '@/repositories/tenant-guard';
import { certificateState, DISPUTED_DONATION_WHERE, KEPT_FAMILY_DONATION_WHERE, MERCHANT_DONATION_WHERE } from './donation-consolidation';
import { buildModel182File, PROVINCE_CODES, type Model182File, type Model182Donor, type Model182Kind } from './model182-format';
import { complementaryDonors, declaredThrough, filedDonorsJson, loadFilings, Model182FilingError, nextDeclarationNumber } from './model182-filing';
import { validateTaxId } from './tax-id';
import { openDonorTaxId } from './tax-id-vault';

export { sealDonorTaxId } from './tax-id-vault';

/**
 * Exportación del Modelo 182 de una entidad (Regla 02 §9, QA-REG02, QA-FIS14). Solo con la Ley 49/2002 **verificada**, y solo donativos que se mantienen:
 * las entradas nunca, y la aportación voluntaria a KORUM tampoco, porque no es un donativo a la entidad. Sin NIF o sin provincia una persona no se puede
 * declarar: queda fuera y el resultado lo dice, para que la entidad sepa cuánto no ha entrado.
 *
 * Sprint 5.22a (decisión 28): el donativo de una familia entra **cuando su campaña se consigue y en el ejercicio en que se consigue**
 * (`donation-consolidation.ts`); el de una campaña aún sin conseguir, o en suspenso tras un contracargo, no entra y se cuenta aparte (`unresolved`), y el
 * de una campaña que se devuelve o se canceló tampoco (`returned`). Un contracargo con la disputa ganada vuelve a contar (N36). La recurrencia
 * (posición 132) compara el ejercicio con los dos anteriores (Orden HAC/1430/2025).
 *
 * Desde el Sprint 5.16a entra también la **donación de un comercio** (modo donación, decisión 23): es firme desde el pago y cuenta en el año del pago, así que
 * nunca espera a su campaña (si esa campaña no se consigue, su dinero va a otra o al Fondo de actividades, no vuelve al comercio). El dinero de un comercio
 * en publicidad no es un donativo y no entra nunca.
 *
 * Cada fichero lleva su propio número de justificante y queda guardado (`model182-filing.ts`) para poder preparar una complementaria. La sustitutiva lleva
 * a todos los donantes.
 */

/**
 * La fila de la entidad está ocupada demasiado tiempo (una liquidación larga) o la lectura tarda más de lo previsto (N131 (5)): la descarga no se hace y se
 * pide volver a probar en unos segundos, en lugar de un error genérico.
 */
export class Model182BusyError extends Error {
  constructor() {
    super('El Modelo 182 no se ha podido preparar ahora: vuelve a probar en unos segundos.');
    this.name = 'Model182BusyError';
  }
}

export class Model182NotAllowedError extends Error {
  constructor(readonly reason: 'LEY49_NOT_VERIFIED' | 'DECLARANT_INCOMPLETE') {
    super(`No se puede exportar el Modelo 182: ${reason}.`);
    this.name = 'Model182NotAllowedError';
  }
}

type Tally = { contributions: number; amountCents: number };

export interface Model182Export extends Model182File {
  declarationNumber: string;
  kind: Model182Kind;
  excluded: Tally;
  /** Donativos cobrados en el ejercicio cuya campaña aún no se ha conseguido o está en suspenso: contarán en el ejercicio en que se consiga. */
  unresolved: Tally;
  /** Donaciones de campañas que se están devolviendo o se cancelaron: no entran en el fichero. */
  returned: Tally;
  /** Donativos del ejercicio con un contracargo aún en disputa: no entran; si KORUM gana, contarán y hará falta una complementaria (N131 (2)). */
  disputed: Tally;
}

export interface Model182Request {
  organizationId: string;
  fiscalYear: number;
  contactPhone: string;
  /** «PRIMER APELLIDO SEGUNDO APELLIDO NOMBRE» de la persona de contacto. */
  contactName: string;
  /** Normal si no se dice. */
  kind?: Model182Kind;
  /** La declaración que se complementa o se sustituye. */
  previousDeclarationNumber?: string;
  /** Si la entidad ya tiene el suyo; si no, el siguiente libre del ejercicio. */
  declarationNumber?: string;
}

interface DeclaredDonor {
  hmac: string;
  record: Model182Donor;
}

const add = (tally: Tally, amountCents: number, contributions = 1) => {
  tally.contributions += contributions;
  tally.amountCents += amountCents;
};

/**
 * Donantes declarables del ejercicio, con lo que no entra contado aparte. Descifra los NIF: solo dentro de la exportación de la propia entidad, en la
 * transacción que tiene bloqueada su fila (N131 (8): un donativo que se consolida mientras tanto entra en este fichero o espera, nunca se pierde entre medias).
 *
 * Desde el Sprint 5.22b (N131 (1)), el nombre y la provincia son **del donante** (mismo NIF, mismo HMAC), no de cada aportación: una sin nombre o sin
 * provincia entra con los de otra del mismo donante (vale el último), y solo queda fuera la del donante que no los dio nunca. Lo excluido se cuenta por
 * aportación, también la de un NIF no válido (N130 (2)). Un contracargo aún en disputa se cuenta aparte (`disputed`, N131 (2)): si KORUM lo gana, vuelve
 * a contar (N36) y la entidad necesitará una complementaria.
 */
async function collectDonors(db: Db, keyring: Keyring, organizationId: string, fiscalYear: number) {
  const inYears = { organizationId, fiscalYear: { gte: fiscalYear - 2, lte: fiscalYear } };
  // Una detrás de otra: se lee dentro de la transacción del fichero, que no admite consultas a la vez.
  const rows = await db.contribution.findMany({
    where: { ...inYears, OR: [KEPT_FAMILY_DONATION_WHERE, MERCHANT_DONATION_WHERE] },
    orderBy: { createdAt: 'asc' },
    select: { type: true, fiscalYear: true, amountCents: true, donorFullName: true, donorTaxIdEnc: true, donorTaxIdHmac: true, donorTaxIdKeyVersion: true, donorProvinceCode: true, initiative: { select: { status: true, consolidatedAt: true } } }
  });
  const disputed = await db.contribution.aggregate({ where: { organizationId, fiscalYear, ...DISPUTED_DONATION_WHERE }, _count: { _all: true }, _sum: { amountCents: true } });

  // Los datos de cada donante, de todas sus aportaciones (en orden de fecha: si cambió de domicilio o corrigió su nombre, vale el último que dio).
  const facts = new Map<string, { sealed: string; keyVersion: number | null; fullName: string | null; provinceCode: string | null }>();
  for (const row of rows) {
    if (!row.donorTaxIdEnc || !row.donorTaxIdHmac) continue;
    const known = facts.get(row.donorTaxIdHmac);
    facts.set(row.donorTaxIdHmac, {
      sealed: row.donorTaxIdEnc,
      keyVersion: row.donorTaxIdKeyVersion,
      fullName: row.donorFullName || (known?.fullName ?? null),
      provinceCode: row.donorProvinceCode && PROVINCE_CODES.has(row.donorProvinceCode) ? row.donorProvinceCode : (known?.provinceCode ?? null)
    });
  }

  const donors = new Map<string, { byYear: Map<number, number>; current: number }>();
  const excluded: Tally = { contributions: 0, amountCents: 0 };
  const unresolved: Tally = { contributions: 0, amountCents: 0 };
  const returned: Tally = { contributions: 0, amountCents: 0 };
  for (const row of rows) {
    const current = row.fiscalYear === fiscalYear;
    const state = row.type === 'DONATION' ? certificateState(row.initiative) : 'AVAILABLE';
    if (state === 'RETURNED') {
      if (current) add(returned, row.amountCents);
      continue;
    }
    // Sin NIF, o de un donante que nunca dio su nombre o su provincia, no entrará nunca: cuenta como fuera del fichero, no como «contará cuando se consiga».
    const donor = row.donorTaxIdHmac && row.donorTaxIdEnc ? facts.get(row.donorTaxIdHmac) : undefined;
    if (!donor?.fullName || !donor.provinceCode) {
      if (current) add(excluded, row.amountCents);
      continue;
    }
    if (state !== 'AVAILABLE') {
      if (current) add(unresolved, row.amountCents);
      continue;
    }
    const tally = donors.get(row.donorTaxIdHmac!) ?? { byYear: new Map<number, number>(), current: 0 };
    tally.byYear.set(row.fiscalYear, (tally.byYear.get(row.fiscalYear) ?? 0) + row.amountCents);
    if (current) tally.current += 1;
    donors.set(row.donorTaxIdHmac!, tally);
  }

  const declared: DeclaredDonor[] = [];
  for (const [hmac, tally] of donors) {
    const amountCents = tally.byYear.get(fiscalYear) ?? 0;
    if (amountCents === 0) continue;
    const donor = facts.get(hmac)!;
    const validation = validateTaxId(openDonorTaxId(keyring, donor.sealed, donor.keyVersion));
    if (!validation.valid) {
      add(excluded, amountCents, tally.current);
      continue;
    }
    const year = (offset: number) => tally.byYear.get(fiscalYear - offset) ?? 0;
    declared.push({ hmac, record: { taxId: validation.normalized, kind: validation.kind, fullName: donor.fullName!, provinceCode: donor.provinceCode!, amountCents, previousYearsCents: [year(2), year(1)] } });
  }
  declared.sort((a, b) => a.record.taxId.localeCompare(b.record.taxId));
  return { declared, excluded, unresolved, returned, disputed: { contributions: disputed._count._all, amountCents: disputed._sum.amountCents ?? 0 } };
}

export async function exportModel182(db: KorumPrismaClient, keyring: Keyring, actor: SessionActor, request: Model182Request): Promise<Model182Export> {
  const { organizationId, fiscalYear } = request;
  const kind = request.kind ?? 'NORMAL';
  // KORUM no lo descarga por la entidad, salvo para entregar la copia bloqueada de una entidad ya cerrada (Sprint 5.10d, contrato de encargo §14.5): entonces la guardia
  // exige además que haya abierto esa copia, con su motivo, en las últimas 24 horas.
  const closed = (await db.organization.findUnique({ where: { id: organizationId }, select: { archivedAt: true } }))?.archivedAt;
  const closedEntity = closed !== undefined && closed !== null;
  await authorizeTenant(db, actor, organizationId, { roles: SIGNER_ROLES, action: 'tax.model182_export', targetType: 'Organization', targetId: organizationId, allowSuperadmin: closedEntity });
  const organization = await db.organization.findUnique({ where: { id: organizationId }, select: { ley49: true, ley49VerifiedAt: true, cif: true, legalName: true } });
  if (!organization) throw new ResourceNotFoundError('Organization');
  if (!organization.ley49 || !organization.ley49VerifiedAt) {
    await db.auditLog.create({ data: { actorType: 'USER', actorUserId: actor.kind === 'user' ? actor.userId : null, organizationId, action: 'tax.model182_denied', targetType: 'Organization', targetId: organizationId, metadataJson: { fiscalYear } } });
    throw new Model182NotAllowedError('LEY49_NOT_VERIFIED');
  }
  if (!organization.cif) throw new Model182NotAllowedError('DECLARANT_INCOMPLETE');
  const cif = organization.cif;

  // El número se asigna con la fila de la entidad bloqueada: dos descargas a la vez nunca comparten justificante. Los donativos se leen dentro, con la fila ya
  // bloqueada (N131 (8)). Con tiempo para descifrar muchos NIF; si una liquidación larga tiene la fila, se pide volver a probar (N131 (5)).
  return inTransaction(
    db,
    async (tx) => {
      await lockOrganizationRow(tx, organizationId);
      const { declared, excluded, unresolved, returned, disputed } = await collectDonors(tx, keyring, organizationId, fiscalYear);
      // Ni los ya generados ni los que otra declaración citó como anterior (una presentada fuera de KORUM), de cualquier ejercicio de la entidad: un número
      // escrito a mano puede llevar el año de otro ejercicio, y un justificante nunca se repite.
      const numbers = await tx.model182Filing.findMany({ where: { organizationId }, select: { declarationNumber: true, previousDeclarationNumber: true } });
      const used = new Set(numbers.flatMap((filing) => (filing.previousDeclarationNumber ? [filing.declarationNumber, filing.previousDeclarationNumber] : [filing.declarationNumber])));
      // El de la declaración que se complementa o se sustituye tampoco vale, aunque no se generara aquí.
      if (kind !== 'NORMAL' && request.previousDeclarationNumber) used.add(request.previousDeclarationNumber);
      const declarationNumber = request.declarationNumber ?? nextDeclarationNumber(fiscalYear, used);
      if (used.has(declarationNumber)) throw new Model182FilingError('NUMBER_USED');

      let records = declared;
      if (kind === 'COMPLEMENTARY') {
        const filings = await loadFilings(tx, organizationId, fiscalYear);
        const missing = new Set(complementaryDonors(new Map(declared.map((donor) => [donor.hmac, donor.record.amountCents])), declaredThrough(filings, request.previousDeclarationNumber ?? '')));
        records = declared.filter((donor) => missing.has(donor.hmac));
      }

      const file = buildModel182File(
        { taxId: cif, legalName: organization.legalName, contactPhone: request.contactPhone, contactName: request.contactName, fiscalYear, declarationNumber, kind: kind, ...(kind === 'NORMAL' ? {} : { previousDeclarationNumber: request.previousDeclarationNumber }) },
        records.map((donor) => donor.record)
      );
      await tx.model182Filing.create({
        data: {
          organizationId,
          fiscalYear,
          declarationNumber,
          kind: kind,
          previousDeclarationNumber: kind === 'NORMAL' ? null : (request.previousDeclarationNumber ?? null),
          donorCount: file.donorCount,
          totalCents: file.totalCents,
          donorsJson: filedDonorsJson(new Map(records.map((donor) => [donor.hmac, donor.record.amountCents])))
        }
      });
      // Solo cifras: ningún NIF, nombre ni HMAC en la auditoría.
      await tx.auditLog.create({
        data: {
          actorType: 'USER',
          actorUserId: actor.kind === 'user' ? actor.userId : null,
          organizationId,
          action: 'tax.model182_exported',
          targetType: 'Organization',
          targetId: organizationId,
          metadataJson: { fiscalYear, kind: kind, declarationNumber, previousDeclarationNumber: kind === 'NORMAL' ? null : (request.previousDeclarationNumber ?? null), donorCount: file.donorCount, totalCents: file.totalCents, excluded, unresolved, returned, disputed }
        }
      });
      return { ...file, declarationNumber, kind: kind, excluded, unresolved, returned, disputed };
    },
    { maxWait: 10_000, timeout: MODEL182_TIMEOUT_MS }
  ).catch((error: unknown) => {
    // También si otra operación cambia la fila de la entidad en cada intento de bloquearla: lo mismo, volver a probar en unos segundos.
    if (isTransactionTimeout(error) || error instanceof ExemptionLotsConcurrencyError) throw new Model182BusyError();
    throw error;
  });
}

/** Lo que la descarga espera, como mucho, a la fila de la entidad y a preparar el fichero. */
const MODEL182_TIMEOUT_MS = 30_000;

/** La transacción no empezó a tiempo o se pasó de su tiempo (Prisma `P2028`). */
function isTransactionTimeout(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code: unknown }).code === 'P2028';
}
