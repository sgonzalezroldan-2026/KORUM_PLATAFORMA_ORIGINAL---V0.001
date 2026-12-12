/**
 * Colegio con ánimo de lucro (Sprint 5.22b, decisiones 42, 51 y 242 a 245; CUMPLIMIENTO §3). La plataforma lo reconoce por la forma jurídica que declara en el
 * alta: «Titular de un colegio con ánimo de lucro» (`SCHOOL_OWNER`, que no puede marcar la Ley 49/2002). El titular sin ánimo de lucro (fundación,
 * congregación o cooperativa sin ánimo de lucro) se da de alta como «Fundación» u «Otra entidad sin ánimo de lucro» y no se ve afectado.
 *
 * Lo que puede hacer: vender entradas y vales y recibir patrocinios de comercios **con publicidad**, que al admitirse entran directos en su Fondo de
 * actividades. Lo que no: publicar campañas con presupuesto (de donación), recibir donaciones de comercios ni aportaciones mensuales. Lo que ya tuviera
 * publicado o pagado sigue hasta su final (decisión 245).
 */

export const FOR_PROFIT_SCHOOL_LEGAL_FORM = 'SCHOOL_OWNER';

export const isForProfitSchool = (legalForm: string): boolean => legalForm === FOR_PROFIT_SCHOOL_LEGAL_FORM;

/** ¿Puede publicar (o enviar a la revisión al 0 %) una campaña con presupuesto? Las entradas y los vales sí, siempre. */
export const canPublishBudgetCampaign = (legalForm: string): boolean => !isForProfitSchool(legalForm);

/** ¿Puede recibir donaciones de comercios (modo donación)? Un colegio con ánimo de lucro, nunca: solo patrocinio con publicidad (decisión 243). */
export const canReceiveSponsorDonations = (legalForm: string): boolean => !isForProfitSchool(legalForm);

/** ¿Puede recibir aportaciones mensuales nuevas de Mi Hucha? */
export const canReceivePledges = (legalForm: string): boolean => !isForProfitSchool(legalForm);

/**
 * Por qué un comercio no puede patrocinar todavía a un colegio con ánimo de lucro desde su página de comercios amigos (decisiones 243 y 244), o `null` si
 * puede. Sin la declaración de que factura con IVA (modo publicidad) no hay patrocinio; sin ningún evento ni venta de vales publicado no hay iniciativa en
 * la que apoyar el cobro (como el de una renovación); y sin niveles no hay nada que elegir.
 */
export type EntitySponsorshipBlock = 'NOT_FOR_PROFIT' | 'NOT_ADVERTISING' | 'NO_ANCHOR' | 'NO_TIERS';

export function entitySponsorshipBlock(input: { legalForm: string; sponsorMode: string; anchorId: number | null; tiersCount: number }): EntitySponsorshipBlock | null {
  if (!isForProfitSchool(input.legalForm)) return 'NOT_FOR_PROFIT';
  if (input.sponsorMode !== 'ADVERTISING') return 'NOT_ADVERTISING';
  if (input.anchorId === null) return 'NO_ANCHOR';
  if (input.tiersCount === 0) return 'NO_TIERS';
  return null;
}
