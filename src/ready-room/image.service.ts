import { inject, injectable } from 'inversify';
import { ROOM_TOKENS } from './tokens';
import type { ServerConfig } from './types';
import type { IImageRepository } from './repositories/image.repository';
import {
  LOCAL_IMAGE_BYTE_CAP,
  imageSignatureMatches,
  isCredentialImageName,
  localFilePathname,
  type ImageMediaType,
} from './utils/image-paths';

export { LOCAL_IMAGE_BYTE_CAP, type ImageMediaType };

/** Shown for every preview refusal. It never includes a path or errno. */
export const LOCAL_IMAGE_ERROR = 'That image could not be opened.';

const MAX_PATH_CHARS = 1024;

const PREVIEW_FOLDERS = [
  'Desktop',
  'Downloads',
  'Pictures',
  'Documents',
] as const;

type PreviewFolder = (typeof PREVIEW_FOLDERS)[number];

export interface OpenedLocalImage {
  mediaType: ImageMediaType;
  bytes: Buffer;
}

export type OpenImageResult =
  { ok: true; image: OpenedLocalImage } | { ok: false; error: string };

/**
 * Authorize one clicked local image and load its bytes.
 *
 * Chat text is not an authorization. Call `open` only for a path the
 * person chose. The file must be a regular PNG, JPEG, or WebP under the
 * configured home directory's Desktop, Downloads, Pictures, or Documents
 * folder. The bytes are not copied into chat storage and the path is not
 * logged.
 */
export interface IImageService {
  open(path: string): Promise<OpenImageResult>;
}

/**
 * Preview policy for one explicit local path.
 *
 * `~/` is expanded with `config.home`. `file://` URLs must be local and
 * are decoded without collapsing `..`. A refusal is always
 * {@link LOCAL_IMAGE_ERROR}.
 */
@injectable()
export class ImageService implements IImageService {
  constructor(
    @inject(ROOM_TOKENS.Config) private readonly _config: ServerConfig,
    @inject(ROOM_TOKENS.Images) private readonly _images: IImageRepository,
  ) {}

  /** Read `path` when it names one allowed image. Does not create files. */
  async open(path: string): Promise<OpenImageResult> {
    const authorized = this.authorize(path);
    if (authorized === null) return refused();
    const bytes = await this._images.read(
      authorized.absolutePath,
      authorized.mediaType,
    );
    if (bytes === null) return refused();
    if (bytes.length < 1 || bytes.length > LOCAL_IMAGE_BYTE_CAP)
      return refused();
    if (imageSignatureMatches(bytes, authorized.mediaType) === false) {
      return refused();
    }
    return { ok: true, image: { mediaType: authorized.mediaType, bytes } };
  }

  /**
   * Resolve `path` against home without touching the filesystem.
   * The repository repeats the directory rule before it opens anything.
   */
  private authorize(
    path: string,
  ): { absolutePath: string; mediaType: ImageMediaType } | null {
    if (typeof path !== 'string') return null;
    if (path.length < 1 || path.length > MAX_PATH_CHARS) return null;
    if (
      path.includes('\0') === true ||
      path.includes('\n') === true ||
      path.includes('\r') === true
    ) {
      return null;
    }
    const home = usableHome(this._config.home);
    if (home === null) return null;
    const absolute = absolutePath(path, home);
    if (absolute === null || absolute.length > MAX_PATH_CHARS) return null;
    if (absolute.startsWith(`${home}/`) === false) return null;
    if (isNetworkShare(absolute) === true) return null;
    const relative = absolute.slice(home.length + 1);
    const segments = relative.split('/');
    if (segments.length < 2) return null;
    const folder = segments[0];
    if (isPreviewFolder(folder) === false) return null;
    for (const segment of segments) {
      if (forbiddenSegment(segment) === true) return null;
    }
    const base = segments[segments.length - 1] ?? '';
    if (isCredentialImageName(base) === true) return null;
    const mediaType = mediaTypeForBase(base);
    if (mediaType === null) return null;
    return { absolutePath: absolute, mediaType };
  }
}

function refused(): OpenImageResult {
  return { ok: false, error: LOCAL_IMAGE_ERROR };
}

function absolutePath(path: string, home: string): string | null {
  if (path.slice(0, 7).toLowerCase() === 'file://') {
    const decoded = localFilePathname(path);
    if (decoded === null || decoded.startsWith('/') === false) return null;
    return decoded;
  }
  const unescaped = unescapePath(path);
  if (unescaped.includes('\\') === true) return null;
  if (unescaped.startsWith('~/') === true)
    return `${home}${unescaped.slice(1)}`;
  if (unescaped.startsWith('~') === true) return null;
  if (unescaped.startsWith('/') === false) return null;
  return unescaped;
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
  const segments = trimmed.split('/');
  for (let index = 1; index < segments.length; index += 1) {
    if (forbiddenSegment(segments[index] ?? '') === true) return null;
  }
  return trimmed;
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

function unescapePath(value: string): string {
  let out = '';
  for (let index = 0; index < value.length; index += 1) {
    const ch = value.charAt(index);
    const next = index + 1 < value.length ? value.charAt(index + 1) : '';
    if (ch === '\\' && isEscapable(next) === true) {
      out += next;
      index += 1;
      continue;
    }
    out += ch;
  }
  return out;
}

function isEscapable(ch: string): boolean {
  if (ch === ' ' || ch === '\\' || ch === '(' || ch === ')' || ch === '&') {
    return true;
  }
  if (ch === "'" || ch === '"') return true;
  return ch === '\u00A0' || ch === '\u202F';
}
