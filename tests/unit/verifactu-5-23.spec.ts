import { describe, expect, it } from 'vitest';
import { verifactuAlertOf } from '@/core/admin/console-alert-details';
import { payoutInvoiceLines, vatIncludedLine } from '@/core/finance/invoice-lines';
import { backoffSeconds, failureStreak, isServed, nextSubmissionAt, type SubmissionSnapshot } from '@/core/tax/verifactu/flow-control';
import { computeVerifactuHash, isTestQrUrl, VERIFACTU_QR_BASE_URL, VERIFACTU_QR_TEST_BASE_URL } from '@/core/tax/verifactu/huella';
import { altaProblems, consultaEnvelope, desgloseByRate, formatRate, registroAlta, remisionEnvelope, type SistemaInformatico, type VerifactuAltaInput } from '@/core/tax/verifactu/registro';
import { outcomeOfLine, parseConsultaResponse, parseRemisionResponse, sanitizeAeatText, type RespuestaLinea } from '@/core/tax/verifactu/respuesta';
import { clip, escapeXml, leaf, node, parseXml, textAt, XmlParseError } from '@/core/tax/verifactu/xml';
import { AeatSimulator } from '@/services/invoicing/verifactu/aeat-simulator';
import { isTlsAlert } from '@/services/invoicing/verifactu/verifactu-https';
import { sendCoalesced } from '@/services/invoicing/verifactu/verifactu-kick';
import { DEFAULT_SECRET_MAX_LENGTH, normalizeSecret, SECRET_DEFINITIONS, SECRET_PAYLOAD_MAX_LENGTH, secretFromEnv, SETTING_DEFINITIONS } from '@/services/settings/setting-definitions';
import { SECRET_TEXT_MAX_LENGTH } from '@/core/admin/settings-model';

/**
 * Sprint 5.23 · Veri*factu (QA-FIS15; decisiones 246 a 249): lo puro del registro y del envío. El registro de alta sale con los campos del diseño de la AEAT y
 * con los mismos valores de su huella; lo que la AEAT rechazaría se aparta antes de enviarlo; las respuestas (correctas, en parte, rechazadas enteras,
 * ilegibles) se leen sin datos personales; el control de flujo respeta el tiempo de espera y espacia los reintentos; y el simulador contesta como la AEAT.
 */

const SYSTEM: SistemaInformatico = { producerName: 'KORUM Pruebas, S.L.', producerTaxId: 'B12345674', name: 'KORUM', id: 'KO', version: '1.0', installationNumber: 'KORUM-PRUEBAS-1' };

/** El ejemplo oficial de la AEAT (primer registro de la cadena), con su huella. */
const OFFICIAL = { issuerTaxId: '89890001K', invoiceNumber: '12345678/G33', issueDate: '01-01-2024', invoiceType: 'F1', taxTotal: '12.35', amountTotal: '123.45', previousHash: null, generatedAt: '2024-01-01T19:20:30+01:00' };
const OFFICIAL_HASH = '3C464DAF61ACB827C65FDA19F352A4E3BDC2C640E9E9FC4CC058073F38F12F60';

function f1(overrides: Partial<VerifactuAltaInput> = {}): VerifactuAltaInput {
  return {
    issuerTaxId: OFFICIAL.issuerTaxId,
    issuerName: 'KORUM Pruebas, S.L.',
    invoiceNumber: OFFICIAL.invoiceNumber,
    issueDate: OFFICIAL.issueDate,
    invoiceType: 'F1',
    concept: 'Gestión de un comercio',
    recipient: { name: 'Comercio del Barrio SL', taxId: 'B12345674' },
    rectified: null,
    // Los totales del ejemplo oficial: base 111,10 € y cuota 12,35 €.
    lines: [{ taxRateBps: 2100, baseAmountCents: 11_110, taxAmountCents: 1_235 }],
    taxAmountCents: 1_235,
    totalAmountCents: 12_345,
    taxTotal: OFFICIAL.taxTotal,
    amountTotal: OFFICIAL.amountTotal,
    previous: null,
    generatedAt: OFFICIAL.generatedAt,
    hash: OFFICIAL_HASH,
    ...overrides
  };
}

const RECTIFIED = { issuerTaxId: '89890001K', invoiceNumber: 'FAC-2024-0001', issueDate: '15-12-2023' };
const PREVIOUS = { issuerTaxId: '89890001K', invoiceNumber: 'FAC-2023-0099', issueDate: '31-12-2023', hash: 'A'.repeat(64) };

describe('XML de los mensajes a la AEAT', () => {
  it('escapa el texto, quita los caracteres que XML no admite y recorta por caracteres', () => {
    expect(escapeXml(`Tom & Jerry <S.L.> "o" 'a'\u0001`)).toBe('Tom &amp; Jerry &lt;S.L.&gt; &quot;o&quot; &apos;a&apos;');
    expect(clip('  Ñandú 😀 sociedad  ', 8)).toBe('Ñandú 😀');
    expect(leaf('sum1:NombreRazon', '<b>').xml).toBe('<sum1:NombreRazon>&lt;b&gt;</sum1:NombreRazon>');
    expect(node('sum1:Desglose', null, false, leaf('sum1:A', '1')).xml).toBe('<sum1:Desglose><sum1:A>1</sum1:A></sum1:Desglose>');
    expect(() => leaf('Nombre sin prefijo', 'x')).toThrow(RangeError);
  });

  it('lee las respuestas por su nombre local y rechaza lo que no está bien formado o trae entidades propias', () => {
    const root = parseXml('<?xml version="1.0"?><env:Envelope><env:Body><!-- nota --><a:B>uno &amp; dos &#x41;</a:B><a:C><![CDATA[<x>]]></a:C><a:D/></env:Body></env:Envelope>');
    expect(textAt(root, 'Body', 'B')).toBe('uno & dos A');
    expect(textAt(root, 'Body', 'C')).toBe('<x>');
    expect(textAt(root, 'Body', 'D')).toBe('');
    expect(() => parseXml('<!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><a>&e;</a>')).toThrow(XmlParseError);
    expect(() => parseXml('<a>&desconocida;</a>')).toThrow(XmlParseError);
    expect(() => parseXml('<a><b></a></b>')).toThrow(XmlParseError);
    expect(() => parseXml('<a></a><b></b>')).toThrow(XmlParseError);
    expect(() => parseXml('texto<a></a>')).toThrow(XmlParseError);
    expect(() => parseXml('<a>')).toThrow(XmlParseError);
  });
});

describe('Registro de alta (diseño de registro de la AEAT)', () => {
  it('el ejemplo oficial sale con su huella, sus importes y el primer registro de la cadena', () => {
    expect(computeVerifactuHash(OFFICIAL)).toBe(OFFICIAL_HASH);
    const xml = registroAlta(f1(), SYSTEM).xml;
    expect(xml).toContain('<sum1:IDFactura><sum1:IDEmisorFactura>89890001K</sum1:IDEmisorFactura><sum1:NumSerieFactura>12345678/G33</sum1:NumSerieFactura><sum1:FechaExpedicionFactura>01-01-2024</sum1:FechaExpedicionFactura></sum1:IDFactura>');
    expect(xml).toContain('<sum1:CuotaTotal>12.35</sum1:CuotaTotal><sum1:ImporteTotal>123.45</sum1:ImporteTotal><sum1:Encadenamiento><sum1:PrimerRegistro>S</sum1:PrimerRegistro></sum1:Encadenamiento>');
    expect(xml).toContain(`<sum1:FechaHoraHusoGenRegistro>2024-01-01T19:20:30+01:00</sum1:FechaHoraHusoGenRegistro><sum1:TipoHuella>01</sum1:TipoHuella><sum1:Huella>${OFFICIAL_HASH}</sum1:Huella></sum1:RegistroAlta>`);
    expect(xml).toContain('<sum1:TipoUsoPosibleSoloVerifactu>S</sum1:TipoUsoPosibleSoloVerifactu>');
    // Orden del esquema: versión, identificación, emisor, tipo, descripción, destinatarios, desglose.
    const order = ['IDVersion', 'IDFactura', 'NombreRazonEmisor', 'TipoFactura', 'DescripcionOperacion', 'Destinatarios', 'Desglose', 'CuotaTotal', 'Encadenamiento', 'SistemaInformatico', 'FechaHoraHusoGenRegistro', 'TipoHuella'];
    const positions = order.map((name) => xml.indexOf(`<sum1:${name}>`));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(altaProblems(f1())).toEqual([]);
  });

  it('una completa lleva su destinatario; una simplificada, no; una rectificativa, por diferencias (I) y con la factura que corrige', () => {
    expect(registroAlta(f1(), SYSTEM).xml).toContain('<sum1:Destinatarios><sum1:IDDestinatario><sum1:NombreRazon>Comercio del Barrio SL</sum1:NombreRazon><sum1:NIF>B12345674</sum1:NIF></sum1:IDDestinatario></sum1:Destinatarios>');
    const simplified = registroAlta(f1({ invoiceType: 'F2', recipient: null }), SYSTEM).xml;
    expect(simplified).not.toContain('Destinatarios');
    expect(simplified).not.toContain('TipoRectificativa');
    const r1 = registroAlta(f1({ invoiceType: 'R1', rectified: RECTIFIED, previous: PREVIOUS }), SYSTEM).xml;
    expect(r1).toContain('<sum1:TipoFactura>R1</sum1:TipoFactura><sum1:TipoRectificativa>I</sum1:TipoRectificativa><sum1:FacturasRectificadas><sum1:IDFacturaRectificada><sum1:IDEmisorFactura>89890001K</sum1:IDEmisorFactura><sum1:NumSerieFactura>FAC-2024-0001</sum1:NumSerieFactura><sum1:FechaExpedicionFactura>15-12-2023</sum1:FechaExpedicionFactura></sum1:IDFacturaRectificada></sum1:FacturasRectificadas>');
    expect(r1).toContain(`<sum1:RegistroAnterior><sum1:IDEmisorFactura>89890001K</sum1:IDEmisorFactura><sum1:NumSerieFactura>FAC-2023-0099</sum1:NumSerieFactura><sum1:FechaExpedicionFactura>31-12-2023</sum1:FechaExpedicionFactura><sum1:Huella>${'A'.repeat(64)}</sum1:Huella></sum1:RegistroAnterior>`);
    const r5 = registroAlta(f1({ invoiceType: 'R5', recipient: null, rectified: RECTIFIED }), SYSTEM).xml;
    expect(r5).toContain('<sum1:TipoRectificativa>I</sum1:TipoRectificativa>');
    expect(r5).not.toContain('Destinatarios');
  });

  it('N116: la bonificación del Auto-Impulso resta en el mismo desglose al 21 %, base con base y cuota con cuota', () => {
    const lines = payoutInvoiceLines({ bracketFeeCents: 35_000, selfBoostCents: 30_000, maintFeeCents: 0, gatewayInGoalCents: 0 });
    expect(lines).toHaveLength(2);
    expect(desgloseByRate(lines)).toEqual([{ taxRateBps: 2100, baseAmountCents: 4_132, taxAmountCents: 868 }]);
    // Con el mantenimiento, sigue siendo un único bloque al 21 % con la suma de todo.
    const withMaintenance = [...lines, vatIncludedLine('MAINTENANCE_FEE', 1_210)];
    expect(desgloseByRate(withMaintenance)).toEqual([{ taxRateBps: 2100, baseAmountCents: 5_132, taxAmountCents: 1_078 }]);
  });

  it('el tipo impositivo va como lo pide la AEAT', () => {
    expect([formatRate(2100), formatRate(1000), formatRate(1050), formatRate(550), formatRate(2105)]).toEqual(['21', '10', '10.5', '5.5', '21.05']);
  });

  it('lo que la AEAT rechazaría se detecta antes de enviarlo', () => {
    expect(altaProblems(f1({ issuerTaxId: '89890001X' }))).toContain('ISSUER_TAX_ID');
    expect(altaProblems(f1({ issuerTaxId: '89890001k' }))).toContain('ISSUER_TAX_ID');
    expect(altaProblems(f1({ issuerName: '   ' }))).toContain('ISSUER_NAME');
    expect(altaProblems(f1({ invoiceNumber: 'X'.repeat(61) }))).toContain('INVOICE_NUMBER');
    expect(altaProblems(f1({ hash: 'abc' }))).toContain('HASH_FORMAT');
    expect(altaProblems(f1({ taxTotal: '12.36' }))).toContain('AMOUNTS_NOT_HASHED');
    expect(altaProblems(f1({ recipient: { name: 'Comercio', taxId: 'G-08451290' } }))).toContain('RECIPIENT');
    expect(altaProblems(f1({ recipient: null }))).toContain('RECIPIENT');
    expect(altaProblems(f1({ invoiceType: 'F2' }))).toContain('SIMPLIFIED_WITH_RECIPIENT');
    expect(altaProblems(f1({ invoiceType: 'R1' }))).toContain('RECTIFIED_MISSING');
    expect(altaProblems(f1({ rectified: RECTIFIED }))).toContain('RECTIFIED_MISSING');
    expect(altaProblems(f1({ previous: { ...PREVIOUS, issuerTaxId: '' } }))).toContain('PREVIOUS_ISSUER');
    expect(altaProblems(f1({ invoiceType: 'R1', rectified: { ...RECTIFIED, issuerTaxId: '' } }))).toContain('RECTIFIED_ISSUER');
    expect(altaProblems(f1({ lines: [] }))).toContain('NO_LINES');
    expect(altaProblems(f1({ lines: [{ taxRateBps: 0, baseAmountCents: 11_110, taxAmountCents: 1_235 }] }))).toContain('LINE_WITHOUT_RATE');
    expect(altaProblems(f1({ lines: [{ taxRateBps: 2100, baseAmountCents: 11_111, taxAmountCents: 1_235 }] }))).toContain('BREAKDOWN_TOTALS');
  });

  it('el envío lleva de 1 a 1.000 registros del mismo obligado, y la consulta va por ejercicio, mes y número', () => {
    const record = registroAlta(f1(), SYSTEM);
    const xml = remisionEnvelope({ name: 'KORUM Pruebas, S.L.', taxId: '89890001K' }, [record]);
    expect(xml).toContain('<sum:Cabecera><sum1:ObligadoEmision><sum1:NombreRazon>KORUM Pruebas, S.L.</sum1:NombreRazon><sum1:NIF>89890001K</sum1:NIF></sum1:ObligadoEmision></sum:Cabecera><sum:RegistroFactura><sum1:RegistroAlta>');
    expect(() => parseXml(xml)).not.toThrow();
    expect(() => remisionEnvelope({ name: 'K', taxId: '89890001K' }, [])).toThrow(RangeError);
    expect(() => remisionEnvelope({ name: 'K', taxId: '89890001K' }, Array.from({ length: 1001 }, () => record))).toThrow(RangeError);
    const query = consultaEnvelope({ name: 'KORUM Pruebas, S.L.', taxId: '89890001K' }, { invoiceNumber: '12345678/G33', issueDate: '01-01-2024' });
    expect(query).toContain('<con:PeriodoImputacion><sum1:Ejercicio>2024</sum1:Ejercicio><sum1:Periodo>01</sum1:Periodo></con:PeriodoImputacion><con:NumSerieFactura>12345678/G33</con:NumSerieFactura>');
  });
});

describe('Respuestas de la AEAT', () => {
  const line = (overrides: Partial<RespuestaLinea>): RespuestaLinea => ({ issuerTaxId: '89890001K', invoiceNumber: 'FAC-1', state: 'Correcto', errorCode: null, errorText: null, duplicate: null, ...overrides });

  it('el estado de cada factura sale de su línea; un registro ya presentado (3000) aún no se sabe: lo aclara la consulta, que compara la huella', () => {
    expect(outcomeOfLine(line({}))).toEqual({ status: 'ACCEPTED', errorCode: null, errorText: null });
    expect(outcomeOfLine(line({ state: 'AceptadoConErrores', errorCode: '2001', errorText: 'NIF del destinatario' }))).toMatchObject({ status: 'ACCEPTED_WITH_ERRORS', errorCode: '2001' });
    expect(outcomeOfLine(line({ state: 'Incorrecto', errorCode: '3000', duplicate: { state: 'Correcta', errorCode: null, errorText: null } }))).toBeNull();
    expect(outcomeOfLine(line({ state: 'Incorrecto', errorCode: '3000', duplicate: { state: 'AceptadaConErrores', errorCode: '2004', errorText: 'hora' } }))).toBeNull();
    expect(outcomeOfLine(line({ state: 'Incorrecto', errorCode: '1100', errorText: 'Valor incorrecto' }))).toEqual({ status: 'REJECTED', errorCode: '1100', errorText: 'Valor incorrecto' });
    expect(outcomeOfLine(line({ state: 'Incorrecto', errorCode: '3000', duplicate: null }))).toBeNull();
  });

  it('distingue la respuesta, el rechazo del envío entero (cliente), la caída (servidor) y lo ilegible', () => {
    const fault = (kind: string, text: string) => `<env:Envelope xmlns:env="x"><env:Body><env:Fault><faultcode>env:${kind}</faultcode><faultstring>${text}</faultstring></env:Fault></env:Body></env:Envelope>`;
    expect(parseRemisionResponse(fault('Client', 'Codigo[4104].El NIF del titular no está identificado.'))).toEqual({ kind: 'FAULT', fault: { kind: 'CLIENT', code: '4104', text: 'Codigo[4104].El NIF del titular no está identificado.' } });
    expect(parseRemisionResponse(fault('Server', 'Error interno'))).toMatchObject({ kind: 'FAULT', fault: { kind: 'SERVER', code: null } });
    expect(parseRemisionResponse('<html><body>Servicio no disponible</body></html>').kind).toBe('UNREADABLE');
    expect(parseRemisionResponse('no es XML').kind).toBe('UNREADABLE');
    const unknownState = '<env:Envelope><env:Body><r:RespuestaRegFactuSistemaFacturacion><r:EstadoEnvio>Raro</r:EstadoEnvio></r:RespuestaRegFactuSistemaFacturacion></env:Body></env:Envelope>';
    expect(parseRemisionResponse(unknownState).kind).toBe('UNREADABLE');
  });

  it('de la consulta toma la huella del propio registro, no la del anterior', () => {
    const xml = `<env:Envelope><env:Body><c:RespuestaConsultaFactuSistemaFacturacion><c:ResultadoConsulta>ConDatos</c:ResultadoConsulta><c:RegistroRespuestaConsultaFactuSistemaFacturacion>
      <c:IDFactura><t:IDEmisorFactura>89890001K</t:IDEmisorFactura><t:NumSerieFactura>FAC-1</t:NumSerieFactura><t:FechaExpedicionFactura>01-01-2024</t:FechaExpedicionFactura></c:IDFactura>
      <c:DatosRegistroFacturacion><c:Encadenamiento><c:RegistroAnterior><c:Huella>${'B'.repeat(64)}</c:Huella></c:RegistroAnterior></c:Encadenamiento><c:Huella>${'C'.repeat(64)}</c:Huella></c:DatosRegistroFacturacion>
      <c:EstadoRegistro><c:EstadoRegistro>AceptadoConErrores</c:EstadoRegistro><c:CodigoErrorRegistro>2004</c:CodigoErrorRegistro></c:EstadoRegistro>
    </c:RegistroRespuestaConsultaFactuSistemaFacturacion></c:RespuestaConsultaFactuSistemaFacturacion></env:Body></env:Envelope>`;
    expect(parseConsultaResponse(xml)).toEqual({ kind: 'RESPONSE', records: [{ issuerTaxId: '89890001K', invoiceNumber: 'FAC-1', issueDate: '01-01-2024', state: 'AceptadoConErrores', errorCode: '2004', errorText: null, hash: 'C'.repeat(64) }] });
    const empty = '<env:Envelope><env:Body><c:RespuestaConsultaFactuSistemaFacturacion><c:ResultadoConsulta>SinDatos</c:ResultadoConsulta></c:RespuestaConsultaFactuSistemaFacturacion></env:Body></env:Envelope>';
    expect(parseConsultaResponse(empty)).toEqual({ kind: 'RESPONSE', records: [] });
  });

  it('el texto de un error se guarda sin el NIF ni la razón social que la AEAT a veces repite', () => {
    expect(sanitizeAeatText('Codigo[4104].El NIF del titular en la cabecera no está identificado. NIF:B12345674. NOMBRE_RAZON:KORUM Tecnología S.L.')).toBe('Codigo[4104].El NIF del titular en la cabecera no está identificado. NIF:[NIF].');
    expect(sanitizeAeatText('Destinatario 12345678Z no censado')).toBe('Destinatario [NIF] no censado');
    expect(sanitizeAeatText(null)).toBeNull();
    expect(sanitizeAeatText('   ')).toBeNull();
    expect(sanitizeAeatText('x'.repeat(900))).toHaveLength(500);
  });
});

describe('Control de flujo (TiempoEsperaEnvio, reintentos y avisos)', () => {
  const at = (seconds: number) => new Date(Date.UTC(2027, 0, 1, 10, 0, seconds));
  const served = (seconds: number, wait: number | null = 60): SubmissionSnapshot => ({ sentAt: at(seconds - 1), respondedAt: at(seconds), outcome: 'CORRECT', waitSeconds: wait });
  const failed = (seconds: number, outcome: SubmissionSnapshot['outcome'] = 'UNAVAILABLE'): SubmissionSnapshot => ({ sentAt: at(seconds - 1), respondedAt: at(seconds), outcome, waitSeconds: null });

  it('tras un envío atendido espera lo que dijo la AEAT, salvo con 1.000 registros esperando', () => {
    expect(nextSubmissionAt([], 5, at(0))).toBeNull();
    expect(nextSubmissionAt([served(0, 120)], 5, at(60))).toEqual(at(120));
    expect(nextSubmissionAt([served(0, 120)], 5, at(120))).toBeNull();
    expect(nextSubmissionAt([served(0, 120)], 1000, at(1))).toBeNull();
    expect(nextSubmissionAt([served(0, null)], 5, at(30))).toEqual(at(60));
  });

  it('un envío en curso cuenta como recién hecho; pasados 10 minutos sin respuesta se da por cortado', () => {
    const inFlight: SubmissionSnapshot = { sentAt: at(0), respondedAt: null, outcome: null, waitSeconds: null };
    expect(nextSubmissionAt([inFlight], 5, at(30))).toEqual(at(600));
    expect(nextSubmissionAt([inFlight], 5, at(601 + 60))).toBeNull();
  });

  it('los fallos seguidos espacian el reintento (1, 2, 4… minutos, hasta una hora) y el primero atendido corta la racha', () => {
    expect([1, 2, 3, 7, 20].map(backoffSeconds)).toEqual([60, 120, 240, 3600, 3600]);
    const recent = [failed(300), failed(200, 'UNKNOWN'), failed(100, 'REJECTED_ENVELOPE'), served(50), failed(10)];
    expect(failureStreak(recent)).toBe(3);
    expect(nextSubmissionAt(recent, 5, at(301))).toEqual(at(300 + 240));
    expect([isServed('CORRECT'), isServed('PARTIALLY_CORRECT'), isServed('INCORRECT'), isServed('UNAVAILABLE'), isServed('UNKNOWN'), isServed(null)]).toEqual([true, true, true, false, false, false]);
  });
});

describe('Simulador de la AEAT', () => {
  const issuer = { name: 'KORUM Pruebas, S.L.', taxId: '89890001K' };
  const send = (simulator: AeatSimulator, ...inputs: VerifactuAltaInput[]) => simulator.send('REGISTER', remisionEnvelope(issuer, inputs.map((input) => registroAlta(input, SYSTEM))));
  const parsed = async (result: Promise<Awaited<ReturnType<AeatSimulator['send']>>>) => {
    const value = await result;
    if (!value.delivered) throw new Error('sin respuesta');
    return parseRemisionResponse(value.body);
  };

  it('registra el ejemplo oficial con su CSV y su tiempo de espera; repetido, contesta 3000 con lo que ya tenía', async () => {
    const simulator = new AeatSimulator({ waitSeconds: [5, 30] });
    expect(await parsed(send(simulator, f1()))).toMatchObject({ kind: 'RESPONSE', sendState: 'Correcto', waitSeconds: 5, csv: expect.stringMatching(/^SIM/), lines: [{ state: 'Correcto', invoiceNumber: '12345678/G33' }] });
    const again = await parsed(send(simulator, f1()));
    expect(again).toMatchObject({ kind: 'RESPONSE', sendState: 'Incorrecto', waitSeconds: 30, csv: null, lines: [{ state: 'Incorrecto', errorCode: '3000', duplicate: { state: 'Correcta' } }] });
    // Con un 3000 no se sabe aún si lo que tiene la AEAT es esta factura: lo aclara la consulta, que devuelve su huella.
    if (again.kind === 'RESPONSE') expect(outcomeOfLine(again.lines[0]!)).toBeNull();
    const query = await simulator.send('QUERY', consultaEnvelope(issuer, { invoiceNumber: '12345678/G33', issueDate: '01-01-2024' }));
    expect(query.delivered && parseConsultaResponse(query.body)).toMatchObject({ kind: 'RESPONSE', records: [{ state: 'Correcto', hash: OFFICIAL_HASH }] });
  });

  it('recalcula la huella y los totales, comprueba el destinatario y el primer registro, y rechaza un registro de otro obligado', async () => {
    const simulator = new AeatSimulator({ waitSeconds: 0, unknownRecipients: ['B12345674'] });
    const response = await parsed(send(simulator, f1({ hash: 'D'.repeat(64) }), f1({ invoiceNumber: 'OTRA-1', issuerTaxId: 'B12345674' })));
    expect(response).toMatchObject({ kind: 'RESPONSE', sendState: 'ParcialmenteCorrecto', lines: [{ state: 'AceptadoConErrores', errorCode: '2000' }, { state: 'Incorrecto', errorCode: '1104' }] });
    const first = await parsed(send(simulator, f1({ invoiceNumber: 'PRIMERA-2', hash: computeVerifactuHash({ ...OFFICIAL, invoiceNumber: 'PRIMERA-2' }) })));
    expect(first).toMatchObject({ lines: [{ state: 'AceptadoConErrores', errorCode: '2001' }] });
    simulator.configure({ unknownRecipients: [] });
    const secondFirst = await parsed(send(simulator, f1({ invoiceNumber: 'PRIMERA-3', hash: computeVerifactuHash({ ...OFFICIAL, invoiceNumber: 'PRIMERA-3' }) })));
    expect(secondFirst).toMatchObject({ lines: [{ state: 'AceptadoConErrores', errorCode: '2007' }] });
  });

  it('reproduce las caídas, el rechazo del envío entero, la respuesta perdida y los rechazos de un registro', async () => {
    const simulator = new AeatSimulator({ waitSeconds: 0, unknownIssuers: [] });
    simulator.failNext({ kind: 'SERVER_FAULT' }, { kind: 'NETWORK' }, { kind: 'LOST_AFTER_REGISTER' }, { kind: 'UNREADABLE' }, { kind: 'CLIENT_FAULT', code: '4102', text: 'El XML no cumple con el esquema.' });
    expect(await parsed(send(simulator, f1()))).toMatchObject({ kind: 'FAULT', fault: { kind: 'SERVER' } });
    expect(await send(simulator, f1())).toEqual({ delivered: false, reachedServer: false, reason: 'simulador: sin conexión con la AEAT' });
    expect(await send(simulator, f1())).toMatchObject({ delivered: false, reachedServer: true });
    // La respuesta se perdió, pero el registro quedó en la AEAT.
    expect(simulator.records.has('89890001K|12345678/G33')).toBe(true);
    expect(await parsed(send(simulator, f1({ invoiceNumber: 'X-1' })))).toMatchObject({ kind: 'UNREADABLE' });
    expect(await parsed(send(simulator, f1({ invoiceNumber: 'X-1' })))).toMatchObject({ kind: 'FAULT', fault: { kind: 'CLIENT', code: '4102' } });
    simulator.configure({ unknownIssuers: ['89890001K'] });
    const rejected = await parsed(send(simulator, f1({ invoiceNumber: 'X-2' })));
    expect(rejected).toMatchObject({ kind: 'FAULT', fault: { kind: 'CLIENT', code: '4104' } });
    simulator.configure({ unknownIssuers: [] });
    simulator.rejectRecord('X-3');
    expect(await parsed(send(simulator, f1({ invoiceNumber: 'X-3' })))).toMatchObject({ sendState: 'Incorrecto', lines: [{ state: 'Incorrecto', errorCode: '1100' }] });
  });

  it('comprueba la hora de generación si se le pide un margen (2004)', async () => {
    const simulator = new AeatSimulator({ waitSeconds: 0, generationMarginSeconds: 120, now: () => new Date('2024-01-01T19:30:00+01:00') });
    expect(await parsed(send(simulator, f1()))).toMatchObject({ lines: [{ state: 'AceptadoConErrores', errorCode: '2004' }] });
  });
});

describe('Alertas de Veri*factu en la consola', () => {
  it('lee el aviso del envío sin dejar pasar nada que no sea suyo', () => {
    expect(
      verifactuAlertOf('VERIFACTU_SUBMISSION_FAILING', { reason: 'CONFIGURATION', environment: 'PRODUCTION', failures: 0, pending: 12, missing: ['invoicing.aeatCertificate', 'otra.clave', 'invoicing.aeatCertificate'], errorCode: null, errorText: null, nextAttemptAt: null })
    ).toEqual({ kind: 'FAILING', reason: 'CONFIGURATION', environment: 'PRODUCTION', failures: 0, pending: 12, errorCode: null, errorText: null, missing: ['invoicing.aeatCertificate'], nextAttemptAt: null });
    const odd = verifactuAlertOf('VERIFACTU_SUBMISSION_FAILING', { reason: 'RARO', environment: 'X', errorCode: '<script>', errorText: 'x'.repeat(800), nextAttemptAt: 'mañana' });
    expect(odd).toMatchObject({ reason: 'OUTAGE', environment: 'TEST', errorCode: null, nextAttemptAt: null, missing: [] });
    expect(odd?.kind === 'FAILING' && odd.errorText).toHaveLength(500);
    expect(verifactuAlertOf('VERIFACTU_RECORD_REJECTED', { invoiceNumber: 'FAC-2027-0001', errorCode: 'KORUM', errorText: 'ISSUER_NAME,RECIPIENT' })).toEqual({ kind: 'RECORD', rejected: true, invoiceNumber: 'FAC-2027-0001', errorCode: 'KORUM', errorText: 'ISSUER_NAME,RECIPIENT' });
    // La clave de cifrado anterior es lo único fuera de los Ajustes que puede faltar; un código HTTP llega sin espacios.
    expect(verifactuAlertOf('VERIFACTU_SUBMISSION_FAILING', { reason: 'CONFIGURATION', environment: 'TEST', missing: ['ENCRYPTION_PREVIOUS_KEYS'] })).toMatchObject({ missing: ['ENCRYPTION_PREVIOUS_KEYS'] });
    expect(verifactuAlertOf('VERIFACTU_SUBMISSION_FAILING', { reason: 'ENVELOPE', environment: 'TEST', errorCode: 'HTTP_403', errorText: 'no es un sobre SOAP' })).toMatchObject({ errorCode: 'HTTP_403' });
    expect(verifactuAlertOf('VERIFACTU_RECORD_WITH_ERRORS', { invoiceNumber: 'FAC 1 <b>' })).toMatchObject({ rejected: false, invoiceNumber: null });
    expect(verifactuAlertOf('INVOICE_PENDING', {})).toBeNull();
  });
});

describe('lo corregido en la primera revisión del Sprint 5.23', () => {
  it('el NIF del emisor se guarda normalizado: con minúsculas o guiones, la huella, el QR y el registro llevarían uno que la AEAT no acepta', () => {
    expect(SETTING_DEFINITIONS['invoicing.issuerNif'].schema.parse('a-58818501')).toBe('A58818501');
    expect(SETTING_DEFINITIONS['invoicing.issuerNif'].schema.parse(' b12345674 ')).toBe('B12345674');
    expect(SETTING_DEFINITIONS['invoicing.issuerNif'].schema.safeParse('B12345679').success).toBe(false);
  });

  it('una alerta TLS del servidor tras el saludo no es un resultado desconocido: el envío no llegó', () => {
    expect(isTlsAlert(Object.assign(new Error('x'), { code: 'ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED' }))).toBe(true);
    expect(isTlsAlert(Object.assign(new Error('x'), { code: 'ERR_SSL_SSLV3_ALERT_BAD_CERTIFICATE' }))).toBe(true);
    expect(isTlsAlert(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }))).toBe(false);
    expect(isTlsAlert(null)).toBe(false);
  });

  it('los envíos lanzados a la vez en un proceso se agrupan: el que llega con otro en marcha pide una sola vuelta más', async () => {
    let calls = 0;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const send = async () => {
      calls += 1;
      if (calls === 1) await gate;
    };
    const first = sendCoalesced(send);
    const second = sendCoalesced(send);
    const third = sendCoalesced(send);
    expect(second).toBe(first);
    expect(third).toBe(first);
    release();
    await first;
    expect(calls).toBe(2);
  });
});

describe('lo corregido en la segunda revisión del Sprint 5.23 (los secretos de la AEAT)', () => {
  it('el certificado se guarda sin ningún espacio ni salto de línea; la contraseña, tal cual; los demás, sin los espacios de los extremos', () => {
    expect(normalizeSecret(SECRET_DEFINITIONS['invoicing.aeatCertificate'], ' MIIK\r\nAbCd\n ')).toBe('MIIKAbCd');
    expect(normalizeSecret(SECRET_DEFINITIONS['invoicing.aeatCertificatePassword'], ' clave ')).toBe(' clave ');
    expect(normalizeSecret(SECRET_DEFINITIONS['paycomet.apiKey'], ' clave ')).toBe('clave');
  });

  it('la variable de respaldo sigue la misma regla, y vacía es que no hay', () => {
    expect(secretFromEnv(SECRET_DEFINITIONS['invoicing.aeatCertificatePassword'], { VERIFACTU_CERT_PASSWORD: '   ' })).toBe('   ');
    expect(secretFromEnv(SECRET_DEFINITIONS['invoicing.aeatCertificatePassword'], { VERIFACTU_CERT_PASSWORD: '' })).toBeUndefined();
    expect(secretFromEnv(SECRET_DEFINITIONS['paycomet.apiKey'], { PAYCOMET_API_KEY: '   ' })).toBeUndefined();
    expect(secretFromEnv(SECRET_DEFINITIONS['email.smtp.password'], {})).toBeUndefined();
  });

  it('los topes salen del catálogo: el del campo de la consola y el del cuerpo, con sitio para un certificado partido en líneas', () => {
    expect(DEFAULT_SECRET_MAX_LENGTH).toBe(SECRET_TEXT_MAX_LENGTH);
    expect(SECRET_PAYLOAD_MAX_LENGTH).toBe(2 * SECRET_DEFINITIONS['invoicing.aeatCertificate'].maxLength);
  });
});

describe('lo corregido en el recorrido de la Puerta 4 del Sprint 5.23', () => {
  it('el enlace del QR dice que lleva al entorno de pruebas de la AEAT solo cuando es su dirección de pruebas', () => {
    expect(isTestQrUrl(`${VERIFACTU_QR_TEST_BASE_URL}?nif=A58818501&numserie=FS-2026-0001&fecha=12-12-2026&importe=0.55`)).toBe(true);
    expect(isTestQrUrl(`${VERIFACTU_QR_BASE_URL}?nif=A58818501&numserie=FS-2026-0001&fecha=12-12-2026&importe=0.55`)).toBe(false);
    expect(isTestQrUrl(`${VERIFACTU_QR_TEST_BASE_URL}X?nif=A58818501`)).toBe(false);
  });
});
