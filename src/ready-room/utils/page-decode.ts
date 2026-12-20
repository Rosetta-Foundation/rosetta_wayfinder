import {
  brotliDecompressSync,
  gunzipSync,
  inflateRawSync,
  inflateSync,
} from 'node:zlib';
import type { PageCoding } from './page-headers';

/**
 * Decode one response body with Node's built-in zlib.
 *
 * Output stops at `maxOutput`. A larger inflate is `too-large`. A body
 * that is not the named coding is `unsupported`. The function does not
 * throw and does not copy the failure text into a message.
 */
export function decodePageBody(
  coding: PageCoding,
  bytes: Buffer,
  maxOutput: number,
): Buffer | 'too-large' | 'unsupported' {
  if (coding === 'identity') {
    if (bytes.length > maxOutput) return 'too-large';
    return bytes;
  }
  if (coding === 'gzip') {
    return runZlib(() => gunzipSync(bytes, { maxOutputLength: maxOutput }));
  }
  if (coding === 'br') {
    return runZlib(() =>
      brotliDecompressSync(bytes, { maxOutputLength: maxOutput }),
    );
  }
  if (zlibWrapper(bytes) === true) {
    return runZlib(() => inflateSync(bytes, { maxOutputLength: maxOutput }));
  }
  return runZlib(() => inflateRawSync(bytes, { maxOutputLength: maxOutput }));
}

function runZlib(decode: () => Buffer): Buffer | 'too-large' | 'unsupported' {
  try {
    return decode();
  } catch (error: unknown) {
    if (isTooLarge(error) === true) return 'too-large';
    return 'unsupported';
  }
}

function isTooLarge(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  return (error as { code?: unknown }).code === 'ERR_BUFFER_TOO_LARGE';
}

/** RFC 1950 header. Raw deflate does not carry this checksum. */
function zlibWrapper(bytes: Buffer): boolean {
  if (bytes.length < 2) return false;
  const cmf = bytes[0] ?? 0;
  const flg = bytes[1] ?? 0;
  if ((cmf & 0x0f) !== 8) return false;
  if (cmf >> 4 > 7) return false;
  return (cmf * 256 + flg) % 31 === 0;
}
