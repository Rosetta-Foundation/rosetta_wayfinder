import { inject, injectable } from 'inversify';
import type { Room, RoomState } from '../types';
import type {
  IReadyRoomService,
  SendTurnInput,
  SendTurnResult,
} from './room.service';
import { READY_ROOM_TOKENS } from './tokens';

export type { SendTurnInput, SendTurnResult };

/**
 * Entry the Ready Room screen calls. It dispatches to the room service and
 * does not apply limits, choose defaults, or decide how a stop is reloaded.
 */
export interface IReadyRoomHandler {
  /** Models, whether the Addi profile exists, and the chat list. */
  loadState(signal?: AbortSignal): Promise<RoomState>;
  /** One saved chat, including context and turns. */
  openRoom(id: string, signal?: AbortSignal): Promise<Room>;
  /**
   * Stream a turn. The screen supplies the abort signal and receives events
   * through `onEvent`. This method does not send on its own.
   */
  sendTurn(input: SendTurnInput): Promise<SendTurnResult>;
  /**
   * Read one local image after the person clicks Attach. This does not
   * scan the message or open a file on its own.
   */
  readLocalImage(path: string, signal?: AbortSignal): Promise<Blob>;
}

@injectable()
export class ReadyRoomHandler implements IReadyRoomHandler {
  constructor(
    @inject(READY_ROOM_TOKENS.ReadyRoomService)
    private readonly _rooms: IReadyRoomService,
  ) {}

  /** @inheritDoc */
  loadState(signal?: AbortSignal): Promise<RoomState> {
    return this._rooms.loadState(signal);
  }

  /** @inheritDoc */
  openRoom(id: string, signal?: AbortSignal): Promise<Room> {
    return this._rooms.openRoom(id, signal);
  }

  /** @inheritDoc */
  sendTurn(input: SendTurnInput): Promise<SendTurnResult> {
    return this._rooms.sendTurn(input);
  }

  /** @inheritDoc */
  readLocalImage(path: string, signal?: AbortSignal): Promise<Blob> {
    return this._rooms.readLocalImage(path, signal);
  }
}
