import { inject, injectable } from 'inversify';
import { ROOM_TOKENS } from '../tokens';
import type {
  InferenceInput,
  InferenceStats,
  LocalModel,
  RoomConfig,
} from '../types';
import {
  assertInferenceInput,
  assertPageRequest,
  buildChatRequest,
  buildPageRequest,
  readChatStream,
  rejectIfNotOk,
  selectRequestedPages,
} from '../utils/ollama-chat';
import {
  OLLAMA_MODEL_MESSAGE,
  OllamaRepositoryError,
  abortedError,
  isAbortError,
  mapTransportFailure,
  throwIfAborted,
} from '../utils/ollama-errors';
import { selectLocalModels } from '../utils/ollama-models';
import { memoryBytesFromPs } from '../utils/ollama-ps';
import {
  assertResponseOrigin,
  loopbackOllamaOrigin,
} from '../utils/ollama-url';

export { OllamaRepositoryError } from '../utils/ollama-errors';
export type { OllamaFailureCode } from '../utils/ollama-errors';

/**
 * Local inference port for the ready room. Lists installed models, proposes
 * which supplied URLs to read, and streams one chat turn from the loopback
 * Ollama daemon.
 *
 * `models` returns only on-disk local weights from `GET /api/tags`.
 * `requestPages` and `stream` repeat that lookup and require the caller's
 * name and digest to match before `POST /api/chat`. Neither method calls
 * `/api/pull` or fetches a page URL. Resident memory comes from a
 * best-effort `GET /api/ps` after a completed turn.
 *
 * Reasoning fields are discarded. A rejected promise means any text already
 * passed to `emit` is not a result. Errors never include prompts, output,
 * or request bodies.
 */
export interface IInferenceRepository {
  /**
   * Installed local models. Cloud stubs, empty weights, and weights over
   * 45 billion bytes are omitted. Digest values come from `/api/tags`.
   */
  models(): Promise<LocalModel[]>;

  /** Confirm image input before saving a turn or contacting selected sites. */
  supportsVision(model: string, signal: AbortSignal): Promise<boolean>;

  /**
   * Asks the installed model which supplied URLs it needs read.
   *
   * This is only a local proposal. Candidate URLs are never fetched. The
   * only request is `POST /api/chat` on the validated loopback origin,
   * after a fresh name and digest check. `think` is false, context is
   * 24576 (the same window as generation, so weights stay loaded), the
   * predict cap is short, and keep-alive matches a normal turn.
   * The only tool is `read_page`, and its `url` enum is the candidate list.
   * The system prompt says to call that tool for a bare URL or a follow-up
   * when the content is wanted, including a public HTTPS PDF, an image
   * that may need OCR, or common readable text, and not for a casual
   * mention. It must not treat a supplied PDF as unreadable. Numbered
   * candidates are data in the user message. Profile text and page text
   * are not sent. Unsupplied URLs are not requested.
   *
   * The result is the distinct `arguments.url` values from
   * `message.tool_calls` whose function name is `read_page` and which
   * exactly match a candidate, at most three, in call order. Prose,
   * unknown tools, other URLs, and a response error object are ignored.
   * Abort is rethrown. Transport failures use the same safe messages as
   * `stream`.
   */
  requestPages(
    model: LocalModel,
    message: string,
    candidates: string[],
    signal: AbortSignal,
  ): Promise<string[]>;

  /**
   * Streams assistant content for one turn.
   *
   * The model must still be a validated local row. Generation uses a fixed
   * 24576 context, 4096 predict cap, and `90s` keep-alive. Named think
   * level `low` is sent only for `qwen4:35b-a3b`; other models get a
   * boolean. `off` is always false. No tools are offered.
   *
   * When `toolPages` is present, native `read_page` calls and tool results
   * are appended after the last user message. Those results carry the
   * untrusted excerpts, including optional PDF or OCR metadata, and say
   * whether the text is whole, truncated, or empty. The current user
   * message is sent as given, so it can stay plain and the excerpts are
   * not duplicated. Earlier messages are not rewritten. Only that last
   * user message may include images, and all of them are sent, up to four.
   * Images from earlier messages are omitted.
   */
  stream(
    input: InferenceInput,
    emit: (text: string) => void,
    signal: AbortSignal,
  ): Promise<InferenceStats>;
}

/** Local inference only. Never pull a model or follow a redirect. */
@injectable()
export class OllamaRepository implements IInferenceRepository {
  constructor(
    @inject(ROOM_TOKENS.Config)
    private readonly _config: RoomConfig,
  ) {}

  /** @inheritDoc */
  async models(): Promise<LocalModel[]> {
    const origin = loopbackOllamaOrigin(this._config.ollamaUrl);
    return this._localModels(origin, undefined);
  }

  /** Check the installed manifest; never infer capabilities from a tag name. */
  async supportsVision(model: string, signal: AbortSignal): Promise<boolean> {
    const response = await this._request(
      loopbackOllamaOrigin(this._config.ollamaUrl),
      '/api/show',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model }),
        signal,
      },
    );
    await rejectIfNotOk(response);
    const manifest = await readJson(response);
    return (
      typeof manifest === 'object' &&
      manifest !== null &&
      'capabilities' in manifest &&
      Array.isArray(manifest.capabilities) &&
      manifest.capabilities.includes('vision')
    );
  }

  /** @inheritDoc */
  async requestPages(
    model: LocalModel,
    message: string,
    candidates: string[],
    signal: AbortSignal,
  ): Promise<string[]> {
    assertPageRequest(model, message, candidates);
    const origin = loopbackOllamaOrigin(this._config.ollamaUrl);
    throwIfAborted(signal);
    const installed = await this._localModels(origin, signal);
    const match = installed.find((row) => {
      return row.name === model.name && row.digest === model.digest;
    });
    if (match === undefined) {
      throw new OllamaRepositoryError('model', OLLAMA_MODEL_MESSAGE);
    }
    throwIfAborted(signal);
    const response = await this._request(origin, '/api/chat', {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(buildPageRequest(model.name, message, candidates)),
      signal,
    });
    try {
      await rejectIfNotOk(response);
      const payload = await readJson(response);
      throwIfAborted(signal);
      return selectRequestedPages(payload, candidates);
    } catch (error: unknown) {
      if (isAbortError(error, signal)) {
        throw abortedError();
      }
      throw error;
    }
  }

  /** @inheritDoc */
  async stream(
    input: InferenceInput,
    emit: (text: string) => void,
    signal: AbortSignal,
  ): Promise<InferenceStats> {
    assertInferenceInput(input);
    const origin = loopbackOllamaOrigin(this._config.ollamaUrl);
    throwIfAborted(signal);
    const installed = await this._localModels(origin, signal);
    const match = installed.find((model) => {
      return model.name === input.model && model.digest === input.digest;
    });
    if (match === undefined) {
      throw new OllamaRepositoryError('model', OLLAMA_MODEL_MESSAGE);
    }
    throwIfAborted(signal);
    const response = await this._request(origin, '/api/chat', {
      method: 'POST',
      headers: {
        Accept: 'application/x-ndjson',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(buildChatRequest(input)),
      signal,
    });
    await rejectIfNotOk(response);
    const stats = await readChatStream(response.body, emit, signal);
    const memoryBytes = await this._allocation(
      origin,
      input.model,
      input.digest,
      signal,
    );
    if (memoryBytes === undefined) {
      return stats;
    }
    return { ...stats, memoryBytes };
  }

  private async _localModels(
    origin: string,
    signal: AbortSignal | undefined,
  ): Promise<LocalModel[]> {
    const response = await this._request(origin, '/api/tags', {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal,
    });
    await rejectIfNotOk(response);
    const payload = await readJson(response);
    return selectLocalModels(payload);
  }

  /**
   * Resident allocation after a successful turn. HTTP and parse failures
   * are omitted. Abort and a redirect off loopback still fail the turn.
   */
  private async _allocation(
    origin: string,
    model: string,
    digest: string,
    signal: AbortSignal,
  ): Promise<number | undefined> {
    throwIfAborted(signal);
    try {
      const response = await this._request(origin, '/api/ps', {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal,
      });
      if (response.ok === false) {
        await cancelBody(response);
        return undefined;
      }
      const payload = await readJson(response);
      return memoryBytesFromPs(payload, model, digest);
    } catch (error: unknown) {
      if (isAbortError(error, signal)) {
        throw abortedError();
      }
      if (
        error instanceof OllamaRepositoryError &&
        (error.code === 'redirect' || error.code === 'loopback')
      ) {
        throw error;
      }
      return undefined;
    }
  }

  private async _request(
    origin: string,
    path: '/api/tags' | '/api/chat' | '/api/ps' | '/api/show',
    init: RequestInit,
  ): Promise<Response> {
    const signal = init.signal;
    const abortSignal = signal instanceof AbortSignal ? signal : undefined;
    let response: Response;
    try {
      response = await globalThis.fetch(`${origin}${path}`, {
        ...init,
        redirect: 'error',
        cache: 'no-store',
        credentials: 'omit',
      });
    } catch (error: unknown) {
      throw mapTransportFailure(error, abortSignal);
    }
    assertResponseOrigin(response, origin);
    return response;
  }
}

async function readJson(response: Response): Promise<unknown> {
  try {
    const text = await response.text();
    return JSON.parse(text) as unknown;
  } catch (error: unknown) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw error;
    }
    throw new OllamaRepositoryError(
      'invalid_json',
      'Ollama returned invalid JSON.',
    );
  }
}

async function cancelBody(response: Response): Promise<void> {
  if (response.body === null) {
    return;
  }
  try {
    await response.body.cancel();
  } catch {
    // The status was already unusable. Ignore the cancel reason.
  }
}
