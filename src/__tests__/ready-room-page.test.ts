import 'reflect-metadata';
import { EventEmitter } from 'node:events';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import { promises as dns } from 'node:dns';
import { request, type RequestOptions } from 'node:https';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import { Container } from 'inversify';
import { ROOM_TOKENS } from '../ready-room/tokens';
import {
  DocumentReadError,
  type IDocumentRepository,
} from '../ready-room/repositories/document.repository';
import {
  PageReadError,
  PageRepository,
  type IPageRepository,
} from '../ready-room/repositories/page.repository';
import {
  PAGE_DOCUMENT_BYTE_CAP,
  PAGE_READ_BUDGET_MS,
  PAGE_RESPONSE_BYTE_CAP,
} from '../ready-room/utils/page-limits';

jest.mock('node:dns', () => ({
  promises: { resolve4: jest.fn() },
}));

jest.mock('node:https', () => ({
  request: jest.fn(),
}));

const resolve4 = dns.resolve4 as unknown as jest.Mock;
const httpsRequest = request as unknown as jest.Mock;
const PUBLIC = '93.184.216.34';
const PAGE = 'https://example.com/docs?q=1';
const HTML =
  '<html><body><article><p>Hello</p></article><nav>Skip</nav></body></html>';
const ACCEPT = [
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
const readDocument = jest.fn();
const documents: IDocumentRepository = {
  read: (kind, bytes, maxBytes, docSignal) =>
    readDocument(kind, bytes, maxBytes, docSignal),
};

type Script =
  | {
      type: 'response';
      status: number;
      headers: IncomingHttpHeaders;
      chunks: Buffer[];
    }
  | { type: 'hang' }
  | { type: 'error'; message: string };

let script: Script = { type: 'hang' };
let client: FakeRequest | undefined;

class FakeRequest extends EventEmitter {
  destroyed: boolean = false;
  ended = false;
  constructor(
    readonly options: RequestOptions & { autoSelectFamily?: boolean },
    private readonly callback?: (res: IncomingMessage) => void,
  ) {
    super();
  }

  end(): this {
    this.ended = true;
    if (this.callback === undefined || script.type === 'hang') return this;
    if (script.type === 'error') {
      this.emit('error', new Error(script.message));
      return this;
    }
    deliver(this, this.callback, script);
    return this;
  }

  destroy(): this {
    if (this.destroyed === true) return this;
    this.destroyed = true;
    const error = new Error('The operation was aborted.');
    error.name = 'AbortError';
    this.emit('error', error);
    return this;
  }

  write(): boolean {
    throw new Error('page reader must not send a body');
  }
}

function deliver(
  req: FakeRequest,
  callback: (res: IncomingMessage) => void,
  response: Extract<Script, { type: 'response' }>,
): void {
  const res = new EventEmitter() as IncomingMessage;
  res.statusCode = response.status;
  res.headers = response.headers;
  res.destroy = () => {
    res.emit('aborted');
    return res;
  };
  callback(res);
  if (stopped(req) === true) return;
  for (let i = 0; i < response.chunks.length; i += 1) {
    if (stopped(req) === true) return;
    const chunk = response.chunks[i];
    if (chunk !== undefined) res.emit('data', chunk);
  }
  if (stopped(req) === true) return;
  res.emit('end');
}

function stopped(req: FakeRequest): boolean {
  return req.destroyed === true;
}

function http(
  status: number,
  headers: IncomingHttpHeaders,
  body: Buffer | string = HTML,
): void {
  const chunk = typeof body === 'string' ? Buffer.from(body) : body;
  script = { type: 'response', status, headers, chunks: [chunk] };
}

function chunks(parts: Buffer[], headers: IncomingHttpHeaders): void {
  script = { type: 'response', status: 200, headers, chunks: parts };
}

async function read(
  url = PAGE,
  maxBytes = 4000,
  signal = new AbortController().signal,
) {
  return new PageRepository(documents).read(url, maxBytes, signal);
}

async function failure(work: Promise<unknown>): Promise<unknown> {
  return work.then(
    () => {
      throw new Error('expected rejection');
    },
    (error: unknown) => error,
  );
}

function pdfBytes(size = 32): Buffer {
  const bytes = Buffer.alloc(size, 0x20);
  Buffer.from('%PDF-1.4\n').copy(bytes);
  return bytes;
}

function pngBytes(): Buffer {
  return Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
}

function stubDocument(
  text = 'From the reader',
  extra: { truncated?: boolean; pageCount?: number; ocrPages?: number[] } = {},
): void {
  readDocument.mockResolvedValue({
    text,
    truncated: extra.truncated === true,
    pageCount: extra.pageCount ?? 1,
    ocrPages: extra.ocrPages ?? [],
  });
}

function closed(error: unknown, secrets: string[]): void {
  const text =
    error instanceof Error
      ? `${error.message}\n${error.stack ?? ''}`
      : String(error);
  for (let i = 0; i < secrets.length; i += 1) {
    expect(text).not.toContain(secrets[i]);
  }
}

describe('PageRepository', () => {
  beforeEach(() => {
    script = { type: 'hang' };
    client = undefined;
    resolve4.mockReset();
    httpsRequest.mockReset();
    readDocument.mockReset();
    readDocument.mockRejectedValue(
      new Error('document reader should not be called'),
    );
    resolve4.mockRejectedValue(new Error('DNS was not stubbed'));
    httpsRequest.mockImplementation(
      (
        options: RequestOptions & { autoSelectFamily?: boolean },
        callback?: (res: IncomingMessage) => void,
      ) => {
        const req = new FakeRequest(options, callback);
        client = req;
        return req;
      },
    );
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'info').mockImplementation(() => undefined);
    jest.spyOn(console, 'debug').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
    expect(console.log).not.toHaveBeenCalled();
    expect(console.info).not.toHaveBeenCalled();
    expect(console.debug).not.toHaveBeenCalled();
    expect(console.warn).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
    jest.restoreAllMocks();
  });

  it('keeps PageReadError messages inside a fixed set', () => {
    const leaked = new PageReadError('https://user:secret@evil.example/path');
    expect(leaked).toBeInstanceOf(Error);
    expect(leaked.name).toBe('PageReadError');
    expect(leaked.message).toBe('Unavailable.');
    expect(leaked.message).not.toContain('secret');
    expect(new PageReadError('Unavailable.').message).toBe('Unavailable.');
    expect(
      new PageReadError('Redirects are not followed. Paste the final URL.')
        .message,
    ).toBe('Redirects are not followed. Paste the final URL.');
    expect(new PageReadError('The document is encrypted.').message).toBe(
      'The document is encrypted.',
    );
    expect(new PageReadError('The document could not be read.').message).toBe(
      'The document could not be read.',
    );
    expect(
      new PageReadError('The document has no readable text.').message,
    ).toBe('The document has no readable text.');
    expect(new PageReadError('The document is too large.').message).toBe(
      'The document is too large.',
    );
    expect(
      new PageReadError('The document took too long to read.').message,
    ).toBe('The document took too long to read.');
    expect(
      new PageReadError('The page is not a readable document.').message,
    ).toBe('The page is not a readable document.');
    expect(new PageReadError('The page is not UTF-8 text.').message).toBe(
      'The page is not UTF-8 text.',
    );
  });

  it('binds as the page repository', () => {
    const container = new Container();
    const reader: IDocumentRepository = {
      read: () => Promise.reject(new Error('unused')),
    };
    container
      .bind<IDocumentRepository>(ROOM_TOKENS.Documents)
      .toConstantValue(reader);
    container.bind<IPageRepository>(ROOM_TOKENS.Pages).to(PageRepository);
    expect(container.get(ROOM_TOKENS.Pages)).toBeInstanceOf(PageRepository);
  });

  it('connects to the pinned address and keeps the original hostname', async () => {
    resolve4.mockResolvedValue([PUBLIC, '8.8.8.8']);
    http(200, { 'content-type': 'text/html; charset=UTF-8' });
    const before = Date.parse(new Date().toISOString());
    const caller = new AbortController();
    const page = await read(
      'https://Example.COM/docs?q=1#frag',
      4000,
      caller.signal,
    );
    const after = Date.now();
    expect(page).toEqual({
      url: 'https://example.com/docs?q=1',
      text: 'Hello',
      truncated: false,
      fetchedAt: page.fetchedAt,
      format: 'html',
    });
    expect(page.text).not.toContain('Skip');
    expect(page.fetchedAt).toBe(
      new Date(Date.parse(page.fetchedAt)).toISOString(),
    );
    expect(Date.parse(page.fetchedAt)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(page.fetchedAt)).toBeLessThanOrEqual(after);
    expect(resolve4).toHaveBeenCalledTimes(1);
    expect(resolve4).toHaveBeenCalledWith('example.com');
    expect(httpsRequest).toHaveBeenCalledTimes(1);
    const options = client?.options;
    if (options === undefined) throw new Error('missing request');
    expect(options.protocol).toBe('https:');
    expect(options.hostname).toBe('example.com');
    expect(options.host).toBeUndefined();
    expect(options.servername).toBe('example.com');
    expect(options.port).toBe(443);
    expect(options.method).toBe('GET');
    expect(options.path).toBe('/docs?q=1');
    expect(options.agent).toBe(false);
    expect(options.family).toBe(4);
    expect(options.autoSelectFamily).toBe(false);
    expect(options.rejectUnauthorized).toBe(true);
    expect(options.auth).toBeUndefined();
    expect(options.signal).toBeInstanceOf(AbortSignal);
    expect(options.signal).not.toBe(caller.signal);
    expect(options.headers).toEqual({
      Host: 'example.com',
      Accept: ACCEPT,
      'Accept-Encoding': 'gzip, deflate, br, identity',
      'User-Agent': 'WayfinderPageReader',
    });
    expect(client?.ended).toBe(true);
    const lookup = options.lookup;
    if (lookup === undefined) throw new Error('missing lookup');
    await new Promise<void>((resolve, reject) => {
      lookup('example.com', { all: true }, (err, address) => {
        try {
          expect(err).toBeNull();
          expect(address).toEqual([{ address: PUBLIC, family: 4 }]);
          resolve();
        } catch (error) {
          reject(error);
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      lookup('example.com', {}, (err, address, family) => {
        try {
          expect(err).toBeNull();
          expect(address).toBe(PUBLIC);
          expect(family).toBe(4);
          resolve();
        } catch (error) {
          reject(error);
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      lookup('evil.example', {}, (err, address) => {
        try {
          expect(err).toBeInstanceOf(Error);
          if (err !== null) expect(err.message).toBe('Unavailable.');
          expect(address).toBe('');
          const rendered = err instanceof Error ? err.message : '';
          expect(rendered).not.toContain('evil.example');
          resolve();
        } catch (error) {
          reject(error);
        }
      });
    });
    expect(resolve4).toHaveBeenCalledTimes(1);
  });

  it('resolves the punycode name before connecting', async () => {
    resolve4.mockResolvedValue(['1.1.1.1']);
    http(200, { 'content-type': 'text/plain' }, 'plain');
    const page = await read('https://bücher.example.com/ä');
    expect(resolve4).toHaveBeenCalledWith('xn--bcher-kva.example.com');
    expect(client?.options.path).toBe('/%C3%A4');
    expect(client?.options.servername).toBe('xn--bcher-kva.example.com');
    expect(page.text).toBe('plain');
    expect(page.truncated).toBe(false);
  });

  it('does not resolve destinations that are not public websites', async () => {
    const rejected = [
      'http://example.com/',
      'https://user:secret@example.com/x',
      'https://example.com:8443/',
      'https://127.0.0.1/',
      'https://[::1]/',
      'https://2130706433/',
      'https://printer.local/',
      'https://meta.google.internal/',
      '',
    ];
    for (let i = 0; i < rejected.length; i += 1) {
      const error = await failure(read(rejected[i]));
      expect(error).toBeInstanceOf(PageReadError);
      expect((error as PageReadError).message).toBe(
        'Only a public HTTPS website on port 443 can be read.',
      );
      closed(error, ['secret', '127.0.0.1', 'printer.local']);
    }
    expect(resolve4).not.toHaveBeenCalled();
    expect(httpsRequest).not.toHaveBeenCalled();
  });

  it('refuses a non-public DNS answer before connecting', async () => {
    const answers = [
      ['10.1.2.3'],
      ['169.254.169.254'],
      [PUBLIC, '192.168.0.1'],
      [],
      ['127.0.0.1'],
    ];
    for (let i = 0; i < answers.length; i += 1) {
      resolve4.mockResolvedValueOnce(answers[i]);
      const error = await failure(read());
      expect((error as PageReadError).message).toBe('Unavailable.');
      closed(error, ['169.254.169.254', '192.168.0.1', '10.1.2.3']);
    }
    resolve4.mockRejectedValueOnce(new Error('ENOTFOUND secret.example'));
    const failed = await failure(read());
    expect((failed as PageReadError).message).toBe('Unavailable.');
    closed(failed, ['secret.example', 'ENOTFOUND']);
    expect(httpsRequest).not.toHaveBeenCalled();
  });

  it('does not follow redirects or describe the location', async () => {
    resolve4.mockResolvedValue([PUBLIC]);
    for (const status of [300, 301, 302, 303, 307, 308]) {
      http(
        status,
        {
          location: 'https://evil.example/secret-path',
          'content-type': 'text/html',
        },
        '<p>SECRET_BODY</p>',
      );
      const error = await failure(read());
      expect((error as PageReadError).message).toBe(
        'Redirects are not followed. Paste the final URL.',
      );
      closed(error, ['evil.example', 'secret-path', 'SECRET_BODY']);
    }
    expect(httpsRequest).toHaveBeenCalledTimes(6);
  });

  it('rejects the wrong type, compression, status, and declared size', async () => {
    resolve4.mockResolvedValue([PUBLIC]);
    http(
      200,
      { 'content-type': 'application/pdf' },
      Buffer.concat([Buffer.from('SECRET_PDF'), Buffer.from([0x00, 0x01])]),
    );
    let error = await failure(read());
    expect((error as PageReadError).message).toBe(
      'The document could not be read.',
    );
    closed(error, ['SECRET_PDF']);
    expect(readDocument).not.toHaveBeenCalled();
    http(
      200,
      { 'content-type': 'text/html', 'content-encoding': 'gzip' },
      '<p>SECRET_GZIP</p>',
    );
    error = await failure(read());
    expect((error as PageReadError).message).toBe(
      'The page uses unsupported compression.',
    );
    closed(error, ['SECRET_GZIP']);
    http(404, { 'content-type': 'text/html' }, 'SECRET_404');
    error = await failure(read());
    expect((error as PageReadError).message).toBe('Unavailable.');
    closed(error, ['SECRET_404']);
    http(304, { 'content-type': 'text/html' }, 'SECRET_304');
    error = await failure(read());
    expect((error as PageReadError).message).toBe('Unavailable.');
    http(
      200,
      {
        'content-type': 'text/plain',
        'content-length': String(PAGE_RESPONSE_BYTE_CAP + 1),
      },
      'tiny',
    );
    error = await failure(read());
    expect((error as PageReadError).message).toBe('The page is too large.');
    closed(error, ['tiny']);
    http(
      200,
      { 'content-type': 'text/plain', 'content-length': '12kb' },
      'nope',
    );
    error = await failure(read());
    expect((error as PageReadError).message).toBe('Unavailable.');
    script = {
      type: 'error',
      message: 'certificate mismatch for secret.example',
    };
    error = await failure(read());
    expect((error as PageReadError).message).toBe('Unavailable.');
    closed(error, ['secret.example', 'certificate']);
  });

  it('returns plain text and caps the excerpt without trimming the response early', async () => {
    resolve4.mockResolvedValue([PUBLIC]);
    http(200, { 'content-type': 'text/plain' }, '<b>Keep</b>');
    const plain = await read(PAGE, 4);
    expect(plain).toMatchObject({ text: '<b>K', truncated: true, url: PAGE });
    http(
      200,
      { 'content-type': 'application/xhtml+xml' },
      '<main><p>Xhtml</p></main>',
    );
    expect((await read()).text).toBe('Xhtml');
    http(200, { 'content-encoding': 'identity', 'content-type': 'text/html' });
    expect((await read()).text).toBe('Hello');
    const exact = Buffer.alloc(PAGE_RESPONSE_BYTE_CAP, 0x61);
    chunks([exact], { 'content-type': 'text/plain' });
    const capped = await read(PAGE, 8);
    expect(capped.text).toBe('aaaaaaaa');
    expect(capped.truncated).toBe(true);
    const over = Buffer.alloc(64, 0x62);
    chunks([Buffer.alloc(PAGE_RESPONSE_BYTE_CAP, 0x61), over], {
      'content-type': 'text/plain',
    });
    const error = await failure(read());
    expect((error as PageReadError).message).toBe('The page is too large.');
    expect(client?.destroyed).toBe(true);
  });

  it('rejects a bad budget and an already aborted caller before DNS', async () => {
    for (const maxBytes of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const error = await failure(read(PAGE, maxBytes));
      expect((error as PageReadError).message).toBe('Unavailable.');
    }
    const caller = new AbortController();
    caller.abort();
    const error = await failure(read(PAGE, 100, caller.signal));
    expect(error).toMatchObject({ name: 'AbortError' });
    expect((error as Error).message).toBe('The operation was aborted.');
    expect(resolve4).not.toHaveBeenCalled();
    expect(httpsRequest).not.toHaveBeenCalled();
  });

  it('stops when the caller aborts during DNS or the response', async () => {
    resolve4.mockReturnValue(new Promise(() => undefined));
    const dnsAbort = new AbortController();
    const dnsRead = read(PAGE, 100, dnsAbort.signal);
    const dnsError = failure(dnsRead);
    await Promise.resolve();
    dnsAbort.abort();
    expect(await dnsError).toMatchObject({ name: 'AbortError' });
    expect(httpsRequest).not.toHaveBeenCalled();

    resolve4.mockResolvedValue([PUBLIC]);
    script = { type: 'hang' };
    const caller = new AbortController();
    const pending = failure(read(PAGE, 100, caller.signal));
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    expect(client?.ended).toBe(true);
    caller.abort();
    expect(await pending).toMatchObject({ name: 'AbortError' });
    expect(client?.destroyed).toBe(true);
  });

  it('stops at 12 seconds during DNS and during a hung response', async () => {
    jest.useFakeTimers();
    resolve4.mockReturnValue(new Promise(() => undefined));
    const dnsError = failure(read());
    await jest.advanceTimersByTimeAsync(PAGE_READ_BUDGET_MS);
    expect(await dnsError).toMatchObject({
      name: 'PageReadError',
      message: 'The page took too long to respond.',
    });
    expect(httpsRequest).not.toHaveBeenCalled();

    resolve4.mockResolvedValue([PUBLIC]);
    script = { type: 'hang' };
    const hung = failure(read());
    await jest.advanceTimersByTimeAsync(0);
    expect(client?.ended).toBe(true);
    await jest.advanceTimersByTimeAsync(PAGE_READ_BUDGET_MS);
    expect(await hung).toMatchObject({
      message: 'The page took too long to respond.',
    });
    expect(client?.destroyed).toBe(true);
  });

  it('reads a public PDF and image by signature, including a mislabeled type', async () => {
    resolve4.mockResolvedValue([PUBLIC]);
    const sized = pdfBytes(67854);
    stubDocument('Synthetic page.');
    http(
      200,
      {
        'content-type': 'application/pdf',
        'content-encoding': 'identity',
        'content-length': '67854',
      },
      sized,
    );
    const caller = new AbortController();
    const pdf = await read(PAGE, 4000, caller.signal);
    expect(pdf).toMatchObject({
      url: PAGE,
      text: 'Synthetic page.',
      truncated: false,
      format: 'pdf',
      pageCount: 1,
      ocrPages: [],
    });
    expect(readDocument).toHaveBeenCalledTimes(1);
    expect(readDocument.mock.calls[0]?.[0]).toBe('pdf');
    expect(readDocument.mock.calls[0]?.[1]?.equals(sized)).toBe(true);
    expect(readDocument.mock.calls[0]?.[2]).toBe(4000);
    expect(readDocument.mock.calls[0]?.[3]).toBe(caller.signal);
    expect(readDocument.mock.calls[0]).toHaveLength(4);

    stubDocument('OCR:\nScan', {
      pageCount: 3,
      ocrPages: [2],
      truncated: true,
    });
    http(200, { 'content-type': 'application/octet-stream' }, pdfBytes());
    const unlabeled = await read();
    expect(unlabeled).toMatchObject({
      format: 'pdf',
      text: 'OCR:\nScan',
      truncated: true,
      pageCount: 3,
      ocrPages: [2],
    });

    stubDocument('Missing type');
    http(200, {}, pdfBytes());
    expect((await read()).format).toBe('pdf');

    stubDocument('Mislabeled');
    http(200, { 'content-type': 'text/html' }, Buffer.from('\n%PDF-1.4\n'));
    const mislabeled = await read();
    expect(mislabeled.format).toBe('pdf');
    expect(mislabeled.text).toBe('Mislabeled');
    expect(mislabeled.text).not.toContain('Skip');

    stubDocument('Picture', { ocrPages: [1] });
    http(200, { 'content-type': 'text/plain' }, pngBytes());
    const image = await read();
    expect(image.format).toBe('image');
    const imageCall =
      readDocument.mock.calls[readDocument.mock.calls.length - 1];
    expect(imageCall?.[0]).toBe('image');
    expect(image.text).toBe('Picture');

    http(
      200,
      { 'content-type': 'image/png' },
      Buffer.from('<html><body><p>Not a picture</p></body></html>'),
    );
    const notImage = await read();
    expect(notImage).toMatchObject({ format: 'html', text: 'Not a picture' });

    http(200, { 'content-type': 'application/pdf' }, 'plain words');
    const notPdf = await read();
    expect(notPdf).toMatchObject({ format: 'text', text: 'plain words' });
  });

  it('maps document failures without echoing the body', async () => {
    resolve4.mockResolvedValue([PUBLIC]);
    const cases: Array<[DocumentReadError, string]> = [
      [new DocumentReadError('locked'), 'The document is encrypted.'],
      [new DocumentReadError('empty'), 'The document has no readable text.'],
      [new DocumentReadError('unreadable'), 'The document could not be read.'],
      [new DocumentReadError('too-large'), 'The document is too large.'],
      [new DocumentReadError('timeout'), 'The document took too long to read.'],
    ];
    for (let i = 0; i < cases.length; i += 1) {
      const entry = cases[i];
      if (entry === undefined) continue;
      readDocument.mockRejectedValueOnce(entry[0]);
      http(200, { 'content-type': 'application/pdf' }, pdfBytes());
      const error = await failure(read());
      expect((error as PageReadError).message).toBe(entry[1]);
      closed(error, ['SECRET_BODY', '%PDF']);
    }
    const caller = new AbortController();
    readDocument.mockImplementation(
      (_kind: string, _bytes: Buffer, _max: number, docSignal: AbortSignal) => {
        return new Promise((_resolve, reject) => {
          docSignal.addEventListener('abort', () => {
            const error = new Error('The operation was aborted.');
            error.name = 'AbortError';
            reject(error);
          });
        });
      },
    );
    http(200, { 'content-type': 'application/pdf' }, pdfBytes());
    const pending = failure(read(PAGE, 100, caller.signal));
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    caller.abort();
    expect(await pending).toMatchObject({ name: 'AbortError' });
  });

  it('keeps the 12 second transport budget from cancelling a later document read', async () => {
    jest.useFakeTimers();
    resolve4.mockResolvedValue([PUBLIC]);
    http(200, { 'content-type': 'application/pdf' }, pdfBytes());
    let sawAbort = false;
    readDocument.mockImplementation(
      (_kind: string, _bytes: Buffer, _max: number, docSignal: AbortSignal) => {
        return new Promise((resolve, reject) => {
          docSignal.addEventListener('abort', () => {
            sawAbort = true;
            const error = new Error('The operation was aborted.');
            error.name = 'AbortError';
            reject(error);
          });
          setTimeout(() => {
            resolve({
              text: 'From pdf',
              truncated: false,
              pageCount: 2,
              ocrPages: [],
            });
          }, PAGE_READ_BUDGET_MS + 5_000);
        });
      },
    );
    const pending = read();
    await jest.advanceTimersByTimeAsync(0);
    expect(readDocument).toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(PAGE_READ_BUDGET_MS);
    expect(sawAbort).toBe(false);
    await jest.advanceTimersByTimeAsync(5_000);
    await expect(pending).resolves.toMatchObject({
      text: 'From pdf',
      format: 'pdf',
      pageCount: 2,
    });
  });

  it('accepts readable text and refuses opaque bytes', async () => {
    resolve4.mockResolvedValue([PUBLIC]);
    http(200, { 'content-type': 'text/css' }, 'body { color: red; }');
    expect(await read()).toMatchObject({
      format: 'text',
      text: 'body { color: red; }',
    });
    http(200, { 'content-type': 'application/json' }, '{"a":1}');
    expect((await read()).text).toBe('{"a":1}');
    http(200, { 'content-type': 'application/problem+json' }, '{"title":"No"}');
    expect((await read()).format).toBe('text');
    http(
      200,
      { 'content-type': 'application/xml' },
      '<root>Hello &amp; <child>there</child></root>',
    );
    const xml = await read();
    expect(xml.format).toBe('text');
    expect(xml.text).toContain('Hello &');
    expect(xml.text).toContain('there');
    expect(xml.text).not.toContain('<root>');
    http(200, { 'content-type': 'text/markdown' }, '# Title\n\nBody');
    expect((await read()).text).toContain('# Title');
    http(
      200,
      { 'content-type': 'application/javascript' },
      'const answer = 1;',
    );
    expect((await read()).text).toBe('const answer = 1;');
    http(200, { 'content-type': 'text/csv' }, 'a,b\n1,2');
    expect((await read()).text).toBe('a,b\n1,2');
    http(
      200,
      { 'content-type': 'application/vnd.example.note' },
      'custom note',
    );
    expect((await read()).text).toBe('custom note');
    http(200, {}, 'just words');
    expect((await read()).format).toBe('text');
    http(
      200,
      { 'content-type': 'application/octet-stream' },
      Buffer.from([0x00, 0x01, 0x02, 0xff]),
    );
    let error = await failure(read());
    expect((error as PageReadError).message).toBe(
      'The page is not a readable document.',
    );
    expect(readDocument).not.toHaveBeenCalled();
    http(200, { 'content-type': 'text/plain' }, Buffer.from('a\u0000b'));
    error = await failure(read());
    expect((error as PageReadError).message).toBe(
      'The page is not a readable document.',
    );
    http(200, { 'content-type': 'text/plain; charset=iso-8859-1' }, 'hello');
    error = await failure(read());
    expect((error as PageReadError).message).toBe(
      'The page is not UTF-8 text.',
    );
    http(200, { 'content-type': 'text/html, text/plain' }, '<p>Hi</p>');
    error = await failure(read());
    expect((error as PageReadError).message).toBe(
      'The page is not a readable document.',
    );
  });

  it('decodes gzip, deflate, and brotli and refuses a bad coding', async () => {
    resolve4.mockResolvedValue([PUBLIC]);
    const html = '<html><body><article><p>Zipped</p></article></body></html>';
    http(
      200,
      { 'content-type': 'text/html', 'content-encoding': 'gzip' },
      gzipSync(Buffer.from(html)),
    );
    expect((await read()).text).toBe('Zipped');
    const pdf = pdfBytes();
    stubDocument('Inflated');
    http(
      200,
      { 'content-type': 'application/pdf', 'content-encoding': 'gzip' },
      gzipSync(pdf),
    );
    await read();
    const inflated =
      readDocument.mock.calls[readDocument.mock.calls.length - 1];
    expect(inflated?.[1]?.equals(pdf)).toBe(true);
    http(
      200,
      { 'content-type': 'text/plain', 'content-encoding': 'deflate' },
      deflateSync(Buffer.from('Deflated')),
    );
    expect((await read()).text).toBe('Deflated');
    http(
      200,
      { 'content-type': 'text/plain', 'content-encoding': 'br' },
      brotliCompressSync(Buffer.from('Brotli')),
    );
    expect((await read()).text).toBe('Brotli');
    const bomb = gzipSync(Buffer.alloc(PAGE_RESPONSE_BYTE_CAP + 1, 0x61));
    http(
      200,
      { 'content-type': 'text/plain', 'content-encoding': 'gzip' },
      bomb,
    );
    const error = await failure(read());
    expect((error as PageReadError).message).toBe('The page is too large.');
    closed(error, ['aaaa']);
    http(
      200,
      { 'content-type': 'text/plain', 'content-encoding': 'zstd' },
      'SECRET_ZSTD',
    );
    const zstd = await failure(read());
    expect((error as PageReadError).message).toBe('The page is too large.');
    expect((zstd as PageReadError).message).toBe(
      'The page uses unsupported compression.',
    );
    closed(zstd, ['SECRET_ZSTD']);
  });

  it('stops a document larger than 12MiB before calling the reader', async () => {
    resolve4.mockResolvedValue([PUBLIC]);
    http(
      200,
      {
        'content-type': 'application/pdf',
        'content-length': String(PAGE_DOCUMENT_BYTE_CAP + 1),
      },
      pdfBytes(),
    );
    let error = await failure(read());
    expect((error as PageReadError).message).toBe('The page is too large.');
    expect(readDocument).not.toHaveBeenCalled();
    const head = Buffer.from('%PDF-1.4\n');
    const rest = Buffer.alloc(PAGE_DOCUMENT_BYTE_CAP - head.length + 1, 0x20);
    chunks([head, rest], { 'content-type': 'application/pdf' });
    error = await failure(read());
    expect((error as PageReadError).message).toBe('The page is too large.');
    expect(client?.destroyed).toBe(true);
    expect(readDocument).not.toHaveBeenCalled();
    closed(error, ['%PDF']);
  });
});
