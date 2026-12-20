/** HTML, XML, and other textual bodies. Two mebibytes. */
export const PAGE_RESPONSE_BYTE_CAP = 2 * 1024 * 1024;

/**
 * PDF and image bodies, and native reader stdout. Twelve mebibytes.
 * Textual responses stay at {@link PAGE_RESPONSE_BYTE_CAP}.
 */
export const PAGE_DOCUMENT_BYTE_CAP = 12 * 1024 * 1024;

/**
 * Budget for DNS, TCP, TLS, and the body. Activity cannot extend it.
 * The caller's abort ends the read sooner.
 */
export const PAGE_READ_BUDGET_MS = 12_000;

/** Native reader time after the transport budget. Abort ends it sooner. */
export const PAGE_DOCUMENT_BUDGET_MS = 30_000;

/**
 * Highest 1-based page number stored on an excerpt.
 * Matches the metadata check used when a page is replayed.
 */
export const PAGE_DOCUMENT_MAX_PAGE = 100_000;

/**
 * Longest OCR page list stored on an excerpt.
 * A longer list is invalid, not clipped.
 */
export const PAGE_DOCUMENT_MAX_OCR_PAGES = 512;
