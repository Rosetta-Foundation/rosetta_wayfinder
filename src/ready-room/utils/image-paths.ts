/**
 * Image paths mentioned in a Ready Room message.
 *
 * The scan is string-only. Mentioning a path does not open, stat, or copy
 * a file. A later preview requires an explicit same-origin POST.
 */

/** Bytes returned for one local preview. Larger files are not read in full. */
export const LOCAL_IMAGE_BYTE_CAP = 16 * 1024 * 1024;

export type ImageMediaType = 'image/png' | 'image/jpeg' | 'image/webp';

const NARROW_NO_BREAK_SPACE = '\u202F';
const NO_BREAK_SPACE = '\u00A0';
const FILE_SCHEME = 'file://';

/**
 * PNG, JPEG, or WebP signature for `mediaType`.
 *
 * A short or mismatched buffer is false. Callers use that to avoid reading
 * or sending the rest of a file.
 */
export function imageSignatureMatches(
  bytes: Uint8Array,
  mediaType: ImageMediaType,
): boolean {
  if (mediaType === 'image/png') return isPng(bytes);
  if (mediaType === 'image/jpeg') return isJpeg(bytes);
  return isWebp(bytes);
}

/**
 * Distinct image paths written in `message`, in first-seen order.
 *
 * Recognizes Mac `/Users/...` and `~/` paths, quoted paths, shell-escaped
 * spaces, Apple screenshot narrow no-break spaces, and local `file:///`
 * URLs. Repeated references collapse after decoding. Hidden segments and
 * `.` / `..` are omitted. Nothing on disk is touched.
 */
export function messageImagePaths(message: string): string[] {
  if (typeof message !== 'string' || message.length === 0) return [];
  const found: string[] = [];
  const seen = new Set<string>();
  let index = 0;
  while (index < message.length) {
    const quoted = readQuoted(message, index);
    if (quoted !== null && quoted.end > index) {
      pushPath(found, seen, quoted.path);
      index = quoted.end;
      continue;
    }
    const fileUrl = readFileUrl(message, index);
    if (fileUrl !== null && fileUrl.end > index) {
      pushPath(found, seen, fileUrl.path);
      index = fileUrl.end;
      continue;
    }
    const plain = readPlainPath(message, index);
    if (plain !== null && plain.end > index) {
      pushPath(found, seen, plain.path);
      index = plain.end;
      continue;
    }
    index += 1;
  }
  return found;
}

function pushPath(found: string[], seen: Set<string>, path: string): void {
  if (seen.has(path) === true) return;
  seen.add(path);
  found.push(path);
}

function readQuoted(
  message: string,
  index: number,
): { path: string; end: number } | null {
  const quote = message.charAt(index);
  if (quote !== '"' && quote !== "'" && quote !== '`') return null;
  const close = message.indexOf(quote, index + 1);
  if (close < 0) return null;
  const inner = trimAsciiEdges(message.slice(index + 1, close));
  if (inner.includes('\n') === true || inner.includes('\r') === true) {
    return null;
  }
  const path = soleReference(inner);
  if (path === null) return null;
  return { path, end: close + 1 };
}

function readFileUrl(
  message: string,
  index: number,
): { path: string; end: number } | null {
  if (hasBoundary(message, index) === false) return null;
  if (
    message.slice(index, index + FILE_SCHEME.length).toLowerCase() !==
    FILE_SCHEME
  ) {
    return null;
  }
  let end = index + FILE_SCHEME.length;
  const limit = Math.min(message.length, index + 4096);
  while (end < limit && isUrlTerminator(message.charAt(end)) === false) {
    end += 1;
  }
  if (end < message.length) {
    const next = message.charAt(end);
    if (next === '?' || next === '#') return null;
  }
  const trimmed = trimUrlPunctuation(message, index, end);
  if (trimmed <= index) return null;
  const path = decodeUsersFileUrl(message.slice(index, trimmed));
  if (path === null) return null;
  return { path, end: trimmed };
}

function readPlainPath(
  message: string,
  index: number,
): { path: string; end: number } | null {
  if (hasBoundary(message, index) === false) return null;
  if (isPlainStart(message, index) === false) return null;
  let end = index;
  const limit = Math.min(message.length, index + 4096);
  while (end < limit) {
    const ch = message.charAt(end);
    const next = end + 1 < message.length ? message.charAt(end + 1) : '';
    const current = message.slice(index, end);
    if (
      pathIsImage(current) === true &&
      (shouldEnd(message, end) === true || ch === '\\')
    ) {
      return accepted(current, end);
    }
    if (ch === '\\' && isEscapable(next) === true) {
      end += 2;
      continue;
    }
    if (isHardStop(ch) === true) return null;
    end += 1;
  }
  const current = message.slice(index, end);
  if (pathIsImage(current) === false) return null;
  return accepted(current, end);
}

function accepted(
  raw: string,
  end: number,
): { path: string; end: number } | null {
  const path = finishPath(unescapePath(raw));
  if (path === null) return null;
  return { path, end };
}

function soleReference(value: string): string | null {
  if (value.startsWith('/Users/') === true || value.startsWith('~/') === true) {
    return finishPath(unescapePath(value));
  }
  if (value.slice(0, FILE_SCHEME.length).toLowerCase() === FILE_SCHEME) {
    return decodeUsersFileUrl(value);
  }
  return null;
}

function decodeUsersFileUrl(raw: string): string | null {
  const pathname = localFilePathname(raw);
  if (pathname === null || pathname.startsWith('/Users/') === false)
    return null;
  return finishPath(pathname);
}

/**
 * Local file URL path without letting the URL parser collapse dot segments.
 * Remote hosts, userinfo, queries, and encoded separators are refused.
 */
export function localFilePathname(raw: string): string | null {
  if (rawEncodedDangerous(raw) === true) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'file:') return null;
  if (isLocalFileHost(parsed.hostname) === false) return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  if (parsed.search !== '' || parsed.hash !== '') return null;
  const pathname = decodePathname(parsed.pathname);
  if (pathname.startsWith('/') === false) return null;
  if (rawEncodedDangerous(pathname) === true) return null;
  return pathname;
}

function isLocalFileHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === '' ||
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '[::1]'
  );
}

function decodePathname(pathname: string): string {
  if (pathname.includes('%') === false) return pathname;
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
}

function rawEncodedDangerous(value: string): boolean {
  const parts = value.split(/[?#]/)[0]?.split('/') ?? [];
  for (const part of parts) {
    if (part === '') continue;
    let decoded = part;
    try {
      decoded = decodeURIComponent(part);
    } catch {
      return true;
    }
    if (decoded === '.' || decoded === '..') return true;
    if (decoded.includes('/') === true || decoded.includes('\\') === true) {
      return true;
    }
    if (decoded.includes('\0') === true) return true;
  }
  return false;
}

function finishPath(path: string): string | null {
  if (path.startsWith('/Users/') === false && path.startsWith('~/') === false) {
    return null;
  }
  if (path.startsWith('~') === true && path.startsWith('~/') === false) {
    return null;
  }
  if (
    path.includes('\0') === true ||
    path.includes('\n') === true ||
    path.includes('\r') === true ||
    path.includes('\\') === true
  ) {
    return null;
  }
  if (ordinarySegments(path) === false || isImageFile(path) === false) {
    return null;
  }
  const base = path.slice(path.lastIndexOf('/') + 1);
  if (isCredentialImageName(base) === true) return null;
  return path;
}

function ordinarySegments(path: string): boolean {
  const parts = path.split('/');
  if (path.startsWith('/Users/') === true && parts[1] !== 'Users') return false;
  if (path.startsWith('~/') === true && parts[0] !== '~') return false;
  for (let index = 1; index < parts.length; index += 1) {
    const segment = parts[index] ?? '';
    if (ordinarySegment(segment) === false) return false;
  }
  return parts.length > 1;
}

function ordinarySegment(segment: string): boolean {
  if (segment === '' || segment === '.' || segment === '..') return false;
  return segment.startsWith('.') === false;
}

/**
 * True for private-key names wearing an image extension.
 * `keyboard.png` stays false. `id_rsa.png` and `secret.pem.png` are true.
 */
export function isCredentialImageName(basename: string): boolean {
  const dot = basename.lastIndexOf('.');
  const stem = (dot > 0 ? basename.slice(0, dot) : basename).toLowerCase();
  if (
    stem === 'id_rsa' ||
    stem === 'id_dsa' ||
    stem === 'id_ecdsa' ||
    stem === 'id_ed25519'
  ) {
    return true;
  }
  const pieces = stem.split('.');
  if (pieces.length < 2) return false;
  for (const piece of pieces) {
    if (
      piece === 'pem' ||
      piece === 'key' ||
      piece === 'p12' ||
      piece === 'pfx' ||
      piece === 'keychain'
    ) {
      return true;
    }
  }
  return false;
}

function pathIsImage(raw: string): boolean {
  return finishPath(unescapePath(raw)) !== null;
}

function isImageFile(path: string): boolean {
  const slash = path.lastIndexOf('/');
  if (slash < 0) return false;
  const base = path.slice(slash + 1);
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return false;
  const ext = base.slice(dot + 1).toLowerCase();
  return ext === 'png' || ext === 'jpg' || ext === 'jpeg' || ext === 'webp';
}

function isPlainStart(message: string, index: number): boolean {
  if (message.startsWith('/Users/', index) === true) return true;
  return message.startsWith('~/', index) === true;
}

function hasBoundary(message: string, index: number): boolean {
  if (index === 0) return true;
  const prev = message.charAt(index - 1);
  if (prev === '/' || prev === '\\' || prev === '~' || prev === '%') {
    return false;
  }
  const code = prev.charCodeAt(0);
  if (code >= 48 && code <= 57) return false;
  if (code >= 65 && code <= 90) return false;
  if (code >= 97 && code <= 122) return false;
  return true;
}

function shouldEnd(message: string, end: number): boolean {
  if (end >= message.length) return true;
  const next = message.charAt(end);
  if (isHardStop(next) === true || isProseTerminator(next) === true) {
    return true;
  }
  if (next !== '.') return false;
  const after = end + 1 < message.length ? message.charAt(end + 1) : '';
  if (after === '') return true;
  return isHardStop(after) === true || isProseTerminator(after) === true;
}

function isUrlTerminator(ch: string): boolean {
  if (ch === '\\') return true;
  return isHardStop(ch) === true || isProseTerminator(ch) === true;
}

function isHardStop(ch: string): boolean {
  if (ch === '') return true;
  const code = ch.charCodeAt(0);
  if (code < 0x20 || code === 0x7f) return true;
  if (code === 0x2028 || code === 0x2029) return true;
  return (
    ch === '"' ||
    ch === '`' ||
    ch === '<' ||
    ch === '>' ||
    ch === '|' ||
    ch === '*'
  );
}

function isProseTerminator(ch: string): boolean {
  if (
    ch === ' ' ||
    ch === '\t' ||
    ch === NO_BREAK_SPACE ||
    ch === NARROW_NO_BREAK_SPACE
  ) {
    return true;
  }
  return (
    ch === ',' ||
    ch === ';' ||
    ch === ':' ||
    ch === '!' ||
    ch === '?' ||
    ch === ')' ||
    ch === ']' ||
    ch === '}' ||
    ch === '>'
  );
}

function trimUrlPunctuation(
  message: string,
  start: number,
  end: number,
): number {
  let cursor = end;
  while (cursor > start) {
    const ch = message.charAt(cursor - 1);
    if (
      ch === '.' ||
      ch === ',' ||
      ch === ';' ||
      ch === ':' ||
      ch === '!' ||
      ch === '?' ||
      ch === ')' ||
      ch === ']' ||
      ch === '}' ||
      ch === '>'
    ) {
      cursor -= 1;
      continue;
    }
    break;
  }
  return cursor;
}

function trimAsciiEdges(value: string): string {
  let start = 0;
  let end = value.length;
  while (
    start < end &&
    (value.charAt(start) === ' ' || value.charAt(start) === '\t')
  ) {
    start += 1;
  }
  while (
    end > start &&
    (value.charAt(end - 1) === ' ' || value.charAt(end - 1) === '\t')
  ) {
    end -= 1;
  }
  return value.slice(start, end);
}

function unescapePath(value: string): string {
  let out = '';
  for (let index = 0; index < value.length; index += 1) {
    const ch = value.charAt(index);
    const next = index + 1 < value.length ? value.charAt(index + 1) : '';
    if (ch === '\\' && isEscapable(next) === true) {
      out += next;
      index += 1;
      continue;
    }
    out += ch;
  }
  return out;
}

function isEscapable(ch: string): boolean {
  if (ch === ' ' || ch === '\\' || ch === '(' || ch === ')' || ch === '&') {
    return true;
  }
  if (ch === "'" || ch === '"') return true;
  return ch === NO_BREAK_SPACE || ch === NARROW_NO_BREAK_SPACE;
}

function isPng(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  );
}

function isJpeg(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  );
}

function isWebp(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  );
}
