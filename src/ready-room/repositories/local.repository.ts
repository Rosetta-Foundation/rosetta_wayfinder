import { inject, injectable } from 'inversify';
import { randomUUID } from 'node:crypto';
import {
  chmod,
  mkdir,
  readFile,
  readdir,
  rename,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { ROOM_TOKENS } from '../tokens';
import type { Room, RoomSummary, ServerConfig } from '../types';
import { ROOM_ID } from '../utils/conversation';

export interface ILocalRepository {
  list(): Promise<RoomSummary[]>;
  load(id: string): Promise<Room | null>;
  save(room: Room): Promise<void>;
  profile(): Promise<string>;
  asset(path: string): Promise<Buffer | null>;
}

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

/** Isolated local chat files, explicit profile and production web assets only. */
@injectable()
export class LocalRepository implements ILocalRepository {
  constructor(
    @inject(ROOM_TOKENS.Config) private readonly _config: ServerConfig,
  ) {}

  /** Enumerate durable chats, never partial writes or unrelated files. */
  async list(): Promise<RoomSummary[]> {
    const result: RoomSummary[] = [];
    const entries = await readdir(this._config.storage, {
      withFileTypes: true,
    }).catch((error: unknown) => {
      if (missing(error)) return [];
      throw error;
    });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const room = await this.load(entry.name.slice(0, -5));
      if (room !== null)
        result.push({
          id: room.id,
          title: room.title,
          updatedAt: room.updatedAt,
        });
    }
    return result.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /** Missing IDs never create a replacement room. */
  async load(id: string): Promise<Room | null> {
    if (!ROOM_ID.test(id)) return null;
    try {
      const room: Room = JSON.parse(
        await readFile(join(this._config.storage, `${id}.json`), 'utf8'),
      );
      if (room.id !== id || !Array.isArray(room.turns))
        throw Error('Invalid room');
      return room;
    } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
  }

  /** Replace atomically, keeping the last intact version on write failure. */
  async save(room: Room) {
    if (!ROOM_ID.test(room.id)) throw Error('Invalid room');
    const dir = this._config.storage;
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
    const temp = join(dir, `.${randomUUID()}.tmp`);
    await writeFile(temp, JSON.stringify(room) + '\n', {
      flag: 'wx',
      mode: 0o600,
      flush: true,
    });
    await rename(temp, join(dir, `${room.id}.json`));
  }

  /** A missing or intentionally disabled profile leaves plain chat available. */
  async profile() {
    if (this._config.profilePath === '') return '';
    try {
      return (await readFile(this._config.profilePath, 'utf8'))
        .replace(/^---[\s\S]*?\n---\s*/, '')
        .trim();
    } catch (error) {
      if (missing(error)) return '';
      throw error;
    }
  }

  /** No dev server or arbitrary filesystem access from the page. */
  async asset(path: string) {
    if (path !== '/' && !/^\/assets\/[\w.-]+\.(js|css)$/.test(path))
      return null;
    return readFile(
      join(this._config.assets, path === '/' ? 'ready-room.html' : path),
    ).catch((error: unknown) => {
      if (missing(error)) return null;
      throw error;
    });
  }
}
