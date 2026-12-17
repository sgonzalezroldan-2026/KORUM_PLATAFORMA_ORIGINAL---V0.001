import { describe, expect, it } from 'vitest';
import ca from '../../messages/ca.json';
import en from '../../messages/en.json';
import es from '../../messages/es.json';

/**
 * Una palabra para cada cosa (Sprint 5.25b, R-17 y R-38; decisión del promotor, 2026-11-21 y 2026-12-16): las familias y los comercios leen siempre
 * «iniciativa»; en el panel se dice «segunda firma» y «documentos de la entidad». La lista de abajo es **lo que habla a la entidad o al Super-Admin**
 * (y la portada de KORUM, que se dirige a las entidades): todo lo demás, incluido lo que se añada después, se comprueba.
 */
const FOR_ENTITY_OR_CONSOLE = [
  'panel', 'admin', 'audit', 'registration', 'marketing', 'calculator', 'home', 'metadata',
  'invoiceDocument.line.BRACKET_FEE', 'invoiceDocument.note.payout', 'invoiceDocument.note.entityBreach',
  'email.goalReached', 'email.expired', 'email.doubleCheck', 'email.split', 'email.activityFund', 'email.payout', 'email.org', 'email.medal',
  'email.exemption', 'email.referral', 'email.exemptReview', 'email.tariff', 'email.chargeback', 'email.debt', 'email.gatewayCover', 'email.image', 'email.signer',
  'email.expiredReminder', 'email.korum', 'email.model182', 'email.gate', 'email.legal.changeNotice', 'email.sponsor.awaitingDecision',
  'email.sponsor.donationReceived', 'email.resize.decided', 'email.idea.quorumReached',
  // Sprint 5.25d: recordatorios a la entidad y su baja; `email.reminders.share` (lo que leen las familias) sí se comprueba.
  'email.reminders.pace', 'email.reminders.noCampaign', 'email.reminders.summary', 'email.reminders.footnote', 'portal.reminderOptOut'
];

/**
 * Textos legales aprobados y versionados (`docs/legal/primeras-capas.md`): las primeras capas y su resumen en el recibo. No se cambian sin una versión nueva
 * validada por el promotor, así que conservan sus palabras de siempre.
 */
const LEGAL_VERSIONED = ['portal.terms', 'registration.firstLayer', 'email.receipt.summaryDonation', 'email.pledge.charged.welcome'];

/** Las variables ICU ({campaign}) no se leen. */
const spoken = (value: string) => value.replace(/\{\s*[A-Za-z_]\w*\s*\}/g, '');

const under = (prefixes: readonly string[], path: string) => prefixes.some((prefix) => path === prefix || path.startsWith(`${prefix}.`));
const forFamilies = (path: string) => !under(FOR_ENTITY_OR_CONSOLE, path) && !under(LEGAL_VERSIONED, path);

function entries(node: unknown, path = ''): Array<[string, string]> {
  if (typeof node === 'string') return [[path, node]];
  return Object.entries(node as Record<string, unknown>).flatMap(([key, value]) => entries(value, path ? `${path}.${key}` : key));
}

const CATALOGS = { es, ca, en } as const;
const CAMPAIGN = { es: /campaña/i, ca: /campany/i, en: /campaign/i } as const;
/** La consola del Super-Admin puede seguir diciendo «cofirma» y «KYB»: es suya (decisión 5 del informe de la SESIÓN R1: «en el panel»). */
const OLD_TERMS = { es: /cofirm|\bKYB\b|documento(s)? del titular|documentación del titular/i, ca: /cofirm|cosigna|\bKYB\b|document(s)? del titular|documentació del titular/i, en: /co-?sign|\bKYB\b|holder.{0,3}document/i } as const;

describe.each(['es', 'ca', 'en'] as const)('vocabulario en %s', (locale) => {
  const all = entries(CATALOGS[locale]);

  it('ningún texto de las familias ni de los comercios dice «campaña»', () => {
    const offenders = all.filter(([path, value]) => forFamilies(path) && CAMPAIGN[locale].test(spoken(value))).map(([path]) => path);
    expect(offenders).toEqual([]);
  });

  it('fuera de la consola no quedan «cofirma», «KYB» ni «documentos del titular»', () => {
    // Las claves de los mensajes y los parámetros ICU ({cosigner}) no son texto que se lea.
    const offenders = all.filter(([path, value]) => !path.startsWith('admin.') && !under(LEGAL_VERSIONED, path) && OLD_TERMS[locale].test(spoken(value))).map(([path]) => path);
    expect(offenders).toEqual([]);
  });
});

it('la lista de lo que no es de las familias apunta a textos que existen', () => {
  const paths = entries(es).map(([path]) => path);
  const stale = [...FOR_ENTITY_OR_CONSOLE, ...LEGAL_VERSIONED].filter((prefix) => !paths.some((path) => path === prefix || path.startsWith(`${prefix}.`)));
  expect(stale).toEqual([]);
});
