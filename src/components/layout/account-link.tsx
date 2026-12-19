'use client';

import { useTranslations } from 'next-intl';
import { useEffect, useState, type ReactNode } from 'react';
import { Link, usePathname } from '@/i18n/navigation';

/**
 * Acceso de las cabeceras: «Mi cuenta» para quien ya ha entrado e «Iniciar sesión» para el resto (deuda del 3.6). Las cabeceras viven en páginas
 * generadas una vez y compartidas entre visitantes, así que la sesión se consulta **en el navegador** (con la cookie de la persona) y nunca se
 * escribe en el HTML guardado. Mientras se consulta se muestra el acceso, que es lo que ve la mayoría.
 *
 * **Sin el cliente de Better Auth (Sprint 5.5, QA-X01):** solo hace falta saber si hay sesión, y el cliente completo (con sus dependencias) eran
 * 16 KB comprimidos en todas las páginas públicas. Basta con preguntar a `/api/auth/get-session` (sin tope de intentos en la base: `auth-config.ts`). Se vuelve
 * a preguntar al cambiar de página, porque la cabecera no se vuelve a montar al navegar; los dos enlaces de la cabecera (escritorio y menú móvil)
 * comparten la misma consulta. Cerrar sesión recarga la página entera, así que nunca queda «Mi cuenta» de una sesión cerrada.
 *
 * Desde el Sprint 5.11b esa consulta tiene un tope por IP y minuto (`SESSION_BURST`): muchas familias de un colegio salen a Internet por la misma IP. Si responde
 * `429`, la cabecera se queda como estaba en lugar de decir «Iniciar sesión» a quien ya ha entrado, y vuelve a preguntar a los 5 s (hasta 3 veces): en una carga
 * nueva, que empieza con el acceso, así pasa a «Mi cuenta» en cuanto el tope lo deja.
 */
const THROTTLED_RETRY_MS = 5_000;
const THROTTLED_RETRIES = 3;
/** `null`: no se sabe (la consulta se rechazó por el tope). */
let probe: { key: string; result: Promise<boolean | null> } | null = null;

function hasSession(body: unknown): boolean {
  return typeof body === 'object' && body !== null && 'session' in body && Boolean((body as { session: unknown }).session);
}

function probeSession(key: string): Promise<boolean | null> {
  if (probe?.key === key) return probe.result;
  const result = fetch('/api/auth/get-session', { credentials: 'same-origin', cache: 'no-store', headers: { accept: 'application/json' } })
    .then(async (response) => (response.status === 429 ? null : response.ok ? hasSession(await response.json()) : false))
    .catch(() => false);
  probe = { key, result };
  // Solo se comparte mientras los enlaces de la misma página se montan: volver más tarde a esta ruta (p. ej. tras iniciar sesión) pregunta de nuevo.
  void result.then(() =>
    window.setTimeout(() => {
      if (probe?.result === result) probe = null;
    }, 1_000)
  );
  return result;
}

export function AccountLink({ loginHref = '/login', loginLabel, testId = 'header-account-link', className, onNavigate, icon }: { loginHref?: string; loginLabel?: string; testId?: string; className: string; onNavigate?: () => void; /** Icono decorativo delante del texto (cabecera del portal, Sprint 5.28). */ icon?: ReactNode }) {
  const t = useTranslations('nav');
  const pathname = usePathname();
  const [signedIn, setSignedIn] = useState(false);

  useEffect(() => {
    let active = true;
    let timer: number | undefined;
    const ask = (retriesLeft: number) => {
      const pending = probeSession(pathname);
      void pending.then((value) => {
        if (!active) return;
        if (value !== null) return setSignedIn(value);
        if (retriesLeft === 0) return;
        timer = window.setTimeout(() => {
          // La consulta compartida se respondió con el tope: se pregunta de nuevo (una sola vez para los dos enlaces de la cabecera).
          if (probe?.result === pending) probe = null;
          ask(retriesLeft - 1);
        }, THROTTLED_RETRY_MS);
      });
    };
    ask(THROTTLED_RETRIES);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [pathname]);

  return (
    <Link href={signedIn ? '/mi-cuenta' : loginHref} prefetch={false} onClick={onNavigate} className={className} data-testid={testId}>
      {icon}
      {signedIn ? t('account') : (loginLabel ?? t('login'))}
    </Link>
  );
}
