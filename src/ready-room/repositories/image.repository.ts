import { inject, injectable } from 'inversify';
import { constants as fsConstants } from 'node:fs';
import { lstat, open, type FileHandle } from 'node:fs/promises';
import { ROOM_TOKENS } from '../tokens';
import type { ServerConfig } from '../types';
import {
  LOCAL_IMAGE_BYTE_CAP,
  imageSignatureMatches,
  isCredentialImageName,
  type ImageMediaType,
} from '../utils/image-paths';

const READ_FLAGS =
  fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK;

const PREVIEW_FOLDERS = [
  'Desktop',
  'Downloads',
  'Pictures',
  'Documents',
] as const;

type PreviewFolder = (typeof PREVIEW_FOLDERS)[number];

/**
 * Read one regular image that already sits under the configured home.
 *
 * The read is not a search. Callers pass one absolute path. Symlinks are
 * not followed, FIFOs are not opened in blocking mode, and a file over
 * {@link LOCAL_IMAGE_BYTE_CAP} is refused before its body is read. Nothing
 * is written or logged.
 */
export interface IImageRepository {
  read(absolutePath: string, mediaType: ImageMediaType): Promise<Buffer | null>;
}

/**
 * Local image bytes for an explicit preview.
 *
 * `read` returns null for anything that is not a regular PNG, JPEG, or
 * WebP under `config.home`'s Desktop, Downloads, Pictures, or Documents
 * folder. Network-share prefixes and a home directory that is itself a
 * symlink are refused before the file is opened.
 */
@injectable()
export class ImageRepository implements IImageRepository {
  constructor(
    @inject(ROOM_TOKENS.Config) private readonly _config: ServerConfig,
  ) {}

  /** Open `absolutePath` only after its type, size, and signature match. */
  async read(
    absolutePath: string,
    mediaType: ImageMediaType,
  ): Promise<Buffer | null> {
    let handle: FileHandle | null = null;
    try {
      const located = await this.locate(absolutePath, mediaType);
      if (located === null) return null;
      handle = await open(absolutePath, READ_FLAGS);
      const opened = await handle.stat();
      if (opened.isFile() === false) return null;
      if (opened.ino !== located.ino || opened.dev !== located.dev) return null;
      if (opened.size < 1 || opened.size > LOCAL_IMAGE_BYTE_CAP) return null;
      const headerLength = Math.min(12, opened.size);
      const header = Buffer.alloc(headerLength);
      const first = await handle.read(header, 0, headerLength, 0);
      if (first.bytesRead !== headerLength) return null;
      if (imageSignatureMatches(header, mediaType) === false) return null;
      if (opened.size === headerLength) return Buffer.from(header);
      const body = Buffer.alloc(opened.size);
      header.copy(body, 0, 0, headerLength);
      let offset = headerLength;
      while (offset < opened.size) {
        const part = await handle.read(
          body,
          offset,
          opened.size - offset,
          offset,
        );
        if (part.bytesRead < 1) return null;
        offset += part.bytesRead;
      }
      return body;
    } catch {
      return null;
    } finally {
      if (handle !== null) {
        await handle.close().catch(() => undefined);
      }
    }
  }

  /**
   * Lexical allowlist first, then a non-following walk.
   * A path outside the four home folders never reaches `lstat`.
   */
  private async locate(
    absolutePath: string,
    mediaType: ImageMediaType,
  ): Promise<{ ino: number; dev: number } | null> {
    const home = usableHome(this._config.home);
    if (home === null) return null;
    const folder = folderUnderHome(absolutePath, home, mediaType);
    if (folder === null) return null;
    const homeStat = await lstat(home);
    if (
      homeStat.isSymbolicLink() === true ||
      homeStat.isDirectory() === false
    ) {
      return null;
    }
    const root = `${home}/${folder}`;
    const rootStat = await lstat(root);
    if (
      rootStat.isSymbolicLink() === true ||
      rootStat.isDirectory() === false ||
      rootStat.dev !== homeStat.dev
    ) {
      return null;
    }
    const relative = absolutePath.slice(root.length + 1);
    const segments = relative.split('/');
    let current = root;
    let leaf: { ino: number; dev: number } | null = null;
    for (let index = 0; index < segments.length; index += 1) {
      const segment = segments[index] ?? '';
      if (forbiddenSegment(segment) === true) return null;
      current = `${current}/${segment}`;
      const stat = await lstat(current);
      if (stat.isSymbolicLink() === true || stat.dev !== homeStat.dev) {
        return null;
      }
      const last = index === segments.length - 1;
      if (last === true) {
        if (stat.isFile() === false) return null;
        if (stat.size < 1 || stat.size > LOCAL_IMAGE_BYTE_CAP) return null;
        leaf = { ino: stat.ino, dev: stat.dev };
      } else if (stat.isDirectory() === false) {
        return null;
      }
    }
    return leaf;
  }
}

function usableHome(home: string): string | null {
  if (typeof home !== 'string' || home.length < 2) return null;
  if (home.startsWith('/') === false) return null;
  if (home.includes('\0') === true || home.includes('\n') === true) return null;
  let trimmed = home;
  while (trimmed.length > 1 && trimmed.endsWith('/') === true) {
    trimmed = trimmed.slice(0, -1);
  }
  if (trimmed === '/' || isNetworkShare(trimmed) === true) return null;
  if (forbiddenAbsolute(trimmed) === true) return null;
  return trimmed;
}

function folderUnderHome(
  absolutePath: string,
  home: string,
  mediaType: ImageMediaType,
): PreviewFolder | null {
  if (absolutePath.startsWith(`${home}/`) === false) return null;
  if (isNetworkShare(absolutePath) === true) return null;
  if (forbiddenAbsolute(absolutePath) === true) return null;
  const relative = absolutePath.slice(home.length + 1);
  const segments = relative.split('/');
  if (segments.length < 2) return null;
  const folder = segments[0];
  if (isPreviewFolder(folder) === false) return null;
  for (const segment of segments) {
    if (forbiddenSegment(segment) === true) return null;
  }
  const base = segments[segments.length - 1] ?? '';
  if (isCredentialImageName(base) === true) return null;
  if (mediaTypeForBase(base) !== mediaType) return null;
  return folder;
}

function isPreviewFolder(value: string | undefined): value is PreviewFolder {
  return (
    value === 'Desktop' ||
    value === 'Downloads' ||
    value === 'Pictures' ||
    value === 'Documents'
  );
}

function mediaTypeForBase(base: string): ImageMediaType | null {
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return null;
  const ext = base.slice(dot + 1).toLowerCase();
  if (ext === 'png') return 'image/png';
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  if (ext === 'webp') return 'image/webp';
  return null;
}

function forbiddenAbsolute(absolutePath: string): boolean {
  if (absolutePath.includes('\0') === true) return true;
  const segments = absolutePath.split('/');
  if (segments[0] !== '') return true;
  for (let index = 1; index < segments.length; index += 1) {
    if (forbiddenSegment(segments[index] ?? '') === true) return true;
  }
  return false;
}

function forbiddenSegment(segment: string): boolean {
  if (segment === '' || segment === '.' || segment === '..') return true;
  if (segment.startsWith('.') === true) return true;
  return segment.includes('\\') === true || segment.includes('\0') === true;
}

function isNetworkShare(absolutePath: string): boolean {
  if (absolutePath.startsWith('//') === true) return true;
  if (
    absolutePath === '/Volumes' ||
    absolutePath.startsWith('/Volumes/') === true
  ) {
    return true;
  }
  if (
    absolutePath === '/Network' ||
    absolutePath.startsWith('/Network/') === true
  ) {
    return true;
  }
  return absolutePath === '/net' || absolutePath.startsWith('/net/') === true;
}
