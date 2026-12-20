import 'reflect-metadata';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { Container } from 'inversify';
import { ROOM_TOKENS } from '../ready-room/tokens';
import {
  DocumentReadError,
  DocumentRepository,
  type IDocumentRepository,
} from '../ready-room/repositories/document.repository';
import {
  PAGE_DOCUMENT_BUDGET_MS,
  PAGE_DOCUMENT_BYTE_CAP,
  PAGE_DOCUMENT_MAX_OCR_PAGES,
  PAGE_READ_BUDGET_MS,
} from '../ready-room/utils/page-limits';

jest.mock('node:child_process', () => ({
  spawn: jest.fn(),
}));

const spawnMock = spawn as unknown as jest.Mock;
const READER = '/opt/ready-room/read-document';

class FakeStdin extends EventEmitter {
  chunks: Buffer[] = [];
  ended = false;

  end(chunk?: Buffer | string): this {
    if (Buffer.isBuffer(chunk)) this.chunks.push(chunk);
    else if (typeof chunk === 'string') this.chunks.push(Buffer.from(chunk));
    this.ended = true;
    return this;
  }

  write(chunk: Buffer | string): boolean {
    if (Buffer.isBuffer(chunk)) this.chunks.push(chunk);
    else this.chunks.push(Buffer.from(chunk));
    return true;
  }

  destroy(): this {
    return this;
  }
}

class FakeChild extends EventEmitter {
  stdin = new FakeStdin();
  stdout = new EventEmitter();
  stderr = null;
  killed = false;
  killSignal: string | undefined;

  kill(signal?: string): boolean {
    this.killed = true;
    this.killSignal = signal;
    return true;
  }
}

let child: FakeChild | undefined;
let invocation:
  | { command: unknown; args: unknown; options: { [key: string]: unknown } }
  | undefined;

function emit(value: unknown, code: number | null = 0): void {
  child?.stdout.emit('data', Buffer.from(JSON.stringify(value)));
  child?.emit('close', code);
}

function emitRaw(payload: Buffer, code: number | null = 0): void {
  child?.stdout.emit('data', payload);
  child?.emit('close', code);
}

async function failure(work: Promise<unknown>): Promise<unknown> {
  return work.then(
    () => {
      throw new Error('expected rejection');
    },
    (error: unknown) => error,
  );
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

describe('DocumentRepository', () => {
  const repo = new DocumentRepository(READER);

  beforeEach(() => {
    child = undefined;
    invocation = undefined;
    spawnMock.mockReset();
    spawnMock.mockImplementation(
      (
        command: unknown,
        args: unknown,
        options: { [key: string]: unknown },
      ) => {
        invocation = { command, args, options };
        child = new FakeChild();
        return child;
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

  it('binds the reader path from the composition root', () => {
    const container = new Container();
    container.bind<string>(ROOM_TOKENS.DocumentReader).toConstantValue(READER);
    container
      .bind<IDocumentRepository>(ROOM_TOKENS.Documents)
      .to(DocumentRepository);
    expect(container.get(ROOM_TOKENS.Documents)).toBeInstanceOf(
      DocumentRepository,
    );
    const source = readFileSync(
      resolve(__dirname, '../ready-room/index.ts'),
      'utf8',
    );
    expect(source).toContain("resolve('.ready-room', 'read-document')");
    expect(source).toContain('T.DocumentReader');
    expect(source).toContain('T.Documents');
  });

  it('sends pdf or image on argv and the bytes only on stdin', async () => {
    const previous = process.env.AWS_SECRET_ACCESS_KEY;
    process.env.AWS_SECRET_ACCESS_KEY = 'SECRET_KEY_VALUE';
    const bytes = Buffer.concat([
      Buffer.from('%PDF-1.4\n'),
      Buffer.from('/tmp/SECRET_TOOL\n'),
    ]);
    try {
      const pending = repo.read(
        'pdf',
        bytes,
        100,
        new AbortController().signal,
      );
      emit({
        text: 'Hello',
        truncated: false,
        pageCount: 2,
        ocrPages: [],
        debug: 'SECRET_STDOUT',
      });
      await expect(pending).resolves.toEqual({
        text: 'Hello',
        truncated: false,
        pageCount: 2,
        ocrPages: [],
      });
      expect(invocation?.command).toBe(READER);
      expect(invocation?.args).toEqual(['pdf']);
      expect(JSON.stringify(invocation?.args)).not.toContain('SECRET_TOOL');
      expect(invocation?.options.shell).toBe(false);
      expect(invocation?.options.windowsHide).toBe(true);
      expect(invocation?.options.stdio).toEqual(['pipe', 'pipe', 'ignore']);
      expect(invocation?.options.env).toEqual({
        LANG: 'C.UTF-8',
        LC_ALL: 'C.UTF-8',
      });
      expect(JSON.stringify(invocation?.options.env)).not.toContain(
        'SECRET_KEY_VALUE',
      );
      expect(invocation?.options.env).not.toHaveProperty('PATH');
      expect(invocation?.options.env).not.toHaveProperty('HOME');
      expect(child?.stdin.ended).toBe(true);
      expect(Buffer.concat(child?.stdin.chunks ?? []).equals(bytes)).toBe(true);
      expect(child?.killed).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
      else process.env.AWS_SECRET_ACCESS_KEY = previous;
    }

    const image = Buffer.from([0xff, 0xd8, 0xff]);
    const pending = repo.read(
      'image',
      image,
      100,
      new AbortController().signal,
    );
    emit({ text: 'Scan', truncated: false, pageCount: 1, ocrPages: [] });
    await expect(pending).resolves.toMatchObject({
      text: 'OCR:\nScan',
      pageCount: 1,
      ocrPages: [],
      truncated: false,
    });
    expect(invocation?.args).toEqual(['image']);
  });

  it('labels OCR, keeps the native truncated flag, and caps UTF-8', async () => {
    const signal = new AbortController().signal;
    let pending = repo.read('pdf', Buffer.from('%PDF-'), 100, signal);
    emit({
      text: 'Page',
      truncated: false,
      pageCount: 4,
      ocrPages: [2, 2, 1],
    });
    await expect(pending).resolves.toEqual({
      text: 'OCR:\nPage',
      truncated: false,
      pageCount: 4,
      ocrPages: [1, 2],
    });

    pending = repo.read('pdf', Buffer.from('%PDF-'), 100, signal);
    emit({ text: 'Whole', truncated: true, pageCount: 1, ocrPages: [] });
    await expect(pending).resolves.toEqual({
      text: 'Whole',
      truncated: true,
      pageCount: 1,
      ocrPages: [],
    });

    pending = repo.read('pdf', Buffer.from('%PDF-'), 4, signal);
    emit({ text: 'Hello', truncated: false, pageCount: 1, ocrPages: [] });
    await expect(pending).resolves.toEqual({
      text: 'Hell',
      truncated: true,
      pageCount: 1,
      ocrPages: [],
    });

    pending = repo.read('image', Buffer.from([0xff, 0xd8, 0xff]), 6, signal);
    emit({ text: 'aé', truncated: false, pageCount: 1, ocrPages: [] });
    await expect(pending).resolves.toEqual({
      text: 'OCR:\na',
      truncated: true,
      pageCount: 1,
      ocrPages: [],
    });

    pending = repo.read('pdf', Buffer.from('%PDF-'), 20, signal);
    emit({
      text: 'Noted',
      truncated: true,
      pageCount: 3,
      ocrPages: [3],
    });
    await expect(pending).resolves.toMatchObject({
      text: 'OCR:\nNoted',
      truncated: true,
      ocrPages: [3],
    });
  });

  it('uses helper errors and does not echo stdout', async () => {
    const bytes = Buffer.from('%PDF-SECRET');
    const signal = new AbortController().signal;
    const cases: Array<[unknown, number | null, string]> = [
      [{ error: 'locked', text: 'SECRET_BODY' }, 1, 'locked'],
      [{ error: 'unreadable', text: 'SECRET_BODY' }, 0, 'unreadable'],
      [{ error: 'empty' }, 2, 'empty'],
      [{ error: 'too-large', text: 'SECRET_BODY' }, 1, 'too-large'],
      [{ error: 'nope', text: 'SECRET_BODY' }, 1, 'unreadable'],
      [
        { text: 'SECRET_BODY', truncated: false, pageCount: 1, ocrPages: [] },
        1,
        'unreadable',
      ],
      [
        { text: '   ', truncated: false, pageCount: 1, ocrPages: [] },
        0,
        'empty',
      ],
      [
        { text: 'Hi', truncated: false, pageCount: 0, ocrPages: [] },
        0,
        'unreadable',
      ],
      [
        { text: 'Hi', truncated: false, pageCount: 1.5, ocrPages: [] },
        0,
        'unreadable',
      ],
      [
        { text: 'Hi', truncated: false, pageCount: 1, ocrPages: [2] },
        0,
        'unreadable',
      ],
      [
        { text: 'Hi', truncated: false, pageCount: 1, ocrPages: [0] },
        0,
        'unreadable',
      ],
    ];
    for (let i = 0; i < cases.length; i += 1) {
      const entry = cases[i];
      if (entry === undefined) continue;
      const pending = failure(repo.read('pdf', bytes, 100, signal));
      emit(entry[0], entry[1]);
      const error = await pending;
      expect(error).toBeInstanceOf(DocumentReadError);
      expect((error as DocumentReadError).code).toBe(entry[2]);
      expect((error as DocumentReadError).message).toBe(entry[2]);
      closed(error, ['SECRET_BODY', 'SECRET', '%PDF']);
    }
    const garbage = failure(repo.read('pdf', bytes, 80, signal));
    emitRaw(Buffer.from('SECRET_STDOUT not json'));
    const bad = await garbage;
    expect((bad as DocumentReadError).code).toBe('unreadable');
    closed(bad, ['SECRET_STDOUT']);

    const pages = [];
    for (let i = 1; i <= PAGE_DOCUMENT_MAX_OCR_PAGES + 1; i += 1) pages.push(i);
    const longList = failure(repo.read('pdf', bytes, 80, signal));
    emit({
      text: 'SECRET_BODY',
      truncated: false,
      pageCount: pages.length,
      ocrPages: pages,
    });
    const listed = await longList;
    expect((listed as DocumentReadError).code).toBe('unreadable');
    closed(listed, ['SECRET_BODY']);
  });

  it('does not spawn for an empty body, a bad path, or a bad argument', async () => {
    const signal = new AbortController().signal;
    let error = await failure(repo.read('pdf', Buffer.alloc(0), 10, signal));
    expect((error as DocumentReadError).code).toBe('empty');
    error = await failure(
      repo.read('pdf', Buffer.alloc(PAGE_DOCUMENT_BYTE_CAP + 1), 10, signal),
    );
    expect((error as DocumentReadError).code).toBe('too-large');
    error = await failure(repo.read('pdf', Buffer.from('%PDF-'), 0, signal));
    expect((error as DocumentReadError).code).toBe('unreadable');
    error = await failure(
      repo.read('zip' as 'pdf', Buffer.from('%PDF-'), 10, signal),
    );
    expect((error as DocumentReadError).code).toBe('unreadable');
    const remote = new DocumentRepository('https://evil.example/read-document');
    error = await failure(remote.read('pdf', Buffer.from('%PDF-'), 10, signal));
    expect((error as DocumentReadError).code).toBe('unreadable');
    closed(error, ['evil.example', 'https://']);
    const caller = new AbortController();
    caller.abort();
    error = await failure(
      repo.read('pdf', Buffer.from('%PDF-'), 10, caller.signal),
    );
    expect(error).toMatchObject({ name: 'AbortError' });
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('kills the reader when stdout passes the cap', async () => {
    const pending = failure(
      repo.read('pdf', Buffer.from('%PDF-'), 100, new AbortController().signal),
    );
    child?.stdout.emit('data', Buffer.alloc(PAGE_DOCUMENT_BYTE_CAP + 1, 0x58));
    const error = await pending;
    expect((error as DocumentReadError).code).toBe('too-large');
    expect(child?.killed).toBe(true);
    expect(child?.killSignal).toBe('SIGKILL');
    closed(error, ['XXXX']);
  });

  it('cancels on abort and stops at 30 seconds', async () => {
    const caller = new AbortController();
    const pending = failure(
      repo.read('image', Buffer.from([0xff, 0xd8, 0xff]), 50, caller.signal),
    );
    await Promise.resolve();
    expect(spawnMock).toHaveBeenCalledTimes(1);
    caller.abort();
    expect(await pending).toMatchObject({ name: 'AbortError' });
    expect(child?.killed).toBe(true);
    expect(child?.killSignal).toBe('SIGKILL');

    jest.useFakeTimers();
    const hung = failure(
      repo.read('pdf', Buffer.from('%PDF-'), 50, new AbortController().signal),
    );
    await jest.advanceTimersByTimeAsync(PAGE_READ_BUDGET_MS);
    expect(child?.killed).toBe(false);
    await jest.advanceTimersByTimeAsync(
      PAGE_DOCUMENT_BUDGET_MS - PAGE_READ_BUDGET_MS,
    );
    const error = await hung;
    expect(error).toMatchObject({
      name: 'DocumentReadError',
      message: 'timeout',
    });
    expect((error as DocumentReadError).code).toBe('timeout');
    expect(child?.killSignal).toBe('SIGKILL');
    closed(error, ['%PDF']);
  });
});
