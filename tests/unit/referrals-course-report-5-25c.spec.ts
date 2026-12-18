import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { normalizeReferralCode, referralSignupPath } from '@/core/entity/referral-rules';
import { fitNames, layoutCourseReport, renderCourseReportPdf, textWidth, wrapToWidth, type CourseReportPdfContent, type ReportJpeg } from '@/core/pdf/course-report-pdf';
import { courseReportContent, reportSponsorNames } from '@/services/panel/course-report.service';
import type { CourseReportData } from '@/repositories/course-report.repository';
import { MemoryStorage } from '@/services/storage/memory-storage';

/** Sprint 5.25c · memoria del curso (una hoja) y código de recomendación. */

const PAGE = { width: 595, height: 842, margin: 40 };

describe('código de recomendación', () => {
  it('se acepta con o sin «REC-», en minúsculas y con espacios; otra cosa, no', () => {
    for (const raw of ['REC-ABC234', 'rec-abc234', ' abc234 ', 'REC ABC 234', 'recabc234']) expect(normalizeReferralCode(raw), raw).toBe('REC-ABC234');
    // 0, O, 1 e I no existen en el alfabeto, para que no se confundan al dictarlo.
    for (const raw of ['', 'REC-', 'REC-ABC23', 'REC-ABC2345', 'REC-ABC230', 'REC-ABCO23', 'REC-ABC2I4', 'hola mundo']) expect(normalizeReferralCode(raw), raw).toBeNull();
  });

  it('el enlace al alta lleva el código puesto', () => {
    expect(referralSignupPath('REC-ABC234')).toBe('/registro-comunidad?recomienda=REC-ABC234');
  });
});

/** Los textos colocados en la hoja, con su posición y su cuerpo. */
function placedTexts(ops: string[]) {
  const decode = (literal: string) =>
    literal
      .slice(1, -1)
      .replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)))
      .replace(/\\([()\\])/g, '$1');
  const found: Array<{ text: string; x: number; y: number; size: number }> = [];
  ops.forEach((op, index) => {
    if (!op.endsWith(' Tj')) return;
    const size = Number(ops[index - 2]!.split(' ')[1]);
    const [, , , , x, y] = ops[index - 1]!.split(' ').map(Number);
    found.push({ text: decode(op.slice(0, -3)), x: x!, y: y!, size });
  });
  return found;
}

const jpeg = async (): Promise<ReportJpeg> => ({ bytes: await sharp({ create: { width: 400, height: 300, channels: 3, background: '#047857' } }).jpeg().toBuffer(), width: 400, height: 300 });

const content = (photo: ReportJpeg | null, overrides: Partial<CourseReportPdfContent> = {}): CourseReportPdfContent => ({
  title: 'Memoria del curso 2025-2026',
  entityName: 'AFA CEIP Cervantes',
  figures: [
    { value: '200', label: 'retos conseguidos' },
    { value: '12500', label: 'aportaciones recibidas' },
    { value: '1.250.000,00 €', label: 'recaudado' }
  ],
  achievementsHeading: 'Lo que hemos conseguido',
  achievementsEmpty: 'Ninguno',
  achievements: Array.from({ length: 30 }, (_, index) => ({
    title: `VENTILADORES Y TOLDOS PARA TODAS LAS AULAS DE PRIMARIA Y EL COMEDOR DEL COLEGIO NÚMERO ${index} 🎉`,
    facts: '1.250,00 € recaudados · 48 aportaciones',
    before: photo,
    after: photo
  })),
  achievementsNotListed: 170,
  beforeLabel: 'Antes',
  afterLabel: 'Después',
  ideasHeading: 'Ideas del buzón',
  ideas: Array.from({ length: 30 }, (_, index) => `Idea ${index}: ${'MMMM '.repeat(40)}`),
  sponsorsHeading: 'Comercios amigos',
  sponsors: Array.from({ length: 80 }, (_, index) => `Ferretería y Droguería SOL ${index}`),
  seals: { heading: 'Los sellos de este curso', items: Array.from({ length: 13 }, (_, index) => `Sello del curso número ${index} con un nombre largo (14 oct)`), empty: 'Aún sin sellos' },
  signersHeading: 'Quienes firman',
  signers: Array.from({ length: 12 }, (_, index) => `Persona ${index} · Presidencia`),
  emptyList: 'Ninguno este curso.',
  emptyIdeas: 'Ninguna este curso.',
  more: (count) => `y ${count} más`,
  footer: ['Con la tecnología de KORUM. https://korum.example/cervantes/logros', 'Memoria preparada el 16 de diciembre de 2026.'],
  ...overrides
});

describe('la memoria cabe en una hoja', () => {
  it('con una entidad enorme, todo queda dentro de la página y los logros no pisan lo de abajo', async () => {
    const photo = await jpeg();
    const canvas = layoutCourseReport(content(photo));
    const texts = placedTexts(canvas.ops);
    for (const item of texts) {
      expect(item.y, item.text).toBeGreaterThanOrEqual(20);
      expect(item.y, item.text).toBeLessThanOrEqual(PAGE.height - 10);
      expect(item.x, item.text).toBeGreaterThanOrEqual(PAGE.margin);
      expect(item.x + textWidth(item.text, item.size), item.text).toBeLessThanOrEqual(PAGE.width - PAGE.margin + 1);
    }
    const ideasTop = texts.find((item) => item.text === 'Ideas del buzón')!.y;
    const achievementsTop = texts.find((item) => item.text === 'Lo que hemos conseguido')!.y;
    const images = canvas.ops.filter((op) => op.endsWith(' cm')).map((op) => Number(op.split(' ')[5]));
    expect(images.length).toBeGreaterThan(0);
    for (const bottom of images) expect(bottom).toBeGreaterThan(ideasTop + 12);
    // Lo que no cabe se cuenta: los 30 leídos menos los enseñados, más los 170 que ni se leyeron.
    const shown = images.length / 2;
    expect(texts.map((item) => item.text)).toContain(`y ${30 - shown + 170} más`);
    expect(achievementsTop).toBeGreaterThan(ideasTop);
    // Sin interrogaciones: los emojis que escribe la entidad se quitan.
    expect(texts.filter((item) => item.text.includes('?'))).toEqual([]);
  });

  it('el PDF lleva las fotos como JPEG y sigue siendo ASCII', async () => {
    const photo = await jpeg();
    const bytes = renderCourseReportPdf(content(photo));
    const pdf = Buffer.from(bytes).toString('latin1');
    expect(pdf.startsWith('%PDF-1.4')).toBe(true);
    expect(pdf).toContain('/Count 1');
    expect(pdf).toContain('/Filter [/ASCIIHexDecode /DCTDecode]');
    expect(bytes.every((byte) => byte < 128)).toBe(true);
  });

  it('con pocos logros, los sellos y las ideas van justo debajo y no al pie de la hoja', () => {
    const texts = placedTexts(layoutCourseReport(content(null, { achievements: [{ title: 'Toldos', facts: 'Recaudado', before: null, after: null }], achievementsNotListed: 0 })).ops);
    const facts = texts.find((item) => item.text === 'Recaudado')!.y;
    // Los sellos del curso (Sprint 5.27b) son lo primero que va debajo de los logros; las ideas, tras ellos.
    const seals = texts.find((item) => item.text === 'Los sellos de este curso')!.y;
    const ideas = texts.find((item) => item.text === 'Ideas del buzón')!.y;
    expect(facts - seals).toBeGreaterThan(0);
    expect(facts - seals).toBeLessThan(60);
    expect(seals - ideas).toBeGreaterThan(0);
  });

  it('sin nada conseguido, la hoja lo dice', () => {
    const texts = placedTexts(layoutCourseReport(content(null, { achievements: [], achievementsNotListed: 0, ideas: [], sponsors: [], signers: [] })).ops).map((item) => item.text);
    expect(texts).toContain('Ninguno');
    expect(texts.filter((text) => text === 'Ninguno este curso.')).toHaveLength(2);
    expect(texts).toContain('Ninguna este curso.');
  });

  it('las listas largas se cuentan y las palabras larguísimas se recortan', () => {
    const lines = fitNames(Array.from({ length: 200 }, (_, index) => `Comercio ${index}`), (count) => `y ${count} más`);
    expect(lines.length).toBeLessThanOrEqual(3);
    expect(lines.join(' ')).toMatch(/y \d+ más$/);
    expect(textWidth(wrapToWidth('X'.repeat(300), 9, 200, 2)[0]!, 9)).toBeLessThanOrEqual(200);
  });
});

const data = (): CourseReportData => ({
  entity: { name: 'AMPA Sol', slug: 'ampa-sol', contentLocale: 'es' },
  course: '2025-2026',
  courses: ['2026-2027', '2025-2026'],
  achievements: [{ id: 1, title: 'Toldos', translationsJson: null, raisedCents: 125_000, contributions: 48, settled: true, before: null, after: null }],
  totals: { achievements: 1, contributions: 48, raisedCents: 125_000 },
  ideas: ['Sombra en el patio'],
  sponsors: {
    advertising: ['Ferreteria Sol'],
    thanked: [
      { id: 1, name: 'ferreteria sol', cifHmac: 'a', paidAt: new Date('2026-01-01') },
      { id: 2, name: 'Horno Luna', cifHmac: 'b', paidAt: new Date('2026-01-02') },
      { id: 3, name: 'Bar Oculto', cifHmac: 'c', paidAt: new Date('2026-01-03') }
    ],
    hidden: [{ name: 'Bar Oculto', cifHmac: 'c' }]
  },
  signers: [{ name: 'Lucia Perez', roleLabel: 'Presidencia', role: 'DIRECTOR' }],
  milestones: null
});

const t = (key: string, values?: Record<string, string | number>) => `${key}${values ? JSON.stringify(values) : ''}`;

describe('contenido de la memoria', () => {
  const options = { locale: 'es' as const, achievementsUrl: 'https://korum.example/ampa-sol/logros', generatedOn: 'hoy', storage: new MemoryStorage(), stampLabel: (key: string) => key, shortDate: (date: Date) => date.toISOString().slice(0, 10) };

  it('con la casilla desmarcada no sale ningún nombre de quien firma, solo su cargo', async () => {
    const withNames = await courseReportContent(data(), t, { ...options, includeNames: true });
    expect(withNames.signers).toEqual(['Lucia Perez · Presidencia']);
    const without = await courseReportContent(data(), t, { ...options, includeNames: false });
    expect(without.signers).toEqual(['Presidencia']);
    expect(JSON.stringify(without)).not.toContain('Lucia');
  });

  it('cada comercio una vez y sin los que la entidad quitó del agradecimiento; ningún importe de comercios', () => {
    expect(reportSponsorNames(data())).toEqual(['Ferreteria Sol', 'Horno Luna']);
  });
});
