import 'reflect-metadata';
import { execFile } from 'node:child_process';
import { Container } from 'inversify';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LOCAL_IMAGE_BYTE_CAP,
  LOCAL_IMAGE_ERROR,
  ImageService,
  type IImageService,
} from '../ready-room/image.service';
import {
  ImageRepository,
  type IImageRepository,
} from '../ready-room/repositories/image.repository';
import { ROOM_TOKENS as T } from '../ready-room/tokens';
import type { ServerConfig } from '../ready-room/types';

const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);

function webp(): Buffer {
  return Buffer.concat([
    Buffer.from('RIFF'),
    Buffer.from([0x05, 0x00, 0x00, 0x00]),
    Buffer.from('WEBP'),
    Buffer.from([0x00]),
  ]);
}

function configFor(home: string): ServerConfig {
  return {
    port: 0,
    home,
    path: '',
    ollamaUrl: 'http://127.0.0.1:9',
    storage: '',
    assets: '',
    profilePath: '',
  };
}

function policy(home = '/Users/test-home'): {
  service: IImageService;
  read: jest.Mock<
    Promise<Buffer | null>,
    [string, 'image/png' | 'image/jpeg' | 'image/webp']
  >;
} {
  const container = new Container();
  const read = jest.fn<
    Promise<Buffer | null>,
    [string, 'image/png' | 'image/jpeg' | 'image/webp']
  >(async () => null);
  container.bind<ServerConfig>(T.Config).toConstantValue(configFor(home));
  container.bind<IImageRepository>(T.Images).toConstantValue({ read });
  container.bind<IImageService>(T.ImageService).to(ImageService);
  return { service: container.get<IImageService>(T.ImageService), read };
}

async function mkfifo(path: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    execFile('mkfifo', [path], (error) => {
      if (error !== null) reject(error);
      else resolve();
    });
  });
}

async function walk(root: string): Promise<string[]> {
  const found: string[] = [];
  const pending = [root];
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined) break;
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const full = `${current}/${entry.name}`;
      found.push(full);
      if (entry.isSymbolicLink() === true) continue;
      if (entry.isDirectory() === true) pending.push(full);
    }
  }
  return found.sort();
}

describe('local image authorization', () => {
  it('binds image ports by interface and reads only an authorized path', async () => {
    expect(T.Images).toBe(Symbol.for('RoomImages'));
    expect(T.ImageService).toBe(Symbol.for('RoomImageService'));
    const { service, read } = policy();
    read.mockResolvedValue(PNG);
    const opened = await service.open('~/Desktop/My\\ Photo.PNG');
    expect(opened).toEqual({
      ok: true,
      image: {
        mediaType: 'image/png',
        bytes: PNG,
      },
    });
    expect(read).toHaveBeenCalledWith(
      '/Users/test-home/Desktop/My Photo.PNG',
      'image/png',
    );
    read.mockResolvedValue(PNG);
    await service.open('~/Desktop/keyboard.png');
    expect(read).toHaveBeenLastCalledWith(
      '/Users/test-home/Desktop/keyboard.png',
      'image/png',
    );
  });

  it('refuses paths that are not one visible image in the four home folders', async () => {
    const samples = [
      '',
      'Desktop/a.png',
      '~other/Desktop/a.png',
      '~/a.png',
      '~/notes/a.png',
      '~/Library/a.png',
      '~/Library/Keychains/a.png',
      '~/desktop/a.png',
      '~/Desktop/../Downloads/a.png',
      '~/Desktop/./a.png',
      '~/Desktop//a.png',
      '~/Desktop/.secret/a.png',
      '~/Desktop/.shot.png',
      '~/Desktop/notes.txt',
      '~/Desktop/anim.gif',
      '~/Desktop/id_rsa.png',
      '~/Desktop/secret.pem.png',
      '~/Desktop/my.key.png',
      '/Volumes/Share/a.png',
      '//nas/share/a.png',
      '/Network/Servers/a.png',
      'file://evil.example/Users/test-home/Desktop/a.png',
      'file:///Users/test-home/Desktop/foo/%2e%2e/a.png',
      'file:///Users/test-home/Desktop/a.png?token=secret',
      `~/Desktop/${'a'.repeat(1100)}.png`,
      `/Users/test-home/Desktop/a.png\0`,
      '/Users/test-home/Desktop/a.png\n',
      '/Users/someone-else/Desktop/a.png',
    ];
    for (const path of samples) {
      const { service, read } = policy();
      const opened = await service.open(path);
      expect(opened).toEqual({ ok: false, error: LOCAL_IMAGE_ERROR });
      expect(read).not.toHaveBeenCalled();
      expect(JSON.stringify(opened)).not.toContain('secret');
      expect(JSON.stringify(opened)).not.toContain('id_rsa');
    }
    const { service, read } = policy('/Volumes/Share');
    expect(await service.open('~/Desktop/a.png')).toEqual({
      ok: false,
      error: LOCAL_IMAGE_ERROR,
    });
    expect(read).not.toHaveBeenCalled();
  });

  it('drops bytes whose signature does not match the extension', async () => {
    const { service, read } = policy();
    read.mockResolvedValue(JPEG);
    expect(await service.open('~/Desktop/a.png')).toEqual({
      ok: false,
      error: LOCAL_IMAGE_ERROR,
    });
    read.mockResolvedValue(Buffer.alloc(0));
    expect(await service.open('~/Downloads/a.jpg')).toEqual({
      ok: false,
      error: LOCAL_IMAGE_ERROR,
    });
  });
});

describe('local image files', () => {
  let parent = '';
  let home = '';
  let service: IImageService;
  let config: ServerConfig;
  let container: Container;

  beforeEach(async () => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'info').mockImplementation(() => undefined);
    jest.spyOn(console, 'debug').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    parent = await realpath(await mkdtemp(join(tmpdir(), 'ready-room-image-')));
    home = join(parent, 'home');
    await mkdir(home);
    for (const folder of ['Desktop', 'Downloads', 'Pictures', 'Documents']) {
      await mkdir(join(home, folder));
    }
    container = new Container();
    config = configFor(home);
    container.bind<ServerConfig>(T.Config).toConstantValue(config);
    container.bind<IImageRepository>(T.Images).to(ImageRepository);
    container.bind<IImageService>(T.ImageService).to(ImageService);
    service = container.get<IImageService>(T.ImageService);
  });

  afterEach(async () => {
    try {
      expect(console.log).not.toHaveBeenCalled();
      expect(console.info).not.toHaveBeenCalled();
      expect(console.debug).not.toHaveBeenCalled();
      expect(console.warn).not.toHaveBeenCalled();
      expect(console.error).not.toHaveBeenCalled();
    } finally {
      jest.restoreAllMocks();
      if (parent !== '') await rm(parent, { recursive: true, force: true });
    }
  });

  it('reads png, jpeg, and webp from the four folders without writing', async () => {
    expect(container.get(T.Images)).toBeInstanceOf(ImageRepository);
    expect(container.get(T.ImageService)).toBeInstanceOf(ImageService);
    const shot = `Screenshot 2026-12-13 at 4.50.12\u202FPM (2).png`;
    await writeFile(join(home, 'Desktop', shot), PNG);
    await writeFile(join(home, 'Downloads', 'My Photo.jpg'), JPEG);
    await writeFile(join(home, 'Pictures', 'Shot.JPEG'), JPEG);
    await writeFile(join(home, 'Documents', 'diagram.webp'), webp());
    const before = await walk(home);
    const kept = await lstat(join(home, 'Desktop', shot));
    const opened = await service.open(`~/Desktop/${shot}`);
    expect(opened.ok).toBe(true);
    if (opened.ok === true) {
      expect(opened.image.mediaType).toBe('image/png');
      expect(opened.image.bytes.equals(PNG)).toBe(true);
    }
    const jpeg = await service.open('~/Downloads/My\\ Photo.jpg');
    expect(jpeg.ok).toBe(true);
    if (jpeg.ok === true) {
      expect(jpeg.image.mediaType).toBe('image/jpeg');
      expect(jpeg.image.bytes.equals(JPEG)).toBe(true);
    }
    const upper = await service.open(
      `file://${encodePath(join(home, 'Pictures', 'Shot.JPEG'))}`,
    );
    expect(upper.ok).toBe(true);
    if (upper.ok === true) expect(upper.image.mediaType).toBe('image/jpeg');
    config.home = `${home}/`;
    const web = await service.open(join(home, 'Documents', 'diagram.webp'));
    expect(web.ok).toBe(true);
    if (web.ok === true) {
      expect(web.image.mediaType).toBe('image/webp');
      expect(web.image.bytes.equals(webp())).toBe(true);
    }
    expect(await walk(home)).toEqual(before);
    const after = await lstat(join(home, 'Desktop', shot));
    expect(after.mtimeMs).toBe(kept.mtimeMs);
    expect(after.mode).toBe(kept.mode);
    expect((await readFile(join(home, 'Desktop', shot))).equals(PNG)).toBe(
      true,
    );
  });

  it('does not follow links, read devices, or create missing folders', async () => {
    const outside = join(parent, 'outside');
    await mkdir(outside);
    const marker = Buffer.concat([PNG.subarray(0, 8), Buffer.from('OUTSIDE')]);
    await writeFile(join(outside, 'a.png'), marker);
    await symlink(join(outside, 'a.png'), join(home, 'Desktop', 'link.png'));
    await symlink(outside, join(home, 'Desktop', 'jump'));
    const link = await service.open(join(home, 'Desktop', 'link.png'));
    const jump = await service.open(`${home}/Desktop/jump/a.png`);
    expect(link).toEqual({ ok: false, error: LOCAL_IMAGE_ERROR });
    expect(jump).toEqual({ ok: false, error: LOCAL_IMAGE_ERROR });
    expect(JSON.stringify([link, jump])).not.toContain('OUTSIDE');
    await rm(join(home, 'Pictures'), { recursive: true });
    await symlink(outside, join(home, 'Pictures'));
    expect((await service.open(`${home}/Pictures/a.png`)).ok).toBe(false);
    const homeLink = join(parent, 'home-link');
    await symlink(home, homeLink);
    config.home = homeLink;
    expect((await service.open(`${homeLink}/Desktop/link.png`)).ok).toBe(false);
    config.home = home;
    const fifo = join(home, 'Desktop', 'pipe.png');
    await mkfifo(fifo);
    const outsideFifo = join(parent, 'outside-fifo.png');
    await mkfifo(outsideFifo);
    const started = Date.now();
    expect((await service.open(fifo)).ok).toBe(false);
    const repo = container.get<IImageRepository>(T.Images);
    expect(await repo.read(outsideFifo, 'image/png')).toBeNull();
    expect(Date.now() - started).toBeLessThan(1000);
    await rm(join(home, 'Downloads'), { recursive: true, force: true });
    expect((await service.open(`${home}/Downloads/a.png`)).ok).toBe(false);
    await expect(lstat(join(home, 'Downloads'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('checks size and signature before treating bytes as an image', async () => {
    await writeFile(join(home, 'Desktop', 'empty.png'), Buffer.alloc(0));
    await writeFile(
      join(home, 'Desktop', 'bad.png'),
      Buffer.from('GIF89a-not-png'),
    );
    await writeFile(join(home, 'Desktop', 'mislabeled.png'), JPEG);
    await mkdir(join(home, 'Desktop', 'dir.png'));
    await writeFile(join(home, 'Desktop', 'id_rsa.png'), PNG);
    await writeFile(join(home, 'Desktop', 'notes.txt'), Buffer.from('secret'));
    const big = join(home, 'Desktop', 'big.png');
    const max = join(home, 'Documents', 'max.png');
    const bigHandle = await open(big, 'w');
    const maxHandle = await open(max, 'w');
    try {
      await bigHandle.write(PNG.subarray(0, 8));
      await bigHandle.truncate(LOCAL_IMAGE_BYTE_CAP + 1);
      await maxHandle.write(PNG.subarray(0, 8));
      await maxHandle.truncate(LOCAL_IMAGE_BYTE_CAP);
    } finally {
      await bigHandle.close();
      await maxHandle.close();
    }
    const started = Date.now();
    expect((await service.open(big)).ok).toBe(false);
    expect(Date.now() - started).toBeLessThan(1000);
    const exact = await service.open(max);
    expect(exact.ok).toBe(true);
    if (exact.ok === true) {
      expect(exact.image.bytes.length).toBe(LOCAL_IMAGE_BYTE_CAP);
      expect(exact.image.mediaType).toBe('image/png');
      expect(exact.image.bytes[0]).toBe(0x89);
      expect(exact.image.bytes[8]).toBe(0);
    }
    for (const path of [
      join(home, 'Desktop', 'empty.png'),
      join(home, 'Desktop', 'bad.png'),
      join(home, 'Desktop', 'mislabeled.png'),
      join(home, 'Desktop', 'dir.png'),
      join(home, 'Desktop', 'id_rsa.png'),
      join(home, 'Desktop', 'notes.txt'),
      `${home}/Desktop/../Documents/max.png`,
    ]) {
      const opened = await service.open(path);
      expect(opened).toEqual({ ok: false, error: LOCAL_IMAGE_ERROR });
      expect(JSON.stringify(opened)).not.toContain('secret');
      expect(JSON.stringify(opened)).not.toContain('GIF89a');
    }
    const locked = join(home, 'Desktop', 'locked.png');
    await writeFile(locked, PNG);
    await chmod(locked, 0);
    try {
      expect((await service.open(locked)).ok).toBe(false);
    } finally {
      await chmod(locked, 0o644);
    }
    const repo = container.get<IImageRepository>(T.Images);
    expect(
      await repo.read(join(home, 'Desktop', 'id_rsa.png'), 'image/png'),
    ).toBeNull();
    expect(await repo.read(join(parent, 'nope.png'), 'image/png')).toBeNull();
  }, 20000);
});

function encodePath(absolute: string): string {
  return absolute
    .split('/')
    .map((segment, index) => (index === 0 ? '' : encodeURIComponent(segment)))
    .join('/');
}
