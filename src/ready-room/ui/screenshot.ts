import {
  READY_ROOM_SCREENSHOT_EDGE,
  READY_ROOM_SCREENSHOT_JPEG_LIMIT,
  READY_ROOM_SCREENSHOT_SOURCE_LIMIT,
} from './limits';

const SOURCE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
]);

const JPEG_QUALITIES = [0.92, 0.8, 0.68, 0.56, 0.44, 0.32] as const;

/** Raw base64 ceiling matching the server's JPEG check. */
const MAX_JPEG_BASE64 = 4 * 1024 * 1024;

interface DecodedImage {
  width: number;
  height: number;
  source: CanvasImageSource;
  close(): void;
}

/**
 * Scale so the longest edge is at most `maxEdge`. Never upscales.
 * Dimensions are positive integers.
 */
export function fitEdge(
  width: number,
  height: number,
  maxEdge: number,
): { width: number; height: number } {
  const longest = Math.max(width, height);
  if (longest <= maxEdge) {
    return {
      width: Math.max(1, Math.round(width)),
      height: Math.max(1, Math.round(height)),
    };
  }
  const scale = maxEdge / longest;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/**
 * True for one canonical raw-base64 JPEG the room can post.
 * Rejects data URLs, non-JPEG bytes, and payloads over 4 MiB of text.
 */
export function isSendableJpeg(value: string): boolean {
  if (value.startsWith('/9j/') === false) return false;
  if (value.length === 0 || value.length > MAX_JPEG_BASE64) return false;
  let binary: string;
  try {
    binary = atob(value);
  } catch {
    return false;
  }
  if (btoa(binary) !== value) return false;
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return isJpegBytes(bytes);
}

/**
 * Normalize one local screenshot to a raw base64 JPEG.
 *
 * @remarks
 * Runs entirely in the browser. Nothing is uploaded here. The source must
 * be PNG, JPEG, or WebP and at most 16 MiB. The canvas draws on white,
 * caps the longest edge at 1,600 pixels, and keeps the JPEG at or under
 * 3 MiB. Callers must drop the result if the person has changed chats.
 */
export async function screenshotFromFile(file: Blob): Promise<string> {
  const type = sourceType(file);
  if (SOURCE_TYPES.has(type) === false) {
    throw new Error('Use a PNG, JPEG, or WebP screenshot.');
  }
  if (file.size > READY_ROOM_SCREENSHOT_SOURCE_LIMIT) {
    throw new Error('Screenshots must be 16 MiB or smaller.');
  }
  if (file.size === 0) {
    throw new Error('That image could not be read.');
  }
  const decoded = await decodeImage(file);
  try {
    if (decoded.width < 1 || decoded.height < 1) {
      throw new Error('That image could not be read.');
    }
    return await encodeWithinLimit(decoded);
  } finally {
    decoded.close();
  }
}

function sourceType(file: Blob): string {
  const raw = file.type.toLowerCase();
  const semi = raw.indexOf(';');
  if (semi === -1) return raw.trim();
  return raw.slice(0, semi).trim();
}

function isJpegBytes(bytes: Uint8Array): boolean {
  if (bytes.length <= 4) return false;
  const last = bytes.length - 1;
  return (
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff &&
    bytes[last - 1] === 0xff &&
    bytes[last] === 0xd9
  );
}

async function decodeImage(file: Blob): Promise<DecodedImage> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file);
      return {
        width: bitmap.width,
        height: bitmap.height,
        source: bitmap,
        close: () => {
          bitmap.close();
        },
      };
    } catch {
      // Bitmap decode can refuse a file the HTML image loader still reads.
    }
  }
  const image = await loadHtmlImage(file);
  return {
    width: image.naturalWidth,
    height: image.naturalHeight,
    source: image,
    close: () => undefined,
  };
}

function loadHtmlImage(file: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    const finish = (ok: boolean): void => {
      URL.revokeObjectURL(url);
      if (ok === true) resolve(image);
      else reject(new Error('That image could not be read.'));
    };
    image.onload = () => {
      finish(true);
    };
    image.onerror = () => {
      finish(false);
    };
    image.src = url;
  });
}

async function encodeWithinLimit(decoded: DecodedImage): Promise<string> {
  let width = decoded.width;
  let height = decoded.height;
  let sawOversized = false;
  for (let pass = 0; pass < 6; pass += 1) {
    const fitted = fitEdge(width, height, READY_ROOM_SCREENSHOT_EDGE);
    const blob = await paintedJpeg(decoded.source, fitted.width, fitted.height);
    if (blob !== null && blob.size <= READY_ROOM_SCREENSHOT_JPEG_LIMIT) {
      try {
        const encoded = await blobToRawBase64(blob);
        if (isSendableJpeg(encoded) === true) return encoded;
      } catch {
        // A non-JPEG blob is not sendable. Try a smaller canvas.
      }
    } else if (blob !== null) {
      sawOversized = true;
    }
    if (fitted.width <= 1 && fitted.height <= 1) break;
    width = Math.max(1, Math.floor(fitted.width * 0.75));
    height = Math.max(1, Math.floor(fitted.height * 0.75));
  }
  throw new Error(
    sawOversized === true
      ? 'That screenshot is still over 3 MiB after compression.'
      : 'That screenshot could not be prepared.',
  );
}

async function paintedJpeg(
  source: CanvasImageSource,
  width: number,
  height: number,
): Promise<Blob | null> {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (context === null) {
    throw new Error('This browser cannot prepare screenshots.');
  }
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, width, height);
  context.drawImage(source, 0, 0, width, height);
  let smallest: Blob | null = null;
  for (const quality of JPEG_QUALITIES) {
    const blob = await canvasToJpeg(canvas, quality);
    if (blob === null) continue;
    if (smallest === null || blob.size < smallest.size) smallest = blob;
    if (blob.size <= READY_ROOM_SCREENSHOT_JPEG_LIMIT) return blob;
  }
  return smallest;
}

function canvasToJpeg(
  canvas: HTMLCanvasElement,
  quality: number,
): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob(
      (blob) => {
        resolve(blob);
      },
      'image/jpeg',
      quality,
    );
  });
}

function blobToRawBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result;
      if (typeof result !== 'string') {
        reject(new Error('That screenshot could not be prepared.'));
        return;
      }
      const marker = 'base64,';
      const splitAt = result.indexOf(marker);
      if (splitAt === -1) {
        reject(new Error('That screenshot could not be prepared.'));
        return;
      }
      resolve(result.slice(splitAt + marker.length));
    };
    reader.onerror = () => {
      reject(new Error('That screenshot could not be prepared.'));
    };
    reader.readAsDataURL(blob);
  });
}
