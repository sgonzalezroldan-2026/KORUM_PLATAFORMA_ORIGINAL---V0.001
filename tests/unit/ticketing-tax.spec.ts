import { describe, expect, it } from 'vitest';
import { buildDonationDocument, donationDocumentKind } from '@/core/tax/donation-document';
import { buildModel182File, deductionPercent, declaredNature, isRecurrentDonor, Model182FormatError, normalizeText, RECORD_LENGTH, type Model182Declarant } from '@/core/tax/model182-format';
import { validateTaxId } from '@/core/tax/tax-id';
import { generateGatePin, hashGatePin, verifyGatePin } from '@/core/ticketing/gate-pin';
import { computeVerifactuHash, formatCents, generatedAtOf, hashInput, issueDateOf, verifactuQrUrl } from '@/services/invoicing/verifactu-record';

const SECRET = 'secreto-de-pruebas-del-pin-de-porteria-0123456789';

describe('QA-REG03 · validación oficial de NIF, NIE y CIF', () => {
  it.each(['12345678Z', '12345678-z', ' 00000000T ', 'X1234567L', 'Y1234567X', 'Z1234567R', 'B12345674', 'G12345674', 'G1234567D', 'P1234567D'])('acepta %s', (id) => {
    expect(validateTaxId(id).valid).toBe(true);
  });
  it.each(['12345678A', 'X1234567A', 'B12345670', 'B1234567D', 'P12345674', '1234567Z', '', 'ABCDEFGHI', 'I12345674'])('rechaza %s', (id) => {
    expect(validateTaxId(id).valid).toBe(false);
  });
  it('normaliza y distingue el tipo', () => {
    expect(validateTaxId('12345678-z')).toEqual({ valid: true, normalized: '12345678Z', kind: 'DNI' });
    expect(validateTaxId('x1234567l')).toEqual({ valid: true, normalized: 'X1234567L', kind: 'NIE' });
    expect(validateTaxId('G-12345674')).toEqual({ valid: true, normalized: 'G12345674', kind: 'CIF' });
  });
});

describe('Huella de Veri*factu con los ejemplos oficiales de la AEAT (especificaciones v0.1.2)', () => {
  const first = { issuerTaxId: '89890001K', invoiceNumber: '12345678/G33', issueDate: '01-01-2024', invoiceType: 'F1', taxTotal: '12.35', amountTotal: '123.45', previousHash: null, generatedAt: '2024-01-01T19:20:30+01:00' };

  it('caso 1: primer registro, con `Huella=` vacía', () => {
    expect(hashInput(first)).toBe('IDEmisorFactura=89890001K&NumSerieFactura=12345678/G33&FechaExpedicionFactura=01-01-2024&TipoFactura=F1&CuotaTotal=12.35&ImporteTotal=123.45&Huella=&FechaHoraHusoGenRegistro=2024-01-01T19:20:30+01:00');
    expect(computeVerifactuHash(first)).toBe('3C464DAF61ACB827C65FDA19F352A4E3BDC2C640E9E9FC4CC058073F38F12F60');
  });

  it('caso 2: encadena con la huella del registro anterior', () => {
    const second = { ...first, invoiceNumber: '12345679/G34', previousHash: computeVerifactuHash(first), generatedAt: '2024-01-01T19:20:35+01:00' };
    expect(computeVerifactuHash(second)).toBe('F7B94CFD8924EDFF273501B01EE5153E4CE8F259766F88CF6ACB8935802A2B97');
  });

  it('las fechas van en hora de Madrid, con su huso', () => {
    expect(issueDateOf(new Date('2026-12-31T23:30:00Z'))).toBe('01-01-2027');
    expect(generatedAtOf(new Date('2026-01-15T10:00:00Z'))).toBe('2026-01-15T11:00:00+01:00');
    expect(generatedAtOf(new Date('2026-07-15T10:00:00Z'))).toBe('2026-07-15T12:00:00+02:00');
  });

  it('importes con punto decimal y URL del QR codificada', () => {
    expect(formatCents(12345)).toBe('123.45');
    expect(formatCents(5)).toBe('0.05');
    expect(verifactuQrUrl({ issuerTaxId: 'B12345674', invoiceNumber: 'FAC-2026-0001', issueDate: '01-02-2026', amountTotal: '45.38' })).toBe('https://www2.agenciatributaria.gob.es/wlpl/TIKE-CONT/ValidarQR?nif=B12345674&numserie=FAC-2026-0001&fecha=01-02-2026&importe=45.38');
  });
});

describe('QA-REG02 · formato de longitud fija del Modelo 182', () => {
  const declarant: Model182Declarant = { taxId: 'G12345674', legalName: 'Fundación Ñandú Cervantes', contactPhone: '934000000', contactName: 'García Pérez, Ana', fiscalYear: 2026, declarationNumber: '1822026000001', kind: 'NORMAL' };
  const donors = [
    { taxId: '12345678Z', kind: 'DNI' as const, fullName: 'Núñez Peña, Íñigo', provinceCode: '08', amountCents: 30_050, previousYearsCents: [10_000, 10_000] as const },
    { taxId: 'B12345674', kind: 'CIF' as const, fullName: 'Comercio del Barrio SL', provinceCode: '28', amountCents: 5_000, previousYearsCents: [0, 0] as const }
  ];
  /** Las posiciones del diseño empiezan en 1. */
  const field = (record: string, from: number, to: number) => record.slice(from - 1, to);

  const file = buildModel182File(declarant, donors);
  const [header, first, second] = file.content.split('\r\n') as [string, string, string];

  it('cada registro mide exactamente 250, también en bytes con Ñ', () => {
    for (const record of [header, first, second]) expect(record).toHaveLength(RECORD_LENGTH);
    expect(file.bytes.length).toBe(3 * (RECORD_LENGTH + 2));
    expect(file.bytes.toString('latin1')).toBe(file.content);
  });

  it('registro de declarante en sus posiciones', () => {
    expect(field(header, 1, 1)).toBe('1');
    expect(field(header, 2, 4)).toBe('182');
    expect(field(header, 5, 8)).toBe('2026');
    expect(field(header, 9, 17)).toBe('G12345674');
    expect(field(header, 18, 57).trimEnd()).toBe('FUNDACION ÑANDU CERVANTES');
    expect(field(header, 58, 58)).toBe('T');
    expect(field(header, 59, 67)).toBe('934000000');
    expect(field(header, 68, 107).trimEnd()).toBe('GARCIA PEREZ ANA');
    expect(field(header, 108, 120)).toBe('1822026000001');
    expect(field(header, 123, 135)).toBe('0000000000000');
    expect(field(header, 136, 144)).toBe('000000002');
    expect(field(header, 145, 159)).toBe('000000000035050');
    expect(field(header, 160, 160)).toBe('1');
  });

  it('registro de declarado en sus posiciones', () => {
    expect(field(first, 1, 8)).toBe('21822026');
    expect(field(first, 9, 17)).toBe('G12345674');
    expect(field(first, 18, 26)).toBe('12345678Z');
    expect(field(first, 27, 35).trim()).toBe('');
    expect(field(first, 36, 75).trimEnd()).toBe('NUÑEZ PEÑA IÑIGO');
    expect(field(first, 76, 77)).toBe('08');
    expect(field(first, 78, 78)).toBe('A');
    expect(field(first, 79, 83)).toBe('04500');
    expect(field(first, 84, 96)).toBe('0000000030050');
    expect(field(first, 105, 105)).toBe('F');
    expect(field(first, 107, 110)).toBe('0000');
    expect(field(first, 132, 132)).toBe('1');
    expect(field(second, 79, 83)).toBe('04000');
    expect(field(second, 105, 105)).toBe('J');
    expect(field(second, 132, 132)).toBe('2');
  });

  it('el total del declarante es la suma exacta de los declarados', () => {
    expect(file.totalCents).toBe(35_050);
    expect(file.donorCount).toBe(2);
  });

  it('recurrencia (Orden HAC/1430/2025): donó los dos ejercicios anteriores y el del ejercicio ≥ el anterior ≥ el anterior a él', () => {
    expect(isRecurrentDonor(100, [100, 100])).toBe(true);
    expect(isRecurrentDonor(300, [100, 200])).toBe(true);
    // El ejercicio que se declara también cuenta: si baja respecto al anterior, no es recurrente.
    expect(isRecurrentDonor(150, [100, 200])).toBe(false);
    expect(isRecurrentDonor(200, [200, 100])).toBe(false);
    expect(isRecurrentDonor(100, [0, 100])).toBe(false);
    expect(isRecurrentDonor(100, [100, 0])).toBe(false);
  });

  it('complementaria y sustitutiva: posiciones 121, 122 y 123-135', () => {
    const header = (kind: 'COMPLEMENTARY' | 'SUBSTITUTE') =>
      buildModel182File({ ...declarant, kind, declarationNumber: '1822026000002', previousDeclarationNumber: '1822026000001' }, donors).content.split('\r\n')[0]!;
    expect(field(header('COMPLEMENTARY'), 121, 122)).toBe('C ');
    expect(field(header('SUBSTITUTE'), 121, 122)).toBe(' S');
    expect(field(header('SUBSTITUTE'), 123, 135)).toBe('1822026000001');
    expect(field(file.content.split('\r\n')[0]!, 121, 122)).toBe('  ');
  });

  it('número de justificante: 13 cifras, empieza por 182, no todo ceros, y distinto del anterior', () => {
    for (const declarationNumber of ['1820000000000', '182202600001', '1832026000001']) expect(() => buildModel182File({ ...declarant, declarationNumber }, donors)).toThrow();
    expect(() => buildModel182File({ ...declarant, kind: 'COMPLEMENTARY' }, donors)).toThrow();
    expect(() => buildModel182File({ ...declarant, kind: 'SUBSTITUTE', previousDeclarationNumber: '1822026000001' }, donors)).toThrow();
    expect(() => buildModel182File({ ...declarant, previousDeclarationNumber: '1822026000009' }, donors)).toThrow();
  });

  it('porcentajes vigentes', () => {
    expect(deductionPercent('F', 25_000, true)).toBe(8_000);
    expect(deductionPercent('F', 25_001, false)).toBe(4_000);
    expect(deductionPercent('F', 25_001, true)).toBe(4_500);
    expect(deductionPercent('J', 100, false)).toBe(4_000);
    expect(deductionPercent('J', 100, true)).toBe(5_000);
    expect(deductionPercent('E', 100, false)).toBe(8_000);
  });

  it('naturaleza del declarado', () => {
    expect(declaredNature('X1234567L', 'NIE')).toBe('F');
    expect(declaredNature('B12345674', 'CIF')).toBe('J');
    expect(declaredNature('E12345674', 'CIF')).toBe('E');
  });

  it('texto en mayúsculas, sin acentos, conservando Ñ y Ç', () => {
    expect(normalizeText('  Peña-Çelà, José  M.ª ')).toBe('PEÑA ÇELA JOSE M');
  });

  it('rechaza datos que romperían el fichero', () => {
    expect(() => buildModel182File({ ...declarant, taxId: 'G12345670' }, [])).toThrow(Model182FormatError);
    expect(() => buildModel182File({ ...declarant, contactPhone: '93' }, [])).toThrow(Model182FormatError);
    expect(() => buildModel182File({ ...declarant, fiscalYear: 2021 }, [])).toThrow(Model182FormatError);
    expect(() => buildModel182File({ ...declarant, declarationNumber: '1' }, [])).toThrow(Model182FormatError);
    expect(() => buildModel182File(declarant, [{ ...donors[0]!, provinceCode: '77' }])).toThrow(Model182FormatError);
    expect(() => buildModel182File(declarant, [{ ...donors[0]!, amountCents: 0 }])).toThrow(Model182FormatError);
  });
});

describe('Certificado o justificante', () => {
  const verified = { legalName: 'Fundación', cif: 'G12345674', ley49: true, ley49VerifiedAt: new Date('2026-01-01') };
  const donation = { id: 7, type: 'DONATION', status: 'COMPLETED', refundedCents: 0, refundCause: null as string | null, amountCents: 2_500, fiscalYear: 2026, createdAt: new Date('2026-03-01'), donorFullName: 'Ana', donorTaxIdHmac: 'hmac' };

  it('certificado solo con Ley 49/2002 verificada y NIF', () => {
    expect(donationDocumentKind(verified, donation)).toBe('TAX_CERTIFICATE');
    expect(donationDocumentKind({ ...verified, ley49VerifiedAt: null }, donation)).toBe('NOMINATIVE_RECEIPT');
    expect(donationDocumentKind({ ...verified, ley49: false }, donation)).toBe('NOMINATIVE_RECEIPT');
    expect(donationDocumentKind(verified, { donorTaxIdHmac: null, donorFullName: 'Ana' })).toBe('NOMINATIVE_RECEIPT');
    expect(donationDocumentKind(verified, { donorTaxIdHmac: 'hmac', donorFullName: null })).toBe('NOMINATIVE_RECEIPT');
  });

  const reached = { title: 'Pizarras', status: 'CLOSED', consolidatedAt: new Date('2026-04-01'), resizePoll: null };

  it('solo para donaciones que se mantienen (N36: también la contracargada con la disputa ganada)', () => {
    expect(buildDonationDocument(verified, donation, reached)).toMatchObject({ kind: 'TAX_CERTIFICATE', state: 'AVAILABLE', amountCents: 2_500, reference: 'DON-2026-000007', destination: 'Pizarras' });
    for (const change of [{ type: 'TICKET' }, { status: 'REFUNDED' }, { refundedCents: 100 }, { status: 'CHARGEBACK' }, { status: 'CHARGEBACK', chargebackCase: { outcome: 'ASSUMED_BY_KORUM' } }]) {
      expect(() => buildDonationDocument(verified, { ...donation, ...change }, reached)).toThrow();
    }
    expect(buildDonationDocument(verified, { ...donation, status: 'CHARGEBACK', chargebackCase: { outcome: 'WON' } }, reached).state).toBe('AVAILABLE');
    // Ganada la disputa de una aportación de Mi Hucha a la que solo se devolvió la gestión: también se mantiene.
    const feeOnly = { refundedCents: 50, partialRefund: { reason: 'PLEDGE_FEE_WITHDRAWAL', amountCents: 50 } };
    expect(buildDonationDocument(verified, { ...donation, ...feeOnly, status: 'CHARGEBACK', chargebackCase: { outcome: 'WON' } }, reached).state).toBe('AVAILABLE');
    // N131 (3): si el cobro ya se había mandado devolver entero y después llega el contracargo, ganarlo no lo vuelve donativo.
    expect(() => buildDonationDocument(verified, { ...donation, ...feeOnly, status: 'CHARGEBACK', refundCause: 'CAMPAIGN_FAILED', chargebackCase: { outcome: 'WON' } }, reached)).toThrow();
  });

  it('el certificado espera a que la campaña se consiga y queda en suspenso si un contracargo la reabre; el justificante, no (decisión 28)', () => {
    expect(buildDonationDocument(verified, donation, { ...reached, status: 'FUNDRAISING', consolidatedAt: null }).state).toBe('PENDING');
    expect(buildDonationDocument(verified, donation, { ...reached, status: 'FUNDRAISING' }).state).toBe('SUSPENDED');
    expect(buildDonationDocument(verified, donation, { ...reached, status: 'GOAL_REACHED' }).state).toBe('AVAILABLE');
    // Una campaña que se devuelve no tendrá certificado, aunque el lote de devoluciones aún no haya llegado a ese cobro.
    for (const status of ['REFUNDING', 'REFUNDED', 'CANCELLED']) {
      expect(buildDonationDocument(verified, donation, { ...reached, status }).state).toBe('RETURNED');
      expect(buildDonationDocument(verified, donation, { ...reached, status, consolidatedAt: null }).state).toBe('RETURNED');
    }
    expect(buildDonationDocument({ ...verified, ley49: false }, donation, { ...reached, status: 'FUNDRAISING', consolidatedAt: null }).state).toBe('AVAILABLE');
  });

  it('el destino es el proyecto votado tras un redimensionamiento (L-114)', () => {
    const poll = { status: 'CLOSED_APPROVED', winningOptionIndex: 1, optionsJson: ['Pizarras para 6 aulas', 'Pizarras para 4 aulas'] };
    expect(buildDonationDocument(verified, donation, { ...reached, resizePoll: poll })).toMatchObject({ votedProject: 'Pizarras para 4 aulas', destination: 'Pizarras · Pizarras para 4 aulas' });
    expect(buildDonationDocument(verified, donation, { ...reached, resizePoll: { ...poll, status: 'CLOSED_REJECTED' } })).toMatchObject({ votedProject: null, destination: 'Pizarras' });
  });
});

describe('PIN de portería', () => {
  it('siempre seis dígitos', () => {
    for (let index = 0; index < 50; index += 1) expect(generateGatePin()).toMatch(/^\d{6}$/);
  });
  it('hash lento, con sal, que no contiene el PIN', async () => {
    const [a, b] = await Promise.all([hashGatePin(SECRET, '123456'), hashGatePin(SECRET, '123456')]);
    expect(a).not.toBe(b);
    expect(a).not.toContain('123456');
    expect(a.startsWith('scrypt$32768$')).toBe(true);
    expect(await verifyGatePin(SECRET, '123456', a)).toBe(true);
    expect(await verifyGatePin(SECRET, '123457', a)).toBe(false);
  });
  it('sin el secreto, el hash no sirve', async () => {
    const stored = await hashGatePin(SECRET, '123456');
    expect(await verifyGatePin('otro-secreto-distinto-de-pruebas-0123456789', '123456', stored)).toBe(false);
  });
  it('un hash mal formado nunca da acceso', async () => {
    expect(await verifyGatePin(SECRET, '123456', 'basura')).toBe(false);
    expect(await verifyGatePin(SECRET, '123456', '')).toBe(false);
  });
});

