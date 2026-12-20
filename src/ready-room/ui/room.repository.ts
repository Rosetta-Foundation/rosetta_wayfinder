import { injectable } from 'inversify';
import type { Room, RoomEvent, RoomState, TurnRequest } from '../types';
import {
  RoomRequestError,
  isAbortError,
  isSignalAborted,
  publicErrorMessage,
  readApiError,
} from './errors';
import { roomResourcePath } from './paths';
import { parseRoom, parseRoomEvent, parseRoomState } from './parse';

/**
 * Browser transport for the local Ready Room API.
 * `fetch` and NDJSON parsing live here. Limits, when context may be sent,
 * and what to do after abort live in the service.
 *
 * @remarks
 * No `Authorization` header is attached. Bodies are not logged. A non-200
 * response contributes only its JSON `error` string. `redirect: 'error'`
 * refuses to follow the POST off this origin. Abort errors propagate so
 * the service can tell a stop from a failure.
 */
export interface IReadyRoomRepository {
  /** `GET /api/state`. */
  getState(signal?: AbortSignal): Promise<RoomState>;
  /** `GET /api/rooms/<id>`. Rejects when `id` is not a single safe path segment. */
  getRoom(id: string, signal?: AbortSignal): Promise<Room>;
  /**
   * `POST /api/chat` as `application/json`, then one {@link RoomEvent} per
   * NDJSON line. Blank lines are skipped. The signal belongs to this POST only.
   */
  streamChat(body: TurnRequest, signal: AbortSignal): AsyncIterable<RoomEvent>;
  /**
   * `POST /api/local-image` with `{ path }` after an explicit attach.
   * Same-origin only. A 200 body is the raw image bytes. A non-200 body
   * contributes only its JSON `error` string.
   */
  readLocalImage(path: string, signal?: AbortSignal): Promise<Blob>;
}

function requestInit(
  method: 'GET' | 'POST',
  signal: AbortSignal | undefined,
  body?: string,
  accept?: string,
): RequestInit {
  const headers: Record<string, string> = {
    Accept:
      accept ??
      (method === 'POST' ? 'application/x-ndjson' : 'application/json'),
  };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  return {
    method,
    headers,
    body,
    signal,
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
  };
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new RoomRequestError(
      'The local service sent an unreadable response.',
    );
  }
}

async function errorFromResponse(
  response: Response,
): Promise<RoomRequestError> {
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    parsed = undefined;
  }
  const message = readApiError(parsed);
  if (message !== null) return new RoomRequestError(message);
  return new RoomRequestError(`The local service returned ${response.status}.`);
}

@injectable()
export class BrowserRoomRepository implements IReadyRoomRepository {
  /** @inheritDoc */
  async getState(signal?: AbortSignal): Promise<RoomState> {
    const payload = await this._get('/api/state', signal);
    return parseRoomState(payload);
  }

  /** @inheritDoc */
  async getRoom(id: string, signal?: AbortSignal): Promise<Room> {
    const path = roomResourcePath(id);
    if (path === null) {
      throw new RoomRequestError('That chat could not be opened.');
    }
    const payload = await this._get(path, signal);
    return parseRoom(payload);
  }

  /** @inheritDoc */
  async readLocalImage(path: string, signal?: AbortSignal): Promise<Blob> {
    if (path.length === 0) {
      throw new RoomRequestError('That file path could not be read.');
    }
    const response = await this._post(
      '/api/local-image',
      JSON.stringify({ path }),
      signal,
      'image/png,image/jpeg,image/webp,application/octet-stream',
    );
    return response.blob();
  }

  /** @inheritDoc */
  async *streamChat(
    body: TurnRequest,
    signal: AbortSignal,
  ): AsyncIterable<RoomEvent> {
    if (isSignalAborted(signal)) {
      throw new DOMException('The operation was aborted.', 'AbortError');
    }
    const response = await this._post(
      '/api/chat',
      JSON.stringify(body),
      signal,
    );
    if (response.body === null) {
      throw new RoomRequestError('The chat response had no body.');
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (true) {
        const step = await reader.read();
        if (step.done === true) {
          buffer += decoder.decode();
          const trailing = buffer.trim();
          if (trailing.length > 0) yield parseRoomEvent(trailing);
          return;
        }
        buffer += decoder.decode(step.value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (trimmed.length === 0) continue;
          yield parseRoomEvent(trimmed);
        }
      }
    } catch (error) {
      if (isAbortError(error) || isSignalAborted(signal)) throw error;
      if (error instanceof RoomRequestError) throw error;
      throw new RoomRequestError(
        'The chat stream broke before the reply finished.',
      );
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Abort can already have disturbed the reader.
      }
    }
  }

  private async _get(url: string, signal?: AbortSignal): Promise<unknown> {
    const response = await this._fetch(url, requestInit('GET', signal));
    if (response.ok === false) throw await errorFromResponse(response);
    return readJson(response);
  }

  private async _post(
    url: string,
    body: string,
    signal: AbortSignal | undefined,
    accept?: string,
  ): Promise<Response> {
    const response = await this._fetch(
      url,
      requestInit('POST', signal, body, accept),
    );
    if (response.ok === false) throw await errorFromResponse(response);
    return response;
  }

  private async _fetch(url: string, init: RequestInit): Promise<Response> {
    try {
      return await globalThis.fetch(url, init);
    } catch (error) {
      if (
        isAbortError(error) ||
        (init.signal !== null &&
          init.signal !== undefined &&
          isSignalAborted(init.signal))
      ) {
        throw error;
      }
      throw new RoomRequestError(
        publicErrorMessage(error, 'The local service could not be reached.'),
      );
    }
  }
}
