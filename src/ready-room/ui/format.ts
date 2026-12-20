import type { RoomSummary, Turn } from '../types';

/** Formats the reader may label. Anything else is ignored. */
export type SourceFormat = 'html' | 'text' | 'pdf' | 'image';

/**
 * Facts a read can report. Absent fields are unknown, not a guess.
 * Page numbers are the reader's own 1-based pages.
 */
export interface SourceFacts {
  format?: SourceFormat;
  pageCount?: number;
  truncated?: boolean;
  ocrPages?: number[];
}

/** One in-progress or finished source, addressed by URL. */
export interface ReadingStatus extends SourceFacts {
  url: string;
}

/** Saved excerpt plus optional reader facts. Text is unchanged. */
export interface ShownSource extends ReadingStatus {
  text: string;
  truncated: boolean;
  fetchedAt: string;
}

/**
 * Shown while a public URL is offered or being read.
 * Names the supported kinds and where page count and truncation appear.
 * OCR is a fallible recognition step, not a claim that the text is exact.
 */
export const SOURCE_READ_NOTE =
  'Public PDF, HTML, and text can be read. When a read reports them, format, total page count, and truncation show on the excerpt before you expand it. When OCR is used, it can miss or misread text.';

const FORMAT_LABEL: Record<SourceFormat, string> = {
  html: 'HTML',
  text: 'Text',
  pdf: 'PDF',
  image: 'Image',
};

/** Matches the reader's OCR page cap. A longer list is still disclosed. */
const OCR_PAGE_LABEL_CAP = 20;

/** Same upper bound the reader accepts for a page number. */
const MAX_PAGE_NUMBER = 100_000;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function trimNumber(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  if (Number.isInteger(rounded)) return String(rounded);
  return rounded.toFixed(1);
}

/** Binary units for optional `memoryBytes`. Null when the value cannot be shown. */
export function formatBytes(bytes: number): string | null {
  if (Number.isFinite(bytes) === false || bytes < 0) return null;
  const units = ['B', 'KB', 'MB', 'GB'] as const;
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const shown = unit === 0 ? String(Math.round(value)) : trimNumber(value);
  return `${shown} ${units[unit]}`;
}

/**
 * Provenance for one stored reply: model, whether the Addi profile was on,
 * and the reasoning level that was requested. This is not a reasoning trace.
 */
export function formatProvenance(
  turn: Pick<Turn, 'model' | 'profile' | 'thinking'>,
): string {
  const profile = turn.profile === true ? 'Addi profile' : 'Profile off';
  const thinking = turn.thinking === 'low' ? 'Reasoning low' : 'Reasoning off';
  return `${turn.model} · ${profile} · ${thinking}`;
}

/** Performance line. Missing or non-finite stats produce null rather than a guess. */
export function formatTurnStats(stats: Turn['stats']): string | null {
  if (typeof stats !== 'object' || stats === null) return null;
  if (
    isFiniteNumber(stats.input) === false ||
    isFiniteNumber(stats.output) === false ||
    isFiniteNumber(stats.seconds) === false ||
    isFiniteNumber(stats.tokensPerSecond) === false
  ) {
    return null;
  }
  const parts = [
    `${stats.input} in`,
    `${stats.output} out`,
    `${trimNumber(stats.seconds)} s`,
    `${trimNumber(stats.tokensPerSecond)} tok/s`,
  ];
  if (isFiniteNumber(stats.memoryBytes) && stats.memoryBytes >= 0) {
    const memory = formatBytes(stats.memoryBytes);
    if (memory !== null) parts.push(memory);
  }
  if (isFiniteNumber(stats.omitted)) {
    parts.push(`${stats.omitted} omitted`);
  }
  return parts.join(' · ');
}

/** Stopped and failed stay visible. A completed turn does not need a badge. */
export function turnStatusLabel(status: Turn['status']): string | null {
  if (status === 'stopped') return 'Stopped';
  if (status === 'failed') return 'Failed';
  return null;
}

export function replySpeaker(profile: boolean): string {
  if (profile === true) return 'Addi';
  return 'Assistant';
}

export function formatWhen(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
}

export function displayTitle(title: string): string {
  const trimmed = title.trim();
  if (trimmed.length > 0) return trimmed;
  return 'Untitled chat';
}

/** Insert a new summary at the top. Refresh an existing id in place. */
export function upsertSummary(
  rooms: readonly RoomSummary[],
  next: RoomSummary,
): RoomSummary[] {
  const summary: RoomSummary = {
    id: next.id,
    title: next.title,
    updatedAt: next.updatedAt,
  };
  const index = rooms.findIndex((room) => room.id === summary.id);
  if (index === -1) return [summary, ...rooms];
  const copy = rooms.slice();
  copy[index] = summary;
  return copy;
}

/**
 * True when the reader is near the bottom of a scrollport.
 * Used so a streaming reply follows the latest text unless they scrolled up.
 */
export function shouldStickToBottom(
  position: {
    scrollHeight: number;
    scrollTop: number;
    clientHeight: number;
  },
  threshold = 80,
): boolean {
  const distance =
    position.scrollHeight - position.scrollTop - position.clientHeight;
  return distance <= threshold;
}

function isSourceFormat(value: unknown): value is SourceFormat {
  return (
    value === 'html' || value === 'text' || value === 'pdf' || value === 'image'
  );
}

function positiveInt(value: unknown): number | null {
  if (typeof value !== 'number') return null;
  if (Number.isInteger(value) === false) return null;
  if (value < 1 || value > MAX_PAGE_NUMBER) return null;
  return value;
}

function ocrPageList(value: unknown): number[] | null {
  if (Array.isArray(value) === false) return null;
  const pages: number[] = [];
  for (const item of value) {
    const page = positiveInt(item);
    if (page === null) continue;
    if (pages.includes(page) === true) continue;
    pages.push(page);
  }
  pages.sort((left, right) => left - right);
  if (pages.length === 0) return null;
  return pages;
}

function factsFrom(record: Record<string, unknown>): SourceFacts {
  const facts: SourceFacts = {};
  if (isSourceFormat(record.format)) facts.format = record.format;
  const pageCount = positiveInt(record.pageCount);
  if (pageCount !== null) facts.pageCount = pageCount;
  if (typeof record.truncated === 'boolean') facts.truncated = record.truncated;
  const ocrPages = ocrPageList(record.ocrPages);
  if (ocrPages !== null) facts.ocrPages = ocrPages;
  return facts;
}

function withFacts(url: string, facts: SourceFacts): ReadingStatus {
  const status: ReadingStatus = { url };
  if (facts.format !== undefined) status.format = facts.format;
  if (facts.pageCount !== undefined) status.pageCount = facts.pageCount;
  if (facts.truncated !== undefined) status.truncated = facts.truncated;
  if (facts.ocrPages !== undefined) status.ocrPages = facts.ocrPages;
  return status;
}

function joinPageNumbers(pages: readonly number[]): string {
  if (pages.length <= 1) return String(pages[0] ?? '');
  if (pages.length === 2) return `${pages[0]} and ${pages[1]}`;
  const last = pages[pages.length - 1];
  return `${pages.slice(0, -1).join(', ')}, and ${last}`;
}

/**
 * Names the pages the reader marked for OCR.
 * The sentence says recognition can miss or misread text.
 */
function ocrNote(pages: readonly number[]): string {
  const listed =
    pages.length > OCR_PAGE_LABEL_CAP
      ? pages.slice(0, OCR_PAGE_LABEL_CAP)
      : pages;
  const named =
    listed.length === 1
      ? `OCR used on page ${listed[0]}.`
      : `OCR used on pages ${joinPageNumbers(listed)}.`;
  const extra = pages.length - listed.length;
  const remainder =
    extra === 1
      ? ' 1 more page was also reported.'
      : extra > 1
        ? ` ${extra} more pages were also reported.`
        : '';
  return `${named}${remainder} It can miss or misread text.`;
}

/**
 * Plain-text facts for one source, without the URL.
 * Truncation is stated only when the reader sent a boolean.
 * OCR pages are listed only when at least one valid page number was sent.
 * An image with no page list says OCR was used on that image, not which
 * pages, and says recognition can miss or misread text.
 */
export function sourceFactLabel(facts: SourceFacts): string {
  const parts: string[] = [];
  if (facts.format !== undefined) parts.push(FORMAT_LABEL[facts.format]);
  if (facts.pageCount !== undefined) {
    parts.push(
      facts.pageCount === 1 ? '1 page total' : `${facts.pageCount} pages total`,
    );
  }
  if (facts.truncated === true) parts.push('Excerpt truncated.');
  if (facts.truncated === false) parts.push('Not truncated.');
  if (facts.ocrPages !== undefined && facts.ocrPages.length > 0) {
    parts.push(ocrNote(facts.ocrPages));
  } else if (facts.format === 'image') {
    parts.push('OCR used on this image. It can miss or misread text.');
  }
  return parts.join(' · ');
}

/**
 * URL plus {@link sourceFactLabel}. Text only: callers must not parse it
 * as HTML. An unknown format, page count, or OCR entry is omitted.
 */
export function sourceStatusLabel(status: ReadingStatus): string {
  const facts = sourceFactLabel(status);
  if (facts.length === 0) return status.url;
  if (status.url.length === 0) return facts;
  return `${status.url} · ${facts}`;
}

/**
 * Optional facts from a reading payload. Unknown properties are dropped,
 * including anything that is not a supported format or a page number.
 */
export function readingStatus(value: object): ReadingStatus | null {
  if (Array.isArray(value) === true) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.url !== 'string') return null;
  return withFacts(record.url, factsFrom(record));
}

/**
 * Keeps a later fact when it is present and the earlier fact otherwise.
 * A false truncation flag is a report, not an absent one.
 */
function mergeReading(
  left: ReadingStatus,
  right: ReadingStatus,
): ReadingStatus {
  const format = right.format !== undefined ? right.format : left.format;
  const pageCount =
    right.pageCount !== undefined ? right.pageCount : left.pageCount;
  const truncated =
    right.truncated !== undefined ? right.truncated : left.truncated;
  const ocrPages =
    right.ocrPages !== undefined ? right.ocrPages : left.ocrPages;
  return withFacts(right.url, { format, pageCount, truncated, ocrPages });
}

/** Insert or refresh one URL. Other URLs stay in their existing order. */
export function withReadingUpdate(
  current: readonly ReadingStatus[],
  next: ReadingStatus,
): ReadingStatus[] {
  const index = current.findIndex((item) => item.url === next.url);
  if (index === -1) return [...current, next];
  const existing = current[index];
  if (existing === undefined) return [...current, next];
  const copy = current.slice();
  copy[index] = mergeReading(existing, next);
  return copy;
}

/**
 * A saved excerpt safe to render as text. Legacy pages without format,
 * page count, or OCR pages still pass. Hostile or partial metadata is
 * dropped rather than shown.
 */
export function shownSource(value: unknown): ShownSource | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (
    typeof record.url !== 'string' ||
    typeof record.text !== 'string' ||
    typeof record.truncated !== 'boolean' ||
    typeof record.fetchedAt !== 'string'
  ) {
    return null;
  }
  const shown: ShownSource = {
    url: record.url,
    text: record.text,
    truncated: record.truncated,
    fetchedAt: record.fetchedAt,
  };
  const facts = factsFrom(record);
  if (facts.format !== undefined) shown.format = facts.format;
  if (facts.pageCount !== undefined) shown.pageCount = facts.pageCount;
  if (facts.ocrPages !== undefined) shown.ocrPages = facts.ocrPages;
  return shown;
}
