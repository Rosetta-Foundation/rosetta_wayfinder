import 'reflect-metadata';
import { Container } from 'inversify';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { type AddressInfo } from 'node:net';
import { once, EventEmitter } from 'node:events';
import * as processes from 'node:child_process';
import { ROOM_TOKENS as T } from '../ready-room/tokens';
import type { ServerConfig } from '../ready-room/types';
import {
  CHAT_REQUEST_BYTE_CAP,
  LOCAL_IMAGE_REQUEST_BYTE_CAP,
  RoomHandler,
  type IRoomHandler,
} from '../ready-room/room.handler';
import {
  LOCAL_IMAGE_ERROR,
  type IImageService,
} from '../ready-room/image.service';
import type { IRoomService } from '../ready-room/room.service';
import {
  RuntimeRepository,
  type IRuntimeRepository,
} from '../ready-room/repositories/runtime.repository';

jest.mock('node:child_process', () => ({ spawn: jest.fn() }));

describe('Ready Room listeners', () => {
  let container: Container;
  let config: ServerConfig;
  beforeEach(() => {
    container = new Container();
    config = {
      storage: '',
      profilePath: '',
      assets: '',
      ollamaUrl: 'http://127.0.0.1:11439',
      path: '',
      home: '',
      port: 0,
    };
    container.bind<ServerConfig>(T.Config).toConstantValue(config);
  });
  describe('browser requests', () => {
    let server: Server;
    let base: string;
    let service: jest.Mocked<IRoomService>;
    let images: jest.Mocked<IImageService>;
    let handler: IRoomHandler;
    let runtime: jest.Mocked<IRuntimeRepository>;
    beforeEach(async () => {
      service = {
        state: jest.fn(),
        open: jest.fn(),
        asset: jest.fn(),
        chat: jest.fn(),
      };
      images = { open: jest.fn() };
      runtime = { start: jest.fn(), stop: jest.fn() };
      container.bind<IRoomService>(T.Service).toConstantValue(service);
      container.bind<IImageService>(T.ImageService).toConstantValue(images);
      container.bind<IRuntimeRepository>(T.Runtime).toConstantValue(runtime);
      container.bind<IRoomHandler>(T.Handler).to(RoomHandler);
      handler = container.get<IRoomHandler>(T.Handler);
      server = createServer((req, res) => {
        void handler.handle(req, res);
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      config.port = (server.address() as AddressInfo).port;
      base = `http://127.0.0.1:${config.port}`;
    });
    afterEach(async () => {
      server.close();
      server.closeAllConnections();
      await once(server, 'close');
    });
    const post = (body: string, origin = base) =>
      fetch(base + '/api/chat', {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body,
      });
    it('requires a same-origin JSON document before dispatching', async () => {
      expect(CHAT_REQUEST_BYTE_CAP).toBe(16 * 1024 * 1024 + 100000);
      expect((await post('{}', 'http://other.invalid')).status).toBe(403);
      expect(
        (await fetch(base + '/api/chat', { method: 'POST', body: '{}' }))
          .status,
      ).toBe(403);
      expect((await post('not JSON')).status).toBe(400);
      expect((await post('x'.repeat(4 * 1024 * 1024 + 100001))).status).toBe(
        400,
      );
      expect((await post('x'.repeat(CHAT_REQUEST_BYTE_CAP + 1))).status).toBe(
        413,
      );
      expect(
        (await fetch(base + '/api/state', { method: 'POST' })).status,
      ).toBe(405);
      expect(service.chat).not.toHaveBeenCalled();
      service.chat.mockImplementation(async (input, emit) => {
        expect(input).toEqual({ message: 'hello' });
        emit({ type: 'start', id: 'a' });
        emit({ type: 'delta', text: 'first\nsecond' });
      });
      expect(await (await post('{"message":"hello"}')).text()).toBe(
        '{"type":"start","id":"a"}\n{"type":"delta","text":"first\\nsecond"}\n',
      );
      service.chat.mockResolvedValueOnce(undefined);
      const large = { message: 'image', screenshot: 'A'.repeat(150000) };
      expect((await post(JSON.stringify(large))).status).toBe(200);
      expect(service.chat.mock.calls[1][0]).toEqual(large);
      expect(images.open).not.toHaveBeenCalled();
    }, 60000);
    const postImage = (
      body: string,
      origin = base,
      contentType = 'application/json',
    ) =>
      fetch(base + '/api/local-image', {
        method: 'POST',
        headers: { origin, 'content-type': contentType },
        body,
      });
    it('previews one posted local image and ignores paths that were only mentioned', async () => {
      expect(LOCAL_IMAGE_REQUEST_BYTE_CAP).toBe(8192);
      service.chat.mockResolvedValue(undefined);
      await post(
        JSON.stringify({ message: '/Users/ada/Desktop/secret.png ~/x.png' }),
      );
      expect(images.open).not.toHaveBeenCalled();
      expect((await fetch(base + '/api/local-image')).status).toBe(405);
      expect(
        (
          await fetch(base + '/api/local-image?path=/etc/passwd', {
            method: 'POST',
            headers: {
              origin: base,
              'content-type': 'application/json',
            },
            body: JSON.stringify({ path: '/etc/passwd' }),
          })
        ).status,
      ).toBe(405);
      expect((await postImage('{}', 'http://other.invalid')).status).toBe(403);
      expect((await postImage('{}', base, 'text/plain')).status).toBe(403);
      expect((await postImage('not-json')).status).toBe(400);
      expect((await postImage('{}')).status).toBe(400);
      expect((await postImage('{"path":1}')).status).toBe(400);
      expect(
        (await postImage('x'.repeat(LOCAL_IMAGE_REQUEST_BYTE_CAP))).status,
      ).toBe(400);
      expect(
        (await postImage('x'.repeat(LOCAL_IMAGE_REQUEST_BYTE_CAP + 1))).status,
      ).toBe(413);
      expect(images.open).not.toHaveBeenCalled();
      const shot = `/Users/ada/Desktop/Screenshot 2026-12-13 at 4.50.12\u202FPM.png`;
      images.open.mockResolvedValueOnce({
        ok: false,
        error: `leak ${shot}`,
      });
      const refused = await postImage(JSON.stringify({ path: shot }));
      const refusedText = await refused.text();
      expect(refused.status).toBe(404);
      expect(refused.headers.get('content-type')).toContain('application/json');
      expect(refused.headers.get('cache-control')).toBe('no-store');
      expect(refused.headers.get('x-content-type-options')).toBe('nosniff');
      expect(refused.headers.get('access-control-allow-origin')).toBeNull();
      expect(refusedText).toBe(JSON.stringify({ error: LOCAL_IMAGE_ERROR }));
      expect(refusedText).not.toContain('leak');
      expect(refusedText).not.toContain('Screenshot');
      expect(images.open).toHaveBeenCalledWith(shot);
      images.open.mockRejectedValueOnce(new Error(`leak ${shot}`));
      const crashed = await postImage(JSON.stringify({ path: shot }));
      const crashedText = await crashed.text();
      expect(crashed.status).toBe(500);
      expect(crashedText).toBe(JSON.stringify({ error: LOCAL_IMAGE_ERROR }));
      expect(crashedText).not.toContain(shot);
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
      const webp = Buffer.concat([
        Buffer.from('RIFF'),
        Buffer.from([0x04, 0x00, 0x00, 0x00]),
        Buffer.from('WEBP'),
      ]);
      for (const [mediaType, bytes] of [
        ['image/png', png],
        ['image/jpeg', jpeg],
        ['image/webp', webp],
      ] as const) {
        images.open.mockResolvedValueOnce({
          ok: true,
          image: { mediaType, bytes },
        });
        const response = await postImage(
          JSON.stringify({ path: '/Users/ada/Desktop/shot.png' }),
          base,
          'application/json; charset=utf-8',
        );
        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).toBe(mediaType);
        expect(response.headers.get('content-disposition')).toBe('inline');
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(response.headers.get('x-content-type-options')).toBe('nosniff');
        expect(response.headers.get('cross-origin-resource-policy')).toBe(
          'same-origin',
        );
        expect(response.headers.get('access-control-allow-origin')).toBeNull();
        expect(response.headers.get('content-disposition')).not.toContain(
          'shot',
        );
        const body = Buffer.from(await response.arrayBuffer());
        expect(body.equals(bytes)).toBe(true);
      }
      images.open.mockResolvedValueOnce({
        ok: true,
        image: { mediaType: 'image/png', bytes: Buffer.from('<html>secret') },
      });
      const sniffed = await postImage(JSON.stringify({ path: shot }));
      const sniffedText = await sniffed.text();
      expect(sniffed.status).toBe(404);
      expect(sniffedText).not.toContain('<html>');
      expect(sniffedText).not.toContain('secret');
      expect(service.chat).toHaveBeenCalledTimes(1);
      const crossSite = await new Promise<{ status: number; text: string }>(
        (resolve, reject) => {
          const req = httpRequest(
            {
              hostname: '127.0.0.1',
              port: config.port,
              method: 'POST',
              path: '/api/local-image',
              headers: {
                host: `127.0.0.1:${config.port}`,
                origin: base,
                'content-type': 'application/json',
                'sec-fetch-site': 'cross-site',
              },
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on('data', (chunk: Buffer) => {
                chunks.push(chunk);
              });
              res.on('end', () => {
                resolve({
                  status: res.statusCode ?? 0,
                  text: Buffer.concat(chunks).toString('utf8'),
                });
              });
            },
          );
          req.on('error', reject);
          req.end('{"path":"/Users/ada/Desktop/a.png"}');
        },
      );
      expect(crossSite.status).toBe(403);
      expect(crossSite.text).toBe(
        JSON.stringify({ error: 'Local access only.' }),
      );
      const wrongHost = await new Promise<{ status: number; text: string }>(
        (resolve, reject) => {
          const req = httpRequest(
            {
              hostname: '127.0.0.1',
              port: config.port,
              method: 'POST',
              path: '/api/local-image',
              headers: {
                host: 'evil.example',
                origin: 'http://evil.example',
                'content-type': 'application/json',
              },
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on('data', (chunk: Buffer) => {
                chunks.push(chunk);
              });
              res.on('end', () => {
                resolve({
                  status: res.statusCode ?? 0,
                  text: Buffer.concat(chunks).toString('utf8'),
                });
              });
            },
          );
          req.on('error', reject);
          req.end('{"path":"/Users/ada/Desktop/a.png"}');
        },
      );
      expect(wrongHost.status).toBe(403);
      expect(wrongHost.text).not.toContain('/Users/ada');
    });
    it('serves private state, assets, saved turns and a downloadable copy', async () => {
      const room = {
        id: 'abc',
        title: 'a',
        updatedAt: 'now',
        context: '',
        turns: [],
      };
      const state = { rooms: [], models: [], profileAvailable: false };
      service.state.mockResolvedValue(state);
      service.open.mockResolvedValueOnce(null).mockResolvedValue(room);
      service.asset
        .mockResolvedValueOnce(null)
        .mockResolvedValue(Buffer.from('asset'));
      expect((await fetch(base + '/missing')).status).toBe(404);
      expect((await fetch(base + '/api/rooms/abc')).status).toBe(404);
      expect(await (await fetch(base + '/api/rooms/abc')).json()).toEqual(room);
      const download = await fetch(base + '/api/rooms/abc/export');
      expect(download.headers.get('content-disposition')).toContain(
        'ready-room-abc.json',
      );
      expect(download.headers.get('cache-control')).toBe('no-store');
      expect(await download.json()).toEqual(room);
      expect(await (await fetch(base + '/api/state')).json()).toEqual(state);
      for (const url of ['/', '/assets/file.css', '/assets/file.js']) {
        expect(await (await fetch(base + url)).text()).toBe('asset');
      }
    });
    it('withholds private exception details even after starting a stream', async () => {
      service.state.mockRejectedValue(Error('private'));
      service.chat.mockImplementation(async (_, emit) => {
        emit({ type: 'start', id: 'a' });
        throw Error('private');
      });
      const state = await fetch(base + '/api/state');
      expect(state.status).toBe(500);
      expect(await state.text()).not.toContain('private');
      const text = await (await post('{}')).text();
      expect(text).toContain('"type":"error"');
      expect(text).not.toContain('private');
    });
    it('tears down the private runtime if the browser port is already in use', async () => {
      const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
      const before = new Set(signals.flatMap((s) => process.listeners(s)));
      try {
        await expect(handler.start()).rejects.toThrow('Could not start');
        expect(runtime.stop).toHaveBeenCalled();
      } finally {
        for (const s of signals)
          for (const fn of process.listeners(s)) {
            if (!before.has(fn)) process.removeListener(s, fn);
          }
      }
    });
  });
  describe('offline child lifecycle', () => {
    const fakeChild = () =>
      Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        kill: jest.fn(),
      });
    let child: ReturnType<typeof fakeChild>;
    let runtime: IRuntimeRepository;
    beforeEach(() => {
      child = fakeChild();
      jest
        .mocked(processes.spawn)
        .mockReturnValue(
          child as unknown as ReturnType<typeof processes.spawn>,
        );
      container.bind<IRuntimeRepository>(T.Runtime).to(RuntimeRepository);
      runtime = container.get<IRuntimeRepository>(T.Runtime);
    });
    it('requires both startup confirmations, even across chunk boundaries', async () => {
      const exit = jest.fn();
      const ready = runtime.start(exit);
      expect(processes.spawn).toHaveBeenCalledWith(
        'ollama',
        ['serve'],
        expect.objectContaining({
          env: expect.objectContaining({ OLLAMA_NO_CLOUD: '1' }),
        }),
      );
      child.stdout.emit('data', Buffer.from('Ollama cloud dis'));
      child.stdout.emit(
        'data',
        Buffer.from('abled: true\nListening on 127.0.0.1:11439 (version)'),
      );
      await ready;
      child.stderr.emit('data', Buffer.from('other'));
      runtime.stop();
      expect(child.kill).toHaveBeenCalledWith('SIGTERM');
      child.emit('exit');
      expect(exit).toHaveBeenCalledTimes(1);
    });
    it('refuses an unconfirmed process and never reuses another listener', async () => {
      const exit = jest.fn();
      const ready = runtime.start(exit);
      child.stdout.emit(
        'data',
        Buffer.from('Listening on 127.0.0.1:11439 (version)'),
      );
      child.emit('exit');
      await expect(ready).rejects.toThrow('Cannot start offline');
      expect(exit).not.toHaveBeenCalled();
    });
  });
});
