/**
 * «Hoy toca» (Sprint 5.25b, P12, R-11): lo que la persona firmante tiene que hacer en su entidad, una línea por tarea y con su botón. Funciones puras: el
 * servicio lee los datos y aquí se decide qué sale y en qué orden. El orden lo eligió el promotor el 2026-12-16: **plazos y dinero primero**.
 */

/** Ventana de «pronto» para la campaña que se cierra y para el evento sin PIN (ficha del sprint: 7 días). */
export const TODAY_SOON_DAYS = 7;

export type TodayTask =
  /** Campaña vencida sin decidir: se devuelve sola cuando acaba el plazo (`daysLeft`; `null` si aún no está fijado). */
  | { kind: 'EXPIRED_DECIDE'; initiativeId: number; title: string; daysLeft: number | null }
  | { kind: 'DEBT_OVERDUE' }
  /** Un contracargo en el que KORUM os pide lo que acredite el pago, con plazo (Sprint 5.25d, N158). `targetId` es el caso (`CB-n`). */
  | { kind: 'CHARGEBACK_INFO'; targetId: number; title: string; daysLeft: number }
  /** Una firma que falta y es la de esta persona. */
  | { kind: 'SIGN'; what: 'IDEA' | 'PAYOUT' | 'FUND'; targetId: number; title: string }
  /** Una liquidación que ya no se puede firmar tal como está: hay que pedirla otra vez. */
  | { kind: 'PAYOUT_REDO'; initiativeId: number; title: string }
  /** Dinero ya listo para cobrar que nadie ha pedido (sin él, «Todo al día» sería falso). */
  | { kind: 'CASH_PAYOUT'; initiativeId: number; title: string; amountCents: number }
  | { kind: 'CASH_FUND'; amountCents: number }
  /** Campaña al 0 % rechazada en la revisión de KORUM y aún sin corregir (Sprint 5.25d, N158). */
  | { kind: 'EXEMPT_REJECTED'; initiativeId: number; title: string }
  /** Campaña que se cierra pronto y no llega a su meta. */
  | { kind: 'CLOSING_SOON'; initiativeId: number; title: string; daysLeft: number; missingCents: number }
  /** Comercios en publicidad esperando decisión; `daysLeft` es el del que antes se entiende admitido. */
  | { kind: 'SPONSORS'; count: number; daysLeft: number | null }
  /** Lo admitido que aún pide algo: llevarlo a una campaña o subir la factura de la entidad. */
  | { kind: 'SPONSOR_PLACEMENT'; count: number }
  | { kind: 'SPONSOR_INVOICES'; count: number }
  | { kind: 'IDEAS_REVIEW'; count: number }
  /** Propuestas con un mensaje sin contestar o con firmas por comprobar. */
  | { kind: 'IDEAS_ATTENTION'; count: number }
  | { kind: 'GATE_PIN'; initiativeId: number; title: string; daysLeft: number }
  | { kind: 'DOCUMENTS'; rejected: boolean }
  /** La segunda firma no puede firmar todavía: invitación sin aceptar, sin verificación en dos pasos o sin invitar. */
  | { kind: 'SECOND_SIGNER'; state: 'INVITED' | 'NEEDS_TWO_FACTOR' | 'MISSING' }
  /** Campañas cerradas sin foto del Después; `title` solo si es una. */
  | { kind: 'PHOTOS'; count: number; title: string | null };

export type TodayTaskKind = TodayTask['kind'];

/** Plazos y dinero primero; dentro del mismo tipo, lo que antes caduca. */
export const TODAY_PRIORITY: Record<TodayTaskKind, number> = {
  EXPIRED_DECIDE: 0,
  DEBT_OVERDUE: 1,
  CHARGEBACK_INFO: 2,
  SIGN: 3,
  PAYOUT_REDO: 4,
  CASH_PAYOUT: 5,
  CASH_FUND: 6,
  EXEMPT_REJECTED: 7,
  CLOSING_SOON: 8,
  SPONSORS: 9,
  SPONSOR_PLACEMENT: 10,
  IDEAS_REVIEW: 11,
  IDEAS_ATTENTION: 12,
  SPONSOR_INVOICES: 13,
  GATE_PIN: 14,
  DOCUMENTS: 15,
  SECOND_SIGNER: 16,
  PHOTOS: 17
};

const urgency = (task: TodayTask): number => ('daysLeft' in task && task.daysLeft !== null ? task.daysLeft : Number.MAX_SAFE_INTEGER);
const identity = (task: TodayTask): number => ('initiativeId' in task ? task.initiativeId : 'targetId' in task ? task.targetId : 0);

export function sortTodayTasks(tasks: readonly TodayTask[]): TodayTask[] {
  return [...tasks].sort((a, b) => TODAY_PRIORITY[a.kind] - TODAY_PRIORITY[b.kind] || urgency(a) - urgency(b) || identity(a) - identity(b));
}

/** Página donde se hace la tarea: la del panel o, para compartir el enlace, la ficha pública de la campaña. */
export function todayTaskHref(task: TodayTask, orgSlug: string): string {
  const panel = `/panel/${orgSlug}`;
  switch (task.kind) {
    case 'EXPIRED_DECIDE':
      return `${panel}/vencidas`;
    case 'DEBT_OVERDUE':
      return `${panel}/liquidaciones#deudas`;
    case 'CHARGEBACK_INFO':
      return `${panel}/soporte#support-korum`;
    case 'EXEMPT_REJECTED':
      return `${panel}/estudio?iniciativa=${task.initiativeId}`;
    case 'PAYOUT_REDO':
    case 'CASH_PAYOUT':
      return `${panel}/liquidaciones`;
    case 'SIGN':
      return task.what === 'IDEA' ? `${panel}/aprobaciones` : task.what === 'PAYOUT' ? `${panel}/liquidaciones` : `${panel}/fondo`;
    case 'CASH_FUND':
      return `${panel}/fondo`;
    case 'CLOSING_SOON':
      return `/${orgSlug}/iniciativas/${task.initiativeId}`;
    case 'SPONSORS':
    case 'SPONSOR_PLACEMENT':
    case 'SPONSOR_INVOICES':
      return `${panel}/aprobaciones#comercios`;
    case 'IDEAS_REVIEW':
    case 'IDEAS_ATTENTION':
      return `${panel}/aprobaciones`;
    case 'GATE_PIN':
      return `${panel}/taquilla`;
    case 'DOCUMENTS':
      return `${panel}/ajustes#documentos`;
    case 'SECOND_SIGNER':
      return `${panel}/ajustes#equipo`;
    case 'PHOTOS':
      return `${panel}/logros`;
  }
}
