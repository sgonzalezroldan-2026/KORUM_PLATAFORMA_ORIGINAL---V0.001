import { vi } from 'vitest';
import type { InvoiceDocumentTranslator } from '@/core/tax/invoice-document';
import { validateTaxId } from '@/core/tax/tax-id';
import type { KorumPrismaClient } from '@/lib/prisma';
import es from '../../messages/es.json';
import { DEMO_COMPANY } from '@/seed/legal-texts';
import { AeatSimulator } from '@/services/invoicing/verifactu/aeat-simulator';
import { flushVerifactuQueue } from '@/services/invoicing/verifactu/verifactu-queue';
import { invalidateSettingsCache } from '@/services/settings/settings.service';
import { TEST_HMAC_SECRET, TEST_KEYRING } from './test-database';

/**
 * Ayudantes de las pruebas de facturas del Sprint 5.20b. Casi todos los caminos que facturan (devoluciones, contracargos, cierre de un caso, aprobación de una
 * liquidación, reintentos y la decisión sobre la factura de un comercio) leen los datos del emisor por su cuenta (`loadInvoicingContext`): el NIF y la razón
 * social de `/admin/ajustes` y el llavero del proceso (`getKeyring()` → `getEnv()`). Las pruebas no cargan `.env.local`, así que aquí se ponen unas variables de
 * entorno de pruebas (sin la base real: `DATABASE_URL` es un valor que nunca se usa) con la misma clave que `TEST_KEYRING`, y los dos ajustes del emisor en la base.
 */

export const QR_SECRET = 'secreto-de-integracion-de-los-pases-qr-facturas-0123';
export const ISSUER_NIF = 'B12345674';
export const ISSUER_NAME = 'KORUM Facturas de Pruebas, S.L.';
/** Lo mismo que devuelve `loadInvoicingContext` con el emisor encendido: se pasa tal cual al webhook, que lo necesita para los comercios. */
export const INVOICING = { issuerTaxId: ISSUER_NIF, issuerName: ISSUER_NAME, keyring: TEST_KEYRING };

const ISSUER_KEYS = ['invoicing.issuerNif', 'invoicing.issuerName'] as const;
const TOUCHED_KEYS = [...ISSUER_KEYS, 'platform.company', 'hucha.mode', 'invoicing.verifactuSending'] as const;

/** Variables de entorno mínimas y válidas para `getEnv()`, con la clave de `TEST_KEYRING`. Se deshacen con `vi.unstubAllEnvs()`. */
export function stubInvoicingEnv(): void {
  vi.stubEnv('NODE_ENV', 'test');
  // En local (Sprint 5.11a): con la URL y la base en esta máquina, `env.ts` admite los secretos de prueba; el puerto 1 no se usa nunca.
  vi.stubEnv('DATABASE_URL', 'postgresql://localhost:1/sin-uso');
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'http://localhost:3000');
  vi.stubEnv('VERCEL', '');
  vi.stubEnv('DIRECT_URL', '');
  vi.stubEnv('BETTER_AUTH_SECRET', 'secreto-de-sesion-de-las-pruebas-de-facturas-0123456789');
  vi.stubEnv('ENCRYPTION_KEY', Buffer.alloc(32, 9).toString('base64'));
  vi.stubEnv('ENCRYPTION_KEY_VERSION', '1');
  vi.stubEnv('ENCRYPTION_PREVIOUS_KEYS', '');
  vi.stubEnv('DATA_HMAC_SECRET', TEST_HMAC_SECRET);
  vi.stubEnv('QR_HMAC_SECRET', QR_SECRET);
  vi.stubEnv('CRON_SECRET', 'secreto-de-las-tareas-de-las-pruebas-de-facturas-0123');
  vi.stubEnv('PAYCOMET_MODE', 'mock');
  vi.stubEnv('NEXT_PUBLIC_DEMO_MODE', '');
  vi.stubEnv('SUPABASE_URL', '');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', '');
  vi.stubEnv('NEXT_PUBLIC_SENTRY_DSN', '');
  // Sin respaldo del emisor en el entorno: lo decide la consola (o su ausencia) en cada prueba.
  vi.stubEnv('VERIFACTU_ISSUER_NIF', '');
  vi.stubEnv('VERIFACTU_ISSUER_NAME', '');
}

export type SettingsSnapshot = Array<{ key: string; valueJson: unknown } | { key: string; missing: true }>;

/** Lo que había en los ajustes que tocan estas pruebas, para dejarlo igual al terminar (la base se comparte con las demás suites). */
export async function snapshotSettings(db: KorumPrismaClient): Promise<SettingsSnapshot> {
  const rows = await db.platformSetting.findMany({ where: { key: { in: [...TOUCHED_KEYS] } }, select: { key: true, valueJson: true } });
  return TOUCHED_KEYS.map((key) => rows.find((row) => row.key === key) ?? { key, missing: true as const });
}

export async function restoreSettings(db: KorumPrismaClient, snapshot: SettingsSnapshot): Promise<void> {
  for (const entry of snapshot) {
    if ('missing' in entry) await db.platformSetting.deleteMany({ where: { key: entry.key } });
    else await db.platformSetting.upsert({ where: { key: entry.key }, create: { key: entry.key, valueJson: entry.valueJson as object }, update: { valueJson: entry.valueJson as object } });
  }
  invalidateSettingsCache();
}

/** Enciende o apaga los datos del emisor en `/admin/ajustes`. */
export async function setIssuer(db: KorumPrismaClient, on: boolean): Promise<void> {
  if (on) {
    await db.platformSetting.upsert({ where: { key: 'invoicing.issuerNif' }, create: { key: 'invoicing.issuerNif', valueJson: ISSUER_NIF }, update: { valueJson: ISSUER_NIF } });
    await db.platformSetting.upsert({ where: { key: 'invoicing.issuerName' }, create: { key: 'invoicing.issuerName', valueJson: ISSUER_NAME }, update: { valueJson: ISSUER_NAME } });
  } else {
    await db.platformSetting.deleteMany({ where: { key: { in: [...ISSUER_KEYS] } } });
  }
  invalidateSettingsCache();
}

/** Enciende o apaga el envío de las facturas nuevas a la AEAT (Sprint 5.23, decisión 246). */
export async function setVerifactuSending(db: KorumPrismaClient, on: boolean): Promise<void> {
  const valueJson = on ? 'ON' : 'OFF';
  await db.platformSetting.upsert({ where: { key: 'invoicing.verifactuSending' }, create: { key: 'invoicing.verifactuSending', valueJson }, update: { valueJson } });
  invalidateSettingsCache();
}

/** Domicilio de KORUM que debe llevar cada factura: el de `platform.company`; si la consola no tiene datos de empresa, se ponen los de demostración. */
export async function ensureCompanyAddress(db: KorumPrismaClient): Promise<string> {
  const row = await db.platformSetting.findUnique({ where: { key: 'platform.company' }, select: { valueJson: true } });
  const current = row?.valueJson as { address?: unknown } | undefined;
  if (typeof current?.address === 'string' && current.address.trim()) return current.address.trim();
  await db.platformSetting.upsert({ where: { key: 'platform.company' }, create: { key: 'platform.company', valueJson: DEMO_COMPANY }, update: { valueJson: DEMO_COMPANY } });
  invalidateSettingsCache('platform.company');
  return DEMO_COMPANY.address;
}

/** Los rótulos del PDF de una factura en castellano (`invoiceDocument.*`), como los da `next-intl` en la ruta de descarga. */
export function invoiceDocumentTexts(): InvoiceDocumentTranslator {
  const root: unknown = (es as Record<string, unknown>).invoiceDocument;
  return (key, values = {}) => {
    const found = key.split('.').reduce<unknown>((node, part) => (node !== null && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined), root);
    if (typeof found !== 'string') throw new Error(`Falta el texto invoiceDocument.${key}`);
    return found.replace(/\{(\w+)\}/g, (match, name: string) => values[name] ?? match);
  };
}

/** CIF válido y distinto en cada llamada (es único en la tabla): cada archivo empieza en su propio rango. */
export function cifSequence(start: number): () => string {
  let next = start;
  return () => {
    next += 1;
    for (const control of '0123456789') {
      const cif = `G${next}${control}`;
      if (validateTaxId(cif).valid) return cif;
    }
    throw new Error('Sin dígito de control');
  };
}

/**
 * Hora de partida de las pruebas que envían a la AEAT (Sprint 5.23): después del último envío que dejaron otras suites en la base compartida, que pueden ir
 * con la hora de una tarea programada adelantada. Si no, el control de flujo de la cola haría esperar a las siguientes.
 */
export async function verifactuClockStart(db: KorumPrismaClient): Promise<number> {
  const latest = await db.verifactuSubmission.aggregate({ _max: { sentAt: true, respondedAt: true } });
  const times = [Date.now(), latest._max.sentAt?.getTime() ?? 0, latest._max.respondedAt?.getTime() ?? 0];
  return Math.max(...times) + 86_400_000;
}

/**
 * Registra en un simulador de la AEAT nuevo todo lo que espera en el entorno de pruebas, con la hora de `verifactuClockStart` (QA-FIS15). Fuera de una petición
 * de Next.js la emisión no envía nada por su cuenta: lo envía esta llamada, como la tarea `INVOICE_SUBMIT`.
 */
export async function registerPendingInSimulator(db: KorumPrismaClient): Promise<AeatSimulator> {
  const simulator = new AeatSimulator({ waitSeconds: 0 });
  const clock = await verifactuClockStart(db);
  await flushVerifactuQueue(db, { environment: 'TEST', transport: simulator, missing: [], keyring: TEST_KEYRING }, { now: () => new Date(clock), maxBatches: 20 });
  return simulator;
}
