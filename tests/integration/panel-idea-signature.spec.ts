import { hashPassword } from 'better-auth/crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { completeSignature, requestSignature } from '@/core/security/double-check.service';
import { panelSeenToken, signIdeaInPanel, type AppCodeCheck } from '@/core/security/panel-idea-signature.service';
import { ideaTargetDigest } from '@/core/security/signature-hash';
import type { MemberRole } from '@/generated/prisma/enums';
import { buildAppCodeVerifier, withoutPendingSignIn } from '@/lib/auth/app-code';
import { createKorumAuth, type KorumAuth } from '@/lib/auth/auth-config';
import type { KorumPrismaClient } from '@/lib/prisma';
import { countAttempts } from '@/lib/rate-limit';
import { AUTH_SECOND_FACTOR_FAILURE_RULE, AUTH_SECOND_FACTOR_RULE } from '@/lib/rate-limit-rules';
import { ResourceNotFoundError, TenantAccessError, type SessionActor } from '@/repositories/tenant-guard';
import { loadApprovalsData } from '@/services/panel/approvals-data';
import { secretFromTotpUri, totpCode } from '../support/totp';
import { createOrganization, createTestClient, createUser, openedPayload, TEST_HMAC_SECRET, uniqueId } from './test-database';

/**
 * Sprint 5.25f · firmar una idea dentro del panel con el código de la aplicación de verificación (QA-SEC18, R-14): la firma queda a nombre de la persona, una
 * por cargo y con su auditoría; un código caducado o repetido se rechaza y los intentos están limitados; sin el segundo factor en la sesión no se firma; liberar
 * dinero no se firma así (ni la función lo admite ni la base de datos lo guarda) y el aislamiento entre entidades se mantiene.
 */

const SECRET = TEST_HMAC_SECRET;
const APP = 'http://localhost:3000';
const DAY_MS = 86_400_000;
let db: KorumPrismaClient;
let auth: KorumAuth;

beforeAll(async () => {
  db = createTestClient();
  await db.globalConfig.upsert({ where: { id: 'GLOBAL' }, create: { id: 'GLOBAL' }, update: {} });
  auth = createKorumAuth({ db, secret: 'integration-better-auth-secret-0123456789', hmacSecret: SECRET, baseURL: APP, production: false, dispatch: () => undefined });
});

afterAll(async () => {
  await db.$disconnect();
});

type UserActor = Extract<SessionActor, { kind: 'user' }>;
const actorFor = (userId: string, organizationId: string, role: MemberRole, overrides: Partial<UserActor> = {}): UserActor => ({ kind: 'user', userId, isSuperadmin: false, memberships: [{ organizationId, role }], secondFactor: true, ...overrides });

async function team() {
  const organization = await createOrganization(db, { minVotes: 3 });
  const director = await createUser(db, { twoFactorEnabled: true });
  const cosigner = await createUser(db, { twoFactorEnabled: true });
  await db.organizationMember.createMany({ data: [{ organizationId: organization.id, userId: director.id, role: 'DIRECTOR', roleLabel: 'Dirección del centro' }, { organizationId: organization.id, userId: cosigner.id, role: 'COSIGNER', roleLabel: 'Presidencia de la AFA' }] });
  return { organization, director, cosigner, directorActor: actorFor(director.id, organization.id, 'DIRECTOR'), cosignerActor: actorFor(cosigner.id, organization.id, 'COSIGNER') };
}

async function ideaWaitingSignatures(organizationId: string) {
  return db.idea.create({
    data: {
      organizationId,
      alias: `#FAM-${1000 + Math.floor(Math.random() * 9000)}`,
      authorCanonicalEmail: `${uniqueId('autora')}@pruebas.example`,
      title: 'Toldos para el patio de Infantil',
      category: 'Patios',
      description: 'Sombra para el recreo de los más pequeños durante todo el curso.',
      phase: 'DOUBLE_CHECK',
      verifiedVotes: 31,
      expiresAt: new Date(Date.now() + 2 * DAY_MS),
      createdAt: new Date(Date.now() - 20 * DAY_MS)
    }
  });
}

const seenOf = (idea: { organizationId: string; title: string; category: string; description: string }) => panelSeenToken(SECRET, ideaTargetDigest(SECRET, idea));

/** Un código distinto en cada llamada: el servicio gasta cada código aceptado y no deja usarlo dos veces. */
let nextCode = 100_000;
const freshCode = () => String(nextCode++);
const accepting = (check: AppCodeCheck = 'VALID') => ({ verifyAppCode: vi.fn(async () => check) });

describe('QA-SEC18 · la firma en el panel sigue siendo de la persona', () => {
  it('con doble firma, Dirección firma en el panel, la segunda firma recibe su enlace y firma también en el panel: la idea se convierte', async () => {
    const { organization, directorActor, cosignerActor, director, cosigner } = await team();
    const idea = await ideaWaitingSignatures(organization.id);
    const deps = accepting();

    const first = await signIdeaInPanel(db, SECRET, directorActor, organization.id, { ideaId: idea.id, code: freshCode(), seen: seenOf(idea) }, { ...deps, signerIpHash: 'f'.repeat(64) });
    expect(first).toMatchObject({ status: 'SIGNED', complete: false, ideaConverted: false });
    expect(first.status === 'SIGNED' && first.nextChallenges.map((entry) => entry.signerUserId)).toEqual([cosigner.id]);
    const signature = await db.doubleCheckSignature.findFirstOrThrow({ where: { ideaId: idea.id } });
    expect(signature).toMatchObject({ signerUserId: director.id, signerRole: 'DIRECTOR', method: 'PANEL_APP_CODE', signerIpHash: 'f'.repeat(64) });
    expect(signature.otpVerifiedAt).not.toBeNull();
    expect(await db.auditLog.findFirst({ where: { action: 'double_check.signed', organizationId: organization.id, actorUserId: director.id } })).toMatchObject({ metadataJson: { signerRole: 'DIRECTOR', method: 'PANEL_APP_CODE' } });

    const half = await loadApprovalsData(db, SECRET, cosignerActor, organization.id);
    const view = half.open.find((entry) => entry.id === idea.id)?.doubleCheck;
    expect(view).toMatchObject({ signed: 1, mySlotOpen: true, seen: seenOf(idea) });

    const second = await signIdeaInPanel(db, SECRET, cosignerActor, organization.id, { ideaId: idea.id, code: freshCode(), seen: view!.seen }, deps);
    expect(second).toMatchObject({ status: 'SIGNED', complete: true, ideaConverted: true });
    expect((await db.idea.findUniqueOrThrow({ where: { id: idea.id } })).phase).toBe('CONVERTED');
    expect(await db.initiative.count({ where: { sourceIdeaId: idea.id, status: 'BUDGETING' } })).toBe(1);
    // El enlace que se le envió a la segunda firma ya no sirve: firmó en el panel.
    expect(await db.doubleCheckChallenge.count({ where: { ideaId: idea.id, signerUserId: cosigner.id, revokedAt: null, consumedAt: null } })).toBe(0);
    expect(deps.verifyAppCode).toHaveBeenCalledTimes(2);
  });

  it('la misma persona no firma dos veces, ni ocupa los dos cargos; con firma única basta Dirección', async () => {
    const { organization, directorActor } = await team();
    const idea = await ideaWaitingSignatures(organization.id);
    expect(await signIdeaInPanel(db, SECRET, directorActor, organization.id, { ideaId: idea.id, code: freshCode(), seen: seenOf(idea) }, accepting())).toMatchObject({ status: 'SIGNED' });
    // Antes de gastar el código se mira si puede firmar: la segunda vez no llega a comprobarlo.
    const again = accepting();
    expect(await signIdeaInPanel(db, SECRET, directorActor, organization.id, { ideaId: idea.id, code: freshCode(), seen: seenOf(idea) }, again)).toEqual({ status: 'NOT_ALLOWED', reason: 'ALREADY_SIGNED' });
    expect(again.verifyAppCode).not.toHaveBeenCalled();
    expect(await db.doubleCheckSignature.count({ where: { ideaId: idea.id } })).toBe(1);

    const single = await team();
    await db.organization.update({ where: { id: single.organization.id }, data: { signatureMode: 'SINGLE' } });
    const other = await ideaWaitingSignatures(single.organization.id);
    expect(await signIdeaInPanel(db, SECRET, single.cosignerActor, single.organization.id, { ideaId: other.id, code: freshCode(), seen: seenOf(other) }, accepting())).toEqual({ status: 'NOT_ALLOWED', reason: 'NOT_A_SIGNER' });
    expect(await signIdeaInPanel(db, SECRET, single.directorActor, single.organization.id, { ideaId: other.id, code: freshCode(), seen: seenOf(other) }, accepting())).toMatchObject({ status: 'SIGNED', complete: true, ideaConverted: true, nextChallenges: [] });
  });

  it('el panel y el email se combinan: lo firmado por email cuenta, y el enlace que pidió quien firma en el panel queda anulado', async () => {
    const { organization, directorActor, cosignerActor, director, cosigner } = await team();
    const idea = await ideaWaitingSignatures(organization.id);
    await requestSignature(db, SECRET, directorActor, organization.id, { targetType: 'IDEA_APPROVAL', ideaId: idea.id });
    const message = await db.outboxMessage.findFirstOrThrow({ where: { templateKey: 'doubleCheck.pending', userId: director.id }, orderBy: { id: 'desc' } });
    const sent = openedPayload(message) as { token: string; otp: string };
    expect(await signIdeaInPanel(db, SECRET, directorActor, organization.id, { ideaId: idea.id, code: freshCode(), seen: seenOf(idea) }, accepting())).toMatchObject({ status: 'SIGNED', complete: false });
    expect(await completeSignature(db, SECRET, directorActor, sent)).toEqual({ status: 'INVALID_LINK' });
    expect((await db.outboxMessage.findUniqueOrThrow({ where: { id: message.id } })).status).toBe('CANCELLED');

    // La segunda firma usa el enlace que recibió por email.
    const toCosigner = openedPayload(await db.outboxMessage.findFirstOrThrow({ where: { templateKey: 'doubleCheck.pending', userId: cosigner.id }, orderBy: { id: 'desc' } })) as { token: string; otp: string };
    expect(await completeSignature(db, SECRET, cosignerActor, toCosigner)).toMatchObject({ status: 'SIGNED', complete: true, ideaConverted: true });
    expect((await db.doubleCheckSignature.findMany({ where: { ideaId: idea.id }, orderBy: { signerRole: 'asc' } })).map((entry) => entry.method)).toEqual(['PANEL_APP_CODE', 'EMAIL_LINK']);
  });

  it('sin el segundo factor en la sesión no se firma ni se mira el código; con la entidad suspendida, tampoco', async () => {
    const { organization, directorActor } = await team();
    const idea = await ideaWaitingSignatures(organization.id);
    const deps = accepting();
    expect(await signIdeaInPanel(db, SECRET, { ...directorActor, secondFactor: false }, organization.id, { ideaId: idea.id, code: freshCode(), seen: seenOf(idea) }, deps)).toEqual({ status: 'NOT_ALLOWED', reason: 'TWO_FACTOR_REQUIRED' });
    expect(deps.verifyAppCode).not.toHaveBeenCalled();
    expect(await db.auditLog.count({ where: { action: 'double_check.denied', organizationId: organization.id, metadataJson: { path: ['reason'], equals: 'TWO_FACTOR_REQUIRED' } } })).toBe(1);

    const admin = await createUser(db, { isSuperadmin: true, twoFactorEnabled: true });
    await db.organizationSuspension.create({ data: { organizationId: organization.id, reason: 'KYB_DOCUMENTS', facts: 'Falta el certificado de la cuenta de la entidad.', hidesPublic: false, createdById: admin.id } });
    await expect(signIdeaInPanel(db, SECRET, directorActor, organization.id, { ideaId: idea.id, code: freshCode(), seen: seenOf(idea) }, deps)).rejects.toBeInstanceOf(TenantAccessError);
    expect(deps.verifyAppCode).not.toHaveBeenCalled();
    expect(await db.doubleCheckSignature.count({ where: { ideaId: idea.id } })).toBe(0);
  });

  it('se firma lo que se vio: si el texto cambió, no se gasta el código; una idea que ya no espera firmas tampoco', async () => {
    const { organization, directorActor } = await team();
    const idea = await ideaWaitingSignatures(organization.id);
    const seen = seenOf(idea);
    await db.idea.update({ where: { id: idea.id }, data: { description: 'Sombra para el recreo y también un arenero nuevo para Infantil.' } });
    const deps = accepting();
    expect(await signIdeaInPanel(db, SECRET, directorActor, organization.id, { ideaId: idea.id, code: freshCode(), seen }, deps)).toEqual({ status: 'TARGET_CHANGED' });
    expect(deps.verifyAppCode).not.toHaveBeenCalled();

    const closed = await ideaWaitingSignatures(organization.id);
    await db.idea.update({ where: { id: closed.id }, data: { phase: 'CONVERTED' } });
    expect(await signIdeaInPanel(db, SECRET, directorActor, organization.id, { ideaId: closed.id, code: freshCode(), seen: seenOf(closed) }, deps)).toEqual({ status: 'NOT_ALLOWED', reason: 'TARGET_CLOSED' });
    expect(deps.verifyAppCode).not.toHaveBeenCalled();
  });

  it('un código que la comprobación rechaza, limita o bloquea no firma, queda en la auditoría y no se da por usado', async () => {
    const { organization, directorActor } = await team();
    const idea = await ideaWaitingSignatures(organization.id);
    const code = freshCode();
    const attempt = (check: AppCodeCheck) => signIdeaInPanel(db, SECRET, directorActor, organization.id, { ideaId: idea.id, code, seen: seenOf(idea) }, accepting(check));
    expect(await attempt('INVALID')).toEqual({ status: 'INVALID_CODE' });
    expect(await attempt('LIMITED')).toEqual({ status: 'NOT_ALLOWED', reason: 'RATE_LIMITED' });
    expect(await attempt('LOCKED')).toEqual({ status: 'SECOND_FACTOR_LOCKED' });
    expect(await attempt('NO_SECOND_FACTOR')).toEqual({ status: 'NOT_ALLOWED', reason: 'TWO_FACTOR_REQUIRED' });
    expect(await db.doubleCheckSignature.count({ where: { ideaId: idea.id } })).toBe(0);
    const reasons = (await db.auditLog.findMany({ where: { action: 'double_check.denied', organizationId: organization.id }, orderBy: { id: 'asc' } })).map((row) => (row.metadataJson as { reason: string }).reason);
    expect(reasons).toEqual(['INVALID_CODE', 'RATE_LIMITED', 'SECOND_FACTOR_LOCKED', 'TWO_FACTOR_REQUIRED']);
    // Un código que no se aceptó no queda gastado: si la comprobación lo da por bueno, firma.
    expect(await attempt('VALID')).toMatchObject({ status: 'SIGNED' });
  });

  it('como mucho 10 intentos cada 10 minutos por persona e idea: el siguiente no comprueba el código ni llena la auditoría', async () => {
    const { organization, directorActor } = await team();
    const idea = await ideaWaitingSignatures(organization.id);
    const deps = accepting('INVALID');
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect(await signIdeaInPanel(db, SECRET, directorActor, organization.id, { ideaId: idea.id, code: freshCode(), seen: seenOf(idea) }, deps)).toEqual({ status: 'INVALID_CODE' });
    }
    expect(await signIdeaInPanel(db, SECRET, directorActor, organization.id, { ideaId: idea.id, code: freshCode(), seen: seenOf(idea) }, deps)).toEqual({ status: 'NOT_ALLOWED', reason: 'RATE_LIMITED' });
    expect(deps.verifyAppCode).toHaveBeenCalledTimes(10);
    expect(await db.auditLog.count({ where: { action: 'double_check.denied', organizationId: organization.id } })).toBe(10);
  });

  it('una idea de otra entidad responde como si no existiera y queda anotado; quien no firma en la entidad no llega a comprobar el código', async () => {
    const mine = await team();
    const other = await team();
    const foreign = await ideaWaitingSignatures(other.organization.id);
    const deps = accepting();
    await expect(signIdeaInPanel(db, SECRET, mine.directorActor, mine.organization.id, { ideaId: foreign.id, code: freshCode(), seen: seenOf(foreign) }, deps)).rejects.toBeInstanceOf(ResourceNotFoundError);
    await expect(signIdeaInPanel(db, SECRET, mine.directorActor, other.organization.id, { ideaId: foreign.id, code: freshCode(), seen: seenOf(foreign) }, deps)).rejects.toBeInstanceOf(TenantAccessError);
    const editor = await createUser(db, { twoFactorEnabled: true });
    await db.organizationMember.create({ data: { organizationId: other.organization.id, userId: editor.id, role: 'GATEKEEPER' } });
    await expect(signIdeaInPanel(db, SECRET, actorFor(editor.id, other.organization.id, 'GATEKEEPER'), other.organization.id, { ideaId: foreign.id, code: freshCode(), seen: seenOf(foreign) }, deps)).rejects.toBeInstanceOf(TenantAccessError);
    expect(deps.verifyAppCode).not.toHaveBeenCalled();
    expect(await db.doubleCheckSignature.count({ where: { ideaId: foreign.id } })).toBe(0);
    expect(await db.auditLog.count({ where: { organizationId: mine.organization.id, action: 'tenant.resource_outside_tenant' } })).toBe(1);
    expect(await db.auditLog.count({ where: { organizationId: other.organization.id, action: 'tenant.access_denied' } })).toBe(2);
  });

  it('liberar dinero no se firma por el panel: la base de datos no guarda una firma de liquidación hecha con el código de la aplicación', async () => {
    const { organization, director } = await team();
    await expect(
      db.doubleCheckSignature.create({ data: { organizationId: organization.id, targetType: 'ESCROW_PAYOUT', signerUserId: director.id, signerRole: 'DIRECTOR', signatureHash: 'x', method: 'PANEL_APP_CODE' } })
    ).rejects.toThrow(/DoubleCheckSignature_panel_method_check/);
    await expect(
      db.doubleCheckSignature.create({ data: { organizationId: organization.id, targetType: 'ACTIVITY_FUND_PAYOUT', signerUserId: director.id, signerRole: 'DIRECTOR', signatureHash: 'x', method: 'PANEL_APP_CODE' } })
    ).rejects.toThrow(/check/);
  });
});

describe('QA-SEC18 · con Better Auth de verdad: código caducado, repetido y límite de intentos', () => {
  const cookieOf = (response: Response) =>
    response.headers
      .getSetCookie()
      .map((cookie) => cookie.split(';')[0])
      .join('; ');
  const headersOf = (cookie?: string) => new Headers({ 'x-forwarded-for': '192.0.2.80', 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/17.0 Safari/605.1.15', origin: APP, ...(cookie ? { cookie } : {}) });

  /** Dirección con contraseña y la aplicación de verificación activada, con una sesión que ya superó el segundo factor (como en el panel). */
  async function signerWithApp() {
    const { organization, director, directorActor } = await team();
    const password = 'una-contraseña-larga-de-pruebas';
    await db.user.update({ where: { id: director.id }, data: { twoFactorEnabled: false } });
    await db.account.create({ data: { id: uniqueId('acc'), userId: director.id, accountId: director.id, providerId: 'credential', password: await hashPassword(password) } });
    const signIn = await auth.api.signInEmail({ body: { email: director.email, password }, headers: headersOf(), asResponse: true });
    let session = cookieOf(signIn);
    const enabled = (await auth.api.enableTwoFactor({ body: { password }, headers: headersOf(session) })) as { totpURI?: string };
    const secret = secretFromTotpUri(enabled.totpURI!);
    const confirmed = await auth.api.verifyTOTP({ body: { code: totpCode(secret, Date.now() - 30_000) }, headers: headersOf(session), asResponse: true });
    session = cookieOf(confirmed) || session;
    await db.rateLimit.deleteMany({ where: { key: { contains: director.id } } });
    return { organization, director, directorActor, secret, session, verifier: buildAppCodeVerifier(auth, headersOf(session), director.id) };
  }

  it('el código de hace dos minutos no vale; el de ahora firma; el mismo código no firma otra idea', async () => {
    const { organization, director, directorActor, secret, verifier } = await signerWithApp();
    const first = await ideaWaitingSignatures(organization.id);
    const second = await ideaWaitingSignatures(organization.id);
    expect(await signIdeaInPanel(db, SECRET, directorActor, organization.id, { ideaId: first.id, code: totpCode(secret, Date.now() - 120_000), seen: seenOf(first) }, { verifyAppCode: verifier })).toEqual({ status: 'INVALID_CODE' });
    const code = totpCode(secret);
    expect(await signIdeaInPanel(db, SECRET, directorActor, organization.id, { ideaId: first.id, code, seen: seenOf(first) }, { verifyAppCode: verifier })).toMatchObject({ status: 'SIGNED', complete: false });
    expect(await signIdeaInPanel(db, SECRET, directorActor, organization.id, { ideaId: second.id, code, seen: seenOf(second) }, { verifyAppCode: verifier })).toEqual({ status: 'CODE_REUSED' });
    expect(await db.doubleCheckSignature.count({ where: { ideaId: second.id } })).toBe(0);
    // El de los siguientes 30 segundos, distinto, sí firma.
    expect(await signIdeaInPanel(db, SECRET, directorActor, organization.id, { ideaId: second.id, code: totpCode(secret, Date.now() + 30_000), seen: seenOf(second) }, { verifyAppCode: verifier })).toMatchObject({ status: 'SIGNED' });
    expect(await db.doubleCheckSignature.count({ where: { signerUserId: director.id, method: 'PANEL_APP_CODE' } })).toBe(2);
  });

  it('los fallos cuentan para el bloqueo del segundo factor y, pasado el límite, ni un código bueno firma', async () => {
    const { organization, director, directorActor, secret, verifier } = await signerWithApp();
    const idea = await ideaWaitingSignatures(organization.id);
    const results: string[] = [];
    for (let attempt = 0; attempt < 9; attempt += 1) {
      const result = await signIdeaInPanel(db, SECRET, directorActor, organization.id, { ideaId: idea.id, code: '000000', seen: seenOf(idea) }, { verifyAppCode: verifier });
      results.push(result.status === 'NOT_ALLOWED' ? result.reason : result.status);
    }
    expect(results.slice(0, 8)).toEqual(Array(8).fill('INVALID_CODE'));
    // Tras 8 fallos seguidos, 24 horas de bloqueo: se dice así, no «espera unos minutos».
    expect(results[8]).toBe('SECOND_FACTOR_LOCKED');
    expect(await countAttempts(db, `${AUTH_SECOND_FACTOR_FAILURE_RULE.prefix}${director.id}`)).toBe(8);
    expect(await signIdeaInPanel(db, SECRET, directorActor, organization.id, { ideaId: idea.id, code: totpCode(secret), seen: seenOf(idea) }, { verifyAppCode: verifier })).toEqual({ status: 'SECOND_FACTOR_LOCKED' });
    expect(await db.doubleCheckSignature.count({ where: { ideaId: idea.id } })).toBe(0);
  });

  it('el código usado para entrar o reautenticarse no firma, y firmar no gasta el tope de intentos del segundo factor', async () => {
    const { organization, director, directorActor, secret, session, verifier } = await signerWithApp();
    const idea = await ideaWaitingSignatures(organization.id);
    const code = totpCode(secret);
    await auth.api.verifyTOTP({ body: { code }, headers: headersOf(session) });
    expect(await signIdeaInPanel(db, SECRET, directorActor, organization.id, { ideaId: idea.id, code, seen: seenOf(idea) }, { verifyAppCode: verifier })).toEqual({ status: 'CODE_REUSED' });
    const budget = await countAttempts(db, `${AUTH_SECOND_FACTOR_RULE.prefix}${director.id}`);
    expect(await signIdeaInPanel(db, SECRET, directorActor, organization.id, { ideaId: idea.id, code: totpCode(secret, Date.now() + 30_000), seen: seenOf(idea) }, { verifyAppCode: verifier })).toMatchObject({ status: 'SIGNED' });
    expect(await countAttempts(db, `${AUTH_SECOND_FACTOR_RULE.prefix}${director.id}`)).toBe(budget);
  });

  it('el código es de quien firma: ni el de otra cuenta a medio entrar, ni una comprobación que acaba en otra persona', async () => {
    const { organization, director, directorActor, secret, session } = await signerWithApp();
    const idea = await ideaWaitingSignatures(organization.id);
    // Otra cuenta con la aplicación activada que se queda en el paso del segundo factor: tiene su cookie `two_factor` y su código.
    const intruder = await signerWithApp();
    await db.session.deleteMany({ where: { userId: intruder.director.id } });
    const pending = await auth.api.signInEmail({ body: { email: intruder.director.email, password: 'una-contraseña-larga-de-pruebas' }, headers: headersOf(), asResponse: true });
    const pendingCookie = cookieOf(pending);
    expect(pendingCookie).toMatch(/two_factor=/);
    const stripped = withoutPendingSignIn(headersOf(`${pendingCookie}; otra=1`)).get('cookie') ?? '';
    expect(stripped).not.toMatch(/two_factor/);
    expect(stripped).toContain('otra=1');
    // Sin la sesión de quien firma (cerrada a la vez), Better Auth no puede caer en la cookie del intruso: no se comprueba nada.
    const intruderOnly = buildAppCodeVerifier(auth, headersOf(pendingCookie), director.id);
    expect(await signIdeaInPanel(db, SECRET, directorActor, organization.id, { ideaId: idea.id, code: totpCode(intruder.secret), seen: seenOf(idea) }, { verifyAppCode: intruderOnly })).toEqual({ status: 'NOT_ALLOWED', reason: 'TWO_FACTOR_REQUIRED' });
    // Si la comprobación acaba en otra persona que la de la sesión que firma, tampoco vale.
    const otherPerson = buildAppCodeVerifier(auth, headersOf(session), intruder.director.id);
    expect(await signIdeaInPanel(db, SECRET, directorActor, organization.id, { ideaId: idea.id, code: totpCode(secret), seen: seenOf(idea) }, { verifyAppCode: otherPerson })).toEqual({ status: 'NOT_ALLOWED', reason: 'TWO_FACTOR_REQUIRED' });
    expect(await db.doubleCheckSignature.count({ where: { ideaId: idea.id } })).toBe(0);
  });
});
