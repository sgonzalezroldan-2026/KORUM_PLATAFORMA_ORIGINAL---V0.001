/**
 * Cuándo se ha cumplido la meta de una iniciativa. En taquilla también al agotar el aforo: con los gastos incluidos en el precio (`INC`) la hucha
 * recibe menos que la meta, y aun así no queda nada más que vender. Una sola definición para abrir, cerrar y liquidar. Una campaña con presupuesto también la
 * cumple con la bonificación del Auto-Impulso aplicada al cerrar (Sprint 5.21, decisión 239), que es exactamente lo que faltaba (`selfBoostCents`, obligatorio
 * para que ningún llamador lo olvide; 0 si no hay): lo recaudado sigue siendo solo dinero real (decisión 240).
 */
export function isGoalMet(initiative: { format: string; raisedCents: number; goalCents: number; ticketsSold: number; ticketMax: number | null; selfBoostCents: number }): boolean {
  if (initiative.raisedCents + (initiative.format === 'BUDGET' ? initiative.selfBoostCents : 0) >= initiative.goalCents) return true;
  return initiative.format === 'TICKETING' && initiative.ticketMax !== null && initiative.ticketsSold >= initiative.ticketMax;
}
