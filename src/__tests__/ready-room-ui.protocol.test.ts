import 'reflect-metadata';
import { Container } from 'inversify';
import type { Room, RoomEvent, TurnRequest } from '../ready-room/types';
import { RoomRequestError } from '../ready-room/ui/errors';
import {
  formatBytes,
  formatTurnStats,
  shouldStickToBottom,
  upsertSummary,
} from '../ready-room/ui/format';
import {
  parseRoom,
  parseRoomEvent,
  parseRoomState,
} from '../ready-room/ui/parse';
import { isSafeRoomId, roomExportHref } from '../ready-room/ui/paths';
import {
  BrowserRoomRepository,
  type IReadyRoomRepository,
} from '../ready-room/ui/room.repository';
import {
  ReadyRoomService,
  type IReadyRoomService,
  type SendTurnInput,
} from '../ready-room/ui/room.service';
import { READY_ROOM_TOKENS } from '../ready-room/ui/tokens';

/**
 * Protocol tests for the browser repository and turn service.
 * `fetch` is mocked. No network and no browser storage.
 */

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function ndjsonResponse(chunks: string[], status = 200): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, { status });
}

function doneRoom(id: string): Room {
  return {
    id,
    title: 'Hello chat',
    updatedAt: '2026-12-13T18:00:00.000Z',
    context: 'notes',
    turns: [],
  };
}

function baseInput(
  signal: AbortSignal,
  overrides: Partial<SendTurnInput> = {},
): SendTurnInput {
  return {
    roomId: null,
    context: '',
    message: 'hello',
    model: 'local-model',
    profile: true,
    thinking: 'low',
    signal,
    onEvent: () => undefined,
    ...overrides,
  };
}

function serviceWith(repo: IReadyRoomRepository): IReadyRoomService {
  const container = new Container();
  container
    .bind<IReadyRoomRepository>(READY_ROOM_TOKENS.ReadyRoomRepository)
    .toConstantValue(repo);
  container
    .bind<IReadyRoomService>(READY_ROOM_TOKENS.ReadyRoomService)
    .to(ReadyRoomService);
  return container.get<IReadyRoomService>(READY_ROOM_TOKENS.ReadyRoomService);
}

describe('BrowserRoomRepository', () => {
  it('parses NDJSON across chunks, blank lines, and a final line without a newline', async () => {
    const done = { type: 'done', room: doneRoom('a') };
    const fetchMock = jest
      .fn()
      .mockResolvedValue(
        ndjsonResponse([
          '{"type":"start","id":"a"}\n{"type":"del',
          'ta","text":"Hi"}\r\n\r\n',
          JSON.stringify(done),
        ]),
      );
    globalThis.fetch = fetchMock as typeof fetch;
    const repo = new BrowserRoomRepository();
    const events: RoomEvent[] = [];
    for await (const event of repo.streamChat(
      {
        message: 'hello',
        model: 'local-model',
        profile: true,
        thinking: 'low',
      },
      new AbortController().signal,
    )) {
      events.push(event);
    }

    expect(events).toEqual([
      { type: 'start', id: 'a' },
      { type: 'delta', text: 'Hi' },
      done,
    ]);
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(fetchMock.mock.calls[0][0]).toBe('/api/chat');
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({
      Accept: 'application/x-ndjson',
      'Content-Type': 'application/json',
    });
    expect(init.cache).toBe('no-store');
    expect(init.redirect).toBe('error');
    expect(init.credentials).toBe('same-origin');
    expect(JSON.stringify(init.headers).toLowerCase()).not.toContain(
      'authorization',
    );
    expect(JSON.parse(String(init.body))).toEqual({
      message: 'hello',
      model: 'local-model',
      profile: true,
      thinking: 'low',
    });
  });

  it('reads only the error string from a non-200 JSON body', async () => {
    globalThis.fetch = jest
      .fn()
      .mockImplementation(async () =>
        jsonResponse({ error: 'Model unavailable', log: 'SECRET RAW' }, 503),
      ) as typeof fetch;
    const repo = new BrowserRoomRepository();
    await expect(repo.getState()).rejects.toThrow('Model unavailable');
    try {
      await repo.getState();
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      expect(message).toBe('Model unavailable');
      expect(message).not.toContain('SECRET');
    }
  });

  it('does not surface a raw non-JSON error body', async () => {
    globalThis.fetch = jest
      .fn()
      .mockImplementation(
        async () => new Response('raw log line', { status: 500 }),
      ) as typeof fetch;
    const repo = new BrowserRoomRepository();
    try {
      await repo.getState();
      throw new Error('expected rejection');
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      expect(message).toBe('The local service returned 500.');
      expect(message).not.toContain('raw log');
    }
  });

  it('loads state with GET and no body', async () => {
    const fetchMock = jest.fn().mockResolvedValue(
      jsonResponse({
        models: ['local-model'],
        profileAvailable: true,
        rooms: [],
      }),
    );
    globalThis.fetch = fetchMock as typeof fetch;
    const state = await new BrowserRoomRepository().getState();
    expect(state.models).toEqual(['local-model']);
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(fetchMock.mock.calls[0][0]).toBe('/api/state');
    expect(init.method).toBe('GET');
    expect(init.body).toBeUndefined();
    expect(init.headers).toEqual({ Accept: 'application/json' });
  });

  it('refuses a room id that could retarget the path', async () => {
    const fetchMock = jest.fn();
    globalThis.fetch = fetchMock as typeof fetch;
    await expect(new BrowserRoomRepository().getRoom('..')).rejects.toThrow(
      /could not be opened/,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reads a saved chat and reports a broken stream', async () => {
    const room = doneRoom('room-1');
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(jsonResponse(room))
      .mockResolvedValueOnce(new Response('not-json', { status: 200 }))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({
        ok: true,
        body: null,
      })
      .mockResolvedValueOnce({
        ok: true,
        body: {
          getReader: () => ({
            read: async () => {
              throw new Error('broken pipe');
            },
            releaseLock: () => {
              throw new Error('locked');
            },
          }),
        },
      });
    globalThis.fetch = fetchMock as typeof fetch;
    const repo = new BrowserRoomRepository();
    await expect(repo.getRoom('room-1')).resolves.toMatchObject({
      id: 'room-1',
    });
    await expect(repo.getState()).rejects.toThrow(/unreadable/);
    await expect(repo.getState()).rejects.toThrow('offline');
    const body = {
      message: 'hello',
      model: 'local-model',
      profile: true,
      thinking: 'low' as const,
    };
    const pull = async (events: AsyncIterable<RoomEvent>): Promise<void> => {
      for await (const event of events) {
        void event;
      }
    };
    await expect(
      pull(repo.streamChat(body, new AbortController().signal)),
    ).rejects.toThrow(/no body/);
    const stopped = new AbortController();
    stopped.abort();
    await expect(pull(repo.streamChat(body, stopped.signal))).rejects.toThrow(
      /aborted/i,
    );
    await expect(
      pull(repo.streamChat(body, new AbortController().signal)),
    ).rejects.toThrow(/broke before the reply finished/);
  });

  it('hides unrecognized event payloads', async () => {
    expect(() =>
      parseRoomEvent('{"type":"thought","secret":"hidden-trace"}'),
    ).toThrow(RoomRequestError);
    try {
      parseRoomEvent('{"type":"thought","secret":"hidden-trace"}');
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      expect(message).toMatch(/unrecognized/);
      expect(message).not.toContain('hidden-trace');
    }
  });

  it('parses a link suggestion and keeps only supported reading facts', () => {
    expect(
      parseRoomEvent(
        JSON.stringify({
          type: 'link-request',
          links: ['https://example.com/older'],
          byModel: true,
          secret: 'hidden-trace',
        }),
      ),
    ).toEqual({
      type: 'link-request',
      links: ['https://example.com/older'],
      byModel: true,
    });
    expect(
      parseRoomEvent(
        JSON.stringify({
          type: 'reading',
          url: 'https://example.com/older',
          secret: 'hidden-trace',
        }),
      ),
    ).toEqual({ type: 'reading', url: 'https://example.com/older' });
    expect(() =>
      parseRoomEvent(
        JSON.stringify({
          type: 'link-request',
          links: ['https://example.com/older'],
          secret: 'hidden-trace',
        }),
      ),
    ).toThrow(/unrecognized/);
    expect(
      parseRoomEvent(
        JSON.stringify({
          type: 'reading',
          url: 'https://example.com/older',
          format: 'pdf',
          pageCount: 4,
          truncated: false,
          ocrPages: [3, 3, 1, 0, '2'],
          secret: 'hidden-trace',
        }),
      ),
    ).toEqual({
      type: 'reading',
      url: 'https://example.com/older',
      format: 'pdf',
      pageCount: 4,
      truncated: false,
      ocrPages: [1, 3],
    });
    expect(
      parseRoomEvent(
        JSON.stringify({
          type: 'reading',
          url: 'https://example.com/older',
          format: 'binary',
          pageCount: 0,
          ocrPages: [],
        }),
      ),
    ).toEqual({ type: 'reading', url: 'https://example.com/older' });
    expect(() => parseRoomEvent('not-json')).toThrow(/unreadable/);
    expect(() => parseRoomEvent('null')).toThrow(/unrecognized/);
    expect(() => parseRoomState(null)).toThrow(/could not be read/);
    expect(() =>
      parseRoomState({ models: ['ok'], rooms: [{}], profileAvailable: true }),
    ).toThrow(/could not be read/);
    expect(() => parseRoom({ id: 'nope' })).toThrow(/could not be read/);
    expect(() =>
      parseRoom({
        id: 'room-1',
        title: 'T',
        updatedAt: '2026-12-13T18:00:00.000Z',
        context: '',
        turns: [null],
      }),
    ).toThrow(/could not be read/);
    expect(parseRoom(doneRoom('room-1')).id).toBe('room-1');
    expect(
      parseRoomEvent(JSON.stringify({ type: 'error', message: 'Unavailable' })),
    ).toEqual({ type: 'error', message: 'Unavailable' });
  });

  it('reads one local image from the same-origin endpoint', async () => {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const fetchMock = jest.fn().mockResolvedValue(
      new Response(bytes, {
        status: 200,
        headers: { 'Content-Type': 'image/png' },
      }),
    );
    globalThis.fetch = fetchMock as typeof fetch;
    const blob = await new BrowserRoomRepository().readLocalImage(
      '/Users/russ/Desktop/shot.png',
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/local-image');
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(init.method).toBe('POST');
    expect(init.credentials).toBe('same-origin');
    expect(init.redirect).toBe('error');
    expect(init.cache).toBe('no-store');
    expect(JSON.parse(String(init.body))).toEqual({
      path: '/Users/russ/Desktop/shot.png',
    });
    expect(JSON.stringify(init.headers).toLowerCase()).not.toContain(
      'authorization',
    );
    const headers = init.headers as Record<string, string>;
    expect(headers['Content-Type']).toBe('application/json');
    expect(headers.Accept).toContain('image/png');
    expect(blob.type).toBe('image/png');
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(bytes);
  });

  it('reads only the error string when a local image is refused', async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValue(
        jsonResponse({ error: 'Not an image', log: 'SECRET RAW' }, 400),
      );
    globalThis.fetch = fetchMock as typeof fetch;
    const repo = new BrowserRoomRepository();
    await expect(repo.readLocalImage('')).rejects.toThrow(/could not be read/);
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(
      repo.readLocalImage('/Users/russ/Desktop/shot.png'),
    ).rejects.toThrow('Not an image');
    try {
      await repo.readLocalImage('/Users/russ/Desktop/shot.png');
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      expect(message).not.toContain('SECRET');
    }
  });
});

describe('ReadyRoomService', () => {
  function fakeRepo(): jest.Mocked<IReadyRoomRepository> {
    return {
      getState: jest.fn(),
      getRoom: jest.fn(),
      readLocalImage: jest
        .fn<Promise<Blob>, [string, AbortSignal?]>()
        .mockRejectedValue(new Error('unexpected local read')),
      streamChat: jest.fn(async function* (
        body: TurnRequest,
        signal: AbortSignal,
      ) {
        if (signal.aborted === true) {
          throw new DOMException('aborted', 'AbortError');
        }
        const id = body.id ?? 'room-new';
        yield { type: 'start' as const, id };
        yield {
          type: 'done' as const,
          room: {
            id,
            title: 'T',
            updatedAt: '2026-12-13T18:00:00.000Z',
            context: body.context ?? '',
            turns: [],
          },
        };
      }),
    };
  }

  it('sends context only when starting a chat, and trims it', async () => {
    const repo = fakeRepo();
    const service = serviceWith(repo);
    const signal = new AbortController().signal;
    await service.sendTurn(
      baseInput(signal, { context: '  notes  ', message: '  hello  ' }),
    );
    const created = repo.streamChat.mock.calls[0][0];
    expect(created).toEqual({
      message: 'hello',
      model: 'local-model',
      profile: true,
      thinking: 'low',
      context: 'notes',
    });
    expect(Object.prototype.hasOwnProperty.call(created, 'id')).toBe(false);

    await service.sendTurn(
      baseInput(signal, {
        roomId: 'room-9',
        context: 'x'.repeat(5000),
        message: 'next',
      }),
    );
    const continued = repo.streamChat.mock.calls[1][0];
    expect(continued.id).toBe('room-9');
    expect(continued.message).toBe('next');
    expect(Object.prototype.hasOwnProperty.call(continued, 'context')).toBe(
      false,
    );
  });

  it('does not post an empty, overlong message, or overlong new-chat context', async () => {
    const repo = fakeRepo();
    const service = serviceWith(repo);
    const signal = new AbortController().signal;
    const empty = await service.sendTurn(baseInput(signal, { message: '   ' }));
    const longMessage = await service.sendTurn(
      baseInput(signal, { message: 'a'.repeat(10001) }),
    );
    const longContext = await service.sendTurn(
      baseInput(signal, { context: 'c'.repeat(4001) }),
    );
    expect(empty.error).toMatch(/Write a message/);
    expect(longMessage.error).toMatch(/10000/);
    expect(longContext.error).toMatch(/4000/);
    expect(repo.streamChat).not.toHaveBeenCalled();
  });

  it('allows 10000 characters and 4000 of context', async () => {
    const repo = fakeRepo();
    const service = serviceWith(repo);
    const signal = new AbortController().signal;
    const result = await service.sendTurn(
      baseInput(signal, {
        message: 'm'.repeat(10000),
        context: 'c'.repeat(4000),
      }),
    );
    expect(result.error).toBeNull();
    expect(repo.streamChat.mock.calls[0][0].message.length).toBe(10000);
    expect(repo.streamChat.mock.calls[0][0].context?.length).toBe(4000);
  });

  it('reloads after a start id when the signal aborts, without that signal', async () => {
    let release: (error: unknown) => void = () => undefined;
    const repo = fakeRepo();
    repo.streamChat.mockImplementation(async function* (_body, signal) {
      yield { type: 'start', id: 'room-9' };
      yield { type: 'delta', text: 'partial' };
      await new Promise((_resolve, reject) => {
        release = reject;
        if (signal.aborted === true) {
          reject(new DOMException('aborted', 'AbortError'));
        }
      });
    });
    repo.getRoom.mockImplementation(async (id, signal) => {
      expect(id).toBe('room-9');
      expect(signal).toBeUndefined();
      return {
        id: 'room-9',
        title: 'Partial',
        updatedAt: '2026-12-13T18:00:00.000Z',
        context: '',
        turns: [
          {
            message: 'hello',
            answer: 'saved-partial',
            model: 'local-model',
            profile: true,
            thinking: 'low',
            status: 'stopped',
            createdAt: '2026-12-13T18:00:00.000Z',
          },
        ],
      };
    });
    const service = serviceWith(repo);
    const controller = new AbortController();
    const pending = service.sendTurn(
      baseInput(controller.signal, {
        onEvent: (event) => {
          if (event.type === 'delta') controller.abort();
        },
      }),
    );
    release(new DOMException('aborted', 'AbortError'));
    const result = await pending;
    expect(result.aborted).toBe(true);
    expect(result.room?.turns[0]?.answer).toBe('saved-partial');
    expect(result.error).toBeNull();
    expect(repo.getRoom).toHaveBeenCalledTimes(1);
  });

  it('does not reload when abort happens before a start id', async () => {
    let started: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      started = resolve;
    });
    const repo = fakeRepo();
    repo.streamChat.mockImplementation(async function* (_body, signal) {
      started();
      await new Promise((_resolve, reject) => {
        if (signal.aborted === true) {
          reject(new DOMException('aborted', 'AbortError'));
          return;
        }
        signal.addEventListener('abort', () => {
          reject(new DOMException('aborted', 'AbortError'));
        });
      });
    });
    const service = serviceWith(repo);
    const controller = new AbortController();
    const pending = service.sendTurn(baseInput(controller.signal));
    await gate;
    controller.abort();
    const result = await pending;
    expect(result.aborted).toBe(true);
    expect(result.room).toBeNull();
    expect(result.roomId).toBeNull();
    expect(repo.getRoom).not.toHaveBeenCalled();
  });

  it('surfaces a stream error and still reloads the room', async () => {
    const repo = fakeRepo();
    repo.streamChat.mockImplementation(async function* () {
      yield { type: 'start', id: 'room-3' };
      yield { type: 'error', message: 'The model stopped.' };
    });
    repo.getRoom.mockResolvedValue({
      id: 'room-3',
      title: 'Failed',
      updatedAt: '2026-12-13T18:00:00.000Z',
      context: '',
      turns: [],
    });
    const events: RoomEvent[] = [];
    const result = await serviceWith(repo).sendTurn(
      baseInput(new AbortController().signal, {
        onEvent: (event) => events.push(event),
      }),
    );
    expect(result.error).toBe('The model stopped.');
    expect(result.aborted).toBe(false);
    expect(result.started).toBe(true);
    expect(result.room?.id).toBe('room-3');
    expect(events.map((event) => event.type)).toEqual(['start', 'error']);
  });

  it('posts one screenshot and the checked links, including on an existing chat', async () => {
    const repo = fakeRepo();
    const service = serviceWith(repo);
    const signal = new AbortController().signal;
    const screenshot = Buffer.from([0xff, 0xd8, 0xff, 0xff, 0xd9]).toString(
      'base64',
    );
    const url = 'https://example.com/docs';
    await service.sendTurn(
      baseInput(signal, {
        roomId: 'room-9',
        context: 'ignored on continue',
        message: `See ${url}`,
        screenshot,
        links: [url],
      }),
    );
    expect(repo.streamChat.mock.calls[0][0]).toEqual({
      id: 'room-9',
      message: `See ${url}`,
      model: 'local-model',
      profile: true,
      thinking: 'low',
      screenshot,
      links: [url],
    });
  });

  it('refuses extra links and a bad screenshot before posting', async () => {
    const repo = fakeRepo();
    const service = serviceWith(repo);
    const signal = new AbortController().signal;
    const links = [1, 2, 3, 4].map((n) => `https://example.com/p${n}`);
    const tooMany = await service.sendTurn(
      baseInput(signal, { message: links.join(' '), links }),
    );
    const missing = await service.sendTurn(
      baseInput(signal, {
        message: 'No link here',
        links: ['https://example.com/missing'],
      }),
    );
    const badShot = await service.sendTurn(
      baseInput(signal, { screenshot: '/9j/not-a-jpeg' }),
    );
    expect(tooMany.error).toMatch(/at most 3/);
    expect(tooMany.started).toBe(false);
    expect(missing.error).toMatch(/appear in this message/);
    expect(badShot.error).toMatch(/could not be sent/);
    expect(repo.streamChat).not.toHaveBeenCalled();
  });

  it('does not reload an existing chat when the turn fails before start', async () => {
    const repo = fakeRepo();
    repo.streamChat.mockImplementation(async function* () {
      yield { type: 'error', message: 'Link 1: Unavailable.' };
    });
    const result = await serviceWith(repo).sendTurn(
      baseInput(new AbortController().signal, {
        roomId: 'room-9',
        message: 'See https://example.com/docs',
      }),
    );
    expect(result.started).toBe(false);
    expect(result.room).toBeNull();
    expect(result.roomId).toBe('room-9');
    expect(result.error).toBe('Link 1: Unavailable.');
    expect(repo.getRoom).not.toHaveBeenCalled();
  });

  it('does not reload an existing chat when stop happens before start', async () => {
    let started: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      started = resolve;
    });
    const repo = fakeRepo();
    repo.streamChat.mockImplementation(async function* (_body, signal) {
      started();
      await new Promise((_resolve, reject) => {
        if (signal.aborted === true) {
          reject(new DOMException('aborted', 'AbortError'));
          return;
        }
        signal.addEventListener('abort', () => {
          reject(new DOMException('aborted', 'AbortError'));
        });
      });
    });
    const service = serviceWith(repo);
    const controller = new AbortController();
    const pending = service.sendTurn(
      baseInput(controller.signal, { roomId: 'room-9' }),
    );
    await gate;
    controller.abort();
    const result = await pending;
    expect(result.aborted).toBe(true);
    expect(result.started).toBe(false);
    expect(result.room).toBeNull();
    expect(result.roomId).toBe('room-9');
    expect(repo.getRoom).not.toHaveBeenCalled();
  });

  it('posts several screenshots, folds one, and allows an image without text', async () => {
    const repo = fakeRepo();
    const service = serviceWith(repo);
    const signal = new AbortController().signal;
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xff, 0xd9]).toString('base64');
    await service.sendTurn(
      baseInput(signal, { message: '   ', screenshot: jpeg }),
    );
    expect(repo.streamChat.mock.calls[0]?.[0]).toEqual({
      message: '',
      model: 'local-model',
      profile: true,
      thinking: 'low',
      screenshot: jpeg,
    });
    await service.sendTurn(
      baseInput(signal, { message: 'two', screenshots: [jpeg] }),
    );
    expect(repo.streamChat.mock.calls[1]?.[0]).toEqual({
      message: 'two',
      model: 'local-model',
      profile: true,
      thinking: 'low',
      screenshot: jpeg,
    });
    await service.sendTurn(
      baseInput(signal, { message: 'many', screenshots: [jpeg, jpeg] }),
    );
    expect(repo.streamChat.mock.calls[2]?.[0]).toEqual({
      message: 'many',
      model: 'local-model',
      profile: true,
      thinking: 'low',
      screenshots: [jpeg, jpeg],
    });
    const both = await service.sendTurn(
      baseInput(signal, {
        screenshot: jpeg,
        screenshots: [jpeg, jpeg],
      }),
    );
    const five = await service.sendTurn(
      baseInput(signal, { screenshots: [jpeg, jpeg, jpeg, jpeg, jpeg] }),
    );
    expect(both.error).toMatch(/not both/);
    expect(five.error).toMatch(/at most 4/);
    expect(repo.streamChat).toHaveBeenCalledTimes(3);
  });

  it('returns a link suggestion without reloading or finishing the reply', async () => {
    const repo = fakeRepo();
    const events: RoomEvent[] = [];
    repo.streamChat.mockImplementation(async function* () {
      yield { type: 'reading', url: 'https://example.com/older' };
      yield {
        type: 'link-request',
        links: ['https://example.com/older'],
        byModel: true,
      };
    });
    const result = await serviceWith(repo).sendTurn(
      baseInput(new AbortController().signal, {
        roomId: 'room-9',
        message: 'continue',
        onEvent: (event) => events.push(event),
      }),
    );
    expect(events).toEqual([
      { type: 'reading', url: 'https://example.com/older' },
      {
        type: 'link-request',
        links: ['https://example.com/older'],
        byModel: true,
      },
    ]);
    expect(result.started).toBe(false);
    expect(result.error).toBeNull();
    expect(result.room).toBeNull();
    expect(result.linkRequest).toEqual({
      links: ['https://example.com/older'],
      byModel: true,
    });
    expect(repo.getRoom).not.toHaveBeenCalled();
  });

  it('approves an earlier link and can skip without posting links', async () => {
    const repo = fakeRepo();
    const service = serviceWith(repo);
    const signal = new AbortController().signal;
    const older = 'https://example.com/older';
    await service.sendTurn(
      baseInput(signal, {
        message: 'continue',
        links: [older],
        linkDecision: 'approve',
      }),
    );
    await service.sendTurn(
      baseInput(signal, {
        message: 'continue',
        links: [older],
        linkDecision: 'manual',
      }),
    );
    await service.sendTurn(
      baseInput(signal, {
        message: `See ${older}`,
        links: [older],
        linkDecision: 'skip',
      }),
    );
    expect(repo.streamChat.mock.calls[0]?.[0]).toEqual({
      message: 'continue',
      model: 'local-model',
      profile: true,
      thinking: 'low',
      links: [older],
      linkDecision: 'approve',
    });
    expect(repo.streamChat.mock.calls[1]?.[0]).toEqual({
      message: 'continue',
      model: 'local-model',
      profile: true,
      thinking: 'low',
      links: [older],
      linkDecision: 'manual',
    });
    expect(repo.streamChat.mock.calls[2]?.[0]).toEqual({
      message: `See ${older}`,
      model: 'local-model',
      profile: true,
      thinking: 'low',
      linkDecision: 'skip',
    });
  });

  it('forwards a reading line and keeps a pre-start failure from reloading', async () => {
    const repo = fakeRepo();
    const events: RoomEvent[] = [];
    repo.streamChat.mockImplementation(async function* () {
      yield { type: 'reading', url: 'https://example.com/a' };
      yield { type: 'error', message: 'Unavailable' };
    });
    const result = await serviceWith(repo).sendTurn(
      baseInput(new AbortController().signal, {
        roomId: 'room-9',
        onEvent: (event) => events.push(event),
      }),
    );
    expect(events.map((event) => event.type)).toEqual(['reading', 'error']);
    expect(result.started).toBe(false);
    expect(result.error).toBe('Unavailable');
    expect(result.linkRequest).toBeNull();
    expect(repo.getRoom).not.toHaveBeenCalled();
  });

  it('does not read a local image until a path is given', async () => {
    const repo = fakeRepo();
    const service = serviceWith(repo);
    await expect(service.readLocalImage('')).rejects.toThrow(
      /could not be read/,
    );
    expect(repo.readLocalImage).not.toHaveBeenCalled();
    repo.readLocalImage.mockResolvedValue(new Blob(['png']));
    await service.readLocalImage('/Users/russ/Desktop/shot.png');
    expect(repo.readLocalImage).toHaveBeenCalledWith(
      '/Users/russ/Desktop/shot.png',
      undefined,
    );
  });

  it('refuses an unconfirmed page list and a bad image in a set', async () => {
    const repo = fakeRepo();
    const service = serviceWith(repo);
    const signal = new AbortController().signal;
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xff, 0xd9]).toString('base64');
    const empty = await service.sendTurn(
      baseInput(signal, { linkDecision: 'approve' }),
    );
    const duplicate = await service.sendTurn(
      baseInput(signal, {
        message: 'continue',
        links: ['https://example.com/a', 'https://example.com/a'],
        linkDecision: 'manual',
      }),
    );
    const bad = await service.sendTurn(
      baseInput(signal, { screenshots: [jpeg, 'not-a-jpeg'] }),
    );
    const tooMany = await service.sendTurn(
      baseInput(signal, {
        message: 'continue',
        links: [1, 2, 3, 4].map((n) => `https://example.com/${n}`),
        linkDecision: 'approve',
      }),
    );
    const noModel = await service.sendTurn(baseInput(signal, { model: '   ' }));
    expect(empty.error).toMatch(/Choose the pages/);
    expect(duplicate.error).toMatch(/could not be confirmed/);
    expect(bad.error).toMatch(/could not be sent/);
    expect(tooMany.error).toMatch(/at most 3/);
    expect(noModel.error).toMatch(/Choose a model/);
    expect(repo.streamChat).not.toHaveBeenCalled();
  });

  it('reports a reply that ends before start and a thrown stream', async () => {
    const repo = fakeRepo();
    repo.streamChat.mockImplementationOnce(async function* () {
      yield* [];
    });
    const ended = await serviceWith(repo).sendTurn(
      baseInput(new AbortController().signal),
    );
    expect(ended.started).toBe(false);
    expect(ended.error).toMatch(/ended before it finished/);
    expect(repo.getRoom).not.toHaveBeenCalled();

    repo.streamChat.mockImplementationOnce(() => {
      throw new Error('socket down');
    });
    const thrown = await serviceWith(repo).sendTurn(
      baseInput(new AbortController().signal, { roomId: 'room-9' }),
    );
    expect(thrown.started).toBe(false);
    expect(thrown.error).toBe('socket down');
    expect(repo.getRoom).not.toHaveBeenCalled();
  });
});

describe('Ready Room display helpers', () => {
  it('formats stats without inventing missing memory', () => {
    expect(
      formatTurnStats({
        input: 12,
        output: 4,
        seconds: 1.5,
        tokensPerSecond: 2.7,
        memoryBytes: 1048576,
        omitted: 2,
      }),
    ).toBe('12 in · 4 out · 1.5 s · 2.7 tok/s · 1 MB · 2 omitted');
    expect(
      formatTurnStats({
        input: 1,
        output: 1,
        seconds: 2,
        tokensPerSecond: 0.5,
        omitted: 0,
      }),
    ).toBe('1 in · 1 out · 2 s · 0.5 tok/s · 0 omitted');
    expect(formatTurnStats(undefined)).toBeNull();
    expect(formatBytes(1536)).toBe('1.5 KB');
  });

  it('sticks to the bottom only inside the threshold', () => {
    expect(
      shouldStickToBottom({
        scrollHeight: 200,
        scrollTop: 120,
        clientHeight: 80,
      }),
    ).toBe(true);
    expect(
      shouldStickToBottom({
        scrollHeight: 200,
        scrollTop: 0,
        clientHeight: 80,
      }),
    ).toBe(false);
  });

  it('builds an export anchor and refreshes history in place', () => {
    expect(roomExportHref('room-1')).toBe('/api/rooms/room-1/export');
    expect(roomExportHref('a b')).toBe('/api/rooms/a%20b/export');
    expect(roomExportHref('..')).toBeNull();
    expect(isSafeRoomId('room/1')).toBe(false);
    const updated = upsertSummary(
      [
        { id: 'a', title: 'Old', updatedAt: '2026-12-01T00:00:00.000Z' },
        { id: 'b', title: 'B', updatedAt: '2026-12-02T00:00:00.000Z' },
      ],
      { id: 'a', title: 'New', updatedAt: '2026-12-13T00:00:00.000Z' },
    );
    expect(updated.map((room) => room.id)).toEqual(['a', 'b']);
    expect(updated[0]?.title).toBe('New');
    const added = upsertSummary(updated, {
      id: 'c',
      title: 'C',
      updatedAt: '2026-12-14T00:00:00.000Z',
    });
    expect(added[0]?.id).toBe('c');
  });
});
