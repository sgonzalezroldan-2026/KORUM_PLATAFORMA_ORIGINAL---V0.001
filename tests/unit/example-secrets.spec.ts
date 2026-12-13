import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EnvValidationError, parseEnv } from '@/config/env';
import { GUARDED_SECRET_NAMES, isExampleSecret, isLocalRun, PUBLISHED_EXAMPLE_SECRETS } from '@/config/example-secrets';

/**
 * QA-SEC15 (Sprint 5.11a, P18): fuera de local no se arranca con un secreto de ejemplo publicado en el repositorio, también en una demo. Esta prueba lee los
 * secretos que el repositorio publica (`ci.yml`, `e2e-env.ts`, los de la integración) para que uno nuevo no se escape de la lista.
 */

const ROOT = resolve(__dirname, '../..');
const read = (path: string) => readFileSync(resolve(ROOT, path), 'utf8');
const random = () => randomBytes(32).toString('base64');

/** Los valores de los secretos vigilados que aparecen escritos en un fichero del repositorio (`NOMBRE: valor` o `NOMBRE: 'valor'`). */
function publishedIn(text: string): string[] {
  return GUARDED_SECRET_NAMES.flatMap((name) => [...text.matchAll(new RegExp(`\\b${name}:\\s*'?([A-Za-z0-9+/=_-]{16,})'?`, 'g'))].map((match) => match[1]!));
}

function source(overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    NODE_ENV: 'production',
    DATABASE_URL: 'postgresql://korum:korum@db.supabase.example:5432/korum',
    NEXT_PUBLIC_APP_URL: 'https://korum.example',
    PAYCOMET_MODE: 'sandbox',
    BETTER_AUTH_SECRET: random(),
    ENCRYPTION_KEY: random(),
    DATA_HMAC_SECRET: random(),
    QR_HMAC_SECRET: random(),
    CRON_SECRET: random(),
    ...overrides
  };
}

function issuesOf(values: Record<string, string | undefined>): string[] {
  try {
    parseEnv(values);
  } catch (error) {
    if (error instanceof EnvValidationError) return error.issues;
    throw error;
  }
  return [];
}

describe('QA-SEC15 · secretos de ejemplo publicados', () => {
  it('reconoce todos los que publica el repositorio: la integración continua, el navegador y la integración', () => {
    const published = [...publishedIn(read('.github/workflows/ci.yml')), ...publishedIn(read('tests/e2e/e2e-env.ts')), ...publishedIn(read('tests/integration/test-database.ts'))];
    expect(published.length).toBeGreaterThanOrEqual(9);
    for (const value of published) expect(isExampleSecret(value), value).toBe(true);
    // Las claves de cifrado de las pruebas: 32 bytes iguales (`Buffer.alloc(32, n)`).
    for (const fill of [7, 9]) expect(isExampleSecret(Buffer.alloc(32, fill).toString('base64'))).toBe(true);
    expect(read('tests/e2e/e2e-env.ts')).toContain('Buffer.alloc(32, 7)');
    expect(read('tests/integration/test-database.ts')).toContain('Buffer.alloc(32, 9)');
    for (const value of PUBLISHED_EXAMPLE_SECRETS) expect(isExampleSecret(value)).toBe(true);
  });

  it('no confunde un secreto aleatorio con uno de ejemplo', () => {
    for (let index = 0; index < 50; index += 1) {
      const value = random();
      expect(isExampleSecret(value)).toBe(value.includes('0123456789'));
    }
    expect(isExampleSecret(randomBytes(48).toString('hex'))).toBe(false);
  });

  it('solo es local con la URL pública y la base en esta máquina y fuera de Vercel', () => {
    const local = { NEXT_PUBLIC_APP_URL: 'http://localhost:3100', DATABASE_URL: 'postgresql://korum:korum@localhost:5432/korum_ci' };
    expect(isLocalRun(local)).toBe(true);
    expect(isLocalRun({ NEXT_PUBLIC_APP_URL: 'http://127.0.0.1:3000', DATABASE_URL: 'postgresql://postgres@[::1]:5433/korum' })).toBe(true);
    expect(isLocalRun({ ...local, VERCEL: '1' })).toBe(false);
    // Con cobros reales nunca es «local», aunque la base y la URL lo parezcan (un servidor propio sin la URL puesta).
    expect(isLocalRun({ ...local, PAYCOMET_MODE: 'live' })).toBe(false);
    expect(isLocalRun({ ...local, PAYCOMET_MODE: 'mock' })).toBe(true);
    expect(isLocalRun({ ...local, NEXT_PUBLIC_APP_URL: 'https://demo.korum.example' })).toBe(false);
    expect(isLocalRun({ ...local, DATABASE_URL: 'postgresql://korum:korum@db.supabase.example:5432/korum' })).toBe(false);
    // Un nombre que solo empieza por «localhost» no es esta máquina.
    expect(isLocalRun({ ...local, NEXT_PUBLIC_APP_URL: 'https://localhost.korum.example' })).toBe(false);
    expect(isLocalRun({ ...local, DATABASE_URL: 'no es una url' })).toBe(false);
  });

  it('un despliegue no arranca con ninguno de ellos, también en una demo, y dice cuál y cómo generar otro', () => {
    for (const name of GUARDED_SECRET_NAMES) {
      const issues = issuesOf(source({ [name]: name === 'ENCRYPTION_KEY' ? Buffer.alloc(32, 7).toString('base64') : `ci-${name.toLowerCase()}-0123456789abcdefghij` }));
      expect(issues.some((issue) => issue.includes(name) && issue.includes('npm run setup:env')), name).toBe(true);
    }
    const demo = issuesOf(source({ NEXT_PUBLIC_DEMO_MODE: 'true', PAYCOMET_MODE: 'mock', DATA_HMAC_SECRET: 'e2e-data-hmac-secret-0123456789abcdef' }));
    expect(demo.some((issue) => issue.includes('DATA_HMAC_SECRET'))).toBe(true);
    expect(issuesOf(source({ VERCEL: '1', NEXT_PUBLIC_APP_URL: 'http://localhost:3000', DATABASE_URL: 'postgresql://k@localhost/k', CRON_SECRET: 'ci-cron-secret-0123456789abcdefghij' })).some((issue) => issue.includes('CRON_SECRET'))).toBe(true);
  });

  it('tampoco admite una clave anterior de ejemplo durante una rotación', () => {
    const issues = issuesOf(source({ ENCRYPTION_KEY_VERSION: '2', ENCRYPTION_PREVIOUS_KEYS: `1:${Buffer.alloc(32, 9).toString('base64')}` }));
    expect(issues.some((issue) => issue.includes('ENCRYPTION_PREVIOUS_KEYS'))).toBe(true);
    expect(issuesOf(source({ ENCRYPTION_KEY_VERSION: '2', ENCRYPTION_PREVIOUS_KEYS: `1:${random()}` }))).toEqual([]);
  });

  it('en esta máquina arranca con ellos, como la integración continua y las pruebas del navegador', () => {
    const ci = source({
      NODE_ENV: 'production',
      DATABASE_URL: 'postgresql://korum:korum@localhost:5432/korum_ci',
      NEXT_PUBLIC_APP_URL: 'http://localhost:3100',
      NEXT_PUBLIC_DEMO_MODE: 'true',
      PAYCOMET_MODE: 'mock',
      BETTER_AUTH_SECRET: 'ci-better-auth-secret-0123456789abcdef',
      ENCRYPTION_KEY: 'BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=',
      DATA_HMAC_SECRET: 'ci-data-hmac-secret-0123456789abcdef',
      QR_HMAC_SECRET: 'ci-qr-hmac-secret-0123456789abcdefgh',
      CRON_SECRET: 'ci-cron-secret-0123456789abcdefghij'
    });
    expect(issuesOf(ci)).toEqual([]);
  });
});
