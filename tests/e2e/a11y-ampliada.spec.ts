import fs from 'node:fs';
import path from 'node:path';
import { test, type Page } from '@playwright/test';
import { withE2eDb } from './auth-support';
import { registerEntityAndEnterPanel } from './panel-support';

/**
 * Accesibilidad que axe no ve (Regla 03 §8; medida por primera vez en la SESIÓN Q1): para cada pantalla, 320 px de ancho (en castellano y en catalán),
 * zoom al 200 % (aproximado con una ventana de 720 × 450, la mitad de 1440 × 900: Playwright no tiene zoom del navegador), recorrido solo con teclado
 * (foco visible, sin `tabindex` positivo, sin trampas y sin foco tapado por una cabecera fija), sin movimiento (`prefers-reduced-motion`), alto contraste
 * (`forced-colors`: el foco dibujado solo con sombra desaparece y se avisa; una captura por pantalla) y el árbol de accesibilidad (un único `h1`, `lang`,
 * `main`, controles sin nombre), que se guarda en disco para leerlo como lo leería un lector de pantalla.
 *
 * Es una **medición**, no una prueba que bloquee: no falla, escribe un informe por pantalla en `E2E_A11Y_OUT` (por defecto `test-results/a11y-ampliada`) y
 * una línea de resumen. Se lanza aparte, contra la compilación de producción y con un solo navegador:
 *   CI=1 E2E_A11Y=1 npx playwright test tests/e2e/a11y-ampliada.spec.ts --project=desktop --workers=1 --retries=0
 * Un sprint que añade o cambia pantallas añade sus rutas aquí y lee el informe (Regla 04, Puerta 4).
 */

const OUT = process.env.E2E_A11Y_OUT ?? path.join('test-results', 'a11y-ampliada');
const MAX_TABS = 80;

const PUBLIC_ROUTES = [
  '/', '/precios', '/como-funciona', '/para-colegios', '/para-clubes', '/para-entidades-culturales', '/para-comercios', '/seguridad-y-transparencia',
  '/preguntas-frecuentes', '/registro-comunidad', '/login', '/accesibilidad', '/privacidad', '/condiciones', '/cookies', '/aviso-legal',
  '/cervantes', '/cervantes/ideas', '/cervantes/logros', '/cervantes/comercios', '/cervantes/ayuda', '/cervantes/iniciativas/1', '/cervantes/iniciativas/1/aportar', '/cervantes/votacion', '/cervantes/logros/4'
];
const PANEL_ROUTES = ['', '/ajustes', '/aprobaciones', '/auditoria', '/estudio', '/fondo', '/firmar', '/liquidaciones', '/logros', '/memoria', '/porteria', '/soporte', '/taquilla', '/vencidas'];
const ACCOUNT_ROUTES = ['/mi-hucha', '/mi-cuenta', '/mi-cuenta/privacidad', '/mi-cuenta/certificados', '/mi-cuenta/propuestas'];
const CONSOLE_ROUTES = ['/admin', '/admin/ajustes', '/admin/auditoria', '/admin/contracargos', '/admin/deudas', '/admin/entidades', '/admin/medicion', '/admin/reglas', '/admin/revisiones', '/admin/soporte'];

interface Overflow { width: number; scrollWidth: number; culprits: string[] }
interface Report {
  route: string;
  status: number | null;
  overflow320: Record<string, Overflow | null>;
  overflowZoom200: Overflow | null;
  keyboard: { stops: number; positiveTabindex: string[]; noVisibleFocus: string[]; shadowOnlyFocus: string[]; obscured: string[]; trappedAt: string | null };
  motion: string[];
  tree: { lang: string; h1: number; main: number; unnamed: string[]; unlabelledNav: number };
}

/** Elementos que se salen por la derecha (los más profundos, sin repetir): el culpable de un desplazamiento horizontal. */
async function measureOverflow(page: Page): Promise<Overflow | null> {
  return page.evaluate(() => {
    const width = window.innerWidth;
    const scrollWidth = document.documentElement.scrollWidth;
    if (scrollWidth <= width) return null;
    const describe = (element: Element) => {
      const testId = element.getAttribute('data-testid');
      const text = (element.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
      return `${element.tagName.toLowerCase()}${testId ? `[data-testid=${testId}]` : ''} «${text}» (+${Math.round(element.getBoundingClientRect().right - width)} px)`;
    };
    const out = [...document.body.querySelectorAll('*')].filter((element) => {
      const rect = element.getBoundingClientRect();
      if (rect.width === 0 || rect.right <= width + 1) return false;
      return ![...element.children].some((child) => child.getBoundingClientRect().right > width + 1);
    });
    return { width, scrollWidth, culprits: [...new Set(out.map(describe))].slice(0, 4) };
  });
}

async function keyboardWalk(page: Page): Promise<Report['keyboard']> {
  const positiveTabindex = await page.evaluate(() => [...document.querySelectorAll('[tabindex]')].filter((element) => Number(element.getAttribute('tabindex')) > 0).map((element) => element.outerHTML.slice(0, 80)));
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  const seen: string[] = [];
  const result: Report['keyboard'] = { stops: 0, positiveTabindex, noVisibleFocus: [], shadowOnlyFocus: [], obscured: [], trappedAt: null };
  let repeated = 0;
  for (let index = 0; index < MAX_TABS; index += 1) {
    await page.keyboard.press('Tab');
    const info = await page.evaluate(() => {
      const element = document.activeElement as HTMLElement | null;
      if (!element || element === document.body) return null;
      const style = getComputedStyle(element);
      const outline = style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0;
      // Las casillas `.korum-check` dibujan su anillo en la casilla visible (`::before`), no en su zona táctil de 44 px.
      const before = getComputedStyle(element, '::before');
      const ringBefore = before.outlineStyle !== 'none' && parseFloat(before.outlineWidth) > 0;
      const shadow = style.boxShadow !== 'none';
      const testId = element.getAttribute('data-testid');
      const name = (element.getAttribute('aria-label') ?? element.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
      const signature = `${element.tagName.toLowerCase()}${testId ? `[data-testid=${testId}]` : ''} «${name}»`;
      // Cada elemento se identifica por sí mismo (no por su HTML, que se repite en enlaces parecidos como los de idioma).
      const marked = element as HTMLElement & { __korumWalk?: string };
      const walk = window as unknown as { __korumWalkCount?: number };
      if (!marked.__korumWalk) marked.__korumWalk = String((walk.__korumWalkCount = (walk.__korumWalkCount ?? 0) + 1));
      const identity = marked.__korumWalk;
      const rect = element.getBoundingClientRect();
      let obscuredBy: string | null = null;
      // Un control oculto a la vista (`sr-only`, 1 px) bajo su etiqueta visible no está tapado: la etiqueta es lo que se ve.
      if (rect.width > 1 && rect.height > 1 && rect.top >= 0 && rect.bottom <= window.innerHeight) {
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + Math.min(rect.height / 2, 10));
        if (hit && hit !== element && !element.contains(hit) && !hit.contains(element)) obscuredBy = `${hit.tagName.toLowerCase()}.${[...hit.classList].slice(0, 2).join('.')}`;
      }
      // Un control que pinta su foco en el contenedor (`focus-within`) no lleva anillo propio: se mira también al padre.
      const parent = element.parentElement ? getComputedStyle(element.parentElement) : null;
      const parentRing = parent ? (parent.outlineStyle !== 'none' && parseFloat(parent.outlineWidth) > 0) || parent.boxShadow !== 'none' : false;
      // Un campo de fecha u hora recibe varias pulsaciones de Tab seguidas (día, mes, año): no es una trampa.
      const segmented = element instanceof HTMLInputElement && ['date', 'time', 'datetime-local', 'month'].includes(element.type);
      return { segmented, signature, outline: outline || ringBefore, shadow, parentRing, obscuredBy, key: identity };
    });
    if (!info) {
      if (index > 0) break;
      continue;
    }
    result.stops += 1;
    if (seen.at(-1) === info.key) {
      repeated += 1;
      if (repeated >= (info.segmented ? 4 : 2)) {
        result.trappedAt = info.signature;
        break;
      }
    } else repeated = 0;
    if (seen.includes(info.key) && seen.at(-1) !== info.key && seen.indexOf(info.key) === 0) break;
    seen.push(info.key);
    if (!info.outline && !info.shadow && !info.parentRing) result.noVisibleFocus.push(info.signature);
    else if (!info.outline && info.shadow) result.shadowOnlyFocus.push(info.signature);
    if (info.obscuredBy) result.obscured.push(`${info.signature} bajo ${info.obscuredBy}`);
  }
  result.noVisibleFocus = [...new Set(result.noVisibleFocus)];
  result.shadowOnlyFocus = [...new Set(result.shadowOnlyFocus)];
  result.obscured = [...new Set(result.obscured)];
  return result;
}

async function accessibilityTree(page: Page, file: string): Promise<Report['tree']> {
  const snapshot = await page.locator('body').ariaSnapshot();
  fs.writeFileSync(file, snapshot);
  const unnamed = snapshot.split('\n').map((line) => line.trim()).filter((line) => /^- (button|link|textbox|combobox|checkbox|radio|switch|slider|spinbutton)(:| \[|$)/.test(line));
  return page.evaluate((list) => ({
    lang: document.documentElement.lang,
    h1: document.querySelectorAll('h1').length,
    main: document.querySelectorAll('main, [role=main]').length,
    unnamed: [...new Set(list)].slice(0, 6),
    unlabelledNav: document.querySelectorAll('nav').length > 1 ? [...document.querySelectorAll('nav')].filter((nav) => !nav.getAttribute('aria-label') && !nav.getAttribute('aria-labelledby')).length : 0
  }), unnamed);
}

/** Con `prefers-reduced-motion`, ninguna animación debe seguir moviéndose (las finitas cortas de entrada se toleran: menos de 200 ms). */
async function runningAnimations(page: Page): Promise<string[]> {
  return page.evaluate(() => document.getAnimations().filter((animation) => {
    const timing = animation.effect?.getComputedTiming();
    if (!timing || animation.playState !== 'running') return false;
    return timing.iterations === Infinity || Number(timing.duration) >= 200;
  }).map((animation) => {
    const target = (animation.effect as KeyframeEffect | null)?.target;
    const name = 'animationName' in animation ? String((animation as CSSAnimation).animationName) : 'transición';
    return `${name} en ${target ? `${target.tagName.toLowerCase()}.${[...target.classList].slice(0, 2).join('.')}` : '¿?'}`;
  }));
}

async function audit(page: Page, route: string, label: string) {
  fs.mkdirSync(OUT, { recursive: true });
  const slug = label.replace(/[^a-z0-9]+/gi, '_').replace(/^_|_$/g, '') || 'portada';
  const load = async (url: string) => {
    const response = await page.goto(url, { waitUntil: 'load' });
    await page.waitForTimeout(300);
    return response?.status() ?? null;
  };
  const report: Report = { route: label, status: null, overflow320: {}, overflowZoom200: null, keyboard: { stops: 0, positiveTabindex: [], noVisibleFocus: [], shadowOnlyFocus: [], obscured: [], trappedAt: null }, motion: [], tree: { lang: '', h1: 0, main: 0, unnamed: [], unlabelledNav: 0 } };

  await page.setViewportSize({ width: 320, height: 800 });
  for (const locale of ['es', 'ca'] as const) {
    const status = await load(locale === 'es' ? route : `/ca${route === '/' ? '' : route}`);
    if (locale === 'es') report.status = status;
    report.overflow320[locale] = await measureOverflow(page);
  }

  await page.setViewportSize({ width: 720, height: 450 });
  await load(route);
  report.overflowZoom200 = await measureOverflow(page);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ reducedMotion: 'reduce', forcedColors: 'none' });
  await load(route);
  report.motion = await runningAnimations(page);
  report.tree = await accessibilityTree(page, path.join(OUT, `${slug}.aria.yml`));
  report.keyboard = await keyboardWalk(page);
  // Una ventana con pie fijo (el pago) se recorre también en un móvil pequeño: ahí es donde el pie puede tapar el campo con foco (WCAG 2.4.11).
  if (route.endsWith('/aportar')) {
    for (const size of [{ width: 320, height: 640 }, { width: 320, height: 568 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(size);
      await load(route);
      const small = await keyboardWalk(page);
      report.keyboard.obscured.push(...small.obscured.map((entry) => `${size.width}×${size.height}: ${entry}`));
    }
    await page.setViewportSize({ width: 1440, height: 900 });
  }

  await page.emulateMedia({ reducedMotion: 'no-preference', forcedColors: 'active' });
  await load(route);
  await page.screenshot({ path: path.join(OUT, `${slug}.forced-colors.png`) });
  await page.emulateMedia({ forcedColors: 'none' });

  fs.writeFileSync(path.join(OUT, `${slug}.json`), JSON.stringify(report, null, 2));
  const problems = [
    report.status !== 200 ? `HTTP ${report.status}` : '',
    ...Object.entries(report.overflow320).filter(([, value]) => value).map(([locale, value]) => `320px/${locale}: ${value?.culprits.join(' · ')}`),
    report.overflowZoom200 ? `zoom200: ${report.overflowZoom200.culprits.join(' · ')}` : '',
    report.keyboard.positiveTabindex.length ? `tabindex>0: ${report.keyboard.positiveTabindex.length}` : '',
    report.keyboard.trappedAt ? `trampa de foco en ${report.keyboard.trappedAt}` : '',
    report.keyboard.noVisibleFocus.length ? `foco invisible: ${report.keyboard.noVisibleFocus.join(' | ')}` : '',
    report.keyboard.shadowOnlyFocus.length ? `foco solo con sombra (se pierde en alto contraste): ${report.keyboard.shadowOnlyFocus.join(' | ')}` : '',
    report.keyboard.obscured.length ? `foco tapado: ${report.keyboard.obscured.join(' | ')}` : '',
    report.motion.length ? `movimiento con reduced-motion: ${report.motion.join(' | ')}` : '',
    report.tree.h1 !== 1 ? `h1: ${report.tree.h1}` : '',
    report.tree.main !== 1 ? `main: ${report.tree.main}` : '',
    report.tree.lang ? '' : 'sin lang',
    report.tree.unnamed.length ? `sin nombre: ${report.tree.unnamed.join(' | ')}` : '',
    report.tree.unlabelledNav ? `nav sin nombre: ${report.tree.unlabelledNav}` : ''
  ].filter(Boolean);
  console.log(`A11Y ${label} · ${report.keyboard.stops} paradas de Tab · ${problems.length ? problems.join(' ;; ') : 'sin incidencias'}`);
}

test.describe('Accesibilidad que axe no ve (Regla 03 §8)', () => {
  test.skip(process.env.E2E_A11Y !== '1', 'Aparte: CI=1 E2E_A11Y=1, con un solo navegador.');
  test.describe.configure({ timeout: 1_800_000 });

  test('lo público', async ({ page, isMobile }) => {
    test.skip(isMobile, 'Los anchos se fijan dentro de la prueba.');
    for (const route of PUBLIC_ROUTES) await audit(page, route, `público ${route}`);
  });

  test('panel de la entidad, Mi cuenta y consola', async ({ page, isMobile }) => {
    test.skip(isMobile, 'Los anchos se fijan dentro de la prueba.');
    const entity = await registerEntityAndEnterPanel(page, false);
    for (const route of PANEL_ROUTES) await audit(page, `/panel/${entity.slug}${route}`, `panel ${route || '/'}`);
    for (const route of ACCOUNT_ROUTES) await audit(page, route, `cuenta ${route}`);
    await withE2eDb((db) => db.query(`UPDATE "User" SET "isSuperadmin" = true, "consoleConfidentialityVersion" = '2026-11-21', "consoleConfidentialityAcceptedAt" = now() WHERE lower("email") = lower($1)`, [entity.director]));
    for (const route of CONSOLE_ROUTES) await audit(page, route, `consola ${route}`);
    const cervantes = await withE2eDb((db) => db.query<{ id: string }>(`SELECT "id" FROM "Organization" WHERE "slug" = 'cervantes'`));
    const orgId = cervantes.rows[0]?.id;
    if (orgId) await audit(page, `/admin/entidades/${orgId}`, 'consola /admin/entidades/[cervantes]');
  });
});
