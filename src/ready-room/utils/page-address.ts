/**
 * Choose one public IPv4 from a DNS A-record set.
 *
 * Every address must be a canonical public IPv4. A private, reserved,
 * malformed, or non-string answer rejects the whole set so a mixed response
 * cannot be pinned. The pin is the first address.
 */
export function pinPublicIPv4(value: unknown): string | null {
  if (Array.isArray(value) === false || value.length === 0) return null;
  let pinned: string | null = null;
  for (let i = 0; i < value.length; i += 1) {
    const entry = value[i];
    if (typeof entry !== 'string' || publicIPv4(entry) === false) return null;
    if (pinned === null) pinned = entry;
  }
  return pinned;
}

function ipv4(a: number, b: number, c: number, d: number): number {
  return (((a * 256 + b) * 256 + c) * 256 + d) >>> 0;
}

/** Special-purpose and non-global ranges. Not destinations for a public site. */
const BLOCKS: readonly (readonly [number, number])[] = [
  [ipv4(0, 0, 0, 0), 8],
  [ipv4(10, 0, 0, 0), 8],
  [ipv4(100, 64, 0, 0), 10],
  [ipv4(127, 0, 0, 0), 8],
  [ipv4(169, 254, 0, 0), 16],
  [ipv4(172, 16, 0, 0), 12],
  [ipv4(192, 0, 0, 0), 24],
  [ipv4(192, 0, 2, 0), 24],
  [ipv4(192, 88, 99, 0), 24],
  [ipv4(192, 168, 0, 0), 16],
  [ipv4(198, 18, 0, 0), 15],
  [ipv4(198, 51, 100, 0), 24],
  [ipv4(203, 0, 113, 0), 24],
  [ipv4(224, 0, 0, 0), 4],
  [ipv4(240, 0, 0, 0), 4],
];

const OCTETS =
  /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/;

function publicIPv4(address: string): boolean {
  const ip = ipv4Value(address);
  if (ip === null) return false;
  for (let i = 0; i < BLOCKS.length; i += 1) {
    const block = BLOCKS[i];
    if (block !== undefined && inBlock(ip, block[0], block[1]) === true) {
      return false;
    }
  }
  return true;
}

function ipv4Value(address: string): number | null {
  const match = OCTETS.exec(address);
  if (match === null) return null;
  const a = Number(match[1]);
  const b = Number(match[2]);
  const c = Number(match[3]);
  const d = Number(match[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return null;
  return ipv4(a, b, c, d);
}

function inBlock(ip: number, base: number, bits: number): boolean {
  const mask = (0xffffffff << (32 - bits)) >>> 0;
  return (ip & mask) === (base & mask);
}
