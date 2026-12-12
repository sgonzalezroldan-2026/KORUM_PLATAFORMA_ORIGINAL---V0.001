/**
 * XML mínimo para hablar con la AEAT (Sprint 5.23): escribir los mensajes SOAP de Veri*factu y leer sus respuestas, sin dependencias. Solo lo que esos
 * mensajes necesitan: elementos con prefijo, texto escapado y, al leer, el árbol de elementos por su nombre local (sin prefijo), sin atributos. No admite
 * declaraciones de tipo de documento (`<!DOCTYPE`): una respuesta con entidades propias se rechaza, así no hay expansión de entidades externas.
 */

/** Caracteres que XML 1.0 no admite en un texto (los de control salvo tabulador, salto de línea y retorno de carro). */
const FORBIDDEN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g;

export function escapeXml(value: string): string {
  return value.replace(FORBIDDEN, '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
}

/** Recorta a `max` caracteres (no unidades UTF-16) y quita los espacios de los extremos: la AEAT mide los campos en caracteres. */
export function clip(value: string, max: number): string {
  const characters = Array.from(value.replace(FORBIDDEN, '').trim());
  return characters.length <= max ? characters.join('') : characters.slice(0, max).join('').trim();
}

/** Fragmento de XML ya construido: solo lo producen `leaf` y `node`, así un texto nunca se cuela como marcado. */
export interface XmlFragment {
  readonly xml: string;
}

const NAME = /^[A-Za-z][A-Za-z0-9]*:[A-Za-z][A-Za-z0-9]*$/;

function checkedName(name: string): string {
  if (!NAME.test(name)) throw new RangeError(`Nombre de elemento no válido: ${name}`);
  return name;
}

/** `<prefijo:Nombre>texto</prefijo:Nombre>`, con el texto escapado. */
export function leaf(name: string, text: string): XmlFragment {
  const tag = checkedName(name);
  return { xml: `<${tag}>${escapeXml(text)}</${tag}>` };
}

/** Elemento con hijos; los que llegan vacíos (`null`, `undefined` o `false`) se omiten. */
export function node(name: string, ...children: Array<XmlFragment | null | undefined | false>): XmlFragment {
  const tag = checkedName(name);
  return { xml: `<${tag}>${children.map((child) => (child ? child.xml : '')).join('')}</${tag}>` };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// Lectura
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

export interface XmlNode {
  /** Nombre local, sin prefijo. */
  name: string;
  children: XmlNode[];
  /** Texto directo del elemento, sin espacios en los extremos. */
  text: string;
}

export class XmlParseError extends Error {
  constructor(reason: string) {
    super(`Respuesta XML ilegible: ${reason}.`);
    this.name = 'XmlParseError';
  }
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9A-Fa-f]{1,6}|#[0-9]{1,7}|[a-z]+);/g, (whole, entity: string) => {
    if (entity.startsWith('#x')) return String.fromCodePoint(Number.parseInt(entity.slice(2), 16));
    if (entity.startsWith('#')) return String.fromCodePoint(Number.parseInt(entity.slice(1), 10));
    const named = NAMED_ENTITIES[entity];
    if (named === undefined) throw new XmlParseError(`entidad desconocida ${whole}`);
    return named;
  });
}

const localName = (qualified: string): string => qualified.slice(qualified.indexOf(':') + 1);

/** Lee un documento y devuelve su elemento raíz. Lanza `XmlParseError` si no está bien formado. */
export function parseXml(source: string): XmlNode {
  if (/<!DOCTYPE/i.test(source)) throw new XmlParseError('no se admiten declaraciones de tipo de documento');
  const stack: Array<XmlNode & { raw: string; parts: string[] }> = [];
  let root: XmlNode | null = null;
  let position = 0;
  while (position < source.length) {
    const open = source.indexOf('<', position);
    const textEnd = open === -1 ? source.length : open;
    if (textEnd > position) {
      const text = source.slice(position, textEnd);
      if (stack.length > 0) stack[stack.length - 1]!.parts.push(decodeEntities(text));
      else if (text.trim() !== '') throw new XmlParseError('texto fuera del elemento raíz');
    }
    if (open === -1) break;
    if (source.startsWith('<?', open)) {
      const end = source.indexOf('?>', open);
      if (end === -1) throw new XmlParseError('instrucción sin cerrar');
      position = end + 2;
      continue;
    }
    if (source.startsWith('<!--', open)) {
      const end = source.indexOf('-->', open);
      if (end === -1) throw new XmlParseError('comentario sin cerrar');
      position = end + 3;
      continue;
    }
    if (source.startsWith('<![CDATA[', open)) {
      const end = source.indexOf(']]>', open);
      if (end === -1 || stack.length === 0) throw new XmlParseError('sección CDATA mal situada');
      stack[stack.length - 1]!.parts.push(source.slice(open + 9, end));
      position = end + 3;
      continue;
    }
    const close = source.indexOf('>', open);
    if (close === -1) throw new XmlParseError('etiqueta sin cerrar');
    const tag = source.slice(open + 1, close);
    position = close + 1;
    if (tag.startsWith('/')) {
      const current = stack.pop();
      if (!current || current.raw !== tag.slice(1).trim()) throw new XmlParseError(`cierre inesperado </${tag.slice(1).trim()}>`);
      const finished: XmlNode = { name: current.name, children: current.children, text: current.parts.join('').trim() };
      if (stack.length === 0) {
        if (root) throw new XmlParseError('más de un elemento raíz');
        root = finished;
      } else stack[stack.length - 1]!.children.push(finished);
      continue;
    }
    const selfClosing = tag.endsWith('/');
    const raw = (selfClosing ? tag.slice(0, -1) : tag).trim().split(/\s+/)[0] ?? '';
    if (!/^[A-Za-z_][\w.-]*(:[A-Za-z_][\w.-]*)?$/.test(raw)) throw new XmlParseError(`nombre de etiqueta no válido «${raw}»`);
    const element = { name: localName(raw), children: [] as XmlNode[], text: '', raw, parts: [] as string[] };
    if (selfClosing) {
      const finished: XmlNode = { name: element.name, children: [], text: '' };
      if (stack.length === 0) {
        if (root) throw new XmlParseError('más de un elemento raíz');
        root = finished;
      } else stack[stack.length - 1]!.children.push(finished);
    } else stack.push(element);
  }
  if (stack.length > 0 || !root) throw new XmlParseError('documento incompleto');
  return root;
}

/** Primer hijo directo con ese nombre local. */
export const childOf = (parent: XmlNode | undefined, name: string): XmlNode | undefined => parent?.children.find((child) => child.name === name);

/** Todos los hijos directos con ese nombre local. */
export const childrenOf = (parent: XmlNode | undefined, name: string): XmlNode[] => parent?.children.filter((child) => child.name === name) ?? [];

/** Texto del descendiente al que lleva el camino de nombres locales, o `undefined` si falta algún paso. */
export function textAt(parent: XmlNode | undefined, ...path: string[]): string | undefined {
  let current = parent;
  for (const step of path) current = childOf(current, step);
  return current?.text;
}

/** Primer descendiente (en profundidad) con ese nombre local, incluido el propio nodo. */
export function findFirst(parent: XmlNode | undefined, name: string): XmlNode | undefined {
  if (!parent) return undefined;
  if (parent.name === name) return parent;
  for (const child of parent.children) {
    const found = findFirst(child, name);
    if (found) return found;
  }
  return undefined;
}
