import { pdfSafeText } from '../dossier/dossier-sheet';
import { assemblePdf, pdfString } from './text-pdf';

/**
 * La memoria del curso en **una sola hoja** A4 (Sprint 5.25c, R-24): cabecera, tres cifras, los logros con su Antes y Después, las ideas que llegaron a campaña,
 * los comercios amigos y el equipo que firma. Todo se coloca a mano: lo que no cabe se cuenta como «y N más», nunca pasa a una segunda hoja. Aquí solo hay
 * maquetación; los textos llegan ya traducidos y las fotos, ya reducidas a JPEG en color.
 */

export interface ReportJpeg {
  bytes: Uint8Array;
  width: number;
  height: number;
}

export interface CourseReportAchievementPdf {
  title: string;
  facts: string;
  before: ReportJpeg | null;
  after: ReportJpeg | null;
}

export interface CourseReportPdfContent {
  title: string;
  entityName: string;
  /** Tres cifras: lo conseguido, las aportaciones y lo recaudado. */
  figures: Array<{ value: string; label: string }>;
  achievementsHeading: string;
  achievementsEmpty: string;
  achievements: CourseReportAchievementPdf[];
  /** Los logros que no se leyeron ya van contados aquí: se suman a los que no caben. */
  achievementsNotListed: number;
  beforeLabel: string;
  afterLabel: string;
  ideasHeading: string;
  ideas: string[];
  sponsorsHeading: string;
  sponsors: string[];
  signersHeading: string;
  signers: string[];
  /** Los sellos del curso con su fecha (Sprint 5.27b, decisión 269), o `null` si la entidad apagó los hitos: entonces el bloque no sale en la hoja. */
  seals: { heading: string; items: string[]; empty: string } | null;
  emptyList: string;
  /** «Ninguna este curso», en femenino, para las ideas. */
  emptyIdeas: string;
  more: (count: number) => string;
  footer: string[];
}

const PAGE_WIDTH = 595;
const PAGE_HEIGHT = 842;
const MARGIN = 40;
const CONTENT_WIDTH = PAGE_WIDTH - 2 * MARGIN;
const BAND_HEIGHT = 78;
const COLUMN_GAP = 17;
const CARD_WIDTH = (CONTENT_WIDTH - COLUMN_GAP) / 2;
const THUMB_GAP = 7;
const THUMB_WIDTH = (CARD_WIDTH - THUMB_GAP) / 2;
const THUMB_HEIGHT = THUMB_WIDTH * 0.75;
const HEADING_HEIGHT = 20;
const LINE = 12;
const BODY = 9;
const MAX_IDEAS = 5;
const MAX_SPONSOR_LINES = 3;
const MAX_SEAL_LINES = 4;
const MAX_SIGNERS = 6;
const SECTION_GAP = 12;
const FOOTER_Y = 24;

const NAVY = '0.063 0.122 0.22';
const GOLD = '0.961 0.62 0.043';
const EMERALD = '0.016 0.47 0.341';
const INK = '0.2 0.25 0.33';
const WHITE = '1 1 1';

/** Anchura aproximada en Helvetica (en fracciones del cuerpo): suficiente para partir y recortar sin salirse de la columna. */
function charWidth(char: string): number {
  if ('iljI.,;:\'’|! '.includes(char)) return 0.29;
  if ('frt()-/'.includes(char)) return 0.37;
  if ('mwMW@%'.includes(char)) return 0.89;
  if (char !== char.toLowerCase() && char === char.toUpperCase()) return 0.72;
  return 0.57;
}

export const textWidth = (text: string, size: number): number => [...text].reduce((sum, char) => sum + charWidth(char) * size, 0);

/** Recorta un texto a una anchura, con puntos suspensivos. */
export function fitText(text: string, size: number, width: number): string {
  if (textWidth(text, size) <= width) return text;
  const chars = [...text];
  while (chars.length > 1 && textWidth(`${chars.join('')}…`, size) > width) chars.pop();
  return `${chars.join('').trimEnd()}…`;
}

/** Parte en líneas que caben en la anchura, sin cortar palabras salvo las que no caben solas. */
export function wrapToWidth(text: string, size: number, width: number, maxLines: number): string[] {
  const lines: string[] = [];
  let current = '';
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const candidate = current ? `${current} ${word}` : word;
    if (textWidth(candidate, size) <= width) current = candidate;
    else if (!current) current = fitText(word, size, width);
    else {
      lines.push(current);
      current = textWidth(word, size) <= width ? word : fitText(word, size, width);
    }
  }
  if (current) lines.push(current);
  if (lines.length <= maxLines) return lines;
  return [...lines.slice(0, maxLines - 1), fitText(lines.slice(maxLines - 1).join(' '), size, width)];
}

/** Los nombres que caben en esas líneas, con «y N más» al final si sobran. */
export function fitNames(names: readonly string[], more: (count: number) => string, maxLines: number = MAX_SPONSOR_LINES): string[] {
  for (let shown = names.length; shown >= 0; shown -= 1) {
    const rest = names.length - shown;
    const text = [names.slice(0, shown).join(' · '), rest > 0 ? more(rest) : ''].filter(Boolean).join(' · ');
    const lines = wrapToWidth(text, BODY, CONTENT_WIDTH, 99);
    if (lines.length <= maxLines) return lines;
  }
  return [];
}

/** Una lista de una línea por elemento con tope: el resto se cuenta. */
function listLines(items: readonly string[], max: number, more: (count: number) => string, empty: string): string[] {
  if (items.length === 0) return [empty];
  const shown = items.length > max ? max - 1 : items.length;
  const lines = items.slice(0, shown).map((item) => fitText(item, BODY, CONTENT_WIDTH));
  return shown < items.length ? [...lines, more(items.length - shown)] : lines;
}

interface Canvas {
  ops: string[];
  images: ReportJpeg[];
}

const number = (value: number) => Math.round(value * 100) / 100;

function text(canvas: Canvas, value: string, x: number, y: number, options: { size?: number; bold?: boolean; color?: string } = {}) {
  const { size = BODY, bold = false, color = INK } = options;
  canvas.ops.push('BT', `${color} rg`, `/${bold ? 'F2' : 'F1'} ${size} Tf`, `1 0 0 1 ${number(x)} ${number(y)} Tm`, `${pdfString(value)} Tj`, 'ET');
}

function rect(canvas: Canvas, x: number, y: number, width: number, height: number, color: string) {
  canvas.ops.push(`${color} rg`, `${number(x)} ${number(y)} ${number(width)} ${number(height)} re`, 'f');
}

/** La foto llena su hueco de 4:3 (ya llega recortada a esa proporción). */
function image(canvas: Canvas, jpeg: ReportJpeg, x: number, bottom: number) {
  canvas.images.push(jpeg);
  canvas.ops.push('q', `${number(THUMB_WIDTH)} 0 0 ${number(THUMB_HEIGHT)} ${number(x)} ${number(bottom)} cm`, `/Im${canvas.images.length} Do`, 'Q');
}

/** Alto de la tarjeta de un logro: título (hasta 2 líneas), sus datos y, si tiene fotos, las dos con su pie. */
function cardHeight(achievement: CourseReportAchievementPdf): number {
  const titleLines = wrapToWidth(achievement.title, BODY + 0.5, CARD_WIDTH * 0.95, 2).length;
  const photos = achievement.before || achievement.after ? THUMB_HEIGHT + 16 : 0;
  return titleLines * LINE + LINE + photos + 8;
}

function drawCard(canvas: Canvas, achievement: CourseReportAchievementPdf, x: number, top: number, content: CourseReportPdfContent) {
  let y = top - 9;
  for (const line of wrapToWidth(achievement.title, BODY + 0.5, CARD_WIDTH * 0.95, 2)) {
    text(canvas, line, x, y, { size: BODY + 0.5, bold: true, color: NAVY });
    y -= LINE;
  }
  text(canvas, fitText(achievement.facts, BODY - 0.5, CARD_WIDTH), x, y, { size: BODY - 0.5, color: EMERALD });
  if (!achievement.before && !achievement.after) return;
  const bottom = y - 5 - THUMB_HEIGHT;
  const slots = [
    { jpeg: achievement.before, label: content.beforeLabel, left: x },
    { jpeg: achievement.after, label: content.afterLabel, left: x + THUMB_WIDTH + THUMB_GAP }
  ];
  for (const slot of slots) {
    if (!slot.jpeg) continue;
    image(canvas, slot.jpeg, slot.left, bottom);
    text(canvas, slot.label, slot.left, bottom - 9, { size: 7.5 });
  }
}

/** Los logros en dos columnas mientras quepan filas enteras; lo demás se cuenta. Devuelve dónde acaba lo dibujado. */
function drawAchievements(canvas: Canvas, content: CourseReportPdfContent, top: number, bottom: number): number {
  let y = top;
  if (content.achievements.length === 0) {
    text(canvas, content.achievementsEmpty, MARGIN, y - 9);
    return y - LINE;
  }
  // Primero los que tienen Antes y Después, que son lo que se enseña en la asamblea.
  const withPhotos = (achievement: CourseReportAchievementPdf) => (achievement.before || achievement.after ? 0 : 1);
  const ordered = [...content.achievements].sort((a, b) => withPhotos(a) - withPhotos(b));
  let shown = 0;
  while (shown < ordered.length) {
    const pair = ordered.slice(shown, shown + 2);
    const height = Math.max(...pair.map(cardHeight));
    const left = ordered.length - shown - pair.length + content.achievementsNotListed;
    if (y - height - (left > 0 ? LINE : 0) < bottom) break;
    pair.forEach((achievement, column) => drawCard(canvas, achievement, MARGIN + column * (CARD_WIDTH + COLUMN_GAP), y, content));
    y -= height;
    shown += pair.length;
  }
  const rest = ordered.length - shown + content.achievementsNotListed;
  if (rest === 0) return y;
  text(canvas, content.more(rest), MARGIN, y - 9, { bold: true, color: NAVY });
  return y - LINE;
}

/** Lo que escriben las entidades puede traer emojis, que el PDF no tiene: se quitan antes de medir nada. */
function sanitized(content: CourseReportPdfContent): CourseReportPdfContent {
  const list = (items: string[]) => items.map(pdfSafeText).filter(Boolean);
  return {
    ...content,
    title: pdfSafeText(content.title),
    entityName: pdfSafeText(content.entityName),
    achievements: content.achievements.map((achievement) => ({ ...achievement, title: pdfSafeText(achievement.title) })),
    ideas: list(content.ideas),
    sponsors: list(content.sponsors),
    signers: list(content.signers),
    seals: content.seals ? { ...content.seals, items: list(content.seals.items) } : null
  };
}

/** El contenido de la hoja: se exporta para comprobar en las pruebas que todo queda dentro de ella. */
export function layoutCourseReport(source: CourseReportPdfContent): Canvas {
  const content = sanitized(source);
  const canvas: Canvas = { ops: [], images: [] };
  rect(canvas, 0, PAGE_HEIGHT - BAND_HEIGHT, PAGE_WIDTH, BAND_HEIGHT, NAVY);
  rect(canvas, 0, PAGE_HEIGHT - BAND_HEIGHT - 3, PAGE_WIDTH, 3, GOLD);
  text(canvas, fitText(content.title, 19, CONTENT_WIDTH), MARGIN, PAGE_HEIGHT - 36, { size: 19, bold: true, color: WHITE });
  text(canvas, fitText(content.entityName, 12, CONTENT_WIDTH), MARGIN, PAGE_HEIGHT - 58, { size: 12, color: WHITE });

  let y = PAGE_HEIGHT - BAND_HEIGHT - 30;
  const figureWidth = CONTENT_WIDTH / content.figures.length;
  content.figures.forEach((figure, index) => {
    const x = MARGIN + index * figureWidth;
    text(canvas, fitText(figure.value, 17, figureWidth - 8), x, y, { size: 17, bold: true, color: NAVY });
    text(canvas, fitText(figure.label, BODY, figureWidth - 8), x, y - 13);
  });
  y -= 30;

  const sections = [
    // Los sellos del curso, justo debajo de los logros, con su fecha (Sprint 5.27b): como mucho 4 líneas; lo que no cabe se cuenta.
    ...(content.seals ? [{ heading: content.seals.heading, lines: content.seals.items.length > 0 ? fitNames(content.seals.items, content.more, MAX_SEAL_LINES) : [content.seals.empty] }] : []),
    { heading: content.ideasHeading, lines: listLines(content.ideas, MAX_IDEAS, content.more, content.emptyIdeas) },
    { heading: content.sponsorsHeading, lines: content.sponsors.length > 0 ? fitNames(content.sponsors, content.more) : [content.emptyList] },
    { heading: content.signersHeading, lines: listLines(content.signers, MAX_SIGNERS, content.more, content.emptyList) }
  ];
  const heading = (value: string, top: number) => {
    text(canvas, value, MARGIN, top - 11, { size: 11, bold: true, color: NAVY });
    rect(canvas, MARGIN, top - 15, CONTENT_WIDTH, 0.8, GOLD);
  };
  // Lo de abajo tiene un alto conocido: lo que queda es para los logros. Si les sobra sitio, lo de abajo sube con ellos.
  const lowerHeight = sections.reduce((sum, section) => sum + HEADING_HEIGHT + section.lines.length * LINE + SECTION_GAP, 0);
  const footerTop = FOOTER_Y + content.footer.length * 10 + 8;

  heading(content.achievementsHeading, y);
  y -= HEADING_HEIGHT;
  const achievementsEnd = drawAchievements(canvas, content, y, footerTop + lowerHeight);

  let top = Math.max(footerTop + lowerHeight, achievementsEnd - SECTION_GAP);
  for (const section of sections) {
    heading(section.heading, top);
    top -= HEADING_HEIGHT;
    for (const line of section.lines) {
      text(canvas, line, MARGIN, top - 9);
      top -= LINE;
    }
    top -= SECTION_GAP;
  }

  content.footer.forEach((line, index) => text(canvas, fitText(line, 8, CONTENT_WIDTH), MARGIN, FOOTER_Y + (content.footer.length - 1 - index) * 10, { size: 8 }));
  return canvas;
}

function hex(bytes: Uint8Array): string {
  return `${Buffer.from(bytes).toString('hex')}>`;
}

export function renderCourseReportPdf(content: CourseReportPdfContent): Uint8Array {
  const canvas = layoutCourseReport(content);
  const stream = canvas.ops.join('\n');
  const firstImage = 7;
  const xobjects = canvas.images.map((_, index) => `/Im${index + 1} ${firstImage + index} 0 R`).join(' ');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [5 0 R] /Count 1 >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >>${xobjects ? ` /XObject << ${xobjects} >>` : ''} >> /Contents 6 0 R >>`,
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    // El JPEG va en hexadecimal para que el fichero siga siendo ASCII, como el resto de los PDF de la aplicación.
    ...canvas.images.map((jpeg) => {
      const data = hex(jpeg.bytes);
      return `<< /Type /XObject /Subtype /Image /Width ${jpeg.width} /Height ${jpeg.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter [/ASCIIHexDecode /DCTDecode] /Length ${data.length} >>\nstream\n${data}\nendstream`;
    }),
    `<< /Title ${pdfString(content.title)} >>`
  ];
  return assemblePdf(objects, objects.length);
}
