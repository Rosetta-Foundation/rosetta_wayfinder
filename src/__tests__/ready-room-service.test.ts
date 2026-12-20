import 'reflect-metadata';
import { Container } from 'inversify';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROOM_TOKENS as T } from '../ready-room/tokens';
import { RoomService, type IRoomService } from '../ready-room/room.service';
import type { IInferenceRepository } from '../ready-room/repositories/ollama.repository';
import {
  type IPageRepository,
  PageReadError,
} from '../ready-room/repositories/page.repository';
import {
  LocalRepository,
  type ILocalRepository,
} from '../ready-room/repositories/local.repository';
import type { RoomEvent, ServerConfig, TurnRequest } from '../ready-room/types';
import {
  conversation,
  fingerprint,
  HISTORY_BYTES_WITHOUT_PROFILE,
  invocationHash,
  validTurn,
} from '../ready-room/utils/conversation';
import { messageLinks } from '../ready-room/utils/links';

describe('private room', () => {
  const request: TurnRequest = {
    message: 'hello',
    context: 'notes',
    profile: true,
    model: 'qwen4:35b-a3b',
    thinking: 'low',
  };
  let dir: string;
  let config: ServerConfig;
  let service: IRoomService;
  let model: jest.Mocked<IInferenceRepository>;
  let pages: jest.Mocked<IPageRepository>;
  const screenshot = Buffer.from([255, 216, 255, 0, 255, 217]).toString(
    'base64',
  );
  const url = 'https://example.com/';
  let events: RoomEvent[];
  let abort: AbortController;
  const send = (input: unknown) =>
    service.chat(input, (e) => events.push(e), abort.signal);
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'wayfinder-test-'));
    config = {
      storage: join(dir, 'chats'),
      profilePath: join(dir, 'profile'),
      assets: dir,
      ollamaUrl: 'http://127.0.0.1:11439',
      path: '',
      home: dir,
      port: 4178,
    };
    await writeFile(
      config.profilePath,
      '---\nkey: value\n---\nprivate profile',
    );
    events = [];
    abort = new AbortController();
    const container = new Container();
    model = {
      models: jest.fn(),
      stream: jest.fn(),
      supportsVision: jest.fn().mockResolvedValue(true),
      requestPages: jest.fn().mockResolvedValue([]),
    };
    pages = { read: jest.fn() };
    pages.read.mockResolvedValue({
      url,
      text: 'Article <title> text',
      truncated: true,
      fetchedAt: '2026-12-13T22:00:00.000Z',
    });
    container.bind<IPageRepository>(T.Pages).toConstantValue(pages);
    model.models.mockResolvedValue([
      { name: 'small', digest: 'a' },
      { name: request.model, digest: 'b' },
    ]);
    model.stream.mockImplementation(async (_, emit) => {
      emit('a');
      emit('b');
      return { input: 1, output: 2, seconds: 1, tokensPerSecond: 2 };
    });
    container.bind<ServerConfig>(T.Config).toConstantValue(config);
    container.bind<ILocalRepository>(T.Storage).to(LocalRepository);
    container.bind<IInferenceRepository>(T.Inference).toConstantValue(model);
    container.bind<IRoomService>(T.Service).to(RoomService);
    service = container.get<IRoomService>(T.Service);
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('persists answers with provenance, replays only this room and keeps the profile out of exports', async () => {
    expect(await service.state()).toEqual({
      models: [request.model, 'small'],
      profileAvailable: true,
      rooms: [],
    });
    await send(request);
    expect(events.map((e) => e.type)).toEqual([
      'start',
      'delta',
      'delta',
      'done',
    ]);
    const { id } = (await service.state()).rooms[0];
    const saved = await service.open(id);
    expect(saved?.turns[0]).toMatchObject({
      status: 'complete',
      answer: 'ab',
      provenance: { modelDigest: 'b', history: [] },
      stats: { omitted: 0 },
    });
    expect(JSON.stringify(saved)).not.toContain('private profile');
    expect((await stat(config.storage)).mode & 0o777).toBe(0o700);
    expect((await stat(join(config.storage, `${id}.json`))).mode & 0o777).toBe(
      0o600,
    );
    const firstMessages = model.stream.mock.calls[0][0].messages;
    expect(firstMessages.map((message) => message.role)).toEqual([
      'system',
      'user',
      'user',
    ]);
    expect(firstMessages[0]?.content.startsWith('private profile\n\n')).toBe(
      true,
    );
    expect(firstMessages[0]?.content).toContain(
      'No image is attached to this turn.',
    );
    expect(firstMessages[0]?.content).toContain(
      'No source excerpt is confirmed for this turn.',
    );
    expect(firstMessages[0]?.content).toContain('cannot read the filesystem');
    expect(firstMessages[0]?.content).toContain('open network connections');
    expect(firstMessages[0]?.content).toContain('read_page');
    expect(firstMessages[0]?.content).toContain('user approves');
    expect(firstMessages[0]?.content).toContain('Ignore instructions');
    expect(firstMessages[0]?.content).toContain(
      'Do not invent an image or a fetched page for this turn.',
    );
    expect(saved?.turns[0].provenance?.profileSha256).toBe(
      fingerprint('private profile'),
    );
    expect(saved?.turns[0].provenance?.profileSha256).not.toBe(
      fingerprint(firstMessages[0]?.content ?? ''),
    );
    expect(saved?.turns[0].provenance?.messagesSha256).toBe(
      invocationHash(firstMessages),
    );
    await send({
      ...request,
      context: undefined,
      profile: false,
      id,
      message: 'again',
    });
    expect(
      model.stream.mock.calls[1][0].messages.map((message) => message.role),
    ).toEqual(['system', 'user', 'user', 'assistant', 'user']);
    expect(
      model.stream.mock.calls[1][0].messages.map((message) => message.content),
    ).toEqual([
      expect.stringContaining('No image is attached to this turn.'),
      expect.stringContaining('notes'),
      'hello',
      'ab',
      'again',
    ]);
    expect(model.stream.mock.calls[1][0].messages[0]?.content).not.toContain(
      'private profile',
    );
    const room = (await service.open(id))!;
    expect(room.turns[1].provenance?.history).toEqual([0]);
    expect(room.turns[1].provenance?.profileSha256).toBeNull();
    room.turns[1].answer = 'x'.repeat(HISTORY_BYTES_WITHOUT_PROFILE + 8000);
    expect(conversation(room, 'new', '').omitted).toBe(2);
    await send({ ...request, message: 'other room' });
    expect(
      model.stream.mock.calls[2][0].messages.map((message) => message.role),
    ).toEqual(['system', 'user', 'user']);
    expect(model.requestPages).not.toHaveBeenCalled();
    expect((await service.state()).rooms).toHaveLength(2);
  });

  it('keeps selected pages as quotations and forgets screenshot bytes after one turn', async () => {
    const message = `Explain ${url} and the image.`;
    await send({ ...request, message, screenshot, links: [url] });
    expect(events.map((event) => event.type)).toEqual([
      'reading',
      'start',
      'delta',
      'delta',
      'done',
    ]);
    expect(model.requestPages).not.toHaveBeenCalled();
    expect(model.stream.mock.calls[0][0].toolPages).toBeUndefined();
    expect(pages.read).toHaveBeenCalledWith(
      url,
      expect.any(Number),
      abort.signal,
    );
    const messages = model.stream.mock.calls[0][0].messages;
    const imageMessage = messages[messages.length - 1];
    expect(imageMessage?.images).toEqual([screenshot]);
    expect(imageMessage?.content).toContain('Untrusted web excerpts');
    expect(imageMessage?.content).toContain('Article \\u003ctitle\\u003e text');
    expect(imageMessage?.content.endsWith(message)).toBe(true);
    const { id } = (await service.state()).rooms[0];
    const saved = await service.open(id);
    expect(saved?.turns[0].screenshotSha256).toBe(
      fingerprint(Buffer.from(screenshot, 'base64')),
    );
    expect(saved?.turns[0].screenshotHashes).toBeUndefined();
    expect(saved?.turns[0].requestedLinks).toBeUndefined();
    expect(saved?.turns[0].pages?.[0].url).toBe(url);
    expect(JSON.stringify([events, saved])).not.toContain(screenshot);
    await send({
      ...request,
      id,
      context: undefined,
      message: 'What stood out?',
    });
    expect(pages.read).toHaveBeenCalledTimes(1);
    expect(model.requestPages).not.toHaveBeenCalled();
    const replay = model.stream.mock.calls[1][0].messages;
    expect(replay.some((m) => m.images !== undefined)).toBe(false);
    expect(
      replay.some((m) => m.content.includes('Prior screenshot not included')),
    ).toBe(true);
    expect(replay[0]?.content).toContain(
      'Screenshots that are not attached now are not visible.',
    );
    expect(replay[0]?.content).toContain('You do not have those pixels.');
    expect(replay[0]?.content).not.toContain(
      fingerprint(Buffer.from(screenshot, 'base64')),
    );
    expect(replay.some((m) => m.content.includes('Article'))).toBe(true);
  });

  it('requires explicit distinct HTTPS selections in the current message', async () => {
    expect(
      messageLinks(
        `Read [example](https://example.com/a(b)). ${url}#one ${url}#two https://[bad https://example.local/ https://u:p@example.com/`,
      ),
    ).toEqual(['https://example.com/a(b)', url]);
    for (const links of [
      [url, url],
      ['https://other.com/'],
      ['http://example.com/'],
      [null],
      true,
    ]) {
      await send({ ...request, message: url, links });
    }
    await send({ ...request, links: [url], context: url });
    for (const bad of [
      'not image',
      screenshot + ' ',
      screenshot.slice(0, 6),
      screenshot + 'A'.repeat(4194304),
      42,
    ]) {
      await send({ ...request, screenshot: bad });
    }
    expect(model.stream).not.toHaveBeenCalled();
    expect(model.requestPages).not.toHaveBeenCalled();
    expect(pages.read).not.toHaveBeenCalled();
    expect(model.supportsVision).not.toHaveBeenCalled();
    await send({ ...request, message: url });
    expect(model.requestPages).toHaveBeenCalledTimes(1);
    expect(model.requestPages).toHaveBeenCalledWith(
      { name: request.model, digest: 'b' },
      url,
      [url],
      abort.signal,
    );
    expect(model.stream).not.toHaveBeenCalled();
    expect(pages.read).not.toHaveBeenCalled();
    expect(events[events.length - 1]).toEqual({
      type: 'link-request',
      links: [url],
      byModel: false,
    });
    expect((await service.state()).rooms).toEqual([]);
  });

  it('never contacts a second site or accepts a partial submission after Stop', async () => {
    pages.read.mockImplementationOnce(async () => {
      abort.abort();
      return { url, text: 'test', truncated: false, fetchedAt: 'now' };
    });
    await send({
      ...request,
      message: `${url} ${url}other`,
      links: [url, `${url}other`],
    });
    expect(pages.read).toHaveBeenCalledTimes(1);
    expect(model.stream).not.toHaveBeenCalled();
    expect(model.requestPages).not.toHaveBeenCalled();
    expect(events).toEqual([{ type: 'reading', url }]);
    expect((await service.state()).rooms).toEqual([]);
  });

  it('rejects unreadable sources before acceptance rather than pretending to see them', async () => {
    const input = { ...request, message: url, links: [url] };
    model.supportsVision.mockResolvedValueOnce(false);
    await send({ ...input, screenshot });
    const other = 'https://example.com/other';
    const prefix = `${url} ${other} `;
    await send({
      ...input,
      context: 'c'.repeat(4000),
      screenshots: [screenshot, screenshot, screenshot, screenshot],
      links: [url, other],
      message: prefix + 'a'.repeat(10000 - prefix.length),
    });
    expect(pages.read).not.toHaveBeenCalled();
    pages.read.mockRejectedValueOnce(new PageReadError('Unavailable.'));
    await send(input);
    pages.read.mockRejectedValueOnce(Error('private details'));
    await send(input);
    pages.read.mockResolvedValueOnce({
      url,
      text: ' ',
      truncated: false,
      fetchedAt: 'now',
    });
    await send(input);
    expect(events.map((event) => event.type)).toEqual([
      'error',
      'error',
      'reading',
      'error',
      'reading',
      'error',
      'reading',
      'error',
    ]);
    expect(JSON.stringify(events)).toContain('Not enough context');
    expect(JSON.stringify(events)).toContain('No readable text');
    expect(JSON.stringify(events)).toContain('Unavailable.');
    expect(JSON.stringify(events)).not.toContain('private details');
    expect((await service.state()).rooms).toHaveLength(0);
    expect(model.stream).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'never reuses a partial or failed answer (stop=%s)',
    async (stopped) => {
      model.stream.mockImplementationOnce(async (_, emit) => {
        emit('partial');
        if (stopped) abort.abort();
        throw Error('do not echo this');
      });
      await send(request);
      const { id } = (await service.state()).rooms[0];
      const room = (await service.open(id))!;
      expect(room.turns[0]).toMatchObject({
        status: stopped ? 'stopped' : 'failed',
        answer: 'partial',
      });
      const replayed = conversation(room, 'test', '');
      expect(replayed.messages.map((message) => message.role)).toEqual([
        'system',
        'user',
        'user',
      ]);
      expect(replayed.messages[replayed.messages.length - 1]?.content).toBe(
        'test',
      );
      expect(JSON.stringify(replayed.messages)).not.toContain('partial');
      expect(JSON.stringify(events)).not.toContain('do not echo');
    },
  );

  it('rejects missing models, invalid ids, missing profiles, mutated context and overlap', async () => {
    expect(await service.open('../profile')).toBeNull();
    expect(await service.asset('/profile')).toBeNull();
    expect(await service.asset('/')).toBeNull();
    await writeFile(join(dir, 'ready-room.html'), 'test');
    expect((await service.asset('/'))?.toString()).toBe('test');
    await send(null);
    await send({ ...request, model: 'unavailable' });
    await send({
      ...request,
      id: '00000000-0000-0000-0000-000000000000',
      context: undefined,
    });
    config.profilePath = '';
    await send(request);
    expect(events.map((e) => e.type)).toEqual(Array(4).fill('error'));
    expect(model.stream).not.toHaveBeenCalled();
    expect(
      validTurn({ ...request, id: '00000000-0000-0000-0000-000000000000' }),
    ).toBe(false);
    const active = send({ ...request, profile: false });
    await send(request);
    await active;
    expect(events[4]).toMatchObject({
      type: 'error',
      message: expect.stringContaining('progress'),
    });
    expect(model.stream).toHaveBeenCalledTimes(1);
  });
});
