import { loopbackError, redirectError } from './ollama-errors';

/**
 * Literal ready-room Ollama origin: `http://127.0.0.1:<port>` with no path,
 * query, userinfo, or trailing API prefix. A single trailing slash is
 * accepted and removed. Other loopback names are rejected so a DNS or
 * IPv6 alias cannot widen the host.
 */
const LOOPBACK_HTTP = /^http:\/\/127\.0\.0\.1:([0-9]{1,5})\/?$/;

export function loopbackOllamaOrigin(raw: string): string {
  if (typeof raw !== 'string') {
    throw loopbackError();
  }
  const match = LOOPBACK_HTTP.exec(raw);
  if (match === null) {
    throw loopbackError();
  }
  const portText = match[1];
  if (portText === undefined) {
    throw loopbackError();
  }
  if (portText.length > 1 && portText.startsWith('0')) {
    throw loopbackError();
  }
  const port = Number(portText);
  if (Number.isInteger(port) === false || port < 1 || port > 65535) {
    throw loopbackError();
  }
  return `http://127.0.0.1:${port}`;
}

/**
 * Fails closed when a response was redirected or its final URL left the
 * configured loopback origin. The foreign URL is not copied into the error.
 */
export function assertResponseOrigin(response: Response, origin: string): void {
  if (response.redirected === true) {
    throw redirectError();
  }
  if (response.url.length === 0) {
    return;
  }
  let actual: URL;
  try {
    actual = new URL(response.url);
  } catch {
    throw redirectError();
  }
  const expected = new URL(origin);
  if (actual.protocol !== expected.protocol) {
    throw redirectError();
  }
  if (actual.hostname !== expected.hostname) {
    throw redirectError();
  }
  if (actual.port !== expected.port) {
    throw redirectError();
  }
}
