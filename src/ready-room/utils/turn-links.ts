import type { Room } from '../types';
import { messageLinks } from './links';

/** Most links the model may be offered, or the user may select, on one send. */
export const LINK_PROPOSAL_LIMIT = 3;

/** Completed user turns searched when the new message has no URL of its own. */
export const RECENT_USER_TURN_LIMIT = 3;

const VERB =
  'look at|pull up|go back to|re-?read|read|open|fetch|load|review|summarize|summarise|visit|check';

const GAP = "(?:\\s+[a-z0-9'’]+){0,8}";

const READ_LINK = new RegExp(
  `\\b(?:${VERB})\\b${GAP}\\s+` +
    '(?:that|the|this|previous|prior|last|earlier|same|above)\\s+' +
    '(?:link|url)\\b',
  'i',
);

const READ_PRIOR_PAGE = new RegExp(
  `\\b(?:${VERB})\\b${GAP}\\s+` +
    '(?:that|previous|prior|last|earlier|above)\\s+' +
    '(?:page|article|site|website)\\b',
  'i',
);

const LINK_I_SENT =
  /\b(?:link|url|page)\s+i\s+(?:sent|pasted|shared|posted)\b/i;

const AGAIN =
  /\b(?:that|the|previous|prior|last|earlier)\s+(?:link|url|page|article)\s+again\b/i;

/**
 * Whether the user is asking to read a link that is not written in this message.
 *
 * The match is a short verb-plus-target phrase. It does not treat a bare
 * discussion of "the page" or "the link between" ideas as a fetch request.
 */
export function asksForPriorLink(message: string): boolean {
  return (
    READ_LINK.test(message) === true ||
    READ_PRIOR_PAGE.test(message) === true ||
    LINK_I_SENT.test(message) === true ||
    AGAIN.test(message) === true
  );
}

/**
 * Distinct HTTPS links the user wrote, newest completed turn first.
 *
 * Only `turn.message` counts. Assistant replies, saved page excerpts, pinned
 * context, and the profile are not sources. Stopped or failed turns are skipped
 * and do not consume one of the three completed-turn slots.
 */
export function recentUserLinks(room: Room): string[] {
  const found: string[] = [];
  let completed = 0;
  for (
    let index = room.turns.length - 1;
    index >= 0 && completed < RECENT_USER_TURN_LIMIT;
    index -= 1
  ) {
    const turn = room.turns[index];
    if (turn === undefined || turn.status !== 'complete') continue;
    completed += 1;
    for (const link of messageLinks(turn.message)) {
      if (found.includes(link) === false) found.push(link);
    }
  }
  return found;
}

/** First links in the current user message, capped for one proposal. */
export function currentLinkCandidates(message: string): string[] {
  return messageLinks(message).slice(0, LINK_PROPOSAL_LIMIT);
}

/** First recent user links, capped for one proposal. */
export function priorLinkCandidates(room: Room): string[] {
  return recentUserLinks(room).slice(0, LINK_PROPOSAL_LIMIT);
}

/**
 * Accept a model proposal only when every URL is one of the candidates.
 *
 * A duplicate, an extra destination, or an empty list is not a request.
 * Order is the model's order. This does not follow redirects or rewrite hosts.
 */
export function acceptedProposal(
  proposed: unknown,
  candidates: readonly string[],
): string[] | null {
  if (Array.isArray(proposed) === false) return null;
  if (proposed.length < 1 || proposed.length > LINK_PROPOSAL_LIMIT) return null;
  const allowed = new Set(candidates);
  const chosen: string[] = [];
  for (const link of proposed) {
    if (typeof link !== 'string') return null;
    if (allowed.has(link) === false) return null;
    if (chosen.includes(link) === true) return null;
    chosen.push(link);
  }
  return chosen;
}

/**
 * Exact user URLs from this message or from recent completed user messages
 * in this same room. Model-only destinations fail closed.
 */
export function linksEligible(
  room: Room,
  message: string,
  links: readonly string[],
): boolean {
  if (links.length < 1 || links.length > LINK_PROPOSAL_LIMIT) return false;
  const allowed = new Set<string>([
    ...messageLinks(message),
    ...recentUserLinks(room),
  ]);
  const seen = new Set<string>();
  for (const link of links) {
    if (allowed.has(link) === false) return false;
    if (seen.has(link) === true) return false;
    seen.add(link);
  }
  return true;
}

function distinctStrings(
  value: unknown,
  minimum: number,
  maximum: number,
): value is string[] {
  if (Array.isArray(value) === false) return false;
  if (value.length < minimum || value.length > maximum) return false;
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') return false;
    if (seen.has(item) === true) return false;
    seen.add(item);
  }
  return true;
}

function selectionsFromMessage(message: string, links: string[]): boolean {
  const choices = new Set(messageLinks(message));
  return links.every((link) => choices.delete(link) === true);
}

/**
 * Structural link rules that do not need the saved room.
 *
 * Skip cannot carry a selection. Approve and manual must name 1–3 strings;
 * whether those strings were written by the user is checked after the room
 * loads. With no decision, a selection must be a subset of this message.
 */
export function validLinkShape(turn: {
  message?: unknown;
  links?: unknown;
  linkDecision?: unknown;
}): boolean {
  const decision = turn.linkDecision;
  if (
    decision !== undefined &&
    decision !== 'approve' &&
    decision !== 'manual' &&
    decision !== 'skip'
  ) {
    return false;
  }
  if (decision === 'skip') return turn.links === undefined;
  if (decision === 'approve' || decision === 'manual') {
    return distinctStrings(turn.links, 1, LINK_PROPOSAL_LIMIT);
  }
  if (turn.links === undefined) return true;
  if (typeof turn.message !== 'string') return false;
  if (distinctStrings(turn.links, 1, LINK_PROPOSAL_LIMIT) === false) {
    return false;
  }
  return selectionsFromMessage(turn.message, turn.links);
}
