/** Same ceiling as explicit link selection. Longer strings are not fetched. */
const PAGE_URL_MAX = 2048;

const BLOCKED_SUFFIX = new Set([
  'alt',
  'arpa',
  'corp',
  'example',
  'home',
  'internal',
  'intranet',
  'invalid',
  'lan',
  'local',
  'localdomain',
  'localhost',
  'onion',
  'private',
  'test',
]);

/**
 * HTTPS target for one explicit public website.
 *
 * Requires a DNS hostname on port 443, with no userinfo and no IP literal.
 * The returned href drops the fragment. A rejected string is not an error
 * message: the caller supplies the user-facing phrase.
 */
export interface PageTarget {
  href: string;
  hostname: string;
  path: string;
}

export function publicPageTarget(raw: string): PageTarget | null {
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.length > PAGE_URL_MAX
  ) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.username !== '' || url.password !== '') return null;
  if (url.port !== '') return null;
  const hostname = url.hostname.toLowerCase();
  if (ipLiteral(hostname) === true || dnsName(hostname) === false) return null;
  url.hash = '';
  const href = url.href;
  if (href.length > PAGE_URL_MAX) return null;
  const path = `${url.pathname}${url.search}`;
  if (safePath(path) === false) return null;
  return { href, hostname, path };
}

function ipLiteral(hostname: string): boolean {
  if (hostname.startsWith('[') === true || hostname.includes(':') === true) {
    return true;
  }
  return /^(?:\d{1,3}\.){3}\d{1,3}$/.test(hostname);
}

function dnsName(hostname: string): boolean {
  if (hostname.length === 0 || hostname.length > 253) return false;
  if (hostname.startsWith('.') === true || hostname.endsWith('.') === true) {
    return false;
  }
  const labels = hostname.split('.');
  if (labels.length < 2) return false;
  for (let i = 0; i < labels.length; i += 1) {
    const label = labels[i];
    if (label === undefined || label.length === 0 || label.length > 63) {
      return false;
    }
    if (label === 'localhost') return false;
    if (/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label) === false) {
      return false;
    }
  }
  const tld = labels[labels.length - 1];
  if (tld === undefined || /^[0-9]+$/.test(tld) === true) return false;
  if (BLOCKED_SUFFIX.has(tld) === true) return false;
  return true;
}

function safePath(path: string): boolean {
  if (path.length === 0 || path.startsWith('/') === false) return false;
  return /[\u0000-\u0020\u007f]/.test(path) === false;
}
