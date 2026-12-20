/**
 * Injection tokens for the Ready Room page.
 * `Symbol.for` keeps the same key if Jest loads the container and the
 * class from different module instances.
 */
export const READY_ROOM_TOKENS = {
  ReadyRoomHandler: Symbol.for('ReadyRoomHandler'),
  ReadyRoomService: Symbol.for('ReadyRoomService'),
  ReadyRoomRepository: Symbol.for('ReadyRoomRepository'),
} as const;
