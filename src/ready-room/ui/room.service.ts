import { inject, injectable } from 'inversify';
import type { Room, RoomEvent, RoomState, Turn, TurnRequest } from '../types';
import { messageLinks } from '../utils/links';
import {
  RoomRequestError,
  clampPublicMessage,
  isAbortError,
  isSignalAborted,
  publicErrorMessage,
} from './errors';
import {
  READY_ROOM_CONTEXT_LIMIT,
  READY_ROOM_LINK_LIMIT,
  READY_ROOM_MESSAGE_LIMIT,
  READY_ROOM_SCREENSHOT_COUNT,
} from './limits';
import type { IReadyRoomRepository } from './room.repository';
import { isSendableJpeg } from './screenshot';
import { READY_ROOM_TOKENS } from './tokens';

/**
 * What the screen asks to send. `roomId` null starts a chat. `context` is
 * ignored unless the chat is new. `onEvent` runs for each stream event
 * before the turn settles, including `start`, so the screen can keep the id.
 */
export interface SendTurnInput {
  roomId: string | null;
  context: string;
  message: string;
  /** One raw base64 JPEG. Omit when `screenshots` is set. */
  screenshot?: string;
  /** Two to four raw base64 JPEGs, in order. Omit when `screenshot` is set. */
  screenshots?: string[];
  /** Checked or confirmed HTTPS URLs. Omit when none are selected. */
  links?: string[];
  /**
   * Reply to a page-read suggestion. `skip` sends no links. `approve` and
   * `manual` may name exact suggested URLs that are not in this message.
   */
  linkDecision?: 'approve' | 'manual' | 'skip';
  model: string;
  profile: boolean;
  thinking: Turn['thinking'];
  onEvent: (event: RoomEvent) => void;
  signal: AbortSignal;
}

export interface SendTurnResult {
  roomId: string | null;
  room: Room | null;
  aborted: boolean;
  /**
   * True after the server emits `start`. Until then the turn is not saved,
   * even when the chat id was already known.
   */
  started: boolean;
  /** Safe to show. Null when the turn finished or a stop reloaded cleanly. */
  error: string | null;
  /**
   * The server paused before `start` and saved nothing. The screen must
   * ask before any fetch. Null when this send was not that pause.
   */
  linkRequest: { links: string[]; byModel: boolean } | null;
}

/**
 * Turn rules for the local Ready Room: caps, which fields go on the wire,
 * and reloading a partial room after stop.
 *
 * @remarks
 * Context is posted only when `roomId` is absent, and only after trim, up to
 * 4000 characters. Messages are trimmed and capped at 10000. A message may
 * be empty when at least one screenshot is attached. One JPEG uses the
 * legacy `screenshot` field. Two to four use `screenshots`, never both.
 * Links without a decision must be explicit HTTPS selections from that
 * message, at most 3. `approve` and `manual` keep the exact suggested URLs,
 * including ones from an earlier user turn. `skip` omits links. A
 * `link-request` ends the POST before `start` and does not reload the chat.
 * Stopping aborts the POST, then `GET /api/rooms/<id>` without that aborted
 * signal once a start id exists. A failure before `start` does not reload
 * an existing chat, so the screen can keep the unsent draft, images, and
 * link choices. `readLocalImage` runs only when the screen asks for one
 * path. Nothing here is written to browser storage, and stream bodies are
 * not logged. The reasoning *setting* is sent; a reasoning trace is not a
 * field this service reads or returns.
 */
export interface IReadyRoomService {
  loadState(signal?: AbortSignal): Promise<RoomState>;
  openRoom(id: string, signal?: AbortSignal): Promise<Room>;
  sendTurn(input: SendTurnInput): Promise<SendTurnResult>;
  /** One local image. Does not inspect the message or choose a path. */
  readLocalImage(path: string, signal?: AbortSignal): Promise<Blob>;
}

interface ReloadResult {
  room: Room | null;
  error: string | null;
}

@injectable()
export class ReadyRoomService implements IReadyRoomService {
  constructor(
    @inject(READY_ROOM_TOKENS.ReadyRoomRepository)
    private readonly _rooms: IReadyRoomRepository,
  ) {}

  /** @inheritDoc */
  loadState(signal?: AbortSignal): Promise<RoomState> {
    return this._rooms.getState(signal);
  }

  /** @inheritDoc */
  openRoom(id: string, signal?: AbortSignal): Promise<Room> {
    return this._rooms.getRoom(id, signal);
  }

  /** @inheritDoc */
  readLocalImage(path: string, signal?: AbortSignal): Promise<Blob> {
    if (path.length === 0) {
      return Promise.reject(
        new RoomRequestError('That file path could not be read.'),
      );
    }
    return this._rooms.readLocalImage(path, signal);
  }

  /** @inheritDoc */
  async sendTurn(input: SendTurnInput): Promise<SendTurnResult> {
    const composed = this._compose(input);
    if (composed.ok === false) {
      return {
        roomId: input.roomId,
        room: null,
        aborted: false,
        started: false,
        error: composed.error,
        linkRequest: null,
      };
    }

    let roomId = composed.request.id ?? null;
    let startedId: string | null = null;
    let stream: AsyncIterable<RoomEvent>;
    try {
      stream = this._rooms.streamChat(composed.request, input.signal);
    } catch (error) {
      return this._failStream(roomId, startedId, input.signal, error);
    }

    try {
      for await (const event of stream) {
        if (event.type === 'link-request') {
          input.onEvent(event);
          return {
            roomId,
            room: null,
            aborted: false,
            started: false,
            error: null,
            linkRequest: {
              links: event.links.slice(),
              byModel: event.byModel,
            },
          };
        }
        if (event.type === 'start') {
          roomId = event.id;
          startedId = event.id;
        }
        input.onEvent(event);
        if (event.type === 'done') {
          return {
            roomId: event.room.id,
            room: event.room,
            aborted: false,
            started: true,
            error: null,
            linkRequest: null,
          };
        }
        if (event.type === 'error') {
          if (startedId === null) {
            return {
              roomId,
              room: null,
              aborted: false,
              started: false,
              error: replyError(event.message),
              linkRequest: null,
            };
          }
          const reloaded = await this._reload(startedId);
          return {
            roomId: startedId,
            room: reloaded.room,
            aborted: false,
            started: true,
            error: replyError(event.message),
            linkRequest: null,
          };
        }
      }
    } catch (error) {
      return this._failStream(roomId, startedId, input.signal, error);
    }

    if (isSignalAborted(input.signal)) {
      return this._afterStop(roomId, startedId);
    }
    const reloaded = await this._reload(startedId);
    return {
      roomId: startedId ?? roomId,
      room: reloaded.room,
      aborted: false,
      started: startedId !== null,
      error: 'The reply ended before it finished.',
      linkRequest: null,
    };
  }

  private _compose(
    input: SendTurnInput,
  ): { ok: true; request: TurnRequest } | { ok: false; error: string } {
    const message = input.message.trim();
    if (message.length > READY_ROOM_MESSAGE_LIMIT) {
      return {
        ok: false,
        error: `Messages stay within ${READY_ROOM_MESSAGE_LIMIT} characters.`,
      };
    }
    const images = imageFields(input.screenshot, input.screenshots);
    if (images.ok === false) return images;
    if (message.length === 0 && images.hasImage === false) {
      return { ok: false, error: 'Write a message before sending.' };
    }
    const model = input.model.trim();
    if (model.length === 0) {
      return { ok: false, error: 'Choose a model before sending.' };
    }

    const request: TurnRequest = {
      message,
      model,
      profile: input.profile,
      thinking: input.thinking,
    };
    if (images.screenshot !== undefined) request.screenshot = images.screenshot;
    if (images.screenshots !== undefined) {
      request.screenshots = images.screenshots;
    }
    const picked = checkedLinks(message, input.links, input.linkDecision);
    if (picked.ok === false) return picked;
    if (picked.links !== undefined) request.links = picked.links;
    if (picked.decision !== undefined) request.linkDecision = picked.decision;

    const roomId = input.roomId === null ? '' : input.roomId.trim();
    if (roomId.length > 0) {
      request.id = roomId;
      return { ok: true, request };
    }

    const context = input.context.trim();
    if (context.length > READY_ROOM_CONTEXT_LIMIT) {
      return {
        ok: false,
        error: `Pasted context stays within ${READY_ROOM_CONTEXT_LIMIT} characters.`,
      };
    }
    if (context.length > 0) request.context = context;
    return { ok: true, request };
  }

  private async _failStream(
    roomId: string | null,
    startedId: string | null,
    signal: AbortSignal,
    error: unknown,
  ): Promise<SendTurnResult> {
    if (isSignalAborted(signal) || isAbortError(error)) {
      return this._afterStop(roomId, startedId);
    }
    if (startedId === null) {
      return {
        roomId,
        room: null,
        aborted: false,
        started: false,
        error: publicErrorMessage(error, 'The reply failed.'),
        linkRequest: null,
      };
    }
    const reloaded = await this._reload(startedId);
    return {
      roomId: startedId,
      room: reloaded.room,
      aborted: false,
      started: true,
      error: publicErrorMessage(error, 'The reply failed.'),
      linkRequest: null,
    };
  }

  /**
   * Stop keeps whatever the process already wrote, via a fresh GET.
   * Before `start`, nothing was written, so an existing chat is not reloaded.
   */
  private async _afterStop(
    roomId: string | null,
    startedId: string | null,
  ): Promise<SendTurnResult> {
    const reloaded = await this._reload(startedId);
    return {
      roomId: startedId ?? roomId,
      room: reloaded.room,
      aborted: true,
      started: startedId !== null,
      error: reloaded.error,
      linkRequest: null,
    };
  }

  private async _reload(roomId: string | null): Promise<ReloadResult> {
    if (roomId === null || roomId.trim().length === 0) {
      return { room: null, error: null };
    }
    try {
      const room = await this._rooms.getRoom(roomId);
      return { room, error: null };
    } catch (error) {
      return {
        room: null,
        error: publicErrorMessage(
          error,
          'The saved chat could not be reloaded.',
        ),
      };
    }
  }
}

function replyError(message: string): string {
  const trimmed = message.trim();
  if (trimmed.length === 0) return 'The reply failed.';
  return clampPublicMessage(trimmed, 'The reply failed.');
}

const SHOT_ERROR =
  'That screenshot could not be sent. Remove it and try again.';

/**
 * One JPEG stays on the legacy field. Several use `screenshots`.
 * Both fields, a bad JPEG, or more than four images are refused.
 */
function imageFields(
  screenshot: string | undefined,
  screenshots: readonly string[] | undefined,
):
  | { ok: true; hasImage: boolean; screenshot?: string; screenshots?: string[] }
  | { ok: false; error: string } {
  const many = screenshots !== undefined && screenshots.length > 0;
  const single = screenshot !== undefined;
  if (single === true && many === true) {
    return {
      ok: false,
      error: 'Send a single screenshot or a list, not both.',
    };
  }
  if (single === true) {
    if (isSendableJpeg(screenshot) === false)
      return { ok: false, error: SHOT_ERROR };
    return { ok: true, hasImage: true, screenshot };
  }
  if (many === true && screenshots !== undefined) {
    if (screenshots.length > READY_ROOM_SCREENSHOT_COUNT) {
      return { ok: false, error: 'Attach at most 4 screenshots.' };
    }
    for (const image of screenshots) {
      if (isSendableJpeg(image) === false)
        return { ok: false, error: SHOT_ERROR };
    }
    if (screenshots.length === 1) {
      const only = screenshots[0];
      if (only === undefined) return { ok: false, error: SHOT_ERROR };
      return { ok: true, hasImage: true, screenshot: only };
    }
    return { ok: true, hasImage: true, screenshots: [...screenshots] };
  }
  return { ok: true, hasImage: false };
}

/**
 * Without a decision, keep distinct HTTPS links found in this message.
 * `approve` and `manual` keep the exact strings, even from an earlier turn.
 * `skip` drops every link. Empty input omits the field.
 */
function checkedLinks(
  message: string,
  links: readonly string[] | undefined,
  decision: SendTurnInput['linkDecision'],
):
  | {
      ok: true;
      links?: string[];
      decision?: 'approve' | 'manual' | 'skip';
    }
  | { ok: false; error: string } {
  if (decision === 'skip') return { ok: true, decision: 'skip' };
  if (decision === 'approve' || decision === 'manual') {
    if (links === undefined || links.length === 0) {
      return {
        ok: false,
        error: 'Choose the pages to read, or send without fetching.',
      };
    }
    if (links.length > READY_ROOM_LINK_LIMIT) {
      return { ok: false, error: 'Select at most 3 links.' };
    }
    const picked: string[] = [];
    const seen = new Set<string>();
    for (const link of links) {
      if (link.length === 0 || seen.has(link)) {
        return { ok: false, error: 'Those pages could not be confirmed.' };
      }
      seen.add(link);
      picked.push(link);
    }
    return { ok: true, links: picked, decision };
  }
  if (links === undefined || links.length === 0) return { ok: true };
  if (links.length > READY_ROOM_LINK_LIMIT) {
    return { ok: false, error: 'Select at most 3 links.' };
  }
  const choices = new Set(messageLinks(message));
  const picked: string[] = [];
  for (const link of links) {
    if (choices.has(link) === false) {
      return {
        ok: false,
        error: 'Select links that appear in this message.',
      };
    }
    choices.delete(link);
    picked.push(link);
  }
  return { ok: true, links: picked };
}
