import { spawn, type ChildProcess } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { inject, injectable } from 'inversify';
import { ROOM_TOKENS } from '../tokens';
import {
  PAGE_DOCUMENT_BUDGET_MS,
  PAGE_DOCUMENT_BYTE_CAP,
  PAGE_DOCUMENT_MAX_OCR_PAGES,
  PAGE_DOCUMENT_MAX_PAGE,
  PAGE_RESPONSE_BYTE_CAP,
} from '../utils/page-limits';
import { capPageUtf8 } from '../utils/page-text';

const CHILD_ENV = { LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' };
const OCR_MARK = 'OCR:\n';

export type DocumentFailureCode =
  'locked' | 'unreadable' | 'empty' | 'too-large' | 'timeout';

/**
 * Failure from the native document reader.
 *
 * `message` is the code only. Document bytes, stdout, and the reader path
 * are not copied into it.
 */
export class DocumentReadError extends Error {
  readonly code: DocumentFailureCode;

  constructor(code: DocumentFailureCode) {
    super(code);
    this.name = 'DocumentReadError';
    this.code = code;
  }
}

/** Text extracted from one PDF or image, already capped and OCR-labeled. */
export interface DocumentExcerpt {
  text: string;
  truncated: boolean;
  pageCount: number;
  ocrPages: number[];
}

/**
 * Reads one in-memory PDF or image through the injected native helper.
 *
 * The only process argument is `pdf` or `image`. Bytes go to stdin. The
 * executable path is the composition-root binding, never a URL or a path
 * taken from the document. The child gets a fixed locale and no parent
 * environment. Stdout is capped, the process is killed at 30 seconds, and
 * abort kills it immediately. Nothing is logged.
 */
export interface IDocumentRepository {
  read(
    kind: 'pdf' | 'image',
    bytes: Buffer,
    maxBytes: number,
    signal: AbortSignal,
  ): Promise<DocumentExcerpt>;
}

/**
 * One-shot native read of a public PDF or image.
 *
 * `read` does not use a shell. A non-zero exit with a success payload is
 * `unreadable`. `{error}` from the helper is returned as that code and the
 * accompanying text is discarded. OCR text is prefixed with `OCR:` and then
 * cut to `maxBytes` on a UTF-8 boundary. The helper's `truncated` flag stays
 * set when our cut does not need to shorten the text again.
 */
@injectable()
export class DocumentRepository implements IDocumentRepository {
  constructor(
    @inject(ROOM_TOKENS.DocumentReader) private readonly _reader: string,
  ) {}

  /** Spawn the injected reader. Does not follow a path inside `bytes`. */
  async read(
    kind: 'pdf' | 'image',
    bytes: Buffer,
    maxBytes: number,
    signal: AbortSignal,
  ): Promise<DocumentExcerpt> {
    if (signal.aborted === true) throw abortError();
    assertCall(this._reader, kind, bytes, maxBytes);
    const local = new AbortController();
    const onCaller = (): void => {
      local.abort();
    };
    signal.addEventListener('abort', onCaller, { once: true });
    const timer = setTimeout(() => {
      local.abort();
    }, PAGE_DOCUMENT_BUDGET_MS);
    try {
      return await runChild(this._reader, kind, bytes, maxBytes, signal, local);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onCaller);
    }
  }
}

function assertCall(
  reader: string,
  kind: string,
  bytes: Buffer,
  maxBytes: number,
): void {
  if (readerPathOk(reader) === false) throw new DocumentReadError('unreadable');
  if (kind !== 'pdf' && kind !== 'image') {
    throw new DocumentReadError('unreadable');
  }
  if (Buffer.isBuffer(bytes) === false)
    throw new DocumentReadError('unreadable');
  if (bytes.length === 0) throw new DocumentReadError('empty');
  if (bytes.length > PAGE_DOCUMENT_BYTE_CAP) {
    throw new DocumentReadError('too-large');
  }
  if (
    typeof maxBytes !== 'number' ||
    Number.isInteger(maxBytes) === false ||
    maxBytes < 1 ||
    maxBytes > PAGE_RESPONSE_BYTE_CAP
  ) {
    throw new DocumentReadError('unreadable');
  }
}

function readerPathOk(path: string): boolean {
  if (typeof path !== 'string') return false;
  if (path.length < 1 || path.length > 4096) return false;
  if (path.includes('\0') === true) return false;
  if (path.includes('\n') === true || path.includes('\r') === true)
    return false;
  if (path.includes('://') === true) return false;
  if (path.startsWith('-') === true) return false;
  return true;
}

function runChild(
  reader: string,
  kind: 'pdf' | 'image',
  bytes: Buffer,
  maxBytes: number,
  signal: AbortSignal,
  local: AbortController,
): Promise<DocumentExcerpt> {
  let child: ChildProcess;
  try {
    child = spawn(reader, [kind], {
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { LANG: CHILD_ENV.LANG, LC_ALL: CHILD_ENV.LC_ALL },
      signal: local.signal,
      killSignal: 'SIGKILL',
    });
  } catch {
    throw new DocumentReadError('unreadable');
  }
  const stdin = child.stdin;
  const stdout = child.stdout;
  if (stdin === null || stdout === null) {
    child.kill('SIGKILL');
    throw new DocumentReadError('unreadable');
  }
  return collect(child, stdin, stdout, kind, bytes, maxBytes, signal, local);
}

function collect(
  child: ChildProcess,
  stdin: Writable,
  stdout: Readable,
  kind: 'pdf' | 'image',
  bytes: Buffer,
  maxBytes: number,
  signal: AbortSignal,
  local: AbortController,
): Promise<DocumentExcerpt> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const parts: Buffer[] = [];
    let kept = 0;
    const fail = (error: Error): void => {
      if (settled === true) return;
      settled = true;
      if (child.killed !== true) child.kill('SIGKILL');
      try {
        stdin.destroy();
      } catch {
        // The child is already being torn down.
      }
      reject(error);
    };
    const succeed = (value: DocumentExcerpt): void => {
      if (settled === true) return;
      settled = true;
      resolve(value);
    };
    const onLocal = (): void => {
      if (settled === true) return;
      if (child.killed !== true) child.kill('SIGKILL');
      if (signal.aborted === true) fail(abortError());
      else fail(new DocumentReadError('timeout'));
    };
    local.signal.addEventListener('abort', onLocal, { once: true });
    if (local.signal.aborted === true || signal.aborted === true) {
      onLocal();
      return;
    }
    stdout.on('data', (chunk: Buffer | string) => {
      if (settled === true) return;
      if (Buffer.isBuffer(chunk) === false) {
        fail(new DocumentReadError('unreadable'));
        return;
      }
      if (kept + chunk.length > PAGE_DOCUMENT_BYTE_CAP) {
        fail(new DocumentReadError('too-large'));
        return;
      }
      parts.push(chunk);
      kept += chunk.length;
    });
    stdout.on('error', () => {
      if (signal.aborted === true) fail(abortError());
      else if (local.signal.aborted === true)
        fail(new DocumentReadError('timeout'));
      else fail(new DocumentReadError('unreadable'));
    });
    stdin.on('error', () => undefined);
    child.on('error', () => {
      if (signal.aborted === true) fail(abortError());
      else if (local.signal.aborted === true)
        fail(new DocumentReadError('timeout'));
      else fail(new DocumentReadError('unreadable'));
    });
    child.on('close', (code: number | null) => {
      if (settled === true) return;
      try {
        succeed(takeStdout(Buffer.concat(parts, kept), code, kind, maxBytes));
      } catch (error) {
        if (error instanceof DocumentReadError) fail(error);
        else fail(new DocumentReadError('unreadable'));
      }
    });
    try {
      stdin.end(bytes);
    } catch {
      fail(new DocumentReadError('unreadable'));
    }
  });
}

function takeStdout(
  payload: Buffer,
  code: number | null,
  kind: 'pdf' | 'image',
  maxBytes: number,
): DocumentExcerpt {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(payload);
  } catch {
    throw new DocumentReadError('unreadable');
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new DocumentReadError('unreadable');
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new DocumentReadError('unreadable');
  }
  const row = value as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(row, 'error') === true) {
    throw new DocumentReadError(nativeError(row['error']));
  }
  if (code !== 0) throw new DocumentReadError('unreadable');
  const body = row['text'];
  const truncated = row['truncated'];
  const pageCount = row['pageCount'];
  if (typeof body !== 'string' || typeof truncated !== 'boolean') {
    throw new DocumentReadError('unreadable');
  }
  if (
    typeof pageCount !== 'number' ||
    Number.isSafeInteger(pageCount) === false ||
    pageCount < 1 ||
    pageCount > PAGE_DOCUMENT_MAX_PAGE
  ) {
    throw new DocumentReadError('unreadable');
  }
  const ocrPages = readOcrPages(row['ocrPages'], pageCount);
  if (body.trim().length === 0) throw new DocumentReadError('empty');
  return present(kind, body, truncated, pageCount, ocrPages, maxBytes);
}

function nativeError(value: unknown): DocumentFailureCode {
  if (
    value === 'locked' ||
    value === 'unreadable' ||
    value === 'empty' ||
    value === 'too-large'
  ) {
    return value;
  }
  return 'unreadable';
}

function readOcrPages(value: unknown, pageCount: number): number[] {
  if (Array.isArray(value) === false) throw new DocumentReadError('unreadable');
  const seen = new Set<number>();
  const pages: number[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const page = value[i];
    if (
      typeof page !== 'number' ||
      Number.isSafeInteger(page) === false ||
      page < 1 ||
      page > pageCount ||
      page > PAGE_DOCUMENT_MAX_PAGE
    ) {
      throw new DocumentReadError('unreadable');
    }
    if (seen.has(page) === true) continue;
    seen.add(page);
    pages.push(page);
    if (pages.length > PAGE_DOCUMENT_MAX_OCR_PAGES) {
      throw new DocumentReadError('unreadable');
    }
  }
  pages.sort((left, right) => left - right);
  return pages;
}

function present(
  kind: 'pdf' | 'image',
  text: string,
  truncated: boolean,
  pageCount: number,
  ocrPages: number[],
  maxBytes: number,
): DocumentExcerpt {
  const marked =
    kind === 'image' || ocrPages.length > 0 ? `${OCR_MARK}${text}` : text;
  const capped = capPageUtf8(marked, maxBytes);
  return {
    text: capped.text,
    truncated: truncated === true || capped.truncated === true,
    pageCount,
    ocrPages,
  };
}

function abortError(): Error {
  const error = new Error('The operation was aborted.');
  error.name = 'AbortError';
  return error;
}
