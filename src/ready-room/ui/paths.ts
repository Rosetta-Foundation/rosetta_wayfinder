/**
 * Same-origin paths for room resources.
 * Ids are a single path segment. `..` and separators never reach `fetch`,
 * so a room id cannot retarget the request.
 */

const FORBIDDEN_ROOM_ID = /[/?#\\\u0000-\u001F\u007F]/;

export function isSafeRoomId(id: string): boolean {
  if (id.length === 0 || id.length > 512) return false;
  if (id === '.' || id === '..') return false;
  return FORBIDDEN_ROOM_ID.test(id) === false;
}

/** `/api/rooms/<id>` plus an optional suffix such as `/export`. */
export function roomResourcePath(id: string, suffix = ''): string | null {
  if (isSafeRoomId(id) === false) return null;
  return `/api/rooms/${encodeURIComponent(id)}${suffix}`;
}

/** Anchor target for the JSON attachment. Null when `id` is not a safe segment. */
export function roomExportHref(id: string): string | null {
  return roomResourcePath(id, '/export');
}
