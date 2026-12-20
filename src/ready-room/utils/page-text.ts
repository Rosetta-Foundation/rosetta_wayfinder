import { parse, type DefaultTreeAdapterTypes } from 'parse5';
import type { PageHeaderClass } from './page-headers';
import { PAGE_RESPONSE_BYTE_CAP } from './page-limits';
import { sniffPageBinary } from './page-sniff';

type Node = DefaultTreeAdapterTypes.Node;
type TextNode = DefaultTreeAdapterTypes.TextNode;
type ElementNode = DefaultTreeAdapterTypes.Element;
type ParentNode = DefaultTreeAdapterTypes.ParentNode;

const SKIP = new Set([
  'applet',
  'aside',
  'audio',
  'button',
  'canvas',
  'dialog',
  'embed',
  'frame',
  'frameset',
  'head',
  'iframe',
  'input',
  'link',
  'map',
  'math',
  'menu',
  'meta',
  'nav',
  'noembed',
  'noframes',
  'noscript',
  'object',
  'option',
  'picture',
  'script',
  'select',
  'source',
  'style',
  'svg',
  'template',
  'textarea',
  'title',
  'track',
  'video',
]);

const BLOCK = new Set([
  'address',
  'article',
  'blockquote',
  'dd',
  'div',
  'dl',
  'dt',
  'figcaption',
  'figure',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'li',
  'ol',
  'p',
  'pre',
  'section',
  'table',
  'td',
  'th',
  'tr',
  'ul',
]);

/**
 * What to do with a body after decompression.
 *
 * A PDF or image signature wins over the header. Declared HTML is parsed
 * statically. Declared XML is text only. Other readable UTF-8 is text.
 * The native reader is not used unless the signature matches.
 */
export type PageBodyPlan =
  | { action: 'document'; format: 'pdf' | 'image' }
  | { action: 'text'; format: 'html' | 'text'; markup: 'html' | 'text' | 'xml' }
  | {
      action: 'error';
      error: 'type' | 'empty' | 'unreadable' | 'size' | 'charset';
    };

/**
 * Choose a reader for one decoded body.
 *
 * Binary controls and invalid UTF-8 are refused for text. A non-UTF-8
 * charset is refused unless a document signature already matched. Text
 * longer than the textual cap is `size`. A declared PDF or image without
 * a signature is not decoded as a document.
 */
export function planPageBody(
  header: PageHeaderClass,
  bytes: Buffer,
): PageBodyPlan {
  const binary = sniffPageBinary(bytes);
  if (binary !== null) return { action: 'document', format: binary };
  if (header.state === 'rejected') return { action: 'error', error: 'type' };
  const declaredBinary = header.state === 'pdf' || header.state === 'image';
  if (bytes.length > PAGE_RESPONSE_BYTE_CAP) {
    if (declaredBinary === true)
      return { action: 'error', error: 'unreadable' };
    if (header.charset === 'no') return { action: 'error', error: 'charset' };
    if (readablePageUtf8(bytes) === null)
      return { action: 'error', error: 'type' };
    return { action: 'error', error: 'size' };
  }
  if (bytes.length === 0) {
    if (declaredBinary === true) return { action: 'error', error: 'empty' };
    if (header.state === 'html') {
      return { action: 'text', format: 'html', markup: 'html' };
    }
    if (header.state === 'xml') {
      return { action: 'text', format: 'text', markup: 'xml' };
    }
    return { action: 'text', format: 'text', markup: 'text' };
  }
  if (header.charset === 'no') return { action: 'error', error: 'charset' };
  const text = readablePageUtf8(bytes);
  if (text === null) {
    if (declaredBinary === true)
      return { action: 'error', error: 'unreadable' };
    return { action: 'error', error: 'type' };
  }
  if (header.state === 'html') {
    return { action: 'text', format: 'html', markup: 'html' };
  }
  if (header.state === 'xml') {
    return { action: 'text', format: 'text', markup: 'xml' };
  }
  if (header.state === 'text') {
    return { action: 'text', format: 'text', markup: 'text' };
  }
  if (looksLikeHtml(text) === true) {
    return { action: 'text', format: 'html', markup: 'html' };
  }
  if (looksLikeXml(text) === true) {
    return { action: 'text', format: 'text', markup: 'xml' };
  }
  return { action: 'text', format: 'text', markup: 'text' };
}

/**
 * UTF-8 text with no binary controls.
 *
 * Tab, LF, and CR are allowed. Other C0 and C1 controls, and any byte
 * sequence that is not UTF-8, return null. The caller must not treat null
 * as an empty success.
 */
export function readablePageUtf8(bytes: Buffer): string | null {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      if (code === 9 || code === 10 || code === 13) continue;
      if (code < 32 || code === 127) return null;
      if (code >= 128 && code <= 159) return null;
    }
    return text;
  } catch {
    return null;
  }
}

/**
 * Plain text for one response body, capped to `maxBytes` UTF-8 bytes.
 *
 * HTML is parsed locally. The first nonempty `article`, then `main`, then
 * `body`, supplies the text. Scripts, styles, and navigation are omitted.
 * XML yields character data only: the DOCTYPE is dropped, external
 * entities are not fetched, and only predefined entities are decoded.
 * Plain responses are not parsed. No subresources are requested.
 * Callers reject binary controls before using this function.
 */
export function pagePlainText(
  kind: 'html' | 'text' | 'xml',
  bytes: Buffer,
  maxBytes: number,
): { text: string; truncated: boolean } {
  let source = bytes.toString('utf8');
  if (source.length > 0 && source.charCodeAt(0) === 0xfeff) {
    source = source.slice(1);
  }
  const plain =
    kind === 'html'
      ? htmlToPlain(source)
      : kind === 'xml'
        ? xmlToPlain(source)
        : plainToText(source);
  return capPageUtf8(plain, maxBytes);
}

function htmlToPlain(html: string): string {
  const document = parse(html);
  const tags = ['article', 'main', 'body'];
  for (let i = 0; i < tags.length; i += 1) {
    const tag = tags[i];
    if (tag === undefined) continue;
    const regions: Node[] = [];
    findTags(document, tag, regions);
    for (let j = 0; j < regions.length; j += 1) {
      const region = regions[j];
      if (region === undefined) continue;
      const text = normalizePageText(collectText(region));
      if (text.length > 0) return text;
    }
  }
  return normalizePageText(collectText(document));
}

function plainToText(source: string): string {
  return source
    .replace(/\u0000/g, '')
    .replace(/\r\n?/g, '\n')
    .trim();
}

/**
 * Cut `text` to `maxBytes` UTF-8 bytes without splitting a code point.
 * Does not apply a native reader's own truncated flag.
 */
export function capPageUtf8(
  text: string,
  maxBytes: number,
): { text: string; truncated: boolean } {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return { text, truncated: false };
  let end = maxBytes;
  while (end > 0) {
    const byte = bytes[end];
    if (byte === undefined || (byte & 0xc0) !== 0x80) break;
    end -= 1;
  }
  return { text: bytes.subarray(0, end).toString('utf8'), truncated: true };
}

function findTags(node: Node, tag: string, found: Node[]): void {
  if (node.nodeName === tag) {
    found.push(node);
    return;
  }
  if (skipped(node) === true) return;
  const children = childNodes(node);
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    if (child !== undefined) findTags(child, tag, found);
  }
}

function collectText(node: Node): string {
  const parts: string[] = [];
  collect(node, parts, true);
  return parts.join('');
}

function collect(node: Node, parts: string[], root: boolean): void {
  if (isText(node) === true) {
    parts.push(node.value);
    return;
  }
  if (node.nodeName === '#comment' || node.nodeName === '#documentType') return;
  if (root === false && skipped(node) === true) return;
  const tag = node.nodeName;
  const breaking = tag === 'br' || tag === 'hr';
  const block = BLOCK.has(tag);
  if (breaking === true || block === true) parts.push('\n');
  const children = childNodes(node);
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    if (child !== undefined) collect(child, parts, false);
  }
  if (block === true) parts.push('\n');
}

function isText(node: Node): node is TextNode {
  return node.nodeName === '#text';
}

function isParent(node: Node): node is ParentNode {
  return (
    node.nodeName !== '#text' &&
    node.nodeName !== '#comment' &&
    node.nodeName !== '#documentType'
  );
}

function isElement(node: Node): node is ElementNode {
  return (
    isParent(node) === true &&
    node.nodeName !== '#document' &&
    node.nodeName !== '#document-fragment'
  );
}

function childNodes(node: Node): readonly Node[] {
  if (isParent(node) === false) return [];
  return node.childNodes;
}

function skipped(node: Node): boolean {
  if (SKIP.has(node.nodeName) === true) return true;
  if (isElement(node) === false) return false;
  const attrs = node.attrs;
  for (let i = 0; i < attrs.length; i += 1) {
    const attr = attrs[i];
    if (attr !== undefined && attr.name === 'hidden') return true;
  }
  return false;
}

function normalizePageText(raw: string): string {
  return raw
    .replace(/\u0000/g, '')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function looksLikeHtml(text: string): boolean {
  const start = text.trimStart().slice(0, 200).toLowerCase();
  return (
    start.startsWith('<!doctype html') === true ||
    start.startsWith('<html') === true ||
    start.startsWith('<head') === true ||
    start.startsWith('<body') === true
  );
}

function looksLikeXml(text: string): boolean {
  const start = text.trimStart().slice(0, 200).toLowerCase();
  return (
    start.startsWith('<?xml') === true || start.startsWith('<!doctype') === true
  );
}

/**
 * Character data only. The DOCTYPE, including external identifiers, is
 * dropped. Comments and processing instructions are dropped. Custom
 * entities are left as written so they are not fetched or expanded.
 */
function xmlToPlain(source: string): string {
  const parts: string[] = [];
  let index = 0;
  while (index < source.length) {
    if (source.startsWith('<!--', index) === true) {
      const end = source.indexOf('-->', index + 4);
      if (end < 0) break;
      index = end + 3;
      continue;
    }
    if (source.startsWith('<![CDATA[', index) === true) {
      const end = source.indexOf(']]>', index + 9);
      if (end < 0) break;
      parts.push(source.slice(index + 9, end));
      index = end + 3;
      continue;
    }
    if (source.startsWith('<?', index) === true) {
      const end = source.indexOf('?>', index + 2);
      if (end < 0) break;
      index = end + 2;
      continue;
    }
    if (source.slice(index, index + 9).toLowerCase() === '<!doctype') {
      const end = endOfDoctype(source, index);
      if (end < 0) break;
      index = end;
      continue;
    }
    if (source.startsWith('<', index) === true) {
      const end = skipBracket(source, index + 1);
      if (end < 0) break;
      parts.push('\n');
      index = end;
      continue;
    }
    const next = source.indexOf('<', index);
    const end = next < 0 ? source.length : next;
    parts.push(source.slice(index, end));
    index = end;
  }
  return normalizePageText(decodeXmlEntities(parts.join('')));
}

function endOfDoctype(source: string, start: number): number {
  let quote: string | null = null;
  let bracket = 0;
  for (let i = start; i < source.length; i += 1) {
    const ch = source.charAt(i);
    if (quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '[') bracket += 1;
    else if (ch === ']') bracket = Math.max(0, bracket - 1);
    else if (ch === '>' && bracket === 0) return i + 1;
  }
  return -1;
}

function skipBracket(source: string, start: number): number {
  let quote: string | null = null;
  for (let i = start; i < source.length; i += 1) {
    const ch = source.charAt(i);
    if (quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '>') return i + 1;
  }
  return -1;
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]{1,6});/gi, (_match, hex: string) =>
      xmlCode(Number.parseInt(hex, 16)),
    )
    .replace(/&#([0-9]{1,7});/g, (_match, dec: string) =>
      xmlCode(Number.parseInt(dec, 10)),
    )
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function xmlCode(value: number): string {
  if (Number.isInteger(value) === false || value < 0 || value > 0x10ffff) {
    return '';
  }
  if (value === 9 || value === 10 || value === 13)
    return String.fromCharCode(value);
  if (value < 32 || value === 127) return '';
  if (value >= 128 && value <= 159) return '';
  if (value >= 0xd800 && value <= 0xdfff) return '';
  return String.fromCodePoint(value);
}
