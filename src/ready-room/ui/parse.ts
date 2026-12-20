import type { Room, RoomEvent, RoomState, RoomSummary, Turn } from '../types';
import { RoomRequestError } from './errors';
import { readingStatus, type ReadingStatus } from './format';
import { isSafeRoomId } from './paths';

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    Array.isArray(value) === false
  );
}

function isTurn(value: unknown): value is Turn {
  if (isRecord(value) === false) return false;
  return (
    typeof value.message === 'string' &&
    typeof value.answer === 'string' &&
    typeof value.model === 'string' &&
    typeof value.profile === 'boolean' &&
    (value.thinking === 'off' || value.thinking === 'low') &&
    (value.status === 'complete' ||
      value.status === 'stopped' ||
      value.status === 'failed') &&
    typeof value.createdAt === 'string'
  );
}

function isRoomSummary(value: unknown): value is RoomSummary {
  if (isRecord(value) === false) return false;
  return (
    typeof value.id === 'string' &&
    isSafeRoomId(value.id) &&
    typeof value.title === 'string' &&
    typeof value.updatedAt === 'string'
  );
}

function isRoom(value: unknown): value is Room {
  if (isRecord(value) === false) return false;
  const contextOk = typeof value.context === 'string';
  const turnsOk = Array.isArray(value.turns) && value.turns.every(isTurn);
  if (contextOk === false || turnsOk === false) return false;
  return isRoomSummary(value);
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === 'string')
  );
}

function isRoomSummaryList(value: unknown): value is RoomSummary[] {
  return Array.isArray(value) && value.every(isRoomSummary);
}

export function parseRoomState(value: unknown): RoomState {
  if (isRecord(value) === false) {
    throw new RoomRequestError('The room list could not be read.');
  }
  const models = value.models;
  const rooms = value.rooms;
  const profileAvailable = value.profileAvailable;
  if (
    isStringArray(models) === false ||
    isRoomSummaryList(rooms) === false ||
    typeof profileAvailable !== 'boolean'
  ) {
    throw new RoomRequestError('The room list could not be read.');
  }
  return { models, profileAvailable, rooms };
}

export function parseRoom(value: unknown): Room {
  if (isRoom(value) === false) {
    throw new RoomRequestError('The saved chat could not be read.');
  }
  return value;
}

/**
 * A reading line keeps the URL and any supported source facts.
 * Other properties are not copied, so an unexpected field cannot reach
 * the screen through this event.
 */
function readingEvent(url: string, status: ReadingStatus | null): RoomEvent {
  const event: RoomEvent & ReadingStatus = { type: 'reading', url };
  if (status === null) return event;
  if (status.format !== undefined) event.format = status.format;
  if (status.pageCount !== undefined) event.pageCount = status.pageCount;
  if (status.truncated !== undefined) event.truncated = status.truncated;
  if (status.ocrPages !== undefined) event.ocrPages = status.ocrPages;
  return event;
}

/**
 * One NDJSON line. The thrown message never includes the line, so a
 * reasoning trace or log embedded in a bad event stays off the screen.
 */
export function parseRoomEvent(line: string): RoomEvent {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new RoomRequestError('The chat stream sent an unreadable event.');
  }
  if (isRecord(value) === false || typeof value.type !== 'string') {
    throw new RoomRequestError('The chat stream sent an unrecognized event.');
  }
  if (
    value.type === 'start' &&
    typeof value.id === 'string' &&
    isSafeRoomId(value.id)
  ) {
    return { type: 'start', id: value.id };
  }
  if (value.type === 'delta' && typeof value.text === 'string') {
    return { type: 'delta', text: value.text };
  }
  if (value.type === 'done' && isRoom(value.room)) {
    return { type: 'done', room: value.room };
  }
  if (value.type === 'error' && typeof value.message === 'string') {
    return { type: 'error', message: value.message };
  }
  if (
    value.type === 'link-request' &&
    isStringArray(value.links) &&
    typeof value.byModel === 'boolean'
  ) {
    return {
      type: 'link-request',
      links: value.links.slice(),
      byModel: value.byModel,
    };
  }
  if (value.type === 'reading' && typeof value.url === 'string') {
    return readingEvent(value.url, readingStatus(value));
  }
  throw new RoomRequestError('The chat stream sent an unrecognized event.');
}
