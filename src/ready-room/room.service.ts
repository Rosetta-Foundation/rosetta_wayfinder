import { inject, injectable } from 'inversify';
import { randomUUID } from 'node:crypto';
import type { IInferenceRepository } from './repositories/ollama.repository';
import type { ILocalRepository } from './repositories/local.repository';
import {
  type IPageRepository,
  PageReadError,
} from './repositories/page.repository';
import { ROOM_TOKENS } from './tokens';
import type {
  LocalModel,
  PageExcerpt,
  Room,
  RoomEvent,
  RoomState,
  Turn,
  TurnRequest,
} from './types';
import {
  conversation,
  fingerprint,
  invocationHash,
  MIN_PAGE_BUDGET,
  pageBudget,
  validTurn,
} from './utils/conversation';
import {
  currentImages,
  screenshotDigests,
  storedScreenshots,
} from './utils/turn-images';
import {
  acceptedProposal,
  asksForPriorLink,
  currentLinkCandidates,
  linksEligible,
  priorLinkCandidates,
} from './utils/turn-links';

export interface IRoomService {
  state(): Promise<RoomState>;
  open(id: string): Promise<Room | null>;
  asset(path: string): Promise<Buffer | null>;
  chat(
    input: unknown,
    send: (event: RoomEvent) => void,
    signal: AbortSignal,
  ): Promise<void>;
}

type LinkResolution =
  | { type: 'halt' }
  | { type: 'error'; message: string }
  | { type: 'ready'; mode: 'none' | 'inline' | 'tool'; links: string[] };

const INELIGIBLE_LINKS =
  'Select links from this message or from one of your last three completed messages in this chat.';

const LINK_REVIEW_FAILED =
  'The local model could not review links. Try again or choose links yourself.';

/**
 * Abort can flip during an await. A direct `signal.aborted` check is narrowed
 * by TypeScript as if the flag could not change, so read it in a function.
 */
function isAborted(signal: AbortSignal): boolean {
  return signal.aborted === true;
}

/** Serialize inference and writes across tabs; no shared or cross-chat retrieval. */
@injectable()
export class RoomService implements IRoomService {
  private busy = false;
  private pending?: Promise<void>;
  constructor(
    @inject(ROOM_TOKENS.Storage) private readonly _store: ILocalRepository,
    @inject(ROOM_TOKENS.Inference)
    private readonly _inference: IInferenceRepository,
    @inject(ROOM_TOKENS.Pages) private readonly _pages: IPageRepository,
  ) {}

  /** Prefer the tested model. Never send the profile text to the browser. */
  async state(): Promise<RoomState> {
    const models = (await this._inference.models()).map((row) => row.name);
    models.sort(
      (a, b) => Number(b === 'qwen4:35b-a3b') - Number(a === 'qwen4:35b-a3b'),
    );
    return {
      models,
      profileAvailable: (await this._store.profile()).length > 0,
      rooms: await this._store.list(),
    };
  }

  /** A stop may race a reload; let the pending write settle before the read. */
  async open(id: string) {
    if (this.pending !== undefined) await this.pending;
    return this._store.load(id);
  }

  /** Serve only public production assets approved by the store. */
  asset(path: string) {
    return this._store.asset(path);
  }

  /**
   * Accept one turn, or stop before any save when links still need a choice.
   *
   * Screenshot bytes are sent only on this generation. The saved turn keeps
   * digests: `screenshotSha256` for a legacy single image and
   * `screenshotHashes` for an ordered list. Those digests are SHA-256 of the
   * decoded JPEG bytes, computed once for this send and reused for the page
   * budget, the capability note, prior-turn markers, the latest user-message
   * attachment record, and the saved fields. The saved message text is not
   * rewritten.
   * Direct and manual links are
   * quoted into the prompt. `approve` passes the same excerpts as `toolPages`
   * and does not also quote them on the current user message. A `link-request`
   * saves nothing and does not fetch, including when the chat already exists.
   * Interrupted replies are not replayed. `profileSha256` hashes the profile
   * text alone, not the capability note added to the system message.
   */
  async chat(
    input: unknown,
    send: (event: RoomEvent) => void,
    signal: AbortSignal,
  ) {
    const fail = (message: string) => send({ type: 'error', message });
    if (validTurn(input) === false) {
      return fail(
        'Check message length, screenshot format and selected HTTPS links.',
      );
    }
    if (this.busy === true) {
      return fail('Another reply is in progress. Try again after it finishes.');
    }
    this.busy = true;
    try {
      const model = (await this._inference.models()).find((row) => {
        return row.name === input.model;
      });
      if (model === undefined) return fail('Select an available local model.');
      const profile = input.profile === true ? await this._store.profile() : '';
      if (input.profile === true && profile.length === 0) {
        return fail('Profile unavailable. Turn off the profile to continue.');
      }
      const images = currentImages(input);
      if (
        images.length > 0 &&
        (await this._inference.supportsVision(model.name, signal)) === false
      ) {
        return fail(
          'This model does not support screenshots. Choose a vision model or remove the image.',
        );
      }
      if (isAborted(signal) === true) return;
      const createdAt = new Date().toISOString();
      const room = await this.roomFor(input, createdAt);
      if (room === null) return fail('Chat not found. Start a new chat.');
      const resolution = await this.resolveLinks(
        input,
        room,
        model,
        signal,
        send,
      );
      if (resolution.type === 'halt') return;
      if (resolution.type === 'error') return fail(resolution.message);
      const digests = screenshotDigests(images);
      const pages = await this.fetchPages(
        resolution.links,
        input,
        room,
        digests,
        send,
        signal,
      );
      if (pages === null) return;
      const useTool = resolution.mode === 'tool';
      const savedPages = pages.length === 0 ? undefined : [...pages];
      const quoted =
        useTool === false && savedPages !== undefined ? savedPages : undefined;
      const toolPages = useTool === true ? savedPages : undefined;
      const { messages, history, omitted } = conversation(
        room,
        input.message,
        profile,
        quoted,
        images,
        pages.length,
        toolPages,
        digests,
      );
      const turn: Turn = {
        message: input.message,
        ...storedScreenshots(input, digests),
        ...(savedPages === undefined ? {} : { pages: savedPages }),
        ...(useTool === true ? { requestedLinks: [...resolution.links] } : {}),
        answer: '',
        model: model.name,
        profile: input.profile,
        thinking: input.thinking,
        status: 'stopped',
        createdAt,
        provenance: {
          modelDigest: model.digest,
          profileSha256: input.profile === true ? fingerprint(profile) : null,
          messagesSha256: invocationHash(messages, toolPages),
          history,
        },
      };
      room.turns.push(turn);
      room.updatedAt = createdAt;
      await this._store.save(room);
      send({ type: 'start', id: room.id });
      try {
        const stats = await this._inference.stream(
          {
            model: model.name,
            digest: model.digest,
            thinking: input.thinking,
            ...(toolPages === undefined ? {} : { toolPages }),
            messages,
          },
          (text) => {
            turn.answer += text;
            send({ type: 'delta', text });
          },
          signal,
        );
        if (turn.answer.trim().length === 0) throw Error('Empty reply');
        turn.stats = { ...stats, omitted };
        turn.status = 'complete';
      } catch {
        turn.status = isAborted(signal) === true ? 'stopped' : 'failed';
      }
      this.pending = this._store.save(room);
      await this.pending;
      if (turn.status === 'failed') {
        return fail(
          'Local generation did not finish. Your message is saved. Try a shorter message, a new chat or reasoning off.',
        );
      }
      send({ type: 'done', room });
    } finally {
      this.pending = undefined;
      this.busy = false;
    }
  }

  /**
   * New chats stay in memory until a turn is accepted. A continuation loads
   * the saved room and does not create a replacement for a missing id.
   */
  private async roomFor(
    input: TurnRequest,
    createdAt: string,
  ): Promise<Room | null> {
    if (input.id === undefined) {
      return {
        id: randomUUID(),
        title: input.message.trim().replace(/\s+/g, ' ').slice(0, 64),
        updatedAt: createdAt,
        context: input.context ?? '',
        turns: [],
      };
    }
    return this._store.load(input.id);
  }

  /**
   * Decide whether this send fetches, asks, or continues with no page.
   *
   * Explicit checks from the current message fetch immediately. Skip never
   * asks and never fetches. Unchecked URLs in the current message are offered
   * to the local model; if it makes no valid call, the same event lets the
   * user choose, with `byModel` false. A prior-link question uses only recent
   * user text, and silence there continues the chat instead of inventing a call.
   */
  private async resolveLinks(
    input: TurnRequest,
    room: Room,
    model: LocalModel,
    signal: AbortSignal,
    send: (event: RoomEvent) => void,
  ): Promise<LinkResolution> {
    if (input.linkDecision === 'skip') {
      return { type: 'ready', mode: 'none', links: [] };
    }
    if (input.linkDecision === 'approve' || input.linkDecision === 'manual') {
      const links = input.links;
      if (
        links === undefined ||
        linksEligible(room, input.message, links) === false
      ) {
        return { type: 'error', message: INELIGIBLE_LINKS };
      }
      return {
        type: 'ready',
        mode: input.linkDecision === 'approve' ? 'tool' : 'inline',
        links,
      };
    }
    if (input.links !== undefined) {
      return { type: 'ready', mode: 'inline', links: input.links };
    }
    const current = currentLinkCandidates(input.message);
    if (current.length > 0) {
      return this.propose(model, input.message, current, signal, send, true);
    }
    if (asksForPriorLink(input.message) === false) {
      return { type: 'ready', mode: 'none', links: [] };
    }
    const recent = priorLinkCandidates(room);
    if (recent.length === 0) {
      return { type: 'ready', mode: 'none', links: [] };
    }
    return this.propose(model, input.message, recent, signal, send, false);
  }

  /**
   * Ask the local model which candidates to read.
   *
   * A clean proposal ends the send with `byModel: true` and does not save or
   * fetch. For new URLs, no call or a list that leaves the candidate set
   * becomes the same event with `byModel: false` and the user's own URLs.
   * That flag is false on purpose: the room does not claim the model called.
   */
  private async propose(
    model: LocalModel,
    message: string,
    candidates: string[],
    signal: AbortSignal,
    send: (event: RoomEvent) => void,
    manualIfSilent: boolean,
  ): Promise<LinkResolution> {
    if (isAborted(signal) === true) return { type: 'halt' };
    let proposed: unknown;
    try {
      proposed = await this._inference.requestPages(
        model,
        message,
        candidates.slice(),
        signal,
      );
    } catch {
      if (isAborted(signal) === true) return { type: 'halt' };
      return { type: 'error', message: LINK_REVIEW_FAILED };
    }
    if (isAborted(signal) === true) return { type: 'halt' };
    const accepted = acceptedProposal(proposed, candidates);
    if (accepted !== null) {
      send({ type: 'link-request', links: accepted, byModel: true });
      return { type: 'halt' };
    }
    if (manualIfSilent === true) {
      send({
        type: 'link-request',
        links: candidates.slice(),
        byModel: false,
      });
      return { type: 'halt' };
    }
    return { type: 'ready', mode: 'none', links: [] };
  }

  /**
   * Fetch every selected URL or fail the send before a turn exists.
   *
   * `null` means the caller already reported the error or the abort.
   * A mismatched excerpt URL is treated as a redirect and is not stored.
   * Pages already read are discarded when a later link fails. `digests` is
   * the current turn's SHA-256 list and is not recomputed here.
   */
  private async fetchPages(
    links: readonly string[],
    input: TurnRequest,
    room: Room,
    digests: readonly string[],
    send: (event: RoomEvent) => void,
    signal: AbortSignal,
  ): Promise<PageExcerpt[] | null> {
    if (links.length === 0) return [];
    const budget = pageBudget(input, room.context, room, digests);
    if (budget < MIN_PAGE_BUDGET) {
      send({
        type: 'error',
        message:
          'Not enough context for the selected pages. Shorten the message or select fewer links.',
      });
      return null;
    }
    const fail = (message: string) => {
      send({ type: 'error', message });
      return null;
    };
    const pages: PageExcerpt[] = [];
    for (const url of links) {
      if (isAborted(signal) === true) return null;
      send({ type: 'reading', url });
      try {
        const page = await this._pages.read(url, budget, signal);
        if (isAborted(signal) === true) return null;
        if (page.url !== url) {
          return fail(
            `Link ${pages.length + 1}: Redirects are not followed. Paste the final URL.`,
          );
        }
        if (page.text.trim().length === 0) {
          return fail(
            `Link ${pages.length + 1}: No readable text. Uncheck it and paste the text or attach a screenshot.`,
          );
        }
        pages.push(page);
      } catch (error: unknown) {
        if (isAborted(signal) === true) return null;
        const reason =
          error instanceof PageReadError
            ? error.message
            : 'Unable to read the page.';
        return fail(
          `Link ${pages.length + 1}: ${reason} Uncheck it to send without fetching.`,
        );
      }
    }
    return pages;
  }
}
