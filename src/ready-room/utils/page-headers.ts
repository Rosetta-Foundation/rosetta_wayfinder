import { PAGE_DOCUMENT_BYTE_CAP, PAGE_RESPONSE_BYTE_CAP } from './page-limits';

export type BodyLength = 'missing' | 'ok' | 'too-large' | 'invalid';

export type PageCoding = 'identity' | 'gzip' | 'deflate' | 'br';

/**
 * What the Content-Type header says before the body is sniffed.
 *
 * `rejected` is a malformed type and is not sniffed. `open` is missing a
 * specific text or document type, including `application/octet-stream` and
 * custom types. `charset` `no` means the header names a coding other than
 * UTF-8 or US-ASCII.
 */
export interface PageHeaderClass {
  state:
    'absent' | 'rejected' | 'open' | 'html' | 'xml' | 'text' | 'pdf' | 'image';
  charset: 'ok' | 'no';
}

const IMAGE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/pjpeg',
  'image/webp',
  'image/tiff',
  'image/tif',
]);

const TEXT_TYPES = new Set([
  'application/javascript',
  'application/ecmascript',
  'application/x-javascript',
  'application/typescript',
  'application/x-typescript',
  'application/sql',
  'application/graphql',
  'application/yaml',
  'application/x-yaml',
  'application/toml',
  'application/x-toml',
  'application/x-sh',
  'application/x-httpd-php',
  'application/csv',
  'application/x-ndjson',
  'application/markdown',
  'application/x-markdown',
]);

const UTF8 = new Set(['utf-8', 'utf8', 'us-ascii']);

/**
 * Classify one Content-Type header.
 *
 * A missing header is `absent`. Two values, or a comma in the type, are
 * `rejected`. HTML, XML, JSON, text, PDF, and the raster image types are
 * named. Other single types are `open` so the body can still be sniffed.
 */
export function pageHeaderClass(header: unknown): PageHeaderClass {
  if (header === undefined) return { state: 'absent', charset: 'ok' };
  const value = singleString(header);
  if (value === null) return { state: 'rejected', charset: 'no' };
  const segments = value.split(';');
  const media = segments[0]?.trim().toLowerCase() ?? '';
  if (
    media.length === 0 ||
    media.includes(',') === true ||
    media.includes(' ') === true ||
    media.includes('/') === false
  ) {
    return { state: 'rejected', charset: 'no' };
  }
  const charset = readCharset(segments);
  if (charset === 'bad') return { state: 'rejected', charset: 'no' };
  return {
    state: mediaState(media),
    charset: charset === 'no' ? 'no' : 'ok',
  };
}

/**
 * Named type for tests and callers that only need the media kind.
 * Absent, open, and rejected headers are null.
 */
export function pageMediaKind(
  header: unknown,
): 'html' | 'xml' | 'text' | 'pdf' | 'image' | null {
  const parsed = pageHeaderClass(header);
  if (
    parsed.state === 'html' ||
    parsed.state === 'xml' ||
    parsed.state === 'text' ||
    parsed.state === 'pdf' ||
    parsed.state === 'image'
  ) {
    return parsed.state;
  }
  return null;
}

/**
 * Wire cap for one header. Textual types stay at 2MiB. PDFs, images,
 * octet-stream, and untyped bodies may reach the document cap. The stream
 * is still counted; Content-Length is not the only check.
 */
export function pageBodyCap(state: PageHeaderClass['state']): number {
  if (state === 'html' || state === 'xml' || state === 'text') {
    return PAGE_RESPONSE_BYTE_CAP;
  }
  return PAGE_DOCUMENT_BYTE_CAP;
}

/**
 * One content coding. Absent and `identity` are uncompressed. `gzip`,
 * `x-gzip`, `deflate`, and `br` are decoded with the built-in zlib.
 * Anything else, including a list of codings, is unsupported.
 */
export function pageContentCoding(header: unknown): PageCoding | null {
  if (header === undefined) return 'identity';
  const value = singleString(header);
  if (value === null) return null;
  return codingToken(value);
}

/** True only for an uncompressed body. Other supported codings are not. */
export function isIdentityEncoding(header: unknown): boolean {
  return pageContentCoding(header) === 'identity';
}

/** Declared size only. The stream still enforces the same cap. */
export function declaredBodyLength(header: unknown, cap: number): BodyLength {
  if (header === undefined) return 'missing';
  if (typeof header === 'number') return numberLength(header, cap);
  if (typeof header !== 'string') return 'invalid';
  if (/^(0|[1-9][0-9]*)$/.test(header) === false) return 'invalid';
  return numberLength(Number(header), cap);
}

function mediaState(media: string): PageHeaderClass['state'] {
  if (media === 'text/html' || media === 'application/xhtml+xml') return 'html';
  if (
    media === 'text/xml' ||
    media === 'application/xml' ||
    media.endsWith('+xml') === true
  ) {
    return 'xml';
  }
  if (
    media === 'application/json' ||
    media === 'text/json' ||
    media.endsWith('+json') === true
  ) {
    return 'text';
  }
  if (media.startsWith('text/') === true) return 'text';
  if (media === 'application/pdf' || media === 'application/x-pdf')
    return 'pdf';
  if (IMAGE_TYPES.has(media) === true) return 'image';
  if (TEXT_TYPES.has(media) === true) return 'text';
  return 'open';
}

function readCharset(segments: string[]): 'ok' | 'no' | 'bad' | 'absent' {
  let found: string | null = null;
  for (let i = 1; i < segments.length; i += 1) {
    const part = segments[i]?.trim().toLowerCase() ?? '';
    if (part.length === 0) continue;
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    if (name !== 'charset') continue;
    if (found !== null) return 'bad';
    let token = part.slice(eq + 1).trim();
    if (
      (token.startsWith('"') === true && token.endsWith('"') === true) ||
      (token.startsWith("'") === true && token.endsWith("'") === true)
    ) {
      token = token.slice(1, -1);
    }
    if (token.length === 0) return 'bad';
    found = token;
  }
  if (found === null) return 'absent';
  if (UTF8.has(found) === true) return 'ok';
  return 'no';
}

function codingToken(value: string): PageCoding | null {
  const token = value.trim().toLowerCase();
  if (token === '' || token === 'identity') return 'identity';
  if (token === 'gzip' || token === 'x-gzip') return 'gzip';
  if (token === 'deflate') return 'deflate';
  if (token === 'br') return 'br';
  return null;
}

function singleString(header: unknown): string | null {
  if (typeof header === 'string') return header;
  if (Array.isArray(header) === false || header.length !== 1) return null;
  const first = header[0];
  if (typeof first !== 'string') return null;
  return first;
}

function numberLength(value: number, cap: number): BodyLength {
  if (Number.isSafeInteger(value) === false || value < 0) return 'invalid';
  if (value > cap) return 'too-large';
  return 'ok';
}
