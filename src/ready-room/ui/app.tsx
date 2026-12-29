import { Appearance } from '../../ui/Appearance';
import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent as ReactChangeEvent,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import type { Room, RoomSummary, Turn } from '../types';
import { messageImagePaths } from '../utils/image-paths';
import { messageLinks } from '../utils/links';
import { asksForPriorLink } from '../utils/turn-links';
import { isAbortError, isSignalAborted, publicErrorMessage } from './errors';
import {
  displayTitle,
  formatProvenance,
  formatTurnStats,
  formatWhen,
  readingStatus,
  replySpeaker,
  shouldStickToBottom,
  shownSource,
  SOURCE_READ_NOTE,
  sourceFactLabel,
  sourceStatusLabel,
  turnStatusLabel,
  upsertSummary,
  withReadingUpdate,
  type ReadingStatus,
  type ShownSource,
} from './format';
import {
  READY_ROOM_CONTEXT_LIMIT,
  READY_ROOM_LINK_LIMIT,
  READY_ROOM_MESSAGE_LIMIT,
  READY_ROOM_SCREENSHOT_COUNT,
} from './limits';
import { ReadyRoomMarkdown } from './markdown';
import { roomExportHref } from './paths';
import type { IReadyRoomHandler } from './room.handler';
import { screenshotFromFile } from './screenshot';

/**
 * Local Ready Room screen.
 *
 * @remarks
 * Nothing is sent until the person sends, and nothing on this Mac is opened
 * until they click Attach. Up to four screenshots stay with the message that
 * is still being composed. A normal send clears a writable next draft
 * immediately, including while the reply is thinking and before the first
 * token. Text typed there is not sent, not auto-sent, and not overwritten
 * when the reply stops, fails, or finishes, even if it matches the message
 * already sent. Link confirmation, page reads, and path checks keep the
 * submitted message in place until the choice is made or generation starts.
 * Screenshots, files, and model settings stay locked until the reply
 * finishes. Switching chats drops the draft so it does not appear in another
 * room. One JPEG uses the legacy field. Several use `screenshots`. HTTPS
 * links stay unchecked until chosen. A model suggestion pauses before
 * anything is fetched and must be confirmed. Replies render as safe markdown
 * after they finish; while tokens are still arriving they stay plain text.
 * Saved excerpts stay plain text.
 * Format, total page count, truncation, and any OCR pages are plain text
 * in the excerpt summary before it is opened. OCR is not described as exact.
 * Reasoning traces are not shown.
 */
export interface ReadyRoomAppProps {
  handler: IReadyRoomHandler;
}

interface PreparedShot {
  id: string;
  jpeg: string;
  sourcePath?: string;
}

interface LiveTurn {
  message: string;
  answer: string;
  model: string;
  profile: boolean;
  thinking: Turn['thinking'];
  imageCount: number;
  reads: ReadingStatus[];
}

interface LinkDraft {
  roomKey: string;
  roomId: string | null;
  context: string;
  message: string;
  shots: PreparedShot[];
  model: string;
  profile: boolean;
  thinking: Turn['thinking'];
}

interface LinkPrompt {
  links: string[];
  byModel: boolean;
  checked: string[];
  draft: LinkDraft;
}

interface Outbound {
  roomId: string | null;
  context: string;
  message: string;
  shots: PreparedShot[];
  links?: string[];
  linkDecision?: 'approve' | 'manual' | 'skip';
  model: string;
  profile: boolean;
  thinking: Turn['thinking'];
  skipNotice: readonly string[] | null;
  bypassPaths: boolean;
}

/**
 * Text and attachments for one send, until that send is accepted or settles.
 *
 * `touched` is set only from the composer, never by comparing strings.
 * `released` means the box is the next draft and must not be written again.
 * Shot bytes are removed on acceptance and again when the send settles.
 */
interface SubmittedComposer {
  gen: number;
  roomKey: string;
  message: string;
  shots: PreparedShot[];
  links: string[];
  touched: boolean;
  released: boolean;
}

interface ShotJob {
  sourcePath?: string;
  load: (signal: AbortSignal) => Promise<Blob>;
}

interface TransferItem {
  kind: string;
  type: string;
  getAsFile: () => File | null;
}

interface TransferData {
  items?: ArrayLike<TransferItem> | null;
  files?: ArrayLike<File | null> | null;
}

type Screen = { kind: 'new' } | { kind: 'room'; id: string; room: Room | null };

function roomKeyOf(screen: Screen): string {
  if (screen.kind === 'room') return screen.id;
  return '';
}

function savedImageLabel(turn: Turn): string | null {
  const hashes = turn.screenshotHashes;
  if (Array.isArray(hashes)) {
    let count = 0;
    for (const hash of hashes) {
      if (typeof hash === 'string' && hash.length > 0) count += 1;
    }
    if (count === 1) return 'Screenshot included';
    if (count > 1) return `${count} screenshots included`;
  }
  if (
    typeof turn.screenshotSha256 === 'string' &&
    turn.screenshotSha256.length > 0
  ) {
    return 'Screenshot included';
  }
  return null;
}

function liveImageLabel(count: number): string | null {
  if (count === 1) return 'Screenshot included';
  if (count > 1) return `${count} screenshots included`;
  return null;
}

function savedPages(turn: Turn): ShownSource[] {
  const pages = turn.pages;
  if (Array.isArray(pages) === false) return [];
  const shown: ShownSource[] = [];
  for (const page of pages) {
    const next = shownSource(page);
    if (next !== null) shown.push(next);
  }
  return shown;
}

function readingListVisible(items: readonly ReadingStatus[]): boolean {
  if (items.length > 1) return true;
  for (const item of items) {
    if (sourceFactLabel(item).length > 0) return true;
  }
  return false;
}

function chosenLinks(message: string, selected: readonly string[]): string[] {
  const picked: string[] = [];
  for (const url of messageLinks(message)) {
    if (selected.includes(url) === false) continue;
    picked.push(url);
    if (picked.length === READY_ROOM_LINK_LIMIT) break;
  }
  return picked;
}

function sameList(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function sameShots(
  left: readonly PreparedShot[],
  right: readonly PreparedShot[],
): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index]?.id !== right[index]?.id) return false;
  }
  return true;
}

function previewAlt(index: number, total: number): string {
  if (total === 1) return 'Screenshot preview';
  return `Screenshot preview ${index + 1}`;
}

function removeName(index: number, total: number): string {
  if (total === 1) return 'Remove screenshot';
  return `Remove screenshot ${index + 1}`;
}

function copyShot(shot: PreparedShot): PreparedShot {
  if (shot.sourcePath === undefined) {
    return { id: shot.id, jpeg: shot.jpeg };
  }
  return { id: shot.id, jpeg: shot.jpeg, sourcePath: shot.sourcePath };
}

/** Drop JPEG bytes held for one send. Does not touch a later send's array. */
function releaseShotBytes(shots: PreparedShot[]): void {
  shots.splice(0, shots.length);
}

/** Images from a paste or drop, in order. Text clipboard entries are ignored. */
function imageFilesFromTransfer(data: TransferData): File[] {
  const collected: File[] = [];
  const items = data.items;
  if (items !== undefined && items !== null && items.length > 0) {
    let sawFile = false;
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      if (item === undefined || item.kind !== 'file') continue;
      sawFile = true;
      const file = item.getAsFile();
      if (file === null) continue;
      const type = file.type.length > 0 ? file.type : item.type;
      if (type.toLowerCase().startsWith('image/') === false) continue;
      if (file.type.length > 0) {
        collected.push(file);
      } else {
        const name = file.name.length > 0 ? file.name : 'screenshot';
        collected.push(new File([file], name, { type }));
      }
    }
    if (sawFile === true) return collected;
  }
  const files = data.files;
  if (files === undefined || files === null) return collected;
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index];
    if (file === null || file === undefined) continue;
    if (file.type.toLowerCase().startsWith('image/') === false) continue;
    collected.push(file);
  }
  return collected;
}

function filesFromList(list: FileList | readonly File[] | null): File[] {
  if (list === null) return [];
  const files: File[] = [];
  for (let index = 0; index < list.length; index += 1) {
    const file = listedFile(list, index);
    if (file !== null) files.push(file);
  }
  return files;
}

function listedFile(
  list: FileList | readonly File[],
  index: number,
): File | null {
  if (list instanceof FileList) return list.item(index);
  const file = list[index];
  if (file === undefined) return null;
  return file;
}

/**
 * Keep the submitted message on screen while this send may still pause.
 *
 * Skip is already past the choice. Checked links, written URLs, a prior-link
 * question, and an approved read can still confirm or fetch before `start`.
 * A plain message will not, so the composer becomes the next draft at once.
 */
function submissionNeedsHold(outbound: Outbound): boolean {
  if (outbound.linkDecision === 'skip') return false;
  if (
    outbound.linkDecision === 'approve' ||
    outbound.linkDecision === 'manual'
  ) {
    return true;
  }
  if (outbound.links !== undefined && outbound.links.length > 0) return true;
  if (messageLinks(outbound.message).length > 0) return true;
  if (asksForPriorLink(outbound.message) === true) return true;
  return false;
}

/**
 * Move a composer notice to the top of the scrollport and focus it.
 *
 * `preventScroll` keeps a later focus from sliding the notice back under
 * the sticky Send bar when the person was already scrolled down.
 */
function revealComposerNotice(node: HTMLElement | null): void {
  if (node === null) return;
  if (typeof node.scrollIntoView === 'function') {
    node.scrollIntoView({ block: 'start', inline: 'nearest' });
  }
  node.focus({ preventScroll: true });
}

function useComposerKeys(enabled: boolean, onSend: () => void) {
  const composing = useRef(false);

  const onCompositionStart = (): void => {
    composing.current = true;
  };

  const onCompositionEnd = (): void => {
    // Safari fires compositionend before the Enter that commits the IME.
    window.setTimeout(() => {
      composing.current = false;
    }, 0);
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
    if (
      composing.current === true ||
      event.nativeEvent.isComposing === true ||
      event.key === 'Process' ||
      event.keyCode === 229
    ) {
      return;
    }
    if (event.key !== 'Enter' || event.shiftKey === true) return;
    event.preventDefault();
    if (enabled === false) return;
    onSend();
  };

  return { onCompositionStart, onCompositionEnd, onKeyDown };
}

export function ReadyRoomApp({ handler }: ReadyRoomAppProps) {
  const [bootAttempt, setBootAttempt] = useState(0);
  const [booting, setBooting] = useState(true);
  const [bootError, setBootError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [models, setModels] = useState<string[]>([]);
  const [profileAvailable, setProfileAvailable] = useState(false);
  const [profile, setProfile] = useState(false);
  const [rooms, setRooms] = useState<RoomSummary[]>([]);
  const [screen, setScreen] = useState<Screen>({ kind: 'new' });
  const [model, setModel] = useState('');
  const [thinking, setThinking] = useState<Turn['thinking']>('low');
  const [message, setMessage] = useState('');
  const [context, setContext] = useState('');
  const [shots, setShots] = useState<PreparedShot[]>([]);
  const [preparingShot, setPreparingShot] = useState(false);
  const [shotError, setShotError] = useState<string | null>(null);
  const [selectedLinks, setSelectedLinks] = useState<string[]>([]);
  const [prompt, setPrompt] = useState<LinkPrompt | null>(null);
  const [pathWarning, setPathWarning] = useState(false);
  const [readingItems, setReadingItems] = useState<ReadingStatus[]>([]);
  const [failedReads, setFailedReads] = useState<string[]>([]);
  const [skippedUrls, setSkippedUrls] = useState<string[]>([]);
  const [streaming, setStreaming] = useState(false);
  const [nextDraftOpen, setNextDraftOpen] = useState(false);
  const [liveTurn, setLiveTurn] = useState<LiveTurn | null>(null);
  const [liveId, setLiveId] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState<string | null>(null);

  const profileTouched = useRef(false);
  const modelTouched = useRef(false);
  const turnGen = useRef(0);
  const prepareEpoch = useRef(0);
  const prepareWave = useRef(0);
  const prepareChain = useRef(Promise.resolve());
  const shotSeq = useRef(1);
  const shotsRef = useRef<PreparedShot[]>([]);
  const localReads = useRef(new Set<AbortController>());
  const roomKeyRef = useRef('');
  const messageRef = useRef('');
  const messageInputRef = useRef<HTMLTextAreaElement | null>(null);
  const submittedRef = useRef<SubmittedComposer | null>(null);
  const focusNextDraft = useRef(false);
  const sendLock = useRef(false);
  const promptRef = useRef<LinkPrompt | null>(null);
  const readingRef = useRef<ReadingStatus[]>([]);
  const abortRef = useRef<AbortController | null>(null);
  const openAbortRef = useRef<AbortController | null>(null);
  const streamTextRef = useRef('');
  const stickRef = useRef(true);
  const logRef = useRef<HTMLDivElement | null>(null);
  const confirmRef = useRef<HTMLElement | null>(null);
  const warningRef = useRef<HTMLElement | null>(null);
  roomKeyRef.current = roomKeyOf(screen);
  messageRef.current = message;
  promptRef.current = prompt;

  const commitShots = (next: PreparedShot[]): void => {
    shotsRef.current = next;
    setShots(next);
  };

  const editMessage = (value: string): void => {
    const submitted = submittedRef.current;
    if (submitted !== null && submitted.gen === turnGen.current) {
      submitted.touched = true;
    }
    messageRef.current = value;
    setMessage(value);
  };

  const clearComposer = (): void => {
    const submitted = submittedRef.current;
    if (submitted !== null) releaseShotBytes(submitted.shots);
    submittedRef.current = null;
    focusNextDraft.current = false;
    messageRef.current = '';
    setMessage('');
    setSelectedLinks([]);
    setNextDraftOpen(false);
  };

  /** Put an unsent message and its images back in the composer. */
  const showSubmission = (gen: number): void => {
    const submitted = submittedRef.current;
    if (submitted === null || submitted.gen !== gen) return;
    if (roomKeyRef.current !== submitted.roomKey) return;
    submitted.released = false;
    submitted.touched = false;
    messageRef.current = submitted.message;
    setMessage(submitted.message);
    commitShots(submitted.shots.map(copyShot));
    setSelectedLinks(submitted.links.slice());
    setNextDraftOpen(false);
    focusNextDraft.current = false;
  };

  const settleUnsent = (gen: number): void => {
    const submitted = submittedRef.current;
    if (submitted === null || submitted.gen !== gen) return;
    if (submitted.touched === true) return;
    showSubmission(gen);
  };

  /**
   * Hand the box to the next message. A typed draft, including identical
   * text, is left alone.
   */
  const openNextDraft = (gen: number): void => {
    const submitted = submittedRef.current;
    if (submitted === null || submitted.gen !== gen) return;
    if (submitted.released === true) return;
    submitted.released = true;
    if (submitted.touched === false) {
      messageRef.current = '';
      setMessage('');
    }
    commitShots([]);
    setSelectedLinks([]);
    setNextDraftOpen(true);
    focusNextDraft.current = true;
  };

  /** Forget one send's snapshot, including JPEG bytes. A newer send stays. */
  const forgetSubmission = (gen: number): void => {
    const submitted = submittedRef.current;
    if (submitted === null || submitted.gen !== gen) return;
    releaseShotBytes(submitted.shots);
    submittedRef.current = null;
  };

  const abortReads = (): void => {
    for (const controller of localReads.current) controller.abort();
    localReads.current.clear();
  };

  useEffect(() => {
    const reads = localReads.current;
    return () => {
      prepareEpoch.current += 1;
      for (const controller of reads) controller.abort();
      reads.clear();
    };
  }, []);

  useEffect(() => {
    if (streaming === true) return;
    const allowed = new Set(messageLinks(message));
    setSelectedLinks((current) => {
      const next = current.filter((url) => allowed.has(url));
      if (next.length === current.length) return current;
      return next;
    });
  }, [message, streaming]);

  useEffect(() => {
    setPathWarning(false);
  }, [message]);

  useEffect(() => {
    if (prompt === null) return;
    const profileOnNow = profileAvailable === true && profile === true;
    const messageSame = prompt.draft.message === message;
    const same =
      messageSame === true &&
      prompt.draft.roomKey === roomKeyOf(screen) &&
      prompt.draft.model === model &&
      prompt.draft.thinking === thinking &&
      prompt.draft.profile === profileOnNow &&
      prompt.draft.context === context &&
      sameList(prompt.checked, selectedLinks) &&
      sameShots(prompt.draft.shots, shots);
    if (same === true) return;
    promptRef.current = null;
    setPrompt(null);
  }, [
    prompt,
    message,
    shots,
    screen,
    model,
    thinking,
    profile,
    profileAvailable,
    context,
    selectedLinks,
  ]);

  useEffect(() => {
    if (focusNextDraft.current === false) return;
    if (nextDraftOpen === false) {
      focusNextDraft.current = false;
      return;
    }
    focusNextDraft.current = false;
    const node = messageInputRef.current;
    if (node === null) return;
    node.focus({ preventScroll: true });
  }, [nextDraftOpen, message]);

  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;
    setBooting(true);
    setBootError(null);
    void handler.loadState(controller.signal).then(
      (state) => {
        if (cancelled === true) return;
        setModels(state.models);
        setProfileAvailable(state.profileAvailable);
        setRooms(state.rooms);
        if (profileTouched.current === false) {
          setProfile(state.profileAvailable);
        } else if (state.profileAvailable === false) {
          setProfile(false);
        }
        setModel((current) => {
          if (modelTouched.current === true && state.models.includes(current)) {
            return current;
          }
          return state.models[0] ?? '';
        });
        setBooting(false);
      },
      (loadError: unknown) => {
        if (cancelled === true || isSignalAborted(controller.signal)) return;
        setBooting(false);
        setBootError(
          loadError instanceof Error
            ? loadError.message
            : 'The room list could not be loaded.',
        );
      },
    );
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [handler, bootAttempt]);

  useEffect(() => {
    const node = logRef.current;
    if (node === null || stickRef.current === false) return;
    node.scrollTop = node.scrollHeight;
  }, [screen, liveTurn, streaming]);

  useEffect(() => {
    if (streaming === false) return undefined;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.isComposing === true) return;
      event.preventDefault();
      abortRef.current?.abort();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [streaming]);

  const waitingForRoom = screen.kind === 'room' && screen.room === null;
  const trimmedMessage = message.trim();
  const messageOver = message.length > READY_ROOM_MESSAGE_LIMIT;
  const contextOver = context.length > READY_ROOM_CONTEXT_LIMIT;
  const profileOn = profileAvailable === true && profile === true;
  const canSend =
    booting === false &&
    streaming === false &&
    preparingShot === false &&
    prompt === null &&
    bootError === null &&
    waitingForRoom === false &&
    (trimmedMessage.length > 0 || shots.length > 0) &&
    messageOver === false &&
    (screen.kind === 'room' || contextOver === false) &&
    model.length > 0 &&
    models.includes(model);

  const pastedPaths = messageImagePaths(message);
  const unattachedPaths = pastedPaths.filter(
    (path) => shots.some((shot) => shot.sourcePath === path) === false,
  );
  const showPathWarning = pathWarning === true && unattachedPaths.length > 0;

  useEffect(() => {
    if (prompt === null) return;
    revealComposerNotice(confirmRef.current);
  }, [prompt]);

  useEffect(() => {
    if (showPathWarning !== true) return;
    revealComposerNotice(warningRef.current);
  }, [showPathWarning]);

  const enqueueShots = (jobs: readonly ShotJob[]): void => {
    if (jobs.length === 0 || streaming === true) return;
    const epoch = prepareEpoch.current;
    const wave = prepareWave.current + 1;
    prepareWave.current = wave;
    const roomKey = roomKeyRef.current;
    setPreparingShot(true);
    setShotError(null);
    prepareChain.current = prepareChain.current
      .catch(() => undefined)
      .then(async () => {
        if (epoch !== prepareEpoch.current || roomKeyRef.current !== roomKey) {
          return;
        }
        let skipped = 0;
        let fileError: string | null = null;
        for (const job of jobs) {
          if (
            epoch !== prepareEpoch.current ||
            roomKeyRef.current !== roomKey
          ) {
            return;
          }
          if (shotsRef.current.length >= READY_ROOM_SCREENSHOT_COUNT) {
            skipped += 1;
            continue;
          }
          const controller = new AbortController();
          localReads.current.add(controller);
          try {
            const blob = await job.load(controller.signal);
            if (
              epoch !== prepareEpoch.current ||
              roomKeyRef.current !== roomKey
            ) {
              return;
            }
            const jpeg = await screenshotFromFile(blob);
            if (
              epoch !== prepareEpoch.current ||
              roomKeyRef.current !== roomKey
            ) {
              return;
            }
            if (shotsRef.current.length >= READY_ROOM_SCREENSHOT_COUNT) {
              skipped += 1;
              continue;
            }
            const shot: PreparedShot = {
              id: `shot-${shotSeq.current}`,
              jpeg,
            };
            shotSeq.current += 1;
            if (job.sourcePath !== undefined) shot.sourcePath = job.sourcePath;
            commitShots([...shotsRef.current, shot]);
          } catch (reason: unknown) {
            if (
              epoch !== prepareEpoch.current ||
              roomKeyRef.current !== roomKey
            ) {
              return;
            }
            if (isAbortError(reason)) return;
            fileError = publicErrorMessage(
              reason,
              'That screenshot could not be prepared.',
            );
            setShotError(fileError);
          } finally {
            localReads.current.delete(controller);
          }
        }
        if (epoch !== prepareEpoch.current) return;
        if (skipped > 0 && fileError === null) {
          setShotError('Only 4 screenshots can be attached.');
        }
      })
      .finally(() => {
        if (epoch === prepareEpoch.current && prepareWave.current === wave) {
          setPreparingShot(false);
        }
      });
  };

  const enqueueFiles = (files: readonly File[]): void => {
    enqueueShots(files.map((file) => ({ load: async () => file })));
  };

  const attachPaths = (paths: readonly string[]): void => {
    const pending = paths.filter(
      (path) =>
        shotsRef.current.some((shot) => shot.sourcePath === path) === false,
    );
    enqueueShots(
      pending.map((path) => ({
        sourcePath: path,
        load: (signal) => handler.readLocalImage(path, signal),
      })),
    );
  };

  const cancelInFlight = (): void => {
    turnGen.current += 1;
    prepareEpoch.current += 1;
    sendLock.current = false;
    abortRef.current?.abort();
    openAbortRef.current?.abort();
    abortReads();
    setStreaming(false);
    setLiveTurn(null);
    streamTextRef.current = '';
    setOpening(false);
    commitShots([]);
    setPreparingShot(false);
    setShotError(null);
    promptRef.current = null;
    setPrompt(null);
    setPathWarning(false);
    setReadingItems([]);
    readingRef.current = [];
    setFailedReads([]);
    setSkippedUrls([]);
  };

  const startNew = (): void => {
    roomKeyRef.current = '';
    cancelInFlight();
    clearComposer();
    setScreen({ kind: 'new' });
    setLiveId(null);
    setContext('');
    setError(null);
    setNotice('');
  };

  const selectRoom = (id: string): void => {
    const leaving = roomKeyRef.current !== id;
    if (
      leaving === false &&
      screen.kind === 'room' &&
      screen.room !== null &&
      streaming === false
    ) {
      return;
    }
    roomKeyRef.current = id;
    cancelInFlight();
    if (leaving === true) clearComposer();
    const gen = turnGen.current;
    const controller = new AbortController();
    openAbortRef.current = controller;
    setOpening(true);
    setScreen({ kind: 'room', id, room: null });
    setLiveId(null);
    setError(null);
    setNotice('');
    stickRef.current = true;
    void handler.openRoom(id, controller.signal).then(
      (room) => {
        if (gen !== turnGen.current) return;
        setOpening(false);
        setScreen({ kind: 'room', id: room.id, room });
        setRooms((current) => upsertSummary(current, room));
        const last = room.turns[room.turns.length - 1];
        if (last !== undefined) {
          if (models.includes(last.model)) {
            modelTouched.current = true;
            setModel(last.model);
          }
          profileTouched.current = true;
          setProfile(profileAvailable === true && last.profile === true);
          setThinking(last.thinking);
        }
      },
      (openError: unknown) => {
        if (gen !== turnGen.current || isSignalAborted(controller.signal)) {
          return;
        }
        setOpening(false);
        setError(
          openError instanceof Error
            ? openError.message
            : 'The chat could not be opened.',
        );
      },
    );
  };

  const onPaste = (event: ReactClipboardEvent<HTMLTextAreaElement>): void => {
    if (streaming === true) return;
    const data = event.clipboardData;
    if (data === null || data === undefined) return;
    const files = imageFilesFromTransfer(data);
    if (files.length === 0) return;
    event.preventDefault();
    enqueueFiles(files);
  };

  const onComposerDragOver = (event: ReactDragEvent<HTMLDivElement>): void => {
    if (streaming === true) return;
    event.preventDefault();
  };

  const onComposerDrop = (event: ReactDragEvent<HTMLDivElement>): void => {
    if (streaming === true) return;
    event.preventDefault();
    const files = imageFilesFromTransfer(event.dataTransfer);
    if (files.length === 0) return;
    enqueueFiles(files);
  };

  const onPickFile = (event: ReactChangeEvent<HTMLInputElement>): void => {
    const files = filesFromList(event.target.files);
    event.target.value = '';
    if (files.length === 0) return;
    enqueueFiles(files);
  };

  const toggleLink = (url: string, checked: boolean): void => {
    setSelectedLinks((current) => {
      if (checked === false) return current.filter((item) => item !== url);
      if (current.includes(url) === true) return current;
      if (current.length >= READY_ROOM_LINK_LIMIT) return current;
      return [...current, url];
    });
  };

  const submit = (outbound: Outbound): boolean => {
    if (
      sendLock.current === true ||
      streaming === true ||
      preparingShot === true
    ) {
      return false;
    }
    if (
      booting === true ||
      bootError !== null ||
      waitingForRoom === true ||
      outbound.message.length > READY_ROOM_MESSAGE_LIMIT ||
      (outbound.roomId === null &&
        outbound.context.length > READY_ROOM_CONTEXT_LIMIT) ||
      outbound.model.length === 0 ||
      models.includes(outbound.model) === false
    ) {
      return false;
    }
    const trimmed = outbound.message.trim();
    if (trimmed.length === 0 && outbound.shots.length === 0) return false;
    if (outbound.bypassPaths === false) {
      const missing = messageImagePaths(outbound.message).filter(
        (path) =>
          outbound.shots.some((shot) => shot.sourcePath === path) === false,
      );
      if (missing.length > 0) {
        setPathWarning(true);
        return false;
      }
    }

    const draftMessage = outbound.message;
    const draftShots = outbound.shots.map(copyShot);
    const draftRoomKey = roomKeyRef.current;
    const skipNotice = outbound.skipNotice;
    const gen = turnGen.current + 1;
    turnGen.current = gen;
    sendLock.current = true;
    const controller = new AbortController();
    abortRef.current = controller;
    streamTextRef.current = '';
    stickRef.current = true;
    setStreaming(true);
    setLiveTurn({
      message: trimmed,
      answer: '',
      model: outbound.model,
      profile: outbound.profile,
      thinking: outbound.thinking,
      imageCount: draftShots.length,
      reads: [],
    });
    setError(null);
    setShotError(null);
    setPathWarning(false);
    setFailedReads([]);
    setReadingItems([]);
    readingRef.current = [];
    setSkippedUrls([]);
    setNotice(
      skipNotice !== null && skipNotice.length > 0
        ? 'Sending without fetching…'
        : 'Thinking…',
    );
    if (screen.kind === 'new') setLiveId(null);
    const jpegs = draftShots.map((shot) => shot.jpeg);
    let onlyJpeg = jpegs.length === 1 ? jpegs[0] : undefined;
    let imagePayload: { screenshot?: string; screenshots?: string[] } =
      onlyJpeg !== undefined
        ? { screenshot: onlyJpeg }
        : jpegs.length > 1
          ? { screenshots: jpegs.slice() }
          : {};
    const linkPayload =
      outbound.linkDecision === 'skip'
        ? { linkDecision: 'skip' as const }
        : outbound.linkDecision === 'approve' ||
            outbound.linkDecision === 'manual'
          ? {
              linkDecision: outbound.linkDecision,
              ...(outbound.links !== undefined && outbound.links.length > 0
                ? { links: outbound.links }
                : {}),
            }
          : outbound.links !== undefined && outbound.links.length > 0
            ? { links: outbound.links }
            : {};

    setNextDraftOpen(false);
    submittedRef.current = {
      gen,
      roomKey: draftRoomKey,
      message: draftMessage,
      shots: draftShots.map(copyShot),
      links: selectedLinks.slice(),
      touched: false,
      released: false,
    };
    if (submissionNeedsHold(outbound) === false) openNextDraft(gen);

    const dropSendBytes = (): void => {
      releaseShotBytes(draftShots);
      jpegs.splice(0, jpegs.length);
      onlyJpeg = undefined;
      imagePayload = {};
      forgetSubmission(gen);
    };

    void handler
      .sendTurn({
        roomId: outbound.roomId,
        context: outbound.roomId === null ? outbound.context : '',
        message: draftMessage,
        ...imagePayload,
        ...linkPayload,
        model: outbound.model,
        profile: outbound.profile,
        thinking: outbound.thinking,
        signal: controller.signal,
        onEvent: (event) => {
          if (gen !== turnGen.current) return;
          if (event.type === 'reading') {
            const reported = readingStatus(event);
            const status = reported === null ? { url: event.url } : reported;
            const next = withReadingUpdate(readingRef.current, status);
            readingRef.current = next;
            setReadingItems(next);
            setLiveTurn((current) => {
              if (current === null) return current;
              return { ...current, reads: next };
            });
            setNotice(`Reading ${event.url}`);
            return;
          }
          if (event.type === 'link-request') return;
          if (event.type === 'start') {
            setLiveId(event.id);
            openNextDraft(gen);
            dropSendBytes();
            setReadingItems([]);
            readingRef.current = [];
            promptRef.current = null;
            setPrompt(null);
            if (skipNotice !== null && skipNotice.length > 0) {
              setSkippedUrls([...skipNotice]);
            }
            return;
          }
          if (event.type !== 'delta') return;
          setNotice((current) =>
            current === 'Responding…' ? current : 'Responding…',
          );
          setLiveTurn((current) => {
            if (current === null) return current;
            const answer = current.answer + event.text;
            streamTextRef.current = answer;
            return { ...current, answer };
          });
        },
      })
      .then((result) => {
        const saved = result.room;
        if (saved !== null) {
          setRooms((current) => upsertSummary(current, saved));
        }
        try {
          if (gen !== turnGen.current) return;
          setStreaming(false);
          setNextDraftOpen(false);
          const keptPartial =
            result.room === null &&
            result.aborted === true &&
            streamTextRef.current.length > 0;
          if (
            result.linkRequest !== null &&
            result.linkRequest.links.length > 0 &&
            result.started === false &&
            result.aborted === false &&
            result.error === null
          ) {
            setLiveTurn(null);
            streamTextRef.current = '';
            const submitted = submittedRef.current;
            if (
              submitted !== null &&
              submitted.gen === gen &&
              submitted.touched === false &&
              roomKeyRef.current === submitted.roomKey
            ) {
              showSubmission(gen);
              const nextPrompt: LinkPrompt = {
                links: result.linkRequest.links.slice(),
                byModel: result.linkRequest.byModel,
                checked: submitted.links.slice(),
                draft: {
                  roomKey: draftRoomKey,
                  roomId: outbound.roomId,
                  context: outbound.context,
                  message: draftMessage,
                  shots: draftShots.map(copyShot),
                  model: outbound.model,
                  profile: outbound.profile,
                  thinking: outbound.thinking,
                },
              };
              promptRef.current = nextPrompt;
              setPrompt(nextPrompt);
              setNotice('');
              setError(null);
            }
            return;
          }
          if (result.room !== null) {
            setScreen({
              kind: 'room',
              id: result.room.id,
              room: result.room,
            });
            setLiveId(result.room.id);
            setLiveTurn(null);
            streamTextRef.current = '';
            setContext('');
          } else if (keptPartial === false && result.started === false) {
            setLiveTurn(null);
            streamTextRef.current = '';
            settleUnsent(gen);
          } else if (keptPartial === false) {
            setLiveTurn(null);
            streamTextRef.current = '';
          }
          if (
            result.started === false &&
            result.error !== null &&
            readingRef.current.length > 0
          ) {
            setFailedReads(readingRef.current.map((item) => item.url));
            setReadingItems([]);
            readingRef.current = [];
          }
          if (result.aborted === true) {
            if (result.room !== null) {
              setNotice('Stopped. The partial reply is stored on disk.');
            } else if (keptPartial === true || result.started === true) {
              setNotice('Stopped.');
            } else {
              setNotice('Stopped before anything was saved.');
            }
            setError(result.error);
            return;
          }
          if (result.error !== null) {
            setNotice('');
            setError(result.error);
            return;
          }
          setError(null);
          setNotice('Reply ready.');
        } finally {
          dropSendBytes();
        }
      })
      .catch((sendError: unknown) => {
        try {
          if (gen !== turnGen.current) return;
          setStreaming(false);
          setNextDraftOpen(false);
          setLiveTurn(null);
          settleUnsent(gen);
          setError(
            sendError instanceof Error
              ? sendError.message
              : 'The reply failed.',
          );
        } finally {
          dropSendBytes();
        }
      })
      .finally(() => {
        if (gen === turnGen.current) sendLock.current = false;
      });
    return true;
  };

  const send = (): void => {
    if (sendLock.current === true || canSend === false) return;
    const roomId = screen.kind === 'room' ? screen.id : null;
    const picked = chosenLinks(message, selectedLinks);
    submit({
      roomId,
      context,
      message,
      shots: shotsRef.current.map(copyShot),
      ...(picked.length === 0 ? {} : { links: picked }),
      model,
      profile: profileOn,
      thinking,
      skipNotice: null,
      bypassPaths: false,
    });
  };

  const sendTextOnly = (): void => {
    if (sendLock.current === true || canSend === false) return;
    const roomId = screen.kind === 'room' ? screen.id : null;
    const picked = chosenLinks(message, selectedLinks);
    submit({
      roomId,
      context,
      message,
      shots: shotsRef.current.map(copyShot),
      ...(picked.length === 0 ? {} : { links: picked }),
      model,
      profile: profileOn,
      thinking,
      skipNotice: null,
      bypassPaths: true,
    });
  };

  const answerPrompt = (choice: 'read' | 'skip'): void => {
    const current = promptRef.current;
    if (current === null || sendLock.current === true) return;
    if (preparingShot === true || streaming === true || booting === true)
      return;
    promptRef.current = null;
    setPrompt(null);
    const decision =
      choice === 'skip'
        ? 'skip'
        : current.byModel === true
          ? 'approve'
          : 'manual';
    const started = submit({
      roomId: current.draft.roomId,
      context: current.draft.context,
      message: current.draft.message,
      shots: current.draft.shots.map(copyShot),
      ...(choice === 'read' ? { links: current.links } : {}),
      linkDecision: decision,
      model: current.draft.model,
      profile: current.draft.profile,
      thinking: current.draft.thinking,
      skipNotice: choice === 'skip' ? current.links : null,
      bypassPaths: true,
    });
    if (started === false) {
      promptRef.current = current;
      setPrompt(current);
    }
  };

  const keys = useComposerKeys(canSend, send);
  const stop = (): void => {
    abortRef.current?.abort();
  };

  const onLogScroll = (): void => {
    const node = logRef.current;
    if (node === null) return;
    stickRef.current = shouldStickToBottom(node);
  };

  const exportId = screen.kind === 'room' ? screen.id : liveId;
  const exportHref =
    exportId !== null && exportId.length > 0 ? roomExportHref(exportId) : null;
  const storedRoom = screen.kind === 'room' ? screen.room : null;
  const turns = storedRoom === null ? [] : storedRoom.turns;
  const showContextEditor = screen.kind === 'new' && streaming === false;
  const detectedLinks = messageLinks(message);
  const statusText =
    streaming === true
      ? notice
      : preparingShot === true
        ? 'Preparing screenshot…'
        : booting === true
          ? 'Loading chats…'
          : opening === true
            ? 'Loading chat…'
            : notice;
  const alertText = bootError ?? error ?? shotError;
  const atShotCap = shots.length >= READY_ROOM_SCREENSHOT_COUNT;

  return (
    <div className="rr-shell">
      <header className="rr-header">
        <div>
          <p className="rr-kicker">Wayfinder</p>
          <h1 className="rr-title">Ready Room</h1>
        </div>
        <Appearance />
        <p className="rr-boundary">
          Chats are saved on this computer. Up to 4 screenshots are prepared on
          this machine and are not kept after a turn. A pasted path is not
          opened until you attach it. A checked link is fetched only when you
          send: that site sees the URL and your IP, not this chat. The excerpt
          is saved. Checked links can be public PDF, HTML, or text.
        </p>
      </header>

      <nav className="rr-history" aria-label="Chats">
        <button type="button" className="rr-new" onClick={startNew}>
          New chat
        </button>
        <div className="rr-history-scroll">
          {rooms.length === 0 && booting === false ? (
            <p className="rr-hint">No chats yet.</p>
          ) : (
            <ul className="rr-history-list">
              {rooms.map((room) => {
                const current = screen.kind === 'room' && screen.id === room.id;
                return (
                  <li key={room.id} className="rr-history-item">
                    <button
                      type="button"
                      aria-current={current === true ? 'true' : undefined}
                      onClick={() => selectRoom(room.id)}
                    >
                      <span className="rr-history-title">
                        {displayTitle(room.title)}
                      </span>
                      <time
                        className="rr-history-time"
                        dateTime={room.updatedAt}
                      >
                        {formatWhen(room.updatedAt)}
                      </time>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </nav>

      <main className="rr-main">
        <div
          className="rr-log"
          ref={logRef}
          role="region"
          aria-label="Conversation"
          tabIndex={0}
          aria-busy={streaming === true || opening === true}
          onScroll={onLogScroll}
        >
          <div className="rr-log-inner">
            {storedRoom !== null && storedRoom.context.length > 0 ? (
              <details className="rr-saved-context" open>
                <summary>Context stored on disk</summary>
                <p className="rr-user-text">{storedRoom.context}</p>
              </details>
            ) : null}
            {turns.map((turn: Turn, index: number) => (
              <Exchange
                key={`${turn.createdAt}-${index}`}
                message={turn.message}
                answer={turn.answer}
                profile={turn.profile}
                meta={[
                  formatProvenance(turn),
                  formatTurnStats(turn.stats),
                  turnStatusLabel(turn.status),
                ]
                  .filter((part): part is string => part !== null)
                  .join(' · ')}
                createdAt={turn.createdAt}
                markdown
                imageLabel={savedImageLabel(turn)}
                pages={savedPages(turn)}
              />
            ))}
            {liveTurn !== null ? (
              <Exchange
                message={liveTurn.message}
                answer={liveTurn.answer}
                profile={liveTurn.profile}
                meta={formatProvenance(liveTurn)}
                pending={liveTurn.answer.length === 0}
                markdown={false}
                imageLabel={liveImageLabel(liveTurn.imageCount)}
                reads={liveTurn.reads}
              />
            ) : null}
            {screen.kind === 'new' &&
            liveTurn === null &&
            booting === false &&
            bootError === null ? (
              <p className="rr-empty">
                A quiet room. Write when you want to. Nothing sends until you
                say so.
              </p>
            ) : null}
          </div>
        </div>

        <div
          className="rr-composer"
          onDragOver={onComposerDragOver}
          onDrop={onComposerDrop}
        >
          <div className="rr-composer-inner">
            {prompt !== null ? (
              <section
                ref={confirmRef}
                className="rr-confirm"
                aria-label="Confirm page reads"
                tabIndex={-1}
              >
                <p className="rr-confirm-title">
                  {prompt.byModel === true
                    ? 'A model asked to read these pages. Nothing is fetched until you choose.'
                    : 'Read these pages before sending? Nothing is fetched until you choose.'}
                </p>
                <p className="rr-hint">{SOURCE_READ_NOTE}</p>
                <ul>
                  {prompt.links.map((url) => (
                    <li key={url} className="rr-confirm-url">
                      {url}
                    </li>
                  ))}
                </ul>
                <div className="rr-actions">
                  <button
                    type="button"
                    className="rr-send"
                    onClick={() => answerPrompt('read')}
                  >
                    Read and send
                  </button>
                  <button
                    type="button"
                    className="rr-stop"
                    onClick={() => answerPrompt('skip')}
                  >
                    Send without fetching
                  </button>
                </div>
              </section>
            ) : null}

            {showContextEditor === true ? (
              <div className="rr-field rr-field--grow">
                <label htmlFor="rr-context">Context for this chat</label>
                <textarea
                  id="rr-context"
                  value={context}
                  maxLength={READY_ROOM_CONTEXT_LIMIT}
                  rows={2}
                  spellCheck={false}
                  autoComplete="off"
                  autoCapitalize="off"
                  onChange={(event) => setContext(event.target.value)}
                />
                <p className="rr-hint">
                  Optional. Included with each turn in this chat.
                </p>
                <p
                  className={
                    contextOver === true
                      ? 'rr-count rr-count--over'
                      : 'rr-count'
                  }
                >
                  {context.length} / {READY_ROOM_CONTEXT_LIMIT}
                </p>
              </div>
            ) : null}

            <div className="rr-field rr-field--grow">
              <label htmlFor="rr-message">Message</label>
              <textarea
                id="rr-message"
                ref={messageInputRef}
                value={message}
                maxLength={READY_ROOM_MESSAGE_LIMIT}
                rows={2}
                spellCheck={false}
                autoComplete="off"
                autoCapitalize="sentences"
                enterKeyHint="send"
                aria-describedby="rr-message-hint"
                aria-invalid={messageOver === true}
                disabled={streaming === true && nextDraftOpen === false}
                onChange={(event) => editMessage(event.target.value)}
                onKeyDown={keys.onKeyDown}
                onCompositionStart={keys.onCompositionStart}
                onCompositionEnd={keys.onCompositionEnd}
                onPaste={onPaste}
              />
              <p id="rr-message-hint" className="rr-hint">
                {streaming === true && nextDraftOpen === true
                  ? 'Draft your next message. ' +
                    'Wait until this reply finishes to send.'
                  : 'Enter sends. Shift+Enter adds a line. ' +
                    'Paste or drop up to 4 screenshots.'}
              </p>
              <p
                className={
                  messageOver === true ? 'rr-count rr-count--over' : 'rr-count'
                }
              >
                {message.length} / {READY_ROOM_MESSAGE_LIMIT}
              </p>
            </div>

            <div className="rr-attach-row">
              <label className="rr-attach">
                Add screenshot
                <input
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  multiple
                  disabled={streaming === true}
                  onChange={onPickFile}
                />
              </label>
              {shots.length > 0 ? (
                <p className="rr-hint">
                  {shots.length} of {READY_ROOM_SCREENSHOT_COUNT}
                </p>
              ) : null}
              <div className="rr-shot-list">
                {shots.map((shot, index) => (
                  <span key={shot.id} className="rr-shot-preview">
                    <img
                      alt={previewAlt(index, shots.length)}
                      src={`data:image/jpeg;base64,${shot.jpeg}`}
                    />
                    <button
                      type="button"
                      className="rr-text-button"
                      disabled={streaming === true}
                      onClick={() =>
                        commitShots(
                          shotsRef.current.filter(
                            (item) => item.id !== shot.id,
                          ),
                        )
                      }
                    >
                      {removeName(index, shots.length)}
                    </button>
                  </span>
                ))}
              </div>
            </div>

            {pastedPaths.length > 0 ? (
              <section className="rr-paths" aria-label="Local files">
                <p className="rr-hint">
                  A path is not a screenshot until you attach it. This Mac opens
                  the file only after you click Attach.
                </p>
                <ul>
                  {pastedPaths.map((path) => {
                    const attached =
                      shots.some((shot) => shot.sourcePath === path) === true;
                    return (
                      <li key={path} className="rr-path-row">
                        <span className="rr-path-text">{path}</span>
                        <button
                          type="button"
                          className="rr-text-button"
                          aria-label={
                            attached === true
                              ? `Attached ${path}`
                              : `Attach ${path}`
                          }
                          disabled={
                            streaming === true ||
                            preparingShot === true ||
                            attached === true ||
                            (attached === false && atShotCap === true)
                          }
                          onClick={() => attachPaths([path])}
                        >
                          {attached === true ? 'Attached' : 'Attach'}
                        </button>
                      </li>
                    );
                  })}
                </ul>
                {unattachedPaths.length > 0 && showPathWarning === false ? (
                  <button
                    type="button"
                    className="rr-text-button"
                    disabled={
                      streaming === true ||
                      preparingShot === true ||
                      atShotCap === true
                    }
                    onClick={() => attachPaths(unattachedPaths)}
                  >
                    Attach all
                  </button>
                ) : null}
              </section>
            ) : null}

            {showPathWarning === true ? (
              <section
                ref={warningRef}
                className="rr-warning"
                aria-label="Unattached paths"
                tabIndex={-1}
              >
                <p>
                  These paths are not attached. Sending now will not open them.
                  They stay in the message as text. Screenshots you already
                  attached are still included.
                </p>
                <ul>
                  {unattachedPaths.map((path) => (
                    <li key={path} className="rr-path-text">
                      {path}
                    </li>
                  ))}
                </ul>
                <div className="rr-actions">
                  <button
                    type="button"
                    className="rr-send"
                    disabled={
                      preparingShot === true ||
                      streaming === true ||
                      atShotCap === true
                    }
                    onClick={() => attachPaths(unattachedPaths)}
                  >
                    Attach all
                  </button>
                  <button
                    type="button"
                    className="rr-stop"
                    disabled={canSend === false}
                    onClick={sendTextOnly}
                  >
                    Send text only
                  </button>
                </div>
              </section>
            ) : null}

            {detectedLinks.length > 0 ? (
              <fieldset className="rr-links" disabled={streaming === true}>
                <legend className="rr-hint">
                  Check up to 3. Nothing is fetched until you send.
                </legend>
                <ul>
                  {detectedLinks.map((url) => {
                    const checked = selectedLinks.includes(url);
                    const blocked =
                      checked === false &&
                      selectedLinks.length >= READY_ROOM_LINK_LIMIT;
                    return (
                      <li key={url}>
                        <label className="rr-check">
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={streaming === true || blocked === true}
                            onChange={(event) =>
                              toggleLink(url, event.target.checked)
                            }
                          />
                          <span className="rr-link-url">{url}</span>
                        </label>
                      </li>
                    );
                  })}
                </ul>
                <p className="rr-hint">
                  The site sees the URL and your IP, not this chat. The excerpt
                  is saved.
                </p>
                <p className="rr-hint">{SOURCE_READ_NOTE}</p>
              </fieldset>
            ) : null}

            {streaming === true && readingItems.length > 0 ? (
              <p className="rr-reading-note">{SOURCE_READ_NOTE}</p>
            ) : null}
            {streaming === true && readingListVisible(readingItems) === true ? (
              <ul className="rr-reading" aria-label="Pages being read">
                {readingItems.map((item) => {
                  const facts = sourceFactLabel(item);
                  return (
                    <li key={item.url}>
                      {item.url}
                      {facts.length > 0 ? ` · ${facts}` : ''}
                    </li>
                  );
                })}
              </ul>
            ) : null}
            {failedReads.length > 0 ? (
              <p className="rr-failed">
                Failed while reading: {failedReads.join(' ')}
              </p>
            ) : null}
            {skippedUrls.length > 0 ? (
              <p className="rr-skipped">Not fetched: {skippedUrls.join(' ')}</p>
            ) : null}

            <div className="rr-controls">
              <div className="rr-field">
                <label htmlFor="rr-model">Model</label>
                <select
                  id="rr-model"
                  value={models.length === 0 ? '' : model}
                  disabled={streaming === true || models.length === 0}
                  onChange={(event) => {
                    modelTouched.current = true;
                    setModel(event.target.value);
                  }}
                >
                  {models.length === 0 ? (
                    <option value="">No model available</option>
                  ) : (
                    models.map((item) => (
                      <option key={item} value={item}>
                        {item}
                      </option>
                    ))
                  )}
                </select>
              </div>
              <div className="rr-field">
                <label htmlFor="rr-thinking">Reasoning</label>
                <select
                  id="rr-thinking"
                  value={thinking}
                  disabled={streaming === true}
                  onChange={(event) => {
                    const value = event.target.value;
                    if (value === 'off' || value === 'low') setThinking(value);
                  }}
                >
                  <option value="off">Off</option>
                  <option value="low">Low</option>
                </select>
              </div>
              <label className="rr-check" htmlFor="rr-profile">
                <input
                  id="rr-profile"
                  type="checkbox"
                  checked={profile}
                  disabled={profileAvailable === false || streaming === true}
                  onChange={(event) => {
                    profileTouched.current = true;
                    setProfile(event.target.checked);
                  }}
                />
                Addi profile
              </label>
            </div>
            {profileAvailable === false && booting === false ? (
              <p className="rr-hint">
                Addi profile is not available on this machine.
              </p>
            ) : null}

            {alertText !== null ? (
              <p className="rr-alert" role="alert">
                <span className="rr-alert-label">Problem</span> {alertText}
              </p>
            ) : null}

            <div className="rr-actions rr-actions--bar">
              {streaming === true ? (
                <button type="button" className="rr-stop" onClick={stop}>
                  Stop
                </button>
              ) : (
                <button
                  type="button"
                  className="rr-send"
                  onClick={send}
                  disabled={canSend === false}
                >
                  Send
                </button>
              )}
              {bootError !== null ? (
                <button
                  type="button"
                  className="rr-stop"
                  onClick={() => setBootAttempt((current) => current + 1)}
                >
                  Retry
                </button>
              ) : null}
              {exportHref !== null ? (
                <a className="rr-export" href={exportHref}>
                  Export JSON
                </a>
              ) : null}
              <p className="rr-status" role="status" aria-atomic="true">
                {statusText}
              </p>
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}

function Exchange({
  message,
  answer,
  profile,
  meta,
  createdAt,
  markdown,
  pending = false,
  imageLabel = null,
  pages = [],
  reads = [],
}: {
  message: string;
  answer: string;
  profile: boolean;
  meta: string;
  createdAt?: string;
  markdown: boolean;
  pending?: boolean;
  imageLabel?: string | null;
  pages?: ShownSource[];
  reads?: ReadingStatus[];
}) {
  return (
    <article className="rr-exchange">
      <div className="rr-turn rr-turn--you">
        <p className="rr-speaker">You</p>
        <p className="rr-user-text">{message}</p>
        {imageLabel !== null ? (
          <p className="rr-shot-saved">{imageLabel}</p>
        ) : null}
        {pages.length > 0 ? (
          <details className="rr-excerpts">
            <summary>
              <span className="rr-excerpt-label">
                {pages.length === 1
                  ? 'Page excerpt'
                  : `Page excerpts (${pages.length})`}
              </span>
              {pages.map((page, index) => (
                <span key={`${page.url}-${index}`} className="rr-excerpt-brief">
                  {sourceStatusLabel(page)}
                </span>
              ))}
            </summary>
            {pages.map((page, index) => {
              const facts = sourceFactLabel(page);
              return (
                <div key={`${page.url}-${index}`}>
                  <p className="rr-excerpt-url">{page.url}</p>
                  <p className="rr-user-text">{page.text}</p>
                  <p className="rr-hint">
                    <time dateTime={page.fetchedAt}>
                      {formatWhen(page.fetchedAt)}
                    </time>
                    {facts.length > 0 ? ` · ${facts}` : null}
                  </p>
                </div>
              );
            })}
          </details>
        ) : null}
        {reads.length > 0 ? (
          <>
            <p className="rr-reading-note">{SOURCE_READ_NOTE}</p>
            {reads.map((item, index) => {
              const label = sourceStatusLabel(item);
              if (label === item.url) return null;
              return (
                <p key={`${item.url}-${index}`} className="rr-excerpt-brief">
                  {label}
                </p>
              );
            })}
          </>
        ) : null}
      </div>
      <div className="rr-turn rr-turn--reply">
        <p className="rr-speaker">{replySpeaker(profile)}</p>
        {pending === true ? (
          <p className="rr-stream-text rr-thinking" aria-hidden="true">
            <span className="rr-thinking-dot" />
            Thinking…
          </p>
        ) : markdown === true ? (
          <ReadyRoomMarkdown markdown={answer} />
        ) : (
          <p className="rr-stream-text">{answer}</p>
        )}
        {meta.length > 0 ? <p className="rr-meta">{meta}</p> : null}
        {createdAt !== undefined ? (
          <time className="rr-meta" dateTime={createdAt}>
            {formatWhen(createdAt)}
          </time>
        ) : null}
      </div>
    </article>
  );
}
