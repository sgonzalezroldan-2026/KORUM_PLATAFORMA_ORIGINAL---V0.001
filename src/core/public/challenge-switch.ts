/**
 * El interruptor de los retos de toda la entidad (Sprint 5.27a, decisión 266). Una campaña enseña su reto y su pago pide el grupo solo si **las dos cosas** están
 * encendidas: el reto de la campaña (el Estudio) y el de la entidad (sus ajustes). Un único sitio para calcularlo: lo leen la ficha pública, el pago, la pantalla de
 * después de pagar, la tarjeta de WhatsApp y el listado de grupos del portal, así ninguno se queda con una lectura propia.
 *
 * Los contadores ya guardados no se tocan: apagar los retos solo deja de enseñarlos y de pedir el grupo; al encenderlos de nuevo vuelven a verse.
 */
export function effectiveRewardEnabled(initiativeRewardEnabled: boolean, organizationChallengesEnabled: boolean): boolean {
  return initiativeRewardEnabled && organizationChallengesEnabled;
}
