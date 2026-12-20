/** Character caps enforced before a turn is posted. UTF-16 length, same as textarea `maxLength`. */
export const READY_ROOM_MESSAGE_LIMIT = 10000;

/** Pasted context is only sent when a chat is created. */
export const READY_ROOM_CONTEXT_LIMIT = 4000;

/** PNG, JPEG, or WebP the browser may read before re-encoding. */
export const READY_ROOM_SCREENSHOT_SOURCE_LIMIT = 16 * 1024 * 1024;

/** Longest edge of the JPEG attached to one turn. */
export const READY_ROOM_SCREENSHOT_EDGE = 1600;

/**
 * Encoded JPEG byte cap. Base64 of this size still fits the request check
 * (`4 * 1024 * 1024` characters).
 */
export const READY_ROOM_SCREENSHOT_JPEG_LIMIT = 3 * 1024 * 1024;

/** Screenshots prepared in the browser and posted with one turn. */
export const READY_ROOM_SCREENSHOT_COUNT = 4;

/** Checked public links included with one message. */
export const READY_ROOM_LINK_LIMIT = 3;
