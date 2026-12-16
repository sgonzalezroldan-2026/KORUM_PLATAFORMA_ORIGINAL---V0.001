/**
 * Escritor de PDF de texto, sin dependencias (Sprint 2.5, extraído en el 4.1 para compartirlo): PDF 1.4 escrito a mano, texto en Helvetica con
 * la codificación WinAnsi (cubre castellano, catalán, inglés y el símbolo €), A4 y varias páginas. Aquí solo hay maquetación: los textos los
 * pone quien llama, ya traducidos. Los emojis no existen en WinAnsi y salen como «?»: quien llama no debe ponerlos. Desde el Sprint 5.23 también dibuja un
 * código QR en vectores (el QR tributario de Veri*factu): cuadrados negros, nítidos a cualquier tamaño de impresión.
 */

const PAGE_WIDTH = 595;
const PAGE_HEIGHT = 842;
const MARGIN = 50;
const LINE_CHARS = 98;
/** Lado del QR, en puntos: 34 mm, dentro de los 30 a 40 mm que pide la AEAT para el QR tributario. */
export const QR_SIDE_PT = 96;
/**
 * Blanco encima y debajo del QR: el estándar pide 4 módulos de margen. El QR de una factura (unos 125 caracteres) sale de 45 a 49 módulos, cerca de 2 puntos cada
 * uno; 14 puntos dejan, quitando lo que baja la línea de texto de encima, unos 12 de blanco (6 módulos).
 */
const QR_GAP_PT = 14;
const STYLE = {
  title: { font: 'F2', size: 16, leading: 24 },
  heading: { font: 'F2', size: 11, leading: 18 },
  body: { font: 'F1', size: 9, leading: 12 },
  qr: { font: 'F1', size: 9, leading: QR_SIDE_PT + 2 * QR_GAP_PT }
} as const;

/** Matriz de un QR: `size` × `size` módulos, fila a fila desde arriba; un módulo distinto de 0 es negro. */
export interface PdfQr {
  size: number;
  data: ArrayLike<number>;
}

export type PdfLineStyle = keyof typeof STYLE;
export interface PdfLine {
  style: PdfLineStyle;
  text: string;
  /** Con `keepHeadings`: esta línea no se queda al pie de una página si la siguiente pasa a otra (una firma y su huella, un elemento partido en dos líneas). */
  keepWithNext?: boolean;
  /** Solo con el estilo `qr`: el código que se dibuja en el sitio de la línea, pegado al margen izquierdo. */
  qr?: PdfQr;
}

/** Caracteres de Windows-1252 fuera de Latin-1. El resto de lo que no es WinAnsi se sustituye por «?». */
const CP1252: Record<string, number> = { '€': 0x80, '‚': 0x82, '„': 0x84, '…': 0x85, '‘': 0x91, '’': 0x92, '“': 0x93, '”': 0x94, '•': 0x95, '–': 0x96, '—': 0x97, '™': 0x99 };

function toWinAnsi(text: string): number[] {
  const bytes: number[] = [];
  for (const char of text.normalize('NFC')) {
    const code = char.codePointAt(0) ?? 0x3f;
    if (CP1252[char] !== undefined) bytes.push(CP1252[char]);
    // Tabulador y espacios finos o duros que `Intl` pone en fechas e importes.
    else if (code === 0x09 || code === 0x202f || code === 0x2009) bytes.push(0x20);
    else if (code >= 0x20 && code <= 0xff && !(code >= 0x7f && code <= 0x9f)) bytes.push(code);
    else bytes.push(0x3f);
  }
  return bytes;
}

/** Cadena literal de PDF: `(`, `)` y `\` se escapan; los bytes altos van en octal para que el fichero sea ASCII puro. */
export function pdfString(text: string): string {
  return `(${toWinAnsi(text)
    .map((byte) => (byte === 0x28 || byte === 0x29 || byte === 0x5c ? `\\${String.fromCharCode(byte)}` : byte < 0x80 ? String.fromCharCode(byte) : `\\${byte.toString(8).padStart(3, '0')}`))
    .join('')})`;
}

/**
 * Parte un texto en líneas de como máximo `width` caracteres, sin cortar palabras (salvo las que no caben en una línea). Parte por cualquier
 * espacio menos los duros: el que `Intl` pone entre una cifra y su «€» los mantiene en la misma línea.
 */
export function wrapPdfText(text: string, width = LINE_CHARS): string[] {
  const lines: string[] = [];
  let current = '';
  // Cualquier espacio separa palabras (también los separadores de línea de un texto pegado), menos los dos duros de los importes.
  for (const word of text.split(/[^\S\u00a0\u202f]+/).filter(Boolean)) {
    const chunks = word.length > width ? (word.match(new RegExp(`[\\s\\S]{1,${width}}`, 'g')) ?? [word]) : [word];
    for (const chunk of chunks) {
      if (current && current.length + 1 + chunk.length > width) {
        lines.push(current);
        current = chunk;
      } else current = current ? `${current} ${chunk}` : chunk;
    }
  }
  if (current) lines.push(current);
  return lines.length > 0 ? lines : [''];
}

/** Escribe párrafos (con una línea en blanco detrás) y datos («etiqueta: valor») en `lines`, partidos a lo ancho de la página: los justificantes de texto. */
export function pdfLineWriter(lines: PdfLine[]): { paragraph(text: string): void; fact(label: string, value: string): void } {
  return {
    paragraph(text) {
      for (const line of wrapPdfText(text)) lines.push({ style: 'body', text: line });
      lines.push({ style: 'body', text: '' });
    },
    fact(label, value) {
      for (const line of wrapPdfText(`${label}: ${value}`)) lines.push({ style: 'body', text: line });
    }
  };
}

/** Opciones de un documento largo (Sprint 5.8b). Sin ellas el PDF sale exactamente como antes: los justificantes y los informes de una página no cambian. */
export interface PdfDocumentOptions {
  /** Pie de cada página (p. ej. la referencia y «Página 3 de 23»). Reserva su sitio al final de la hoja. */
  footer?: (page: number, total: number) => string;
  /** Título del documento en sus metadatos (lo que enseña el lector de PDF en la pestaña). */
  title?: string;
  /** Un apartado nunca se queda al pie de una página con menos de dos líneas de su contenido, ni una línea marcada `keepWithNext` separada de la siguiente. */
  keepHeadings?: boolean;
}

/** Tope de líneas que se llevan a la página siguiente: un bloque más largo que esto se parte. */
const MAX_CARRIED = 12;
const FOOTER_HEIGHT = 24;
const FOOTER_SIZE = 8;

/** Reparte las líneas en páginas. Se exporta para probar la maquetación. */
export function paginatePdfLines(lines: PdfLine[], options: PdfDocumentOptions = {}): PdfLine[][] {
  const available = PAGE_HEIGHT - 2 * MARGIN - (options.footer ? FOOTER_HEIGHT : 0);
  const pages: PdfLine[][] = [[]];
  let used = 0;
  for (const line of lines) {
    const leading = STYLE[line.style].leading;
    const page = pages[pages.length - 1]!;
    if (used + leading > available && page.length > 0) {
      // Los apartados que quedarían solos al pie (y la línea en blanco que los precede) se llevan a la página nueva.
      const carried: PdfLine[] = [];
      if (options.keepHeadings && line.style !== 'heading') {
        const last = () => page[page.length - 1]!;
        // Lo que debe ir con la línea que salta: las que la preceden marcadas para no separarse y los apartados.
        while (page.length > 1 && carried.length < MAX_CARRIED && (last().style === 'heading' || last().keepWithNext === true)) carried.unshift(page.pop()!);
        // Un apartado con una sola línea de contenido al pie también pasa entero.
        if (page.length > 2 && last().style === 'body' && last().text !== '' && page[page.length - 2]!.style === 'heading') {
          carried.unshift(page.pop()!);
          while (page.length > 1 && last().style === 'heading') carried.unshift(page.pop()!);
        }
        while (carried.length > 0 && page.length > 1 && last().text === '') page.pop();
      }
      pages.push(carried);
      used = carried.reduce((sum, moved) => sum + STYLE[moved.style].leading, 0);
    }
    pages[pages.length - 1]!.push(line);
    used += leading;
  }
  return pages;
}

/** Rectángulos negros de un QR con su esquina superior izquierda en (x, top): una fila de módulos seguidos es un solo rectángulo. */
function qrRectangles(qr: PdfQr, x: number, top: number): string[] {
  const cell = QR_SIDE_PT / qr.size;
  const round = (value: number) => Math.round(value * 1000) / 1000;
  const rectangles: string[] = [];
  for (let row = 0; row < qr.size; row += 1) {
    let column = 0;
    while (column < qr.size) {
      if (!qr.data[row * qr.size + column]) {
        column += 1;
        continue;
      }
      const start = column;
      while (column < qr.size && qr.data[row * qr.size + column]) column += 1;
      rectangles.push(`${round(x + start * cell)} ${round(top - (row + 1) * cell)} ${round((column - start) * cell)} ${round(cell)} re`);
    }
  }
  return rectangles;
}

function contentStream(lines: PdfLine[], footer: string | null = null): string {
  const parts = ['BT'];
  const drawings: string[] = [];
  let y = PAGE_HEIGHT - MARGIN;
  for (const line of lines) {
    const style = STYLE[line.style];
    if (line.qr) drawings.push(...qrRectangles(line.qr, MARGIN, y - QR_GAP_PT));
    y -= style.leading;
    if (!line.qr) parts.push(`/${style.font} ${style.size} Tf`, `1 0 0 1 ${MARGIN} ${y} Tm`, `${pdfString(line.text)} Tj`);
  }
  if (footer !== null) parts.push(`/F1 ${FOOTER_SIZE} Tf`, `1 0 0 1 ${MARGIN} ${MARGIN - FOOTER_HEIGHT / 2} Tm`, `${pdfString(footer)} Tj`);
  parts.push('ET');
  if (drawings.length > 0) parts.push('q', '0 0 0 rg', ...drawings, 'f', 'Q');
  return parts.join('\n');
}

/** Junta los objetos (numerados desde 1, el primero es el catálogo) en un PDF 1.4. Todo su contenido es ASCII: la longitud en caracteres es la de bytes. */
export function assemblePdf(objects: readonly string[], infoObject: number | null = null): Uint8Array {
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`;
  const info = infoObject === null ? '' : ` /Info ${infoObject} 0 R`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R${info} >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(pdf);
}

/** Compone el PDF con esas líneas, repartidas en las páginas que hagan falta. */
export function renderLinesPdf(allLines: PdfLine[], options: PdfDocumentOptions = {}): Uint8Array {
  const pages = paginatePdfLines(allLines, options);
  const objects: string[] = [];
  const add = (body: string) => objects.push(body);
  const pageIds = pages.map((_, index) => 5 + index * 2);
  add('<< /Type /Catalog /Pages 2 0 R >>');
  add(`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`);
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
  for (const [index, page] of pages.entries()) {
    const stream = contentStream(page, options.footer ? options.footer(index + 1, pages.length) : null);
    add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${pageIds[index]! + 1} 0 R >>`);
    add(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  }
  if (options.title) add(`<< /Title ${pdfString(options.title)} >>`);
  return assemblePdf(objects, options.title ? objects.length : null);
}
