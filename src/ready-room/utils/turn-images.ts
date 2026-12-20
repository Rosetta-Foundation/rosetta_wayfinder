import { createHash } from 'node:crypto';
import type { Room, Turn, TurnRequest } from '../types';

/** Ordered images accepted on one turn. */
export const MAX_SCREENSHOTS = 4;

/**
 * Decoded JPEG cap. Four mebibytes of canonical base64 is three mebibytes
 * of bytes, so the character check rejects an oversized image before decode.
 */
export const MAX_SCREENSHOT_BYTES = 3 * 1024 * 1024;

const MAX_SCREENSHOT_CHARS = 4 * 1024 * 1024;

/**
 * Context reserved for the first image. Matches the single-image budget so
 * an existing vision turn does not suddenly crowd out history.
 */
const FIRST_IMAGE_RESERVE = 4500;

/**
 * Added for each image after the first. Smaller than the first reserve so
 * two images, some message text, and a few links still fit beside the profile.
 */
const EXTRA_IMAGE_RESERVE = 700;

/**
 * Earliest completed attachments named exactly. Later repeats stay a count
 * so a long chat cannot grow the note with every turn.
 */
const MAX_CITED_TURNS = 2;

const UNATTACHED_PIXELS =
  'Screenshots that are not attached now are not visible. You do not have those pixels. Use the earlier discussion when it is in this prompt. Do not invent pixels or omitted discussion.';

/**
 * Accept one canonical base64 JPEG.
 *
 * The string must round-trip and stay within the decoded byte cap. Ollama
 * decodes the bytes; this check only rejects a shape the room will not send.
 */
function validScreenshot(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value.length > MAX_SCREENSHOT_CHARS) return false;
  if (value.startsWith('/9j/') === false) return false;
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length <= 4) return false;
  if (bytes.length > MAX_SCREENSHOT_BYTES) return false;
  if (bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return false;
  return bytes.toString('base64') === value;
}

function validScreenshotList(value: unknown): value is string[] {
  if (Array.isArray(value) === false) return false;
  if (value.length < 1 || value.length > MAX_SCREENSHOTS) return false;
  return value.every((item) => validScreenshot(item) === true);
}

/**
 * Resolve the legacy field and the ordered list.
 *
 * The two fields are mutually exclusive. `null` means the turn is invalid.
 * An empty result means this turn has no image.
 */
export function acceptedImages(value: object): string[] | null {
  const turn = value as { screenshot?: unknown; screenshots?: unknown };
  const single = turn.screenshot !== undefined;
  const many = turn.screenshots !== undefined;
  if (single === true && many === true) return null;
  if (many === true) {
    if (validScreenshotList(turn.screenshots) === false) return null;
    return [...turn.screenshots];
  }
  if (single === true) {
    if (validScreenshot(turn.screenshot) === false) return null;
    return [turn.screenshot];
  }
  return [];
}

/**
 * Images that will be sent on this generation, in client order.
 * A validated turn never has both fields set.
 */
export function currentImages(input: {
  screenshot?: string;
  screenshots?: string[];
}): string[] {
  if (input.screenshots !== undefined) return [...input.screenshots];
  if (input.screenshot !== undefined) return [input.screenshot];
  return [];
}

/**
 * Bytes to withhold from history and page text for the current images.
 * Zero images reserve nothing. Later images cost less than the first.
 */
export function imageReserve(count: number): number {
  if (count <= 0) return 0;
  return FIRST_IMAGE_RESERVE + (count - 1) * EXTRA_IMAGE_RESERVE;
}

/**
 * SHA-256 hex of one decoded JPEG.
 *
 * This is the value stored in `screenshotSha256` and `screenshotHashes`.
 * It hashes the decoded bytes, not the base64 text. Prefer
 * {@link screenshotDigests} so a send decodes each image once. Callers must
 * not put the result into a model note.
 */
export function screenshotDigest(image: string): string {
  return createHash('sha256')
    .update(Buffer.from(image, 'base64'))
    .digest('hex');
}

/**
 * SHA-256 hex of each decoded JPEG, in client order.
 *
 * Compute this once per send and pass the list to the page budget, the
 * history note, the prior-turn markers, and the saved turn.
 */
export function screenshotDigests(images: readonly string[]): string[] {
  return images.map(screenshotDigest);
}

/**
 * Digest fields persisted instead of image bytes.
 *
 * `digests` is {@link screenshotDigests} for this turn, in client order.
 * The legacy single field keeps `screenshotSha256`. An ordered list, including
 * a list of one, keeps `screenshotHashes` and does not also set the legacy field.
 * This does not decode or hash.
 */
export function storedScreenshots(
  input: TurnRequest,
  digests: readonly string[],
): Pick<Turn, 'screenshotSha256' | 'screenshotHashes'> {
  if (input.screenshots !== undefined) {
    return { screenshotHashes: digests.slice() };
  }
  if (input.screenshot !== undefined) {
    const digest = digests[0];
    if (digest === undefined) return {};
    return { screenshotSha256: digest };
  }
  return {};
}

/**
 * Saved digest slots in client order.
 *
 * A non-empty `screenshotHashes` list wins, including a list of one. An empty
 * list falls through to legacy `screenshotSha256`. Non-strings become empty
 * slots so a malformed save cannot throw or match every image. Stopped and
 * failed turns are ignored by callers that walk the room.
 */
function digestSlots(
  turn: Pick<Turn, 'screenshotSha256' | 'screenshotHashes'>,
): string[] {
  const hashes = turn.screenshotHashes;
  if (Array.isArray(hashes) === true && hashes.length > 0) {
    return hashes.map((item) => (typeof item === 'string' ? item : ''));
  }
  const single = turn.screenshotSha256;
  if (typeof single === 'string' && single.length > 0) return [single];
  return [];
}

/**
 * Short marker on one earlier user message.
 *
 * Bytes were not stored on that message. A reattachment names the current
 * image indexes, such as "current image 2", so it cannot be read as the
 * first image on the new message. Screenshots from that same earlier message
 * that were not attached again are stated without a second count. The marker
 * does not depend on which turns fit in the prompt. It does not include
 * digests or bytes.
 */
export function priorImageNote(
  turn: Pick<Turn, 'screenshotSha256' | 'screenshotHashes'>,
  currentDigests: readonly string[] = [],
): string {
  const slots = digestSlots(turn);
  if (slots.length === 0) return '';
  const indexes: number[] = [];
  let matched = 0;
  for (const digest of slots) {
    if (digest.length === 0) continue;
    const found: number[] = [];
    for (let index = 0; index < currentDigests.length; index += 1) {
      if (currentDigests[index] === digest) found.push(index + 1);
    }
    if (found.length === 0) continue;
    matched += 1;
    for (const image of found) {
      if (indexes.includes(image) === false) indexes.push(image);
    }
  }
  if (matched === 0) {
    if (slots.length === 1) {
      return '\n[Prior screenshot not included in this turn.]';
    }
    return `\n[${slots.length} prior screenshots not included in this turn.]`;
  }
  indexes.sort((left, right) => left - right);
  const only = indexes[0];
  const again =
    indexes.length === 1 && only !== undefined
      ? `Reattached as current image ${only}.`
      : `Reattached as current images ${englishList(indexes.map((index) => String(index)))}.`;
  if (matched === slots.length) return `\n[${again}]`;
  return `\n[${again} Other screenshots from this message are not attached now.]`;
}

interface CompletedTurn {
  turnIndex: number;
  slots: string[];
}

interface ShotHit {
  turnIndex: number;
  shots: number[];
}

/** Completed turns only, each digest list read once. */
function completedTurns(room: Room): CompletedTurn[] {
  const rows: CompletedTurn[] = [];
  for (let turnIndex = 0; turnIndex < room.turns.length; turnIndex += 1) {
    const turn = room.turns[turnIndex];
    if (turn === undefined || turn.status !== 'complete') continue;
    rows.push({ turnIndex, slots: digestSlots(turn) });
  }
  return rows;
}

function hitsFor(rows: readonly CompletedTurn[], digest: string): ShotHit[] {
  if (digest.length === 0) return [];
  const hits: ShotHit[] = [];
  for (const row of rows) {
    const shots: number[] = [];
    for (let slot = 0; slot < row.slots.length; slot += 1) {
      if (row.slots[slot] === digest) shots.push(slot + 1);
    }
    if (shots.length > 0) hits.push({ turnIndex: row.turnIndex, shots });
  }
  return hits;
}

/**
 * Display-order record for the latest user message.
 *
 * Present only when at least one current digest matches a completed turn.
 * Indexes are the 1-based order of this request's images. A repeat is an
 * attachment fact, not a claim of new information. The text does not name
 * earlier turns or earlier screenshot numbers, and it does not include
 * digests or bytes. Empty when nothing was reattached.
 */
export function currentAttachmentNote(
  room: Room,
  digests: readonly string[],
): string {
  if (digests.length === 0) return '';
  const rows = completedTurns(room);
  const parts: string[] = [];
  let repeats = 0;
  for (let index = 0; index < digests.length; index += 1) {
    const digest = digests[index] ?? '';
    const repeated = hitsFor(rows, digest).length > 0;
    if (repeated === true) repeats += 1;
    const status =
      repeated === true
        ? 'REPEAT, already shown earlier.'
        : 'no exact prior match.';
    parts.push(`Image ${index + 1}: ${status}`);
  }
  if (repeats === 0) return '';
  return `[Ready Room verified attachment history, in display order: ${parts.join(' ')}]`;
}

/**
 * Newline plus {@link currentAttachmentNote}, or empty.
 *
 * The caller appends this to the latest user message and counts these bytes
 * in the history and page budgets. It is not stored on the turn.
 */
export function currentAttachmentSuffix(
  room: Room,
  digests: readonly string[],
): string {
  const note = currentAttachmentNote(room, digests);
  if (note.length === 0) return '';
  return `\n${note}`;
}

function englishList(items: readonly string[]): string {
  if (items.length === 0) return '';
  if (items.length === 1) return items[0] ?? '';
  if (items.length === 2) {
    const first = items[0] ?? '';
    const second = items[1] ?? '';
    return `${first} and ${second}`;
  }
  const last = items[items.length - 1] ?? '';
  return `${items.slice(0, -1).join(', ')}, and ${last}`;
}

function series(noun: string, indexes: readonly number[]): string {
  const text = englishList(indexes.map((index) => String(index)));
  if (indexes.length === 1) return `${noun} ${text}`;
  return `${noun}s ${text}`;
}

function capitalize(text: string): string {
  if (text.length === 0) return text;
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

function matchSentence(
  currentIndexes: readonly number[],
  hits: readonly ShotHit[],
  included: ReadonlySet<number>,
): string {
  const cited = hits.slice(0, MAX_CITED_TURNS);
  const phrases: string[] = [];
  for (const hit of cited) {
    const phrase =
      included.has(hit.turnIndex) === true
        ? 'discussion in this prompt'
        : 'discussion omitted; do not invent that discussion';
    phrases.push(
      `${series('screenshot', hit.shots)} from turn ${hit.turnIndex + 1} (${phrase})`,
    );
  }
  const verb = currentIndexes.length === 1 ? 'is' : 'are';
  const parts = [
    `${capitalize(series('current image', currentIndexes))} ${verb} ${englishList(phrases)}.`,
  ];
  const rest = hits.length - cited.length;
  if (rest > 0) {
    const noun = rest === 1 ? 'turn' : 'turns';
    parts.push(`Also on ${rest} later completed ${noun}.`);
  }
  return parts.join(' ');
}

/**
 * One system-capability sentence block about exact screenshot repeats.
 *
 * `digests` is {@link screenshotDigests} for the current images. This does
 * not decode or hash. Current indexes and earlier screenshot indexes are
 * 1-based. Turn numbers are 1-based positions in the saved room. Only
 * completed turns count. `included` is the 0-based indexes whose discussion
 * is in this prompt. A missing exact digest is not described as new
 * information. The note never contains digests or image bytes. An empty
 * string means there is nothing grounded to add.
 */
export function imageHistoryNote(
  room: Room,
  digests: readonly string[],
  included: ReadonlySet<number>,
): string {
  const rows = completedTurns(room);
  const groups: { digest: string; indexes: number[] }[] = [];
  for (let index = 0; index < digests.length; index += 1) {
    const digest = digests[index] ?? '';
    const existing = groups.find((group) => group.digest === digest);
    if (existing === undefined) {
      groups.push({ digest, indexes: [index + 1] });
    } else {
      existing.indexes.push(index + 1);
    }
  }
  const earlier: string[] = [];
  for (const row of rows) {
    for (const digest of row.slots) {
      if (digest.length > 0) earlier.push(digest);
    }
  }
  const sentences: string[] = [];
  const unmatched: number[] = [];
  for (const group of groups) {
    const hits = hitsFor(rows, group.digest);
    if (hits.length === 0) {
      for (const imageIndex of group.indexes) unmatched.push(imageIndex);
      if (earlier.length === 0 && group.indexes.length > 1) {
        sentences.push(
          `${capitalize(series('current image', group.indexes))} are the same image.`,
        );
      }
      continue;
    }
    sentences.push(matchSentence(group.indexes, hits, included));
  }
  if (unmatched.length > 0 && earlier.length > 0) {
    unmatched.sort((left, right) => left - right);
    const verb = unmatched.length === 1 ? 'has' : 'have';
    sentences.push(
      `${capitalize(series('current image', unmatched))} ${verb} no exact match among earlier screenshots. No exact match is not proof of new information.`,
    );
  }
  const currentSet = new Set(digests.filter((digest) => digest.length > 0));
  let missing = false;
  for (const digest of earlier) {
    if (currentSet.has(digest) === false) missing = true;
  }
  if (missing === true) sentences.push(UNATTACHED_PIXELS);
  if (sentences.length === 0) return '';
  return `Image history: ${sentences.join(' ')}`;
}

/**
 * Bytes to reserve for {@link imageHistoryNote} before history is chosen.
 *
 * `digests` is the same list the note will use. The omitted-discussion
 * wording is the longest. Reserving it keeps a later, shorter note inside
 * the same budget. The extra byte is the space {@link capabilityText}
 * inserts before a non-empty note. The note does not change which earlier
 * screenshots exist, only whether their discussion is described as present.
 */
export function imageHistoryAllowance(
  room: Room,
  digests: readonly string[],
): number {
  const note = imageHistoryNote(room, digests, new Set());
  if (note.length === 0) return 0;
  return Buffer.byteLength(note) + 1;
}
