import { execFileSync } from 'node:child_process';
import { readdir, stat, unlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import pg from 'pg';
import { E2E_SCHEMA, e2eBaseDatabaseUrl, e2eDatabaseUrl } from './e2e-database';
import { E2E_SERVER_ENV } from './e2e-env';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

const PREVIEW_MAX_AGE_MS = 24 * 3_600_000;

/**
 * Borra las vistas previas de email de hace más de un día (`.email-preview/`, carpeta ignorada por git). Cada ejecución deja miles y las pruebas las recorren
 * todas para encontrar un código: con decenas de miles, leer un email tardaba cada vez más (Sprint 5.6). Sus enlaces y códigos caducaron hace horas.
 */
async function purgeOldEmailPreviews(): Promise<void> {
  const directory = path.join(process.cwd(), '.email-preview');
  const names = await readdir(directory).catch(() => [] as string[]);
  const limit = Date.now() - PREVIEW_MAX_AGE_MS;
  await Promise.all(
    names
      .filter((name) => name.startsWith('preview-'))
      .map(async (name) => {
        const file = path.join(directory, name);
        const info = await stat(file).catch(() => null);
        if (info?.isFile() && info.mtimeMs < limit) await unlink(file).catch(() => undefined);
      })
  );
}

/** Recrea el esquema `korum_e2e`, aplica las migraciones y carga la semilla de demostración (las entidades `cervantes`, `san-jose`…). */
export default async function globalSetup() {
  const base = e2eBaseDatabaseUrl();
  await purgeOldEmailPreviews();
  if (!process.env.CI && !LOCAL_HOSTS.has(new URL(base).hostname)) throw new Error('Las pruebas de navegador solo usan una base de datos local.');
  const client = new pg.Client({ connectionString: base });
  try {
    await client.connect();
  } catch (error) {
    throw new Error(`No hay base de datos para las pruebas de navegador. Arranca la local con «npm run db:dev» o indica E2E_DATABASE_URL.\n${(error as Error).message}`);
  }
  try {
    await client.query(`DROP SCHEMA IF EXISTS "${E2E_SCHEMA}" CASCADE`);
    await client.query(`CREATE SCHEMA "${E2E_SCHEMA}"`);
  } finally {
    await client.end();
  }
  const require = createRequire(import.meta.url);
  const env = { ...process.env, ...E2E_SERVER_ENV, DATABASE_URL: e2eDatabaseUrl(), DIRECT_URL: e2eDatabaseUrl() };
  execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], { env, stdio: 'pipe' });
  execFileSync(process.execPath, [require.resolve('tsx/cli'), 'prisma/seed.ts'], { env, stdio: 'pipe', timeout: 240_000 });
  // Mi Hucha sale apagada (Sprint 5.15, decisión 38): las pruebas de navegador la usan encendida, como si el Super-Admin ya la hubiera activado. El modo
  // apagado (sin píldora, sin ayuda y 404) lo cubren las pruebas unitarias y de integración, sin cambiar un ajuste que comparten las pruebas en paralelo.
  const settings = new pg.Client({ connectionString: base });
  await settings.connect();
  try {
    await settings.query(`INSERT INTO "${E2E_SCHEMA}"."PlatformSetting" ("key", "valueJson", "version", "updatedAt") VALUES ('hucha.mode', '"PLEDGE"'::jsonb, 1, now()) ON CONFLICT ("key") DO UPDATE SET "valueJson" = '"PLEDGE"'::jsonb, "updatedAt" = now()`);
  } finally {
    await settings.end();
  }
}
