import { describe, expect, it } from 'vitest';
import { answerTicketSchema, DEBT_AGREEMENT_REFERENCE, ENTITY_TOPICS, entityMessageSchema, planTicketAnswer, REPLY_MAX, REPLY_MIN } from '@/core/support/support-inbox-rules';
import { clipText, imageRemovalSince } from '@/core/support/support-text';
import { planFollowUp } from '@/core/support/support-thread-rules';

const CODE = 'TCK-7K3M9Q';

describe('Sprint 5.24a · petición de retirar una imagen', () => {
  it('las 72 horas cuentan desde la última vez que se reabre', () => {
    const createdAt = new Date('2026-12-01T10:00:00.000Z');
    const reopenedAt = new Date('2026-12-10T10:00:00.000Z');
    expect(imageRemovalSince({ createdAt, reopenedAt: null })).toBe(createdAt);
    expect(imageRemovalSince({ createdAt, reopenedAt })).toBe(reopenedAt);
  });

  it('recortar no parte un emoji por la mitad', () => {
    expect(clipText('abc🎨', 4)).toBe('abc');
    expect(clipText('abc🎨', 5)).toBe('abc🎨');
    expect(() => encodeURIComponent(clipText('🎨'.repeat(100), 121))).not.toThrow();
  });
});

describe('Sprint 5.24a · reabrir una consulta', () => {
  const now = new Date('2026-12-05T10:00:00.000Z');
  const resolved = { status: 'RESOLVED', resolvedAt: new Date('2026-12-01T10:00:00.000Z'), senderMessages: 0, purged: false, fromOrganization: false } as const;

  it('una consulta resuelta se reabre dentro de sus 14 días', () => {
    expect(planFollowUp({ ...resolved, topic: 'OTHER' }, now)).toEqual({ ok: true, nextStatus: 'OPEN', reopened: true });
  });

  it('una corrección de datos resuelta no se reabre: su solicitud de privacidad ya está cerrada', () => {
    expect(planFollowUp({ ...resolved, topic: 'RECTIFICATION' }, now)).toEqual({ ok: false, reason: 'CLOSED' });
    expect(planFollowUp({ ...resolved, topic: 'RECTIFICATION', status: 'IN_PROGRESS', resolvedAt: null }, now)).toEqual({ ok: true, nextStatus: 'IN_PROGRESS', reopened: false });
  });
});

describe('Sprint 4.4c · reglas de la bandeja de soporte del centro', () => {
  describe('contestar una consulta', () => {
    it('contestar una consulta abierta la pasa a «en curso» y guarda el texto limpio', () => {
      const parsed = answerTicketSchema.parse({ ticketCode: CODE, reply: '  Gracias por avisar.\r\n\r\n\r\n\r\nLo miramos esta semana.  ' });
      expect(parsed.reply).toBe('Gracias por avisar.\n\nLo miramos esta semana.');
      expect(planTicketAnswer({ status: 'OPEN', answers: 0 }, { reply: parsed.reply })).toEqual({ ok: true, nextStatus: 'IN_PROGRESS', reply: parsed.reply });
    });

    it('contestar y resolver a la vez deja la consulta resuelta', () => {
      expect(planTicketAnswer({ status: 'OPEN', answers: 0 }, { reply: 'Hecho, ya está arreglado.', status: 'RESOLVED' })).toMatchObject({ ok: true, nextStatus: 'RESOLVED' });
      expect(planTicketAnswer({ status: 'IN_PROGRESS', answers: 0 }, { reply: 'Hecho, ya está arreglado.', status: 'RESOLVED' })).toMatchObject({ ok: true, nextStatus: 'RESOLVED' });
    });

    it('el estado solo avanza: una consulta resuelta no se toca y «en curso» sobre «en curso» no es un cambio', () => {
      expect(planTicketAnswer({ status: 'RESOLVED', answers: 1 }, { status: 'IN_PROGRESS' })).toEqual({ ok: false, reason: 'ALREADY_RESOLVED' });
      expect(planTicketAnswer({ status: 'RESOLVED', answers: 0 }, { reply: 'Otra respuesta distinta.' })).toEqual({ ok: false, reason: 'ALREADY_RESOLVED' });
      expect(planTicketAnswer({ status: 'IN_PROGRESS', answers: 0 }, { status: 'IN_PROGRESS' })).toEqual({ ok: false, reason: 'NOTHING_TO_CHANGE' });
    });

    it('una consulta se contesta una sola vez, pero se puede resolver después', () => {
      expect(planTicketAnswer({ status: 'IN_PROGRESS', answers: 4 }, { reply: 'La quinta respuesta.' })).toMatchObject({ ok: true, nextStatus: 'IN_PROGRESS' });
      expect(planTicketAnswer({ status: 'IN_PROGRESS', answers: 5 }, { reply: 'Una sexta respuesta.' })).toEqual({ ok: false, reason: 'REPLY_LIMIT' });
      expect(planTicketAnswer({ status: 'IN_PROGRESS', answers: 5 }, { status: 'RESOLVED' })).toEqual({ ok: true, nextStatus: 'RESOLVED', reply: null });
      // A lo que escribe una entidad, una sola respuesta.
      expect(planTicketAnswer({ status: 'IN_PROGRESS', answers: 1 }, { reply: 'Otra más para la entidad.' }, 1)).toEqual({ ok: false, reason: 'REPLY_LIMIT' });
    });

    it('se puede resolver o poner en curso sin contestar', () => {
      expect(planTicketAnswer({ status: 'OPEN', answers: 0 }, { status: 'RESOLVED' })).toEqual({ ok: true, nextStatus: 'RESOLVED', reply: null });
      expect(planTicketAnswer({ status: 'OPEN', answers: 0 }, { status: 'IN_PROGRESS' })).toEqual({ ok: true, nextStatus: 'IN_PROGRESS', reply: null });
    });

    it('rechaza lo que no sea un código real, un estado inventado, campos de más o una petición vacía', () => {
      expect(answerTicketSchema.safeParse({ ticketCode: 'TCK-901', reply: 'Gracias por avisar.' }).success).toBe(false);
      expect(answerTicketSchema.safeParse({ ticketCode: 'TCK-0O1I1L', reply: 'Gracias por avisar.' }).success).toBe(false);
      expect(answerTicketSchema.safeParse({ ticketCode: CODE, status: 'OPEN' }).success).toBe(false);
      expect(answerTicketSchema.safeParse({ ticketCode: CODE, status: 'DELETED' }).success).toBe(false);
      expect(answerTicketSchema.safeParse({ ticketCode: CODE, reply: 'Gracias por avisar.', organizationId: 'otra-entidad' }).success).toBe(false);
      expect(answerTicketSchema.safeParse({ ticketCode: CODE }).success).toBe(false);
      expect(answerTicketSchema.safeParse({ ticketCode: CODE, reply: '   \n  ' }).success).toBe(false);
    });

    it('la respuesta tiene un mínimo y un máximo, y el campo vacío del formulario es «no lo toco»', () => {
      expect(answerTicketSchema.safeParse({ ticketCode: CODE, reply: 'a'.repeat(REPLY_MIN - 1) }).success).toBe(false);
      expect(answerTicketSchema.safeParse({ ticketCode: CODE, reply: 'a'.repeat(REPLY_MIN) }).success).toBe(true);
      expect(answerTicketSchema.safeParse({ ticketCode: CODE, reply: 'a'.repeat(REPLY_MAX) }).success).toBe(true);
      expect(answerTicketSchema.safeParse({ ticketCode: CODE, reply: 'a'.repeat(REPLY_MAX + 1) }).success).toBe(false);
      expect(answerTicketSchema.parse({ ticketCode: CODE, reply: '', status: 'RESOLVED' })).toEqual({ ticketCode: CODE, status: 'RESOLVED' });
    });

    it('no admite caracteres invisibles ni de dirección de texto en la respuesta', () => {
      const parsed = answerTicketSchema.parse({ ticketCode: CODE, reply: 'Hola​, gracias‮ por escribir.' });
      expect(parsed.reply).not.toMatch(/[​‮]/);
    });
  });

  describe('lo que la entidad escribe a KORUM', () => {
    it('admite los cinco temas de la entidad y ninguno más (tampoco la rectificación de datos de una persona)', () => {
      // Desde el Sprint 5.20c2, también el acuerdo para pagar una deuda (decisión 195).
      expect([...ENTITY_TOPICS]).toEqual(['INITIATIVE', 'PAYMENT', 'ACCOUNT', 'DEBT_AGREEMENT', 'OTHER']);
      for (const topic of ENTITY_TOPICS) expect(entityMessageSchema.safeParse({ topic, subject: 'Una duda de la liquidación', message: 'Necesitamos saber cuándo llega el dinero a la cuenta.' }).success).toBe(true);
      expect(entityMessageSchema.safeParse({ topic: 'RECTIFICATION', subject: 'Una duda de la liquidación', message: 'Necesitamos saber cuándo llega el dinero a la cuenta.' }).success).toBe(false);
    });

    it('«pedir un acuerdo» solo prepara el mensaje con una referencia de deuda bien formada (DE-n)', () => {
      for (const reference of ['DE-1', 'DE-42', 'DE-2147483647']) expect(DEBT_AGREEMENT_REFERENCE.test(reference)).toBe(true);
      for (const reference of ['DE-0', 'DE-012', 'de-1', 'DE-1x', 'DE-12345678901', 'CB-1', 'DE-', ' DE-1']) expect(DEBT_AGREEMENT_REFERENCE.test(reference)).toBe(false);
    });

    it('exige asunto y mensaje con su mínimo, y no deja pasar campos que fijan la bandeja ni la entidad', () => {
      const base = { topic: 'PAYMENT', subject: 'Una duda de la liquidación', message: 'Necesitamos saber cuándo llega el dinero a la cuenta.' };
      expect(entityMessageSchema.safeParse({ ...base, subject: 'hola' }).success).toBe(false);
      expect(entityMessageSchema.safeParse({ ...base, message: 'muy corto' }).success).toBe(false);
      expect(entityMessageSchema.safeParse({ ...base, target: 'ORGANIZATION' }).success).toBe(false);
      expect(entityMessageSchema.safeParse({ ...base, organizationId: 'otra' }).success).toBe(false);
      expect(entityMessageSchema.safeParse({ ...base, fromOrganization: false }).success).toBe(false);
    });
  });
});
