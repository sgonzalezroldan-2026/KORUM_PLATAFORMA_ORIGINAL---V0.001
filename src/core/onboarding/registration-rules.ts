import { z } from 'zod';
import { REFERRAL_INPUT_MAX } from '@/core/entity/referral-rules';
import { PILLAR_PAGES } from '@/lib/seo/marketing-routes';
import { OFFICIAL_CULTURAL_GROUPS, OFFICIAL_SCHOOL_13_COURSES, OFFICIAL_SPORTS_CLUB_GROUPS, type ParticipationGroupCluster } from '@/types/korum.types';
import { optionalFiscalAddressSchema } from './fiscal-address';
import { provinceByPostalCode } from './provinces';

/**
 * Reglas del alta autónoma de una entidad (`/registro-comunidad`, ARQUITECTURA_LANDING §3, QA-M02). Funciones puras: el formulario las usa
 * para avisar campo a campo y el servidor las vuelve a aplicar antes de crear nada (nunca se confía en lo que valida el navegador).
 *
 * - Un **colegio público** solo puede darse de alta a través de su AMPA/AFA (`PARENTS_ASSOCIATION`).
 * - El **titular de un colegio privado o concertado** (`SCHOOL_OWNER`) solo existe en colegios (en uno público lo impide la regla anterior) y
 *   **no puede marcar la Ley 49/2002**:
 *   lo aportado a un colegio con ánimo de lucro puede no ser donación (skill antifraude §5; lo confirma la asesoría).
 * - Las dos personas firmantes son **dos bandejas distintas**: `laura@gmail.com` y `laura+tesoreria@gmail.com` son la misma persona. Con firma única
 *   (decisión 95) no hay segunda persona y se exige la confirmación de que la entidad asume esa responsabilidad.
 * - La URL propia (`korum.app/cervantes`) no puede chocar con una ruta de KORUM.
 */

export const VERTICALS = ['SCHOOL', 'SPORTS_CLUB', 'CULTURAL'] as const;
export const LEGAL_FORMS = ['PARENTS_ASSOCIATION', 'SCHOOL_OWNER', 'FOUNDATION', 'SPORTS_ENTITY', 'CULTURAL_ASSOCIATION', 'OTHER_NONPROFIT'] as const;
export const CENTER_OWNERSHIPS = ['PUBLIC', 'CONCERTED', 'PRIVATE', 'NOT_APPLICABLE'] as const;
export const CONTENT_LOCALES = ['es', 'ca', 'en'] as const;

/** Formas jurídicas que tienen sentido en cada vertical (el formulario solo ofrece estas). */
export const LEGAL_FORMS_BY_VERTICAL: Record<(typeof VERTICALS)[number], readonly (typeof LEGAL_FORMS)[number][]> = {
  SCHOOL: ['PARENTS_ASSOCIATION', 'SCHOOL_OWNER', 'FOUNDATION', 'OTHER_NONPROFIT'],
  SPORTS_CLUB: ['SPORTS_ENTITY', 'FOUNDATION', 'OTHER_NONPROFIT'],
  CULTURAL: ['CULTURAL_ASSOCIATION', 'FOUNDATION', 'OTHER_NONPROFIT']
};

/** Primer tramo de la ruta que ya usa KORUM: una entidad no puede llamarse así. */
export const RESERVED_SLUGS: ReadonlySet<string> = new Set([
  'es', 'ca', 'en', 'api', 'admin', 'panel', 'login', 'registro-comunidad', 'acceso', 'invitacion', 'dev', 'cuenta', 'mi-cuenta', 'mi-hucha', 'recordatorios',
  'ayuda', 'soporte', 'legal', 'privacidad', 'cookies', 'condiciones', 'aviso-legal', 'contrato-de-encargo', 'accesibilidad', 'guias', 'blog', 'robots.txt', 'sitemap.xml', 'llms.txt', 'icon.svg', 'korum',
  ...PILLAR_PAGES.map((page) => page.path.slice(1))
]);

const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/;

/** Propuesta de URL a partir del nombre: minúsculas, sin acentos ni signos, guiones entre palabras. */
export function suggestSlug(name: string): string {
  return name
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
}

/** Sin enlaces, dominios ni direcciones de email: estos textos salen en el email de invitación, firmado por KORUM (anti-suplantación). */
export const LINK_LIKE = /https?:|www\.|@|\b[a-z0-9-]+\.(?:[a-z]{2,24})\b/i;
const text = (min: number, max: number) => z.string().trim().min(min).max(max);
const plainText = (min: number, max: number) => text(min, max).refine((value) => !LINK_LIKE.test(value));
const phone = z.string().trim().regex(/^\+?[0-9 ]{9,16}$/);
const SHA256 = /^[0-9a-f]{64}$/;

const signer = {
  name: text(2, 80),
  email: z.email().max(254).transform((value) => value.trim().toLowerCase()),
  roleLabel: plainText(3, 60)
};

/** Cómo firma la entidad desde el alta (decisión 95): dos personas por defecto, o solo quien la da de alta, bajo la responsabilidad de la entidad. */
export const SIGNATURE_MODES = ['DOUBLE', 'SINGLE'] as const;

export const registrationSchema = z.object({
  vertical: z.enum(VERTICALS),
  name: plainText(3, 80),
  city: text(2, 60),
  postalCode: z.string().trim().regex(/^\d{5}$/),
  /** Calle y número del domicilio fiscal (decisión 183): opcional en el alta; sin él, la entidad no podrá enviar sus documentos a revisión. Vacío = sin domicilio. */
  fiscalAddress: optionalFiscalAddressSchema,
  legalName: plainText(3, 120),
  legalForm: z.enum(LEGAL_FORMS),
  centerOwnership: z.enum(CENTER_OWNERSHIPS),
  ley49: z.boolean(),
  /** El alta ya no los pregunta (R-15): la web los rellena con el idioma de la persona y «sí a buscadores», y se cambian en Ajustes. */
  contentLocale: z.enum(CONTENT_LOCALES).default('es'),
  publicIndexing: z.boolean().default(true),
  slug: z.string().trim().toLowerCase(),
  /** El teléfono solo se pide a quien dirige: es el de contacto de la entidad. El de la segunda firma no se usaba y ya no se pide (R-15). */
  // El nombre de quien dirige sale en el email de invitación de la segunda firma (`L-045`): sin enlaces ni direcciones, como el cargo.
  director: z.object({ ...signer, name: plainText(2, 80), phone, password: z.string().min(12).max(128) }),
  signatureMode: z.enum(SIGNATURE_MODES),
  /** La segunda persona firmante: obligatoria con doble firma y sin uso con firma única (se descarta). */
  cosigner: z.object(signer).optional(),
  /** Con firma única, la confirmación expresa de que la entidad asume esa responsabilidad (la misma que pide el panel al cambiar de modo). */
  singleSignatureConfirmed: z.literal(true).optional(),
  representationDeclared: z.literal(true),
  /** Código de quien os recomendó (Sprint 5.25c, R-25): opcional. Que exista lo comprueba el alta; vacío = sin recomendación. */
  referralCode: z.string().trim().max(REFERRAL_INPUT_MAX).default(''),
  /** «No quiero recibir recordatorios de KORUM» (Sprint 5.25d): vale para la cuenta de quien dirige; la cofirma lo decide al aceptar su invitación. */
  noReminders: z.boolean().default(false),
  /**
   * Huella SHA-256 de las condiciones para entidades y del contrato de encargo que la persona tenía delante al crear la entidad (Sprint 5.10a, primeras capas §4):
   * identifica el texto exacto (versión e idioma), no solo su número de versión.
   */
  acceptedLegal: z.object({ entityTerms: z.string().regex(SHA256), processingContract: z.string().regex(SHA256) })
}).superRefine((input, context) => {
  if (input.signatureMode === 'DOUBLE' && !input.cosigner) context.addIssue({ code: 'custom', path: ['cosigner'], message: 'Falta la segunda persona firmante.' });
  if (input.signatureMode === 'SINGLE' && input.singleSignatureConfirmed !== true) context.addIssue({ code: 'custom', path: ['singleSignatureConfirmed'], message: 'Falta confirmar la firma única.' });
});

export type RegistrationInput = z.infer<typeof registrationSchema>;

export type RegistrationIssue =
  | 'PUBLIC_SCHOOL_NEEDS_PARENTS_ASSOCIATION'
  | 'SCHOOL_OWNER_NO_LEY49'
  | 'LEGAL_FORM_NOT_FOR_VERTICAL'
  | 'OWNERSHIP_REQUIRED'
  | 'UNKNOWN_PROVINCE'
  | 'SLUG_INVALID'
  | 'SLUG_RESERVED';

/** Campo del formulario al que pertenece cada problema (para colocar el mensaje junto a él). */
export const ISSUE_FIELD: Record<RegistrationIssue, string> = {
  PUBLIC_SCHOOL_NEEDS_PARENTS_ASSOCIATION: 'legalForm',
  SCHOOL_OWNER_NO_LEY49: 'ley49',
  LEGAL_FORM_NOT_FOR_VERTICAL: 'legalForm',
  OWNERSHIP_REQUIRED: 'centerOwnership',
  UNKNOWN_PROVINCE: 'postalCode',
  SLUG_INVALID: 'slug',
  SLUG_RESERVED: 'slug'
};

export function slugIssue(slug: string): RegistrationIssue | null {
  if (RESERVED_SLUGS.has(slug)) return 'SLUG_RESERVED';
  return !SLUG_PATTERN.test(slug) || slug.includes('--') ? 'SLUG_INVALID' : null;
}

/** Problemas de negocio y legales del alta (los de formato los da `registrationSchema`). */
export function registrationIssues(input: Pick<RegistrationInput, 'vertical' | 'legalForm' | 'centerOwnership' | 'ley49' | 'postalCode' | 'slug'>): RegistrationIssue[] {
  const issues: RegistrationIssue[] = [];
  const school = input.vertical === 'SCHOOL';
  if (school && input.centerOwnership === 'NOT_APPLICABLE') issues.push('OWNERSHIP_REQUIRED');
  if (!LEGAL_FORMS_BY_VERTICAL[input.vertical].includes(input.legalForm)) issues.push('LEGAL_FORM_NOT_FOR_VERTICAL');
  if (school && input.centerOwnership === 'PUBLIC' && input.legalForm !== 'PARENTS_ASSOCIATION') issues.push('PUBLIC_SCHOOL_NEEDS_PARENTS_ASSOCIATION');
  if (input.legalForm === 'SCHOOL_OWNER' && input.ley49) issues.push('SCHOOL_OWNER_NO_LEY49');
  if (!provinceByPostalCode(input.postalCode)) issues.push('UNKNOWN_PROVINCE');
  const slug = slugIssue(input.slug);
  if (slug) issues.push(slug);
  return [...new Set(issues)];
}

/** Titularidad que se guarda: fuera de los colegios no aplica. */
export const ownershipFor = (input: Pick<RegistrationInput, 'vertical' | 'centerOwnership'>) => (input.vertical === 'SCHOOL' ? input.centerOwnership : 'NOT_APPLICABLE');

/** Plantilla oficial de grupos del vertical (Regla 03 §5); la entidad podrá editarla desde su panel. */
export function participationTemplate(vertical: (typeof VERTICALS)[number]): ParticipationGroupCluster[] {
  const template = vertical === 'SCHOOL' ? OFFICIAL_SCHOOL_13_COURSES : vertical === 'SPORTS_CLUB' ? OFFICIAL_SPORTS_CLUB_GROUPS : OFFICIAL_CULTURAL_GROUPS;
  return template.map((cluster) => ({ group: cluster.group, items: [...cluster.items] }));
}
