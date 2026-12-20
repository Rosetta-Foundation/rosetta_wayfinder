/**
 * Failures from the local Ollama adapter.
 *
 * Messages are fixed phrases. They never include request bodies, prompts,
 * model output, or reasoning. `status` is set only for a classified HTTP
 * failure and is the status code alone.
 */
export type OllamaFailureCode =
  | 'loopback'
  | 'redirect'
  | 'http'
  | 'unreachable'
  | 'incomplete'
  | 'length'
  | 'context'
  | 'invalid_json'
  | 'invalid_list'
  | 'model'
  | 'protocol'
  | 'invalid_input'
  | 'metrics';

export class OllamaRepositoryError extends Error {
  readonly code: OllamaFailureCode;
  readonly status: number | undefined;

  constructor(code: OllamaFailureCode, message: string, status?: number) {
    super(message);
    this.name = 'OllamaRepositoryError';
    this.code = code;
    this.status = status;
  }
}

const LOOPBACK_MESSAGE =
  'Ollama URL must be http://127.0.0.1 with an explicit port.';
const REDIRECT_MESSAGE = 'Ollama refused a redirect.';
const UNREACHABLE_MESSAGE = 'Ollama is unreachable.';
const ABORT_MESSAGE = 'The operation was aborted.';

export const OLLAMA_CONTEXT_MESSAGE =
  'The prompt exceeds the context length available to the model.';
export const OLLAMA_TOO_LARGE_MESSAGE =
  'Ollama rejected the prompt as too large.';
export const OLLAMA_LENGTH_MESSAGE =
  'Ollama stopped because the response reached its length limit.';
export const OLLAMA_INCOMPLETE_MESSAGE =
  'Ollama stream ended before the response was complete.';
export const OLLAMA_INVALID_JSON_MESSAGE =
  'Ollama stream returned invalid JSON.';
export const OLLAMA_PROTOCOL_MESSAGE = 'Ollama stream reported an error.';
export const OLLAMA_METRICS_MESSAGE = 'Ollama stream returned invalid metrics.';
export const OLLAMA_MODEL_MESSAGE =
  'Requested model is not an installed local model.';
export const OLLAMA_INVALID_LIST_MESSAGE = 'Ollama model list was invalid.';
export const OLLAMA_INVALID_INPUT_MESSAGE = 'Inference input is invalid.';

export function loopbackError(): OllamaRepositoryError {
  return new OllamaRepositoryError('loopback', LOOPBACK_MESSAGE);
}

export function redirectError(): OllamaRepositoryError {
  return new OllamaRepositoryError('redirect', REDIRECT_MESSAGE);
}

export function unreachableError(): OllamaRepositoryError {
  return new OllamaRepositoryError('unreachable', UNREACHABLE_MESSAGE);
}

export function httpError(status: number): OllamaRepositoryError {
  const safe = Number.isInteger(status) ? status : 0;
  return new OllamaRepositoryError(
    'http',
    `Ollama request failed (HTTP ${safe}).`,
    safe,
  );
}

export function abortedError(): Error {
  const error = new Error(ABORT_MESSAGE);
  error.name = 'AbortError';
  return error;
}

/**
 * Reads `aborted` at the moment of the call. A direct check narrows the
 * property for the rest of the caller, which hides an abort that happens
 * during a later await.
 */
export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal !== undefined && signal.aborted === true) {
    throw abortedError();
  }
}

export function isAbortError(
  error: unknown,
  signal: AbortSignal | undefined,
): boolean {
  if (signal !== undefined && signal.aborted === true) {
    return true;
  }
  return error instanceof Error && error.name === 'AbortError';
}

/**
 * Maps a transport failure onto a safe error.
 *
 * Repository errors pass through. Abort and redirect are recognized without
 * copying the underlying message, which may contain a foreign URL.
 */
export function mapTransportFailure(
  error: unknown,
  signal?: AbortSignal,
): Error {
  if (error instanceof OllamaRepositoryError) {
    return error;
  }
  if (isAbortError(error, signal)) {
    return abortedError();
  }
  if (
    error instanceof Error &&
    error.message.toLowerCase().includes('redirect')
  ) {
    return redirectError();
  }
  return unreachableError();
}
