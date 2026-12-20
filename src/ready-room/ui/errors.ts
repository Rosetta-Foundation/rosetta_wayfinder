/**
 * Failures the Ready Room may show to a person.
 * Messages are one line and bounded so a response body or log cannot
 * spill onto the screen.
 */

const MAX_PUBLIC_CHARS = 300;

export class RoomRequestError extends Error {
  readonly name = 'RoomRequestError';

  constructor(message: string) {
    super(message);
  }
}

/** Collapse whitespace and cap length. Empty input becomes `fallback`. */
export function clampPublicMessage(message: string, fallback: string): string {
  const oneLine = message.replace(/\s+/g, ' ').trim();
  if (oneLine.length === 0) return fallback;
  if (oneLine.length <= MAX_PUBLIC_CHARS) return oneLine;
  return `${oneLine.slice(0, MAX_PUBLIC_CHARS - 3)}...`;
}

export function isAbortError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  if (!('name' in error)) return false;
  return error.name === 'AbortError';
}

/**
 * Read `aborted` through a call so TypeScript does not freeze the flag
 * at its value from an earlier check. The flag changes when the person hits Stop.
 */
export function isSignalAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

/**
 * A message safe to render. Abort stays an abort (callers branch on
 * {@link isAbortError}); this helper is for everything else.
 */
export function publicErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof RoomRequestError) return error.message;
  if (isAbortError(error)) return fallback;
  if (error instanceof Error) {
    return clampPublicMessage(error.message, fallback);
  }
  return fallback;
}

/**
 * Read `{ error: string }` from a non-200 JSON body.
 * Any other field is ignored so logs and stacks never reach the UI.
 */
export function readApiError(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  if (!('error' in value) || typeof value.error !== 'string') return null;
  const message = value.error.replace(/\s+/g, ' ').trim();
  if (message.length === 0) return null;
  return clampPublicMessage(message, message);
}
