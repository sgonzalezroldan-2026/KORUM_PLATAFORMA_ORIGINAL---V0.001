import { expect, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { totpCode } from '../support/totp';
import { codeTo, emailTo, uniqueEmail } from './auth-support';

/**
 * Apoyo de las pruebas del panel: da de alta una entidad nueva por la interfaz (3 pasos), verifica el email y activa el TOTP, como haría quien
 * dirige un centro, y deja la sesión abierta en `/panel/{slug}` con el segundo factor superado. Los códigos se leen de `.email-preview/`.
 */

const server = expect.configure({ timeout: 30_000 });

export interface RegisteredEntity {
  slug: string;
  name: string;
  director: string;
  cosigner: string;
  password: string;
  totpSecret: string;
  /** Momento del alta (ms): la invitación de la cofirma se busca desde aquí. */
  registeredAt: number;
}

export async function registerEntityAndEnterPanel(page: Page, isMobile: boolean, options: { legalForm?: 'PARENTS_ASSOCIATION' | 'SCHOOL_OWNER' } = {}): Promise<RegisteredEntity> {
  // Con una parte al azar: dos pruebas en paralelo que dan de alta en el mismo milisegundo no chocan por el nombre (y el slug) de la entidad.
  const suffix = `${isMobile ? 'm' : 'd'}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
  const director = uniqueEmail('direccion');
  const cosigner = uniqueEmail('afa');
  const password = 'una-contraseña-muy-larga';
  const name = `CEIP Panel ${suffix}`;
  // Cada alta desde su propia red de prueba: el alta admite 5 por IP y hora (`REGISTRATION_RULE`) y la E2E completa da de alta más entidades.
  const octet = () => 1 + Math.floor(Math.random() * 250);
  await page.setExtraHTTPHeaders({ 'x-forwarded-for': `10.${octet()}.${octet()}.${octet()}` });
  await page.goto('/registro-comunidad');
  await page.getByLabel('Nombre público').fill(name);
  await page.getByLabel('Municipio').fill('Sabadell');
  await page.getByLabel('Código postal').fill('08201');
  await page.getByLabel('Razón social del titular').fill(`AFA CEIP Panel ${suffix}`);
  await page.getByLabel('Forma jurídica').selectOption(options.legalForm ?? 'PARENTS_ASSOCIATION');
  // El titular de un colegio con ánimo de lucro es el de un colegio privado: uno público solo se da de alta por su AMPA/AFA.
  if (options.legalForm === 'SCHOOL_OWNER') await page.getByLabel('Titularidad del colegio').selectOption('PRIVATE');
  await page.getByRole('button', { name: 'Continuar' }).click();

  const signer = (index: number) => page.locator('fieldset.korum-notebook-sheet').nth(index);
  await expect(page.getByRole('heading', { level: 2, name: 'Quién firma por la entidad' })).toBeFocused();
  await signer(0).getByLabel('Nombre y apellidos').fill('Carla Puig');
  await signer(0).getByLabel('Email').fill(director);
  await signer(0).getByLabel('Teléfono').fill('600 111 222');
  await signer(0).getByLabel('Contraseña', { exact: true }).fill(password);
  await signer(0).getByLabel('Repite la contraseña').fill(password);
  await signer(1).getByLabel('Nombre y apellidos').fill('Marta Soler');
  await signer(1).getByLabel('Email').fill(cosigner);
  await page.getByRole('button', { name: 'Continuar' }).click();

  await page.getByLabel(/Declaro que represento/).check();
  const since = Date.now();
  await page.getByRole('button', { name: 'Dar de alta' }).click();
  await server(page.getByRole('heading', { name: `¡${name} ya está en KORUM!` })).toBeVisible({ timeout: 30_000 });
  await page.getByLabel('Código de 6 dígitos').fill(await codeTo(director, since));
  await page.getByRole('button', { name: 'Verificar y continuar' }).click();
  await server(page.getByRole('heading', { level: 1, name: 'Activa la verificación en dos pasos' })).toBeVisible({ timeout: 30_000 });
  await page.getByLabel('Tu contraseña').fill(password);
  await page.getByRole('button', { name: 'Empezar' }).click();
  await server(page.getByRole('img', { name: 'Código QR para añadir KORUM a tu app de verificación' })).toBeVisible();
  const totpSecret = (await page.locator('code').first().innerText()).trim();
  await page.getByLabel('He guardado los códigos de respaldo').check();
  await page.getByLabel('Primer código de la app').fill(totpCode(totpSecret));
  await page.getByRole('button', { name: 'Activar y continuar' }).click();

  const slug = `ceip-panel-${suffix}`;
  await expect(page).toHaveURL(new RegExp(`/panel/${slug}$`), { timeout: 30_000 });
  return { slug, name, director, cosigner, password, totpSecret, registeredAt: since };
}

/**
 * La segunda persona firmante (cofirma) abre su invitación en otro navegador, crea su contraseña y activa su TOTP, como en `auth-rbac`. Queda
 * con la sesión abierta en `/panel/{slug}` y el segundo factor superado.
 */
export async function activateCosigner(browser: Browser, entity: RegisteredEntity, viewport: { width: number; height: number } | null): Promise<{ context: BrowserContext; page: Page; totpSecret: string }> {
  const invitation = await emailTo(entity.cosigner, entity.registeredAt);
  const link = /https?:\/\/\S+\/invitacion#t=\S+/.exec(invitation)?.[0];
  expect(link).toBeTruthy();
  // Cada cofirma desde su propia red de prueba, como el alta: los límites de Better Auth del código TOTP van por IP (15 cada 15 min) y la E2E completa
  // activa muchas cofirmas a la vez (Sprint 4.4a: con una prueba más se pasaba del tope).
  const octet = () => 1 + Math.floor(Math.random() * 250);
  const context = await browser.newContext({ viewport: viewport ?? undefined, extraHTTPHeaders: { 'x-forwarded-for': `10.${octet()}.${octet()}.${octet()}` } });
  const page = await context.newPage();
  await page.goto(new URL(link!).pathname + new URL(link!).hash);
  await page.getByLabel('Crea tu contraseña').fill(entity.password);
  await page.getByLabel('Repite la contraseña').fill(entity.password);
  await page.getByRole('button', { name: 'Crear contraseña y continuar' }).click();
  await server(page.getByRole('heading', { level: 1, name: 'Activa la verificación en dos pasos' })).toBeVisible();
  await page.getByLabel('Tu contraseña').fill(entity.password);
  await page.getByRole('button', { name: 'Empezar' }).click();
  await server(page.getByRole('img', { name: 'Código QR para añadir KORUM a tu app de verificación' })).toBeVisible();
  const totpSecret = (await page.locator('code').first().innerText()).trim();
  await page.getByLabel('He guardado los códigos de respaldo').check();
  await page.getByLabel('Primer código de la app').fill(totpCode(totpSecret));
  await page.getByRole('button', { name: 'Activar y continuar' }).click();
  await server(page).toHaveURL(new RegExp(`/panel/${entity.slug}$`));
  return { context, page, totpSecret };
}

/** El menú del panel, en cualquier idioma. */
function panelNav(page: Page): Locator {
  return page.locator('nav:has(li[data-section="dashboard"])');
}

/**
 * Enlace de una sección del menú del panel (Sprint 5.28, entrega 4), por su clave (`dashboard`, `approvals`, `support`…), sin depender del idioma ni del
 * ancho: en el móvil, las secciones que no están en la barra inferior viven en la hoja «Más», que se abre si hace falta.
 */
export async function panelLink(page: Page, key: string): Promise<Locator> {
  const nav = panelNav(page);
  const item = nav.locator(`li[data-section="${key}"]`);
  await expect(nav.locator('li[data-section="dashboard"]')).toBeVisible();
  if (!(await item.isVisible())) await nav.getByTestId('panel-more').click();
  await expect(item).toBeVisible();
  return item.getByRole('link');
}

/** Comprueba que la sección `key` es la página actual del menú del panel y, si para verla hubo que abrir la hoja «Más», la vuelve a cerrar. */
export async function expectPanelSection(page: Page, key: string): Promise<void> {
  const more = panelNav(page).getByTestId('panel-more');
  const wasOpen = (await more.isVisible()) && (await more.getAttribute('aria-expanded')) === 'true';
  await expect(await panelLink(page, key)).toHaveAttribute('aria-current', 'page');
  if ((await more.isVisible()) && !wasOpen && (await more.getAttribute('aria-expanded')) === 'true') {
    await more.click();
    await expect(more).toHaveAttribute('aria-expanded', 'false');
  }
}

/** Abre un bloque plegado del panel (Sprint 5.25b): medallas, cupos, «Nueva…», el reto y lo que está «En marcha» en Aprobaciones. No hace nada si ya está abierto o no existe. */
export async function openFold(page: Page, testId: string): Promise<void> {
  const fold = page.getByTestId(testId);
  if ((await fold.count()) === 0) return;
  if ((await fold.getAttribute('open')) === null) await fold.locator('summary').first().click();
  await expect(fold).toHaveAttribute('open', '');
}

/** Aprobaciones enseña abierto solo lo que pide actuar: abre también lo que está en marcha, para comprobar su estado. */
export async function openRunning(page: Page): Promise<void> {
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await openFold(page, 'ideas-running');
  await openFold(page, 'sponsors-running');
}
