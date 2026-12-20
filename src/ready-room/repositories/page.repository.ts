import { request, type RequestOptions } from 'node:https';
import type { IncomingMessage } from 'node:http';
import { promises as dns } from 'node:dns';
import type { LookupFunction } from 'node:net';
import { inject, injectable } from 'inversify';
import { ROOM_TOKENS } from '../tokens';
import type { PageExcerpt } from '../types';
import {
  DocumentReadError,
  type IDocumentRepository,
} from './document.repository';
import { pinPublicIPv4 } from '../utils/page-address';
import { decodePageBody } from '../utils/page-decode';
import {
  declaredBodyLength,
  pageBodyCap,
  pageContentCoding,
  pageHeaderClass,
  type PageCoding,
  type PageHeaderClass,
} from '../utils/page-headers';
import {
  PAGE_READ_BUDGET_MS,
  PAGE_RESPONSE_BYTE_CAP,
} from '../utils/page-limits';
import { pagePlainText, planPageBody } from '../utils/page-text';
import { publicPageTarget, type PageTarget } from '../utils/page-url';

const PAGE_ACCEPT = [
  'text/html',
  'application/xhtml+xml',
  'application/pdf',
  'text/plain',
  'text/csv',
  'text/markdown',
  'application/json',
  'application/xml',
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/tiff',
  '*/*;q=0.1',
].join(', ');

const MESSAGES = {
  destination: 'Only a public HTTPS website on port 443 can be read.',
  redirect: 'Redirects are not followed. Paste the final URL.',
  type: 'The page is not a readable document.',
  encoding: 'The page uses unsupported compression.',
  charset: 'The page is not UTF-8 text.',
  size: 'The page is too large.',
  timeout: 'The page took too long to respond.',
  unavailable: 'Unavailable.',
  locked: 'The document is encrypted.',
  unreadable: 'The document could not be read.',
  empty: 'The document has no readable text.',
  documentSize: 'The document is too large.',
  documentTimeout: 'The document took too long to read.',
} as const;

const ALLOWED = new Set<string>(Object.values(MESSAGES));
const REDIRECT = new Set([300, 301, 302, 303, 307, 308]);

/**
 * Failure while reading a selected public page.
 *
 * `message` is shown to the user. Phrases outside the fixed set are replaced
 * with `Unavailable.` URLs, addresses, headers, and page text are not copied
 * into the message.
 */
export class PageReadError extends Error {
  constructor(message: string) {
    super(ALLOWED.has(message) === true ? message : MESSAGES.unavailable);
    this.name = 'PageReadError';
  }
}

/**
 * Reads one explicit public page into a bounded excerpt.
 *
 * `read` resolves DNS once, then connects to that IPv4 with the original
 * name for TLS and the Host header. It does not follow redirects, send
 * cookies, or use the process proxy. HTML and other text stay within 2MiB.
 * A PDF or image may be 12MiB and is passed to the document reader only
 * after its signature matches. The 12 second budget covers DNS and the
 * transfer. The document reader then has its own 30 second budget. Abort
 * stops either phase.
 */
export interface IPageRepository {
  read(
    url: string,
    maxBytes: number,
    signal: AbortSignal,
  ): Promise<PageExcerpt>;
}

/**
 * HTTPS GET for a user-selected public resource.
 *
 * The socket address is the vetted A record. SNI and Host stay the hostname.
 * `agent: false` keeps the process proxy agent off this connection. No
 * cookie or referrer is sent. Errors do not echo the destination or body.
 * Gzip, deflate, and brotli are decoded with the built-in zlib and capped.
 * Bytes that are not a known document signature and are not readable UTF-8
 * are refused instead of being decoded as text.
 */
@injectable()
export class PageRepository implements IPageRepository {
  constructor(
    @inject(ROOM_TOKENS.Documents)
    private readonly _documents: IDocumentRepository,
  ) {}

  async read(
    url: string,
    maxBytes: number,
    signal: AbortSignal,
  ): Promise<PageExcerpt> {
    if (isAborted(signal) === true) throw aborted();
    if (validExcerptCap(maxBytes) === false) throw pageError('unavailable');
    const target = publicPageTarget(url);
    if (target === null) throw pageError('destination');
    const fetched = await fetchBounded(target, signal);
    if (isAborted(signal) === true) throw aborted();
    try {
      return await this.excerpt(target.href, fetched, maxBytes, signal);
    } catch (error) {
      if (error instanceof PageReadError) throw error;
      if (isAborted(signal) === true) throw aborted();
      if (error instanceof DocumentReadError) throw mapDocument(error);
      if (isAbortError(error) === true) throw error;
      throw pageError('unavailable');
    }
  }

  private async excerpt(
    url: string,
    fetched: FetchedBody,
    maxBytes: number,
    signal: AbortSignal,
  ): Promise<PageExcerpt> {
    const decoded = decodePageBody(
      fetched.coding,
      fetched.bytes,
      pageBodyCap(fetched.header.state),
    );
    if (decoded === 'too-large') throw pageError('size');
    if (decoded === 'unsupported') throw pageError('encoding');
    const plan = planPageBody(fetched.header, decoded);
    if (plan.action === 'error') throw planFailure(plan.error);
    if (isAborted(signal) === true) throw aborted();
    if (plan.action === 'document') {
      const doc = await this._documents.read(
        plan.format,
        decoded,
        maxBytes,
        signal,
      );
      if (isAborted(signal) === true) throw aborted();
      return {
        url,
        text: doc.text,
        truncated: doc.truncated,
        fetchedAt: new Date().toISOString(),
        format: plan.format,
        pageCount: doc.pageCount,
        ocrPages: doc.ocrPages,
      };
    }
    let plain: { text: string; truncated: boolean };
    try {
      plain = pagePlainText(plan.markup, decoded, maxBytes);
    } catch {
      throw pageError('unavailable');
    }
    if (isAborted(signal) === true) throw aborted();
    return {
      url,
      text: plain.text,
      truncated: plain.truncated,
      fetchedAt: new Date().toISOString(),
      format: plan.format,
    };
  }
}

function validExcerptCap(maxBytes: number): boolean {
  return (
    typeof maxBytes === 'number' &&
    Number.isInteger(maxBytes) === true &&
    maxBytes >= 1 &&
    maxBytes <= PAGE_RESPONSE_BYTE_CAP
  );
}

function planFailure(
  error: 'type' | 'empty' | 'unreadable' | 'size' | 'charset',
): PageReadError {
  if (error === 'type') return pageError('type');
  if (error === 'empty') return pageError('empty');
  if (error === 'unreadable') return pageError('unreadable');
  if (error === 'size') return pageError('size');
  return pageError('charset');
}

function mapDocument(error: DocumentReadError): PageReadError {
  if (error.code === 'locked') return pageError('locked');
  if (error.code === 'empty') return pageError('empty');
  if (error.code === 'too-large') return pageError('documentSize');
  if (error.code === 'timeout') return pageError('documentTimeout');
  return pageError('unreadable');
}

function pageError(kind: keyof typeof MESSAGES): PageReadError {
  return new PageReadError(MESSAGES[kind]);
}

function aborted(): Error {
  const error = new Error('The operation was aborted.');
  error.name = 'AbortError';
  return error;
}

function isAbortError(error: unknown): error is Error {
  return error instanceof Error && error.name === 'AbortError';
}

/** Read `aborted` in a call so a check does not freeze the property as false. */
function isAborted(signal: AbortSignal): boolean {
  return signal.aborted === true;
}

async function fetchBounded(
  target: PageTarget,
  signal: AbortSignal,
): Promise<FetchedBody> {
  const local = new AbortController();
  const timer = setTimeout(() => {
    local.abort();
  }, PAGE_READ_BUDGET_MS);
  const onCallerAbort = (): void => {
    local.abort();
  };
  signal.addEventListener('abort', onCallerAbort, { once: true });
  try {
    const resolved = await watch(
      dns.resolve4(target.hostname),
      local.signal,
      signal,
    );
    if (isAborted(signal) === true) throw aborted();
    if (isAborted(local.signal) === true) throw pageError('timeout');
    const pinned = pinPublicIPv4(resolved);
    if (pinned === null) throw pageError('unavailable');
    const fetched = await requestPinned(target, pinned, local.signal, signal);
    if (isAborted(signal) === true) throw aborted();
    if (isAborted(local.signal) === true) throw pageError('timeout');
    return fetched;
  } catch (error) {
    if (error instanceof PageReadError) throw error;
    if (isAborted(signal) === true) throw aborted();
    if (isAborted(local.signal) === true) throw pageError('timeout');
    throw pageError('unavailable');
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onCallerAbort);
  }
}

function watch<T>(
  work: Promise<T>,
  local: AbortSignal,
  caller: AbortSignal,
): Promise<T> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error: Error | null, value?: T): void => {
      if (settled === true) return;
      settled = true;
      local.removeEventListener('abort', onAbort);
      if (error === null) resolve(value as T);
      else reject(error);
    };
    const onAbort = (): void => {
      if (isAborted(caller) === true) finish(aborted());
      else finish(pageError('timeout'));
    };
    if (isAborted(caller) === true || isAborted(local) === true) onAbort();
    else local.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => finish(null, value),
      () => {
        if (isAborted(caller) === true) finish(aborted());
        else if (isAborted(local) === true) finish(pageError('timeout'));
        else finish(pageError('unavailable'));
      },
    );
  });
}

function pinnedLookup(hostname: string, address: string): LookupFunction {
  return (host, options, callback) => {
    if (host !== hostname) {
      const error = new Error(MESSAGES.unavailable) as NodeJS.ErrnoException;
      error.code = 'EAI_FAIL';
      callback(error, '');
      return;
    }
    if (options.all === true) {
      callback(null, [{ address, family: 4 }]);
      return;
    }
    callback(null, address, 4);
  };
}

function requestOptions(
  target: PageTarget,
  address: string,
  signal: AbortSignal,
): RequestOptions & { autoSelectFamily: false } {
  return {
    protocol: 'https:',
    hostname: target.hostname,
    servername: target.hostname,
    port: 443,
    method: 'GET',
    path: target.path,
    agent: false,
    family: 4,
    autoSelectFamily: false,
    rejectUnauthorized: true,
    lookup: pinnedLookup(target.hostname, address),
    signal,
    headers: {
      Host: target.hostname,
      Accept: PAGE_ACCEPT,
      'Accept-Encoding': 'gzip, deflate, br, identity',
      'User-Agent': 'WayfinderPageReader',
    },
  };
}

interface FetchedBody {
  header: PageHeaderClass;
  coding: PageCoding;
  bytes: Buffer;
}

function requestPinned(
  target: PageTarget,
  address: string,
  local: AbortSignal,
  caller: AbortSignal,
): Promise<FetchedBody> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let incoming: IncomingMessage | undefined;
    let req: ReturnType<typeof request> | undefined;
    const fail = (error: Error): void => {
      if (settled === true) return;
      settled = true;
      local.removeEventListener('abort', onAbort);
      if (incoming !== undefined) incoming.destroy();
      if (req !== undefined) req.destroy();
      reject(error);
    };
    const succeed = (value: FetchedBody): void => {
      if (settled === true) return;
      settled = true;
      local.removeEventListener('abort', onAbort);
      if (incoming !== undefined) incoming.destroy();
      if (req !== undefined) req.destroy();
      resolve(value);
    };
    const onAbort = (): void => {
      if (isAborted(caller) === true) fail(aborted());
      else fail(pageError('timeout'));
    };
    const transport = (): void => {
      if (isAborted(caller) === true) fail(aborted());
      else if (isAborted(local) === true) fail(pageError('timeout'));
      else fail(pageError('unavailable'));
    };
    req = request(requestOptions(target, address, local), (res) => {
      incoming = res;
      res.on('error', transport);
      res.on('aborted', transport);
      const status = res.statusCode;
      if (typeof status !== 'number') {
        fail(pageError('unavailable'));
        return;
      }
      if (REDIRECT.has(status) === true) {
        fail(pageError('redirect'));
        return;
      }
      if (status !== 200) {
        fail(pageError('unavailable'));
        return;
      }
      const coding = pageContentCoding(res.headers['content-encoding']);
      if (coding === null) {
        fail(pageError('encoding'));
        return;
      }
      const header = pageHeaderClass(res.headers['content-type']);
      if (header.state === 'rejected') {
        fail(pageError('type'));
        return;
      }
      const cap = pageBodyCap(header.state);
      const length = declaredBodyLength(res.headers['content-length'], cap);
      if (length === 'invalid') {
        fail(pageError('unavailable'));
        return;
      }
      if (length === 'too-large') {
        fail(pageError('size'));
        return;
      }
      const parts: Buffer[] = [];
      let kept = 0;
      res.on('data', (chunk: Buffer | string) => {
        if (settled === true) return;
        if (Buffer.isBuffer(chunk) === false) {
          fail(pageError('unavailable'));
          return;
        }
        if (kept + chunk.length > cap) {
          fail(pageError('size'));
          return;
        }
        parts.push(chunk);
        kept += chunk.length;
      });
      res.on('end', () => {
        succeed({ header, coding, bytes: Buffer.concat(parts, kept) });
      });
    });
    req.on('error', transport);
    if (isAborted(local) === true || isAborted(caller) === true) {
      onAbort();
      return;
    }
    local.addEventListener('abort', onAbort, { once: true });
    req.end();
  });
}
