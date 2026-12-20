const PDF = Buffer.from('%PDF-');
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * PDF, PNG, JPEG, WebP, or TIFF from the leading bytes.
 *
 * PDF may follow whitespace inside the first 1024 bytes. Images must start
 * at byte 0. Anything else, including other binaries, is null.
 */
export function sniffPageBinary(bytes: Buffer): 'pdf' | 'image' | null {
  if (isPdf(bytes) === true) return 'pdf';
  if (
    isPng(bytes) === true ||
    isJpeg(bytes) === true ||
    isWebp(bytes) === true ||
    isTiff(bytes) === true
  ) {
    return 'image';
  }
  return null;
}

function isPdf(bytes: Buffer): boolean {
  const window = Math.min(bytes.length, 1024);
  let index = 0;
  while (index < window) {
    const byte = bytes[index];
    if (byte !== 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d) {
      break;
    }
    index += 1;
  }
  if (index + PDF.length > window) return false;
  return bytes.subarray(index, index + PDF.length).equals(PDF);
}

function isPng(bytes: Buffer): boolean {
  return (
    bytes.length >= PNG.length && bytes.subarray(0, PNG.length).equals(PNG)
  );
}

function isJpeg(bytes: Buffer): boolean {
  return (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  );
}

function isWebp(bytes: Buffer): boolean {
  return (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  );
}

function isTiff(bytes: Buffer): boolean {
  if (bytes.length < 4) return false;
  const little =
    bytes[0] === 0x49 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x2a &&
    bytes[3] === 0x00;
  const big =
    bytes[0] === 0x4d &&
    bytes[1] === 0x4d &&
    bytes[2] === 0x00 &&
    bytes[3] === 0x2a;
  return little === true || big === true;
}
