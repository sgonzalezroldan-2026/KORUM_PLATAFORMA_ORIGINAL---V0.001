import { getPrisma } from '@/lib/prisma';
import { reportError } from '@/lib/error-reporting';
import { buildVerifactuSender } from './verifactu-config';
import { flushVerifactuQueue } from './verifactu-queue';

/**
 * El envío sale en el mismo flujo de la emisión (Sprint 5.23): al emitir una factura con el envío encendido, la cola se vacía **después de responder** a quien
 * pagó o firmó (`after()` de Next.js), sin hacerle esperar y fuera de la transacción que la emitió. Si la AEAT pide esperar poco, se espera aquí mismo; si
 * pide más, o fuera de una petición (pruebas, scripts), la tarea `INVOICE_SUBMIT` es el respaldo.
 */

/** Lo más que se espera dentro de la misma petición antes de dejarlo para la tarea programada. */
const KICK_MAX_WAIT_MS = 55_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function sendNow(): Promise<void> {
  try {
    const db = getPrisma();
    const sender = await buildVerifactuSender(db);
    const report = await flushVerifactuQueue(db, sender);
    const wait = report.nextAttemptAt ? report.nextAttemptAt.getTime() - Date.now() : null;
    if (wait !== null && wait > 0 && wait <= KICK_MAX_WAIT_MS) {
      await sleep(wait);
      await flushVerifactuQueue(db, sender);
    }
  } catch (error) {
    // La factura ya está emitida y en la cola: la tarea programada la enviará. Aquí solo se deja constancia.
    reportError(error, { stage: 'verifactu-kick' });
  }
}

/**
 * Los envíos lanzados al emitir se agrupan en cada proceso: si ya hay uno en marcha, el nuevo solo pide otra vuelta al terminar (con la factura que acaba de
 * emitirse), en lugar de abrir otra conexión, otra consulta de lo desconocido y otra espera por cada compra.
 */
let running: Promise<void> | null = null;
let again = false;

export function sendCoalesced(send: () => Promise<void> = sendNow): Promise<void> {
  if (running) {
    again = true;
    return running;
  }
  running = (async () => {
    try {
      do {
        again = false;
        await send();
      } while (again);
    } finally {
      running = null;
    }
  })();
  return running;
}

export function kickVerifactuQueue(): void {
  // `next/server` se carga aquí y no al principio del archivo: la facturación se importa también fuera de Next.js (las pruebas en el navegador la cargan con
  // Node, que no resuelve `next/server` sin extensión). Dentro de una petición se carga al momento, mientras la petición sigue abierta.
  void import('next/server')
    .then(({ after }) => {
      after(() => {
        // La petición que llega mientras otra envía no espera a nada: la otra dará la vuelta que falta.
        if (running) {
          again = true;
          return;
        }
        return sendCoalesced();
      });
    })
    .catch(() => {
      // Fuera de una petición de Next.js no hay «después de responder»: lo envía la tarea `INVOICE_SUBMIT`.
    });
}
