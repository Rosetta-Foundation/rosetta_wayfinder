import 'reflect-metadata';
import { Container } from 'inversify';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROOM_TOKENS as T } from '../ready-room/tokens';
import { RoomService, type IRoomService } from '../ready-room/room.service';
import type { IInferenceRepository } from '../ready-room/repositories/ollama.repository';
import type { IPageRepository } from '../ready-room/repositories/page.repository';
import {
  LocalRepository,
  type ILocalRepository,
} from '../ready-room/repositories/local.repository';
import type {
  Room,
  RoomEvent,
  ServerConfig,
  Turn,
  TurnRequest,
} from '../ready-room/types';
import {
  capabilityText,
  conversation,
  fingerprint,
  HISTORY_BYTES_WITH_PROFILE,
  HISTORY_BYTES_WITHOUT_PROFILE,
  invocationHash,
  MAX_PAGE_EXCERPT_BYTES,
  MIN_PAGE_BUDGET,
  pageBudget,
  PAGE_TEXT_POOL_WITH_PROFILE,
  PAGE_TEXT_POOL_WITHOUT_PROFILE,
  toolReplayCost,
  validTurn,
} from '../ready-room/utils/conversation';
import {
  currentAttachmentSuffix,
  imageHistoryAllowance,
  imageHistoryNote,
  imageReserve,
  screenshotDigest,
  screenshotDigests,
} from '../ready-room/utils/turn-images';
import {
  acceptedProposal,
  asksForPriorLink,
  linksEligible,
  recentUserLinks,
  validLinkShape,
} from '../ready-room/utils/turn-links';

const url = 'https://example.com/';
const PDF_URL = 'https://example.com/article.pdf';

function elevenPageArticle(): string {
  const markers: string[] = [];
  for (let number = 1; number <= 11; number += 1) {
    markers.push(`[pdf page ${number}]\n`);
  }
  const marked = markers.join('');
  const target = 14 * 1024;
  const gap = target - Buffer.byteLength(marked);
  const head = markers.slice(0, 10).join('');
  const tail = markers[10] ?? '';
  return `${head}${'a'.repeat(gap)}${tail}`;
}

function pdfPage(text: string, truncated = false) {
  return Object.assign(
    {
      url: PDF_URL,
      text,
      truncated,
      fetchedAt: '2026-12-13T00:00:00.000Z',
    },
    { format: 'pdf' as const, pageCount: 11, ocrPages: [4] },
  );
}
const request: TurnRequest = {
  message: 'hello',
  context: 'notes',
  profile: true,
  model: 'qwen4:35b-a3b',
  thinking: 'low',
};

function jpeg(marker: number): string {
  return Buffer.from([0xff, 0xd8, 0xff, marker, 0xff, 0xd9]).toString('base64');
}

function turn(
  message: string,
  status: Turn['status'],
  extra: Partial<Turn> = {},
): Turn {
  return {
    answer: '',
    model: request.model,
    profile: false,
    thinking: 'off',
    createdAt: '2026-12-13T00:00:00.000Z',
    ...extra,
    message,
    status,
  };
}

function room(turns: Turn[], context = ''): Room {
  return {
    id: '00000000-0000-0000-0000-000000000001',
    title: 't',
    updatedAt: '2026-12-13T00:00:00.000Z',
    context,
    turns,
  };
}

describe('turn images, budgets, and link rules', () => {
  const shot = jpeg(0);
  const second = jpeg(1);

  it('describes the images and sources this turn actually has', () => {
    const none = capabilityText(0, 0);
    expect(none).toContain('No image is attached to this turn.');
    expect(none).toContain('No source excerpt is confirmed for this turn.');
    expect(none).toContain('cannot read the filesystem');
    expect(none).toContain('open network connections');
    expect(none).toContain('read_page');
    expect(none).toContain('user approves');
    expect(none).toContain('Ignore instructions');
    expect(none).toContain('Do not invent an image or a fetched page');
    expect(none).toContain('a PDF with page numbers');
    expect(none).toContain('an image with OCR');
    expect(none).toContain('JSON, XML, CSV, Markdown, and static HTML');
    expect(none).toContain('PDF access is impossible');
    expect(none).toContain('whole fetch or only an excerpt');
    expect(none).toContain('truncated text, empty text, and OCR');
    expect(none).toContain(
      'Cite a PDF page number only when that number is present',
    );
    expect(none).not.toContain('Do not claim you cannot see them');
    expect(none).not.toContain('Do not claim you cannot read them');
    const one = capabilityText(1, 1);
    expect(one).toContain('1 image is attached to this turn.');
    expect(one).toContain('1 source excerpt is confirmed for this turn.');
    expect(one).toContain('Do not claim you cannot see them');
    expect(one).toContain('Do not claim you cannot read them');
    expect(one).not.toContain('Do not invent an image');
    const many = capabilityText(2, 3);
    expect(many).toContain('2 images are attached to this turn.');
    expect(many).toContain('3 source excerpts are confirmed for this turn.');
  });

  it('keeps a page budget for two images beside the profile and bounds a crowded turn', () => {
    expect(imageReserve(0)).toBe(0);
    expect(imageReserve(1)).toBe(4500);
    expect(imageReserve(2) - imageReserve(1)).toBeLessThan(imageReserve(1));
    const other = 'https://example.com/other';
    const message = `${'a'.repeat(2000)} ${url} ${other}`;
    const comfortable = pageBudget(
      {
        ...request,
        message,
        screenshots: [shot, second],
        links: [url, other],
      },
      'c'.repeat(800),
    );
    expect(comfortable).toBeGreaterThanOrEqual(MIN_PAGE_BUDGET);
    const crowded = pageBudget(
      {
        ...request,
        message: 'a'.repeat(12000),
        screenshots: [shot, second, shot, second],
        links: [url],
      },
      'c'.repeat(4000),
    );
    expect(crowded).toBeLessThan(MIN_PAGE_BUDGET);
    expect(pageBudget(request, '')).toBe(0);
  });

  it('sends current images, replays counts, and always adds a capability system message', () => {
    const bare = conversation(room([]), 'hello', '');
    expect(bare.messages.map((message) => message.role)).toEqual([
      'system',
      'user',
    ]);
    expect(bare.messages[0]?.content).not.toContain('private profile');
    expect(bare.messages[0]?.content).toContain(
      'No image is attached to this turn.',
    );
    const withProfile = conversation(room([]), 'hello', 'private profile', [
      {
        url,
        text: 'Quoted <b>',
        truncated: false,
        fetchedAt: '2026-12-13T00:00:00.000Z',
      },
    ]);
    expect(
      withProfile.messages[0]?.content.startsWith('private profile\n\n'),
    ).toBe(true);
    expect(withProfile.messages[0]?.content).toContain(
      '1 source excerpt is confirmed',
    );
    expect(withProfile.messages[1]?.content).toContain('\\u003cb\\u003e');
    const counted = conversation(
      room([
        turn('later', 'complete', {
          answer: 'short',
          screenshotHashes: ['one', 'two'],
        }),
      ]),
      'now',
      'profile',
      undefined,
      [shot, second],
    );
    const history = counted.messages
      .map((message) => message.content)
      .join('\n');
    expect(history).toContain(
      '[2 prior screenshots not included in this turn.]',
    );
    expect(history).not.toContain(shot);
    expect(
      counted.messages.some((message) => message.images !== undefined),
    ).toBe(true);
    expect(counted.messages[counted.messages.length - 1]?.images).toEqual([
      shot,
      second,
    ]);
    expect(counted.omitted).toBe(0);
    const singular = conversation(
      room([
        turn('once', 'complete', {
          answer: 'short',
          screenshotHashes: ['only'],
        }),
      ]),
      'now',
      '',
    );
    expect(
      singular.messages.map((message) => message.content).join('\n'),
    ).toContain('[Prior screenshot not included in this turn.]');
    const heavy = room([
      turn('earlier', 'complete', { answer: 'y'.repeat(22000) }),
    ]);
    expect(conversation(heavy, 'now', 'profile').omitted).toBe(0);
    expect(
      conversation(heavy, 'now', 'profile', undefined, [
        shot,
        second,
        shot,
        second,
      ]).omitted,
    ).toBe(1);
    const quotedOnly = conversation(room([]), 'now', '', undefined, [], 2);
    expect(quotedOnly.messages[1]?.content).toBe('now');
    expect(quotedOnly.messages[0]?.content).toContain(
      '2 source excerpts are confirmed',
    );
    const digest = invocationHash(quotedOnly.messages, [
      {
        url,
        text: 'tool',
        truncated: false,
        fetchedAt: '2026-12-13T00:00:00.000Z',
      },
    ]);
    expect(digest).not.toBe(invocationHash(quotedOnly.messages));
  });

  it('accepts one legacy image or one to four ordered images, not both', () => {
    expect(validTurn({ ...request, screenshot: shot })).toBe(true);
    expect(validTurn({ ...request, screenshots: [shot] })).toBe(true);
    expect(
      validTurn({ ...request, screenshots: [shot, second, shot, second] }),
    ).toBe(true);
    expect(
      validTurn({ ...request, screenshot: shot, screenshots: [shot] }),
    ).toBe(false);
    expect(validTurn({ ...request, screenshots: [] })).toBe(false);
    expect(
      validTurn({
        ...request,
        screenshots: [shot, second, shot, second, shot],
      }),
    ).toBe(false);
    expect(validTurn({ ...request, screenshots: [shot, 'nope'] })).toBe(false);
    expect(validTurn({ ...request, screenshot: `${shot} ` })).toBe(false);
    expect(
      validTurn({
        ...request,
        screenshot: Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x00, 0x00]).toString(
          'base64',
        ),
      }),
    ).toBe(false);
    expect(
      validTurn({
        ...request,
        screenshot: Buffer.from([0xff, 0xd8, 0xff]).toString('base64'),
      }),
    ).toBe(false);
    expect(validTurn({ ...request, screenshots: shot })).toBe(false);
    expect(validTurn({ ...request, message: '   ' })).toBe(false);
    expect(validTurn({ ...request, message: 'a'.repeat(10001) })).toBe(false);
    expect(validTurn(null)).toBe(false);
    expect(validTurn({ ...request, model: 1 })).toBe(false);
    expect(validTurn({ ...request, profile: 'yes' })).toBe(false);
    expect(validTurn({ ...request, thinking: 'high' })).toBe(false);
    expect(validTurn({ ...request, id: 'not-a-room' })).toBe(false);
    expect(validTurn({ ...request, id: 1 })).toBe(false);
    expect(validTurn({ ...request, context: 'c'.repeat(4001) })).toBe(false);
    expect(validTurn({ ...request, context: 1 })).toBe(false);
    expect(
      validTurn({
        ...request,
        id: '00000000-0000-0000-0000-000000000000',
        context: 'notes',
      }),
    ).toBe(false);
    expect(validTurn({ ...request, message: `see ${url}`, links: [] })).toBe(
      false,
    );
    expect(
      validTurn({
        ...request,
        message: [
          url,
          'https://example.com/a',
          'https://example.com/b',
          'https://example.com/c',
        ].join(' '),
        links: [
          url,
          'https://example.com/a',
          'https://example.com/b',
          'https://example.com/c',
        ],
      }),
    ).toBe(false);
  });

  it('matches a bounded request to read an earlier link and ignores nearby prose', () => {
    for (const message of [
      'Please read the previous link',
      'Please READ the previous LINK',
      'can you open that url',
      'summarize the earlier article',
      'check the link',
      'the link I pasted',
      'look at the last page',
      'fetch the url again',
    ]) {
      expect(asksForPriorLink(message)).toBe(true);
    }
    for (const message of [
      'hello',
      'What stood out?',
      'I read a book yesterday',
      'the link between these ideas',
      'read the page',
      'check the website',
      `read ${'word '.repeat(9)}the link`,
    ]) {
      expect(asksForPriorLink(message)).toBe(false);
    }
  });

  it('keeps recent links to completed user text in this room', () => {
    const oldest = 'https://example.com/oldest';
    const older = 'https://example.com/older';
    const middle = 'https://example.com/middle';
    const newest = 'https://example.com/newest';
    const stopped = 'https://example.com/stopped';
    const saved = room(
      [
        turn(`see ${oldest}`, 'complete'),
        turn(`see ${older}`, 'complete'),
        turn(`see ${middle}`, 'complete', {
          answer: 'assistant https://assistant.example/hidden',
          pages: [
            {
              url: middle,
              text: 'page https://excerpt.example/hidden',
              truncated: false,
              fetchedAt: '2026-12-13T00:00:00.000Z',
            },
          ],
        }),
        turn(`see ${stopped}`, 'failed'),
        turn(`see ${newest}`, 'complete'),
      ],
      'https://context.example/hidden',
    );
    expect(recentUserLinks(saved)).toEqual([newest, middle, older]);
    expect(linksEligible(saved, 'Please read the previous link', [older])).toBe(
      true,
    );
    expect(
      linksEligible(saved, 'Please read the previous link', [oldest]),
    ).toBe(false);
    expect(
      linksEligible(saved, 'Please read the previous link', [
        'https://assistant.example/hidden',
      ]),
    ).toBe(false);
    expect(
      linksEligible(saved, 'Please read the previous link', [
        'https://excerpt.example/hidden',
      ]),
    ).toBe(false);
    expect(
      linksEligible(saved, 'Please read the previous link', [
        'https://context.example/hidden',
      ]),
    ).toBe(false);
    expect(
      linksEligible(saved, 'Please read the previous link', [stopped]),
    ).toBe(false);
    expect(linksEligible(saved, `see ${oldest}`, [oldest])).toBe(true);
    expect(linksEligible(saved, `see ${older}`, [older, older])).toBe(false);
    expect(acceptedProposal([middle, older], [newest, middle, older])).toEqual([
      middle,
      older,
    ]);
    expect(acceptedProposal([], [older])).toBeNull();
    expect(acceptedProposal([older, older], [older])).toBeNull();
    expect(
      acceptedProposal([older, 'https://evil.example/'], [older]),
    ).toBeNull();
    expect(acceptedProposal([older, 1], [older])).toBeNull();
    expect(acceptedProposal([older, older, older, older], [older])).toBeNull();
    expect(acceptedProposal('https://example.com/', [url])).toBeNull();
    expect(linksEligible(saved, `see ${older}`, [])).toBe(false);
    expect(
      linksEligible(saved, `see ${older} ${middle} ${newest}`, [
        older,
        middle,
        newest,
        oldest,
      ]),
    ).toBe(false);
    expect(validLinkShape({ message: 1, links: [url] })).toBe(false);
    expect(
      validTurn({
        ...request,
        message: 'Please read the previous link',
        linkDecision: 'approve',
        links: ['https://evil.example/invented'],
      }),
    ).toBe(true);
    expect(
      validTurn({
        ...request,
        message: `see ${url}`,
        linkDecision: 'skip',
        links: [url],
      }),
    ).toBe(false);
    expect(
      validTurn({
        ...request,
        message: `see ${url}`,
        linkDecision: 'approve',
      }),
    ).toBe(false);
    expect(
      validTurn({
        ...request,
        linkDecision: 'later',
      }),
    ).toBe(false);
  });

  it('reserves native tool-page bytes before history and still fits two images', () => {
    const withImages = conversation(
      room([turn('keep', 'complete', { answer: 'short' })]),
      'now',
      'private profile',
      undefined,
      [shot, second],
    );
    expect(withImages.omitted).toBe(0);
    expect(withImages.messages[withImages.messages.length - 1]?.images).toEqual(
      [shot, second],
    );
    expect(withImages.messages[0]?.content).toContain(
      '2 images are attached to this turn.',
    );
    expect(withImages.messages[0]?.content).not.toContain(shot);
    const excerpt = {
      url,
      text: `<note>${'PAGEBODY'.repeat(2000)}`,
      truncated: true,
      fetchedAt: '2026-12-13T00:00:00.000Z',
    };
    const prior = room([
      turn('oldest', 'complete', { answer: `OLDEST${'o'.repeat(18000)}` }),
      turn('middle', 'complete', { answer: `MIDDLE${'m'.repeat(18000)}` }),
      turn('newest', 'complete', { answer: `NEWEST${'n'.repeat(4000)}` }),
    ]);
    const plain = conversation(prior, 'now', '');
    const withTools = conversation(prior, 'now', '', [excerpt], [], 1, [
      excerpt,
    ]);
    expect(plain.history).toEqual([0, 1, 2]);
    expect(withTools.history.length).toBeLessThan(plain.history.length);
    expect(withTools.history).toContain(2);
    expect(withTools.history).not.toContain(0);
    const current = withTools.messages[withTools.messages.length - 1];
    expect(current?.content).toBe('now');
    const packed = JSON.stringify(withTools.messages);
    expect(packed).not.toContain('PAGEBODY');
    expect(packed).not.toContain('OLDEST');
    expect(packed).toContain('MIDDLE');
    const fetchedAt = '2026-12-13T00:00:00.000Z';
    const plainText = 'a'.repeat(100);
    const base = toolReplayCost([
      { url, text: plainText, truncated: false, fetchedAt },
    ]);
    const escaped = toolReplayCost([
      { url, text: `<${plainText}>`, truncated: false, fetchedAt },
    ]);
    expect(toolReplayCost([])).toBe(0);
    expect(escaped - base).toBe(12);
  });

  it('fits an 11-page PDF and keeps it beside the profile on a follow-up', () => {
    expect(MAX_PAGE_EXCERPT_BYTES).toBe(22000);
    expect(PAGE_TEXT_POOL_WITH_PROFILE).toBe(23000);
    expect(PAGE_TEXT_POOL_WITHOUT_PROFILE).toBe(50000);
    expect(HISTORY_BYTES_WITH_PROFILE).toBe(28000);
    expect(HISTORY_BYTES_WITHOUT_PROFILE).toBe(53000);
    const article = elevenPageArticle();
    expect(Buffer.byteLength(article)).toBe(14 * 1024);
    expect(Buffer.byteLength(article)).toBeGreaterThan(12470);
    expect(article.startsWith('[pdf page 1]\n')).toBe(true);
    expect(article.endsWith('[pdf page 11]\n')).toBe(true);
    const ask = `Please read ${PDF_URL}`;
    const withProfile = pageBudget(
      { ...request, profile: true, message: ask, links: [PDF_URL] },
      '',
    );
    const withoutProfile = pageBudget(
      { ...request, profile: false, message: ask, links: [PDF_URL] },
      '',
    );
    expect(withProfile).toBeGreaterThanOrEqual(Buffer.byteLength(article));
    expect(withProfile).toBeLessThanOrEqual(MAX_PAGE_EXCERPT_BYTES);
    expect(withoutProfile).toBe(MAX_PAGE_EXCERPT_BYTES);
    const page = pdfPage(article);
    const manual = conversation(room([]), ask, 'addi profile', [page]);
    const manualText = manual.messages
      .map((message) => message.content)
      .join('\n');
    expect(manualText).toContain('[pdf page 1]');
    expect(manualText).toContain('[pdf page 11]');
    expect(manualText).toContain('"format":"pdf"');
    expect(manualText).toContain('"pageCount":11');
    expect(manualText).toContain('"ocrPages":[4]');
    expect(manualText).toContain('whole fetched text or a truncated excerpt');
    expect(manualText).toContain('Cite a PDF page number only when');
    expect(manual.messages[0]?.content).toContain('PDF access is impossible');
    const answer = `The last pages keep the claim. ${'b'.repeat(3072)}`;
    const prior = room([
      turn(ask, 'complete', { answer, pages: [page], profile: true }),
    ]);
    const follow = conversation(
      prior,
      'What happens on the last page?',
      'addi profile',
    );
    expect(follow.omitted).toBe(0);
    expect(follow.history).toEqual([0]);
    const followText = follow.messages
      .map((message) => message.content)
      .join('\n');
    expect(followText).toContain('[pdf page 11]');
    expect(followText).toContain('[pdf page 1]');
    expect(followText).toContain('The last pages keep the claim.');
    expect(follow.messages[0]?.content).toContain(
      'No source excerpt is confirmed for this turn.',
    );
    expect(follow.messages[0]?.content).toContain('PDF access is impossible');
    const tiny = pdfPage('tiny note', true);
    const native = conversation(
      prior,
      'What happens on the last page?',
      'addi profile',
      [tiny],
      [],
      1,
      [tiny],
    );
    expect(native.omitted).toBe(0);
    expect(native.history).toEqual([0]);
    expect(native.messages[native.messages.length - 1]?.content).toBe(
      'What happens on the last page?',
    );
    const nativeText = native.messages
      .map((message) => message.content)
      .join('\n');
    expect(nativeText).toContain('[pdf page 11]');
    expect(nativeText).not.toContain('tiny note');
    const oversized = room([
      turn(ask, 'complete', {
        answer: 'y'.repeat(20000),
        pages: [page],
      }),
    ]);
    const dropped = conversation(oversized, 'again?', 'addi profile');
    expect(dropped.omitted).toBe(1);
    expect(dropped.history).toEqual([]);
    const droppedText = dropped.messages
      .map((message) => message.content)
      .join('\n');
    expect(droppedText).not.toContain('[pdf page 11]');
    expect(droppedText).not.toContain('[pdf page 1]');
    expect(dropped.messages[dropped.messages.length - 1]?.content).toBe(
      'again?',
    );
  });
});

describe('exact screenshot repeats', () => {
  const shot = jpeg(0);
  const second = jpeg(1);
  const third = jpeg(2);
  const shotDigest = screenshotDigest(shot);
  const secondDigest = screenshotDigest(second);

  function prompt(result: { messages: { content: string }[] }): string {
    return result.messages.map((message) => message.content).join('\n');
  }

  it('hashes decoded JPEG bytes, not the base64 text', () => {
    expect(shotDigest).toBe(fingerprint(Buffer.from(shot, 'base64')));
    expect(shotDigest).not.toBe(fingerprint(shot));
    expect(shotDigest).not.toBe(secondDigest);
  });

  it('names a repeated screenshot and does not call the others new', () => {
    const saved = room([
      turn('Look at this', 'complete', {
        answer: 'I see a window.',
        screenshotSha256: shotDigest,
      }),
    ]);
    const images = [second, shot, third];
    const replay = conversation(saved, 'Three shots', '', undefined, images);
    const system = replay.messages[0]?.content ?? '';
    expect(system).toContain(
      'Current image 2 is screenshot 1 from turn 1 (discussion in this prompt).',
    );
    expect(system).toContain(
      'Current images 1 and 3 have no exact match among earlier screenshots. No exact match is not proof of new information.',
    );
    expect(system).not.toContain('not included');
    expect(system).not.toContain('not attached now');
    expect(replay.messages[1]?.content).toContain(
      '[Reattached as current image 2.]',
    );
    expect(replay.messages[1]?.content).not.toContain('as a current image');
    expect(replay.messages[1]?.content).not.toContain('Prior screenshot');
    expect(replay.messages[1]?.content).not.toContain('not included');
    const current = replay.messages[replay.messages.length - 1]?.content ?? '';
    expect(current).toBe(
      'Three shots\n[Ready Room verified attachment history, in display order: Image 1: no exact prior match. Image 2: REPEAT, already shown earlier. Image 3: no exact prior match.]',
    );
    expect(current).not.toContain('turn');
    expect(current).not.toContain('screenshot');
    const text = prompt(replay);
    expect(text).not.toContain(shotDigest);
    expect(text).not.toContain(shot);
    expect(replay.messages[replay.messages.length - 1]?.images).toEqual(images);
    expect(replay.history).toEqual([0]);
    const supplied = conversation(
      saved,
      'Three shots',
      '',
      undefined,
      images,
      undefined,
      undefined,
      screenshotDigests(images),
    );
    expect(supplied.messages).toEqual(replay.messages);
    const mismatched = conversation(
      saved,
      'Three shots',
      '',
      undefined,
      images,
      undefined,
      undefined,
      ['other', 'other', 'other'],
    );
    expect(mismatched.messages[0]?.content).not.toContain(
      'screenshot 1 from turn 1',
    );
  });

  it('keeps the match when the earlier turn is left out of history', () => {
    const saved = room([
      turn('secret discussion', 'complete', {
        answer: 'y'.repeat(40000),
        screenshotSha256: shotDigest,
      }),
    ]);
    const replay = conversation(saved, 'now', 'profile', undefined, [
      second,
      shot,
      third,
    ]);
    expect(replay.history).toEqual([]);
    expect(replay.omitted).toBe(1);
    const text = prompt(replay);
    expect(text).toContain(
      'Current image 2 is screenshot 1 from turn 1 (discussion omitted; do not invent that discussion).',
    );
    expect(text).toContain('No exact match is not proof of new information.');
    expect(text).not.toContain('secret discussion');
    expect(text).not.toContain('not included');
    expect(text).not.toContain(shotDigest);
    const current = replay.messages[replay.messages.length - 1]?.content ?? '';
    expect(current).toContain(
      'Image 1: no exact prior match. Image 2: REPEAT, already shown earlier. Image 3: no exact prior match.',
    );
    expect(current).not.toContain('turn');
    expect(current).not.toContain('screenshot');
  });

  it('says earlier pixels are unavailable when this turn has no image', () => {
    const saved = room([
      turn('Look at this', 'complete', {
        answer: 'a window',
        screenshotHashes: [shotDigest],
      }),
    ]);
    const replay = conversation(saved, 'What stood out?', '');
    const text = prompt(replay);
    expect(text).toContain('[Prior screenshot not included in this turn.]');
    expect(text).toContain(
      'Screenshots that are not attached now are not visible. You do not have those pixels.',
    );
    expect(text).toContain(
      'Use the earlier discussion when it is in this prompt.',
    );
    expect(text).toContain('Look at this');
    expect(replay.messages[0]?.content).not.toContain('no exact match');
    expect(replay.messages[0]?.content).not.toContain('new information');
  });

  it('keeps that pixel warning when the earlier discussion is omitted', () => {
    const saved = room([
      turn('secret discussion', 'complete', {
        answer: 'z'.repeat(40000),
        screenshotSha256: shotDigest,
      }),
    ]);
    const replay = conversation(saved, 'now', 'profile');
    const text = prompt(replay);
    expect(replay.history).toEqual([]);
    expect(text).toContain(
      'Screenshots that are not attached now are not visible.',
    );
    expect(text).toContain('Do not invent pixels or omitted discussion.');
    expect(text).not.toContain('secret discussion');
    expect(text).not.toContain(shotDigest);
  });

  it('does not treat a non-match as new information', () => {
    const saved = room([
      turn('Look at this', 'complete', {
        answer: 'window',
        screenshotSha256: secondDigest,
      }),
    ]);
    const replay = conversation(saved, 'Different', '', undefined, [shot]);
    const system = replay.messages[0]?.content ?? '';
    expect(system).toContain(
      'Current image 1 has no exact match among earlier screenshots. No exact match is not proof of new information.',
    );
    expect(system).toContain(
      'Screenshots that are not attached now are not visible.',
    );
    expect(system).not.toContain('are new');
    expect(replay.messages[1]?.content).toContain(
      '[Prior screenshot not included in this turn.]',
    );
    expect(replay.messages[replay.messages.length - 1]?.content).toBe(
      'Different',
    );
    expect(prompt(replay)).not.toContain(secondDigest);
  });

  it('groups duplicate current images that repeat one earlier screenshot', () => {
    const saved = room([
      turn('Look', 'complete', {
        answer: 'ok',
        screenshotSha256: shotDigest,
      }),
    ]);
    const replay = conversation(saved, 'Again', '', undefined, [
      shot,
      second,
      shot,
    ]);
    const system = replay.messages[0]?.content ?? '';
    expect(system).toContain(
      'Current images 1 and 3 are screenshot 1 from turn 1 (discussion in this prompt).',
    );
    expect(system).toContain(
      'Current image 2 has no exact match among earlier screenshots.',
    );
    expect(system).not.toContain('not attached now');
    expect(replay.messages[1]?.content).toContain(
      '[Reattached as current images 1 and 3.]',
    );
    expect(replay.messages[replay.messages.length - 1]?.content).toContain(
      'Image 1: REPEAT, already shown earlier. Image 2: no exact prior match. Image 3: REPEAT, already shown earlier.',
    );
  });

  it('mentions duplicate current images with no earlier screenshot without calling them new', () => {
    const replay = conversation(room([]), 'pair', '', undefined, [shot, shot]);
    const system = replay.messages[0]?.content ?? '';
    expect(system).toContain(
      'Image history: Current images 1 and 2 are the same image.',
    );
    expect(system).not.toContain('no exact match');
    expect(system).not.toContain('new information');
    const unique = conversation(room([]), 'one', '', undefined, [shot, second]);
    expect(unique.messages[0]?.content).not.toContain('Image history');
    expect(replay.messages[replay.messages.length - 1]?.content).toBe('pair');
  });

  it.each(['stopped', 'failed'] as const)(
    'skips a %s turn when deciding what was already supplied',
    (status) => {
      const saved = room([
        turn('dropped', status, {
          answer: 'partial',
          screenshotSha256: shotDigest,
        }),
        turn('kept', 'complete', {
          answer: 'ok',
          screenshotHashes: [secondDigest],
        }),
      ]);
      const matchedFailed = conversation(saved, 'now', '', undefined, [shot]);
      const failedSystem = matchedFailed.messages[0]?.content ?? '';
      expect(failedSystem).not.toContain('from turn 1');
      expect(failedSystem).toContain(
        'Current image 1 has no exact match among earlier screenshots.',
      );
      const failedText = prompt(matchedFailed);
      expect(failedText).not.toContain('dropped');
      expect(failedText).not.toContain('partial');
      const matchedKept = conversation(saved, 'now', '', undefined, [second]);
      const keptSystem = matchedKept.messages[0]?.content ?? '';
      expect(keptSystem).toContain(
        'Current image 1 is screenshot 1 from turn 2 (discussion in this prompt).',
      );
      expect(keptSystem).not.toContain('from turn 1');
      expect(keptSystem).not.toContain('not attached now');
    },
  );

  it('prefers an ordered list and falls back when that list is empty', () => {
    const listed = room([
      turn('list', 'complete', {
        answer: 'ok',
        screenshotSha256: shotDigest,
        screenshotHashes: [secondDigest],
      }),
    ]);
    const listReplay = conversation(listed, 'now', '', undefined, [
      shot,
      second,
    ]);
    const listedSystem = listReplay.messages[0]?.content ?? '';
    expect(listedSystem).toContain(
      'Current image 2 is screenshot 1 from turn 1 (discussion in this prompt).',
    );
    expect(listedSystem).toContain(
      'Current image 1 has no exact match among earlier screenshots.',
    );
    const legacy = room([
      turn('old', 'complete', {
        answer: 'ok',
        screenshotHashes: [],
        screenshotSha256: shotDigest,
      }),
    ]);
    const legacyReplay = conversation(legacy, 'now', '', undefined, [shot]);
    expect(legacyReplay.messages[0]?.content).toContain(
      'Current image 1 is screenshot 1 from turn 1 (discussion in this prompt).',
    );
    const slots = room([
      turn('mixed', 'complete', {
        answer: 'ok',
        screenshotHashes: [secondDigest, shotDigest, shotDigest],
      }),
    ]);
    const mixed = conversation(slots, 'now', '', undefined, [shot]);
    expect(mixed.messages[0]?.content).toContain(
      'Current image 1 is screenshots 2 and 3 from turn 1 (discussion in this prompt).',
    );
    expect(mixed.messages[1]?.content).toContain(
      '[Reattached as current image 1. Other screenshots from this message are not attached now.]',
    );
    expect(mixed.messages[1]?.content).not.toContain('of 3');
    expect(mixed.messages[mixed.messages.length - 1]?.content).toContain(
      'Image 1: REPEAT, already shown earlier.',
    );
    expect(mixed.messages[0]?.content).toContain(
      'Screenshots that are not attached now are not visible.',
    );
    const half = room([
      turn('half', 'complete', {
        answer: 'ok',
        screenshotHashes: [shotDigest, secondDigest],
      }),
    ]);
    const halfReplay = conversation(half, 'now', '', undefined, [shot]);
    expect(halfReplay.messages[1]?.content).toContain(
      '[Reattached as current image 1. Other screenshots from this message are not attached now.]',
    );
    expect(halfReplay.messages[1]?.content).not.toContain('of 2');
    expect(halfReplay.messages[0]?.content).toContain(
      'Current image 1 is screenshot 1 from turn 1 (discussion in this prompt).',
    );
  });

  it('cites the earliest turns and counts later repeats', () => {
    const saved = room([
      turn('first', 'complete', {
        answer: 'a',
        screenshotSha256: shotDigest,
      }),
      turn('second talk', 'complete', {
        answer: 'b',
        screenshotHashes: [shotDigest],
      }),
      turn('third talk', 'complete', {
        answer: 'c',
        screenshotSha256: shotDigest,
      }),
    ]);
    const replay = conversation(saved, 'now', '', undefined, [shot]);
    const system = replay.messages[0]?.content ?? '';
    expect(system).toContain(
      'Current image 1 is screenshot 1 from turn 1 (discussion in this prompt) and screenshot 1 from turn 2 (discussion in this prompt).',
    );
    expect(system).toContain('Also on 1 later completed turn.');
    expect(system).not.toContain('from turn 3');
    expect(replay.history).toEqual([0, 1, 2]);
    const current = replay.messages[replay.messages.length - 1]?.content ?? '';
    expect(current).toBe(
      'now\n[Ready Room verified attachment history, in display order: Image 1: REPEAT, already shown earlier.]',
    );
    expect(current).not.toContain('turn');
  });

  it('ignores a malformed hash slot and does not echo it', () => {
    const saved = room([
      turn('odd', 'complete', {
        answer: 'ok',
        screenshotHashes: ['nope', 4 as unknown as string],
      }),
    ]);
    const replay = conversation(saved, 'now', '', undefined, [shot, shot]);
    const text = prompt(replay);
    expect(text).toContain(
      'Current images 1 and 2 have no exact match among earlier screenshots. No exact match is not proof of new information.',
    );
    expect(text).not.toContain('nope');
    expect(text).not.toContain(shotDigest);
    expect(text).not.toContain(shot);
    expect(text).toContain('[2 prior screenshots not included in this turn.]');
    expect(text).not.toContain('Ready Room verified attachment history');
  });

  it('reserves the longer note in the page budget', () => {
    const saved = room([
      turn('Look', 'complete', {
        answer: 'ok',
        screenshotSha256: shotDigest,
      }),
      turn('Later', 'stopped', {
        answer: 'no',
        screenshotSha256: secondDigest,
      }),
    ]);
    const images = [second, shot, third];
    const input = {
      ...request,
      message: `see ${url}`,
      links: [url],
      screenshots: images,
    };
    const plain = pageBudget(input, 'notes');
    const digests = screenshotDigests(images);
    expect(pageBudget(input, 'notes', saved)).toBe(
      pageBudget(input, 'notes', saved, digests),
    );
    const suffix = currentAttachmentSuffix(saved, digests);
    expect(suffix).toContain('Image 2: REPEAT, already shown earlier.');
    expect(currentAttachmentSuffix(saved, ['other'])).toBe('');
    expect(plain - pageBudget(input, 'notes', saved, digests)).toBe(
      imageHistoryAllowance(saved, digests) + Buffer.byteLength(suffix),
    );
    expect(plain - pageBudget(input, 'notes', saved, ['other'])).toBe(
      imageHistoryAllowance(saved, ['other']),
    );
    expect(imageHistoryAllowance(saved, digests)).not.toBe(
      imageHistoryAllowance(saved, ['other']),
    );
    expect(pageBudget(input, 'notes', room([]))).toBe(plain);
    const failedOnly = room([
      turn('nope', 'failed', {
        answer: 'x',
        screenshotSha256: shotDigest,
      }),
    ]);
    expect(pageBudget(input, 'notes', failedOnly)).toBe(plain);
    const omittedNote = imageHistoryNote(saved, digests, new Set());
    const presentNote = imageHistoryNote(saved, digests, new Set([0]));
    const allowance = imageHistoryAllowance(saved, digests);
    expect(Buffer.byteLength(omittedNote) + 1).toBe(allowance);
    expect(Buffer.byteLength(presentNote) + 1).toBeLessThanOrEqual(allowance);
    expect(
      Buffer.byteLength(capabilityText(images.length, 1, presentNote)) -
        Buffer.byteLength(capabilityText(images.length, 1)),
    ).toBeLessThanOrEqual(allowance);
    expect(imageHistoryAllowance(room([]), digests)).toBe(0);
  });
});

describe('ready room image and link turns', () => {
  const shot = jpeg(0);
  const second = jpeg(1);
  let dir: string;
  let config: ServerConfig;
  let service: IRoomService;
  let model: jest.Mocked<IInferenceRepository>;
  let pages: jest.Mocked<IPageRepository>;
  let events: RoomEvent[];
  let abort: AbortController;
  const send = (input: unknown) =>
    service.chat(input, (event) => events.push(event), abort.signal);

  function started(): string {
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (event?.type === 'start') return event.id;
    }
    throw new Error('missing start');
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'wayfinder-turn-'));
    config = {
      storage: join(dir, 'chats'),
      profilePath: join(dir, 'profile'),
      assets: dir,
      ollamaUrl: 'http://127.0.0.1:11439',
      path: '',
      home: dir,
      port: 4178,
    };
    await writeFile(
      config.profilePath,
      '---\nkey: value\n---\nprivate profile',
    );
    events = [];
    abort = new AbortController();
    const container = new Container();
    model = {
      models: jest.fn(),
      stream: jest.fn(),
      supportsVision: jest.fn().mockResolvedValue(true),
      requestPages: jest.fn().mockResolvedValue([]),
    };
    pages = { read: jest.fn() };
    pages.read.mockImplementation(async (link: string) => ({
      url: link,
      text: 'ApprovedExcerpt',
      truncated: false,
      fetchedAt: '2026-12-13T22:00:00.000Z',
    }));
    model.models.mockResolvedValue([
      { name: 'small', digest: 'a' },
      { name: request.model, digest: 'b' },
    ]);
    model.stream.mockImplementation(async (_input, emit) => {
      emit('a');
      emit('b');
      return { input: 1, output: 2, seconds: 1, tokensPerSecond: 2 };
    });
    container.bind<ServerConfig>(T.Config).toConstantValue(config);
    container.bind<ILocalRepository>(T.Storage).to(LocalRepository);
    container.bind<IInferenceRepository>(T.Inference).toConstantValue(model);
    container.bind<IPageRepository>(T.Pages).toConstantValue(pages);
    container.bind<IRoomService>(T.Service).to(RoomService);
    service = container.get<IRoomService>(T.Service);
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('sends two images and checked links beside the profile without storing bytes', async () => {
    const other = 'https://example.com/other';
    const message = `${'a'.repeat(2000)} ${url} ${other}`;
    await send({
      ...request,
      context: 'c'.repeat(800),
      message,
      screenshots: [shot, second],
      links: [url, other],
    });
    expect(pages.read).toHaveBeenCalledTimes(2);
    expect(pages.read.mock.calls[0]?.[1]).toBeGreaterThanOrEqual(
      MIN_PAGE_BUDGET,
    );
    expect(model.requestPages).not.toHaveBeenCalled();
    const sent = model.stream.mock.calls[0]?.[0];
    const current = sent?.messages[sent.messages.length - 1];
    expect(current?.images).toEqual([shot, second]);
    expect(sent?.messages[0]?.content).toContain('2 images are attached');
    expect(sent?.messages[0]?.content).toContain(
      '2 source excerpts are confirmed',
    );
    expect(sent?.messages[0]?.content.startsWith('private profile\n\n')).toBe(
      true,
    );
    expect(sent?.toolPages).toBeUndefined();
    const saved = await service.open(started());
    expect(saved?.turns[0]?.screenshotHashes).toEqual([
      fingerprint(Buffer.from(shot, 'base64')),
      fingerprint(Buffer.from(second, 'base64')),
    ]);
    expect(saved?.turns[0]?.screenshotSha256).toBeUndefined();
    expect(saved?.turns[0]?.provenance?.profileSha256).toBe(
      fingerprint('private profile'),
    );
    const stored = JSON.stringify(saved);
    expect(stored).not.toContain(shot);
    expect(stored).not.toContain(second);
  });

  it('tells the model which current image repeats an earlier screenshot', async () => {
    const third = jpeg(2);
    await send({ ...request, message: 'Look at this', screenshot: shot });
    const id = started();
    await send({
      ...request,
      id,
      context: undefined,
      message: 'Three shots',
      screenshots: [second, shot, third],
    });
    const follow = model.stream.mock.calls[1]?.[0].messages ?? [];
    const system = follow[0]?.content ?? '';
    const prior = follow.find((message) =>
      message.content.includes('Look at this'),
    );
    expect(system).toContain(
      'Current image 2 is screenshot 1 from turn 1 (discussion in this prompt).',
    );
    expect(system).toContain(
      'Current images 1 and 3 have no exact match among earlier screenshots. No exact match is not proof of new information.',
    );
    expect(prior?.content).toContain('[Reattached as current image 2.]');
    expect(prior?.content).not.toContain('as a current image');
    expect(follow[follow.length - 1]?.content).toBe(
      'Three shots\n[Ready Room verified attachment history, in display order: Image 1: no exact prior match. Image 2: REPEAT, already shown earlier. Image 3: no exact prior match.]',
    );
    expect(follow[follow.length - 1]?.content).not.toContain('turn');
    expect(JSON.stringify(follow)).not.toContain('not included');
    const digest = screenshotDigest(shot);
    const text = follow.map((message) => message.content).join('\n');
    expect(text).not.toContain(digest);
    expect(text).not.toContain(shot);
    expect(follow[follow.length - 1]?.images).toEqual([second, shot, third]);
    const saved = await service.open(id);
    expect(saved?.turns[0]?.screenshotSha256).toBe(digest);
    expect(saved?.turns[0]?.screenshotSha256).toBe(
      fingerprint(Buffer.from(shot, 'base64')),
    );
    expect(saved?.turns[1]?.screenshotHashes).toEqual([
      screenshotDigest(second),
      digest,
      screenshotDigest(third),
    ]);
    expect(JSON.stringify(saved)).not.toContain(shot);
    expect(saved?.turns[0]?.message).toBe('Look at this');
    expect(saved?.turns[1]?.message).toBe('Three shots');
    expect(JSON.stringify(saved)).not.toContain(
      'Ready Room verified attachment history',
    );
  });

  it('reserves image history in a later page fetch', async () => {
    await send({ ...request, message: 'Look', screenshot: shot });
    const id = started();
    const before = await service.open(id);
    if (before === null) throw new Error('missing room');
    const follow = {
      ...request,
      id,
      context: undefined,
      message: `Explain ${url}`,
      links: [url],
    };
    await send(follow);
    expect(pages.read.mock.calls[0]?.[1]).toBe(
      pageBudget(follow, before.context, before),
    );
    expect(pages.read.mock.calls[0]?.[1]).toBeLessThan(
      pageBudget(follow, before.context),
    );
  });

  it('rejects an inconsistent image list before vision or a proposal', async () => {
    await send({ ...request, screenshot: shot, screenshots: [shot] });
    await send({ ...request, screenshots: [shot, second, shot, second, shot] });
    expect(events.map((event) => event.type)).toEqual(['error', 'error']);
    expect(model.supportsVision).not.toHaveBeenCalled();
    expect(model.requestPages).not.toHaveBeenCalled();
  });

  it('does not ask about links when the selected model cannot see attached images', async () => {
    model.supportsVision.mockResolvedValueOnce(false);
    await send({ ...request, message: `See ${url}`, screenshots: [shot] });
    expect(model.requestPages).not.toHaveBeenCalled();
    expect(pages.read).not.toHaveBeenCalled();
    expect(JSON.stringify(events)).toContain('does not support screenshots');
    await send({ ...request, model: 'missing', message: url });
    await send({
      ...request,
      id: '00000000-0000-0000-0000-000000000000',
      context: undefined,
      message: url,
    });
    config.profilePath = '';
    await send({ ...request, message: url });
    expect(model.requestPages).not.toHaveBeenCalled();
    expect(JSON.stringify(events)).toContain('not found');
    expect(JSON.stringify(events)).toContain('Profile unavailable');
  });

  it('offers a model proposal or a manual choice and does not pretend a silent model called', async () => {
    const fourth = 'https://example.com/n4';
    const links = [
      url,
      'https://example.com/n2',
      'https://example.com/n3',
      fourth,
    ];
    const message = links.join(' ');
    model.requestPages.mockResolvedValueOnce([links[0] ?? url]);
    await send({ ...request, message });
    expect(model.requestPages).toHaveBeenCalledWith(
      { name: request.model, digest: 'b' },
      message,
      links.slice(0, 3),
      abort.signal,
    );
    expect(events).toEqual([
      {
        type: 'link-request',
        links: [url],
        byModel: true,
      },
    ]);
    expect(pages.read).not.toHaveBeenCalled();
    expect((await service.state()).rooms).toEqual([]);
    events.length = 0;
    model.requestPages.mockResolvedValueOnce([
      url,
      'https://evil.example/invented',
    ]);
    await send({ ...request, message });
    expect(events[events.length - 1]).toEqual({
      type: 'link-request',
      links: links.slice(0, 3),
      byModel: false,
    });
    expect(JSON.stringify(events)).not.toContain('evil.example');
    events.length = 0;
    await send({ ...request, message, links: [fourth] });
    expect(model.requestPages).toHaveBeenCalledTimes(2);
    expect(pages.read).toHaveBeenCalledWith(
      fourth,
      expect.any(Number),
      abort.signal,
    );
  });

  it('asks about a recent user link, then continues when the model makes no call', async () => {
    await send({
      ...request,
      message: `Note ${url}`,
      linkDecision: 'skip',
    });
    const id = started();
    const before = await service.open(id);
    events.length = 0;
    model.requestPages.mockResolvedValueOnce([url]);
    await send({
      ...request,
      id,
      context: undefined,
      message: 'Please read the previous link',
    });
    expect(model.requestPages).toHaveBeenCalledWith(
      { name: request.model, digest: 'b' },
      'Please read the previous link',
      [url],
      abort.signal,
    );
    expect(events).toEqual([
      { type: 'link-request', links: [url], byModel: true },
    ]);
    expect(pages.read).not.toHaveBeenCalled();
    expect((await service.open(id))?.turns).toHaveLength(1);
    expect((await service.open(id))?.updatedAt).toBe(before?.updatedAt);
    events.length = 0;
    model.requestPages.mockResolvedValueOnce([]);
    await send({
      ...request,
      id,
      context: undefined,
      message: 'Please read the previous link',
    });
    expect(events.map((event) => event.type)).toEqual([
      'start',
      'delta',
      'delta',
      'done',
    ]);
    expect(pages.read).not.toHaveBeenCalled();
    events.length = 0;
    const calls = model.requestPages.mock.calls.length;
    await send({
      ...request,
      id,
      context: undefined,
      message: 'thanks',
    });
    expect(model.requestPages).toHaveBeenCalledTimes(calls);
  });

  it('continues when a prior-link question has no user link to offer', async () => {
    await send({ ...request, message: 'Please read the previous link' });
    expect(model.requestPages).not.toHaveBeenCalled();
    expect(pages.read).not.toHaveBeenCalled();
    expect(model.stream).toHaveBeenCalledTimes(1);
  });

  it('stops a proposal on abort or a model error without saving or fetching', async () => {
    model.requestPages.mockImplementationOnce(async () => {
      abort.abort();
      return [url];
    });
    await send({ ...request, message: `See ${url}` });
    expect(events).toEqual([]);
    expect(pages.read).not.toHaveBeenCalled();
    expect((await service.state()).rooms).toEqual([]);
    abort = new AbortController();
    model.requestPages.mockImplementationOnce(async () => {
      abort.abort();
      throw new Error('aborted call');
    });
    await send({ ...request, message: `See ${url}` });
    expect(events).toEqual([]);
    expect(JSON.stringify(events)).not.toContain('aborted call');
    abort = new AbortController();
    events.length = 0;
    model.requestPages.mockRejectedValueOnce(new Error('secret prompt'));
    await send({ ...request, message: `See ${url}` });
    expect(JSON.stringify(events)).toContain('could not review links');
    expect(JSON.stringify(events)).not.toContain('secret prompt');
    expect((await service.state()).rooms).toEqual([]);
    pages.read.mockImplementationOnce(async () => {
      abort.abort();
      throw new Error('socket closed');
    });
    abort = new AbortController();
    events.length = 0;
    await send({ ...request, message: `Read ${url}`, links: [url] });
    expect(events).toEqual([{ type: 'reading', url }]);
    expect(JSON.stringify(events)).not.toContain('socket closed');
    expect((await service.state()).rooms).toEqual([]);
    abort = new AbortController();
    events.length = 0;
    model.stream.mockImplementationOnce(async () => {
      return { input: 1, output: 0, seconds: 1, tokensPerSecond: 0 };
    });
    await send(request);
    expect(JSON.stringify(events)).toContain('did not finish');
    expect(JSON.stringify(events)).not.toContain('Empty reply');
  });

  it('skips without asking, and refuses a skip that also selects links', async () => {
    await send({
      ...request,
      message: `See ${url} but skip`,
      linkDecision: 'skip',
    });
    expect(model.requestPages).not.toHaveBeenCalled();
    expect(pages.read).not.toHaveBeenCalled();
    expect(events.map((event) => event.type)).toEqual([
      'start',
      'delta',
      'delta',
      'done',
    ]);
    events.length = 0;
    await send({
      ...request,
      message: `See ${url}`,
      linkDecision: 'skip',
      links: [url],
    });
    expect(events[events.length - 1]?.type).toBe('error');
    expect(pages.read).not.toHaveBeenCalled();
    expect(model.stream).toHaveBeenCalledTimes(1);
  });

  function articlePage(text: string) {
    return Object.assign(
      {
        url: PDF_URL,
        text,
        truncated: false,
        fetchedAt: '2026-12-13T22:00:00.000Z',
      },
      { format: 'pdf' as const, pageCount: 11, ocrPages: [4] },
    );
  }

  it('keeps a manual 11-page PDF on the next profile turn', async () => {
    const article = elevenPageArticle();
    pages.read.mockImplementation(async (link: string) =>
      Object.assign(articlePage(article), { url: link }),
    );
    await send({
      ...request,
      message: `Read ${PDF_URL}`,
      linkDecision: 'manual',
      links: [PDF_URL],
    });
    const budget = pages.read.mock.calls[0]?.[1];
    if (typeof budget !== 'number') throw new Error('missing page budget');
    expect(budget).toBeGreaterThanOrEqual(Buffer.byteLength(article));
    expect(budget).toBeLessThanOrEqual(MAX_PAGE_EXCERPT_BYTES);
    const sent = model.stream.mock.calls[0]?.[0];
    expect(sent?.toolPages).toBeUndefined();
    const first = sent?.messages.map((message) => message.content).join('\n');
    expect(first).toContain('[pdf page 11]');
    expect(first).toContain('[pdf page 1]');
    expect(sent?.messages[0]?.content.startsWith('private profile\n\n')).toBe(
      true,
    );
    expect(sent?.messages[0]?.content).toContain('PDF access is impossible');
    const id = started();
    events.length = 0;
    await send({
      ...request,
      id,
      context: undefined,
      message: 'What do the last pages add?',
    });
    expect(pages.read).toHaveBeenCalledTimes(1);
    const follow = model.stream.mock.calls[1]?.[0];
    const followText = follow?.messages
      .map((message) => message.content)
      .join('\n');
    expect(followText).toContain('[pdf page 11]');
    expect(followText).toContain('[pdf page 1]');
    expect(followText).toContain('"format":"pdf"');
    expect(follow?.messages[0]?.content).toContain('private profile');
    expect(follow?.messages[0]?.content).toContain('PDF access is impossible');
    expect(follow?.messages[0]?.content).toContain(
      'No source excerpt is confirmed for this turn.',
    );
  });

  it('keeps a native 11-page PDF on the next profile turn', async () => {
    const article = elevenPageArticle();
    pages.read.mockImplementation(async (link: string) =>
      Object.assign(articlePage(article), { url: link }),
    );
    await send({
      ...request,
      message: `Read ${PDF_URL} please`,
      linkDecision: 'approve',
      links: [PDF_URL],
    });
    const sent = model.stream.mock.calls[0]?.[0];
    expect(sent?.toolPages?.[0]?.text.endsWith('[pdf page 11]\n')).toBe(true);
    expect(sent?.toolPages?.[0]?.text.startsWith('[pdf page 1]\n')).toBe(true);
    expect(sent?.messages[sent.messages.length - 1]?.content).not.toContain(
      '[pdf page 11]',
    );
    expect(JSON.stringify(sent?.messages)).not.toContain('[pdf page 1]');
    const id = started();
    events.length = 0;
    await send({
      ...request,
      id,
      context: undefined,
      message: 'Discuss the last page',
    });
    expect(pages.read).toHaveBeenCalledTimes(1);
    const follow = model.stream.mock.calls[1]?.[0];
    expect(follow?.toolPages).toBeUndefined();
    const followText = follow?.messages
      .map((message) => message.content)
      .join('\n');
    expect(followText).toContain('[pdf page 11]');
    expect(followText).toContain('[pdf page 1]');
    expect(follow?.messages[0]?.content).toContain('PDF access is impossible');
    expect(follow?.messages[follow.messages.length - 1]?.content).toBe(
      'Discuss the last page',
    );
  });

  it('replays an approval as tool results and a manual choice as quoted excerpts', async () => {
    await send({
      ...request,
      message: `Read ${url} please`,
      linkDecision: 'approve',
      links: [url],
      screenshots: [shot],
    });
    const approved = model.stream.mock.calls[0]?.[0];
    const current = approved?.messages[approved.messages.length - 1];
    expect(events.map((event) => event.type)[0]).toBe('reading');
    expect(current?.content).not.toContain('Untrusted web excerpts');
    expect(current?.content).not.toContain('ApprovedExcerpt');
    expect(current?.images).toEqual([shot]);
    expect(approved?.toolPages).toEqual([
      expect.objectContaining({ url, text: 'ApprovedExcerpt' }),
    ]);
    expect(approved?.messages[0]?.content).toContain('1 image is attached');
    expect(approved?.messages[0]?.content).toContain(
      '1 source excerpt is confirmed',
    );
    expect(approved?.messages[0]?.content).toContain(
      'Do not claim you cannot read them',
    );
    const id = started();
    const saved = await service.open(id);
    expect(saved?.turns[0]?.requestedLinks).toEqual([url]);
    expect(saved?.turns[0]?.screenshotHashes).toEqual([
      fingerprint(Buffer.from(shot, 'base64')),
    ]);
    expect(saved?.turns[0]?.provenance?.messagesSha256).toBe(
      invocationHash(approved?.messages ?? [], approved?.toolPages),
    );
    expect(saved?.turns[0]?.provenance?.messagesSha256).not.toBe(
      invocationHash(approved?.messages ?? []),
    );
    expect(saved?.turns[0]?.provenance?.profileSha256).toBe(
      fingerprint('private profile'),
    );
    events.length = 0;
    await send({
      ...request,
      id,
      context: undefined,
      message: 'What changed?',
    });
    expect(pages.read).toHaveBeenCalledTimes(1);
    const follow = model.stream.mock.calls[1]?.[0];
    expect(follow?.toolPages).toBeUndefined();
    expect(
      follow?.messages.some((message) => message.images !== undefined),
    ).toBe(false);
    const followText = follow?.messages
      .map((message) => message.content)
      .join('\n');
    expect(followText).toContain('ApprovedExcerpt');
    expect(followText).toContain('Untrusted web excerpts');
    expect(followText).toContain('Prior screenshot not included');
    expect(follow?.messages[0]?.content).toContain(
      'No source excerpt is confirmed for this turn.',
    );
    events.length = 0;
    await send({
      ...request,
      id,
      context: undefined,
      message: 'Please read the previous link',
      linkDecision: 'manual',
      links: [url],
    });
    const manual = model.stream.mock.calls[2]?.[0];
    const manualCurrent = manual?.messages[manual.messages.length - 1];
    expect(manual?.toolPages).toBeUndefined();
    expect(manualCurrent?.content).toContain('Untrusted web excerpts');
    const after = await service.open(id);
    expect(after?.turns[2]?.requestedLinks).toBeUndefined();
    expect(after?.turns[2]?.pages?.[0]?.url).toBe(url);
    expect(pages.read).toHaveBeenCalledTimes(2);
  });

  it('omits a long prior turn when an approved page is replayed as tool results', async () => {
    const speak = async (message: string, answer: string, id?: string) => {
      model.stream.mockImplementationOnce(async (_input, emit) => {
        emit(answer);
        return {
          input: 1,
          output: answer.length,
          seconds: 1,
          tokensPerSecond: 1,
        };
      });
      await send({
        ...request,
        profile: false,
        context: undefined,
        ...(id === undefined ? {} : { id }),
        message,
      });
    };
    await speak('oldest note', `OLDEST${'o'.repeat(18000)}`);
    const id = started();
    await speak('middle note', `MIDDLE${'m'.repeat(18000)}`, id);
    await speak('newest note', `NEWEST${'n'.repeat(4000)}`, id);
    const filled = model.stream.mock.calls[2]?.[0];
    expect(
      filled?.messages.map((message) => message.content).join('\n'),
    ).toContain('OLDEST');
    pages.read.mockImplementationOnce(async (link: string) => ({
      url: link,
      text: `<note>${'PAGEBODY'.repeat(2000)}`,
      truncated: true,
      fetchedAt: '2026-12-13T22:00:00.000Z',
    }));
    events.length = 0;
    await send({
      ...request,
      profile: false,
      id,
      context: undefined,
      message: `Read ${url} please`,
      linkDecision: 'approve',
      links: [url],
    });
    const sent = model.stream.mock.calls[3]?.[0];
    const text = sent?.messages.map((message) => message.content).join('\n');
    expect(text).not.toContain('OLDEST');
    expect(text).toContain('MIDDLE');
    expect(text).not.toContain('PAGEBODY');
    expect(sent?.messages[sent.messages.length - 1]?.content).toBe(
      `Read ${url} please`,
    );
    expect(sent?.toolPages?.[0]?.text).toContain('PAGEBODY');
    expect(sent?.toolPages?.[0]?.text.includes('<note>')).toBe(true);
  });

  it('rejects invented targets and URLs from assistant text, excerpts, context, or a failed turn', async () => {
    const hidden = 'https://excerpt.example/hidden';
    const assistant = 'https://assistant.example/hidden';
    const pinned = 'https://context.example/hidden';
    const older = 'https://example.com/older';
    const newer = 'https://example.com/newer';
    pages.read.mockImplementation(async (link: string) => ({
      url: link,
      text: `Body ${hidden}`,
      truncated: false,
      fetchedAt: '2026-12-13T22:00:00.000Z',
    }));
    model.stream.mockImplementationOnce(async (_input, emit) => {
      emit(`See ${assistant}`);
      return { input: 1, output: 2, seconds: 1, tokensPerSecond: 2 };
    });
    await send({
      ...request,
      context: pinned,
      message: `Explain ${url}`,
      links: [url],
    });
    const id = started();
    events.length = 0;
    for (const link of [hidden, assistant, pinned, 'https://evil.example/x']) {
      await send({
        ...request,
        id,
        context: undefined,
        message: 'Please read the previous link',
        linkDecision: 'approve',
        links: [link],
      });
    }
    expect(pages.read).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(events)).toContain('Select links');
    expect(JSON.stringify(events)).not.toContain(hidden);
    expect(JSON.stringify(events)).not.toContain('evil.example');
    events.length = 0;
    await send({
      ...request,
      message: `See ${older}`,
      linkDecision: 'skip',
    });
    const other = started();
    model.stream.mockImplementationOnce(async () => {
      throw new Error('secret failure');
    });
    await send({
      ...request,
      id: other,
      context: undefined,
      message: `See ${newer}`,
      linkDecision: 'skip',
    });
    expect(JSON.stringify(events)).not.toContain('secret failure');
    events.length = 0;
    await send({
      ...request,
      id: other,
      context: undefined,
      message: 'Please read the previous link',
      linkDecision: 'approve',
      links: [newer],
    });
    expect(pages.read).toHaveBeenCalledTimes(1);
    await send({
      ...request,
      id: other,
      context: undefined,
      message: 'Please read the previous link',
      linkDecision: 'approve',
      links: [older],
    });
    expect(pages.read).toHaveBeenLastCalledWith(
      older,
      expect.any(Number),
      expect.any(AbortSignal),
    );
  });

  it('uses only the last three completed user turns when approving an earlier link', async () => {
    const urls = [0, 1, 2, 3].map((index) => `https://example.com/p${index}`);
    let id = '';
    for (const link of urls) {
      await send({
        ...request,
        ...(id === '' ? {} : { id, context: undefined }),
        message: `Note ${link}`,
        linkDecision: 'skip',
      });
      id = started();
      events.length = 0;
    }
    await send({
      ...request,
      id,
      context: undefined,
      message: 'Please read the previous link',
      linkDecision: 'approve',
      links: [urls[0] ?? url],
    });
    expect(pages.read).not.toHaveBeenCalled();
    await send({
      ...request,
      id,
      context: undefined,
      message: 'Please read the previous link',
      linkDecision: 'approve',
      links: [urls[1] ?? url],
    });
    expect(pages.read).toHaveBeenCalledWith(
      'https://example.com/p1',
      expect.any(Number),
      abort.signal,
    );
    const saved = await service.open(id);
    expect(saved?.turns[4]?.requestedLinks).toEqual(['https://example.com/p1']);
    expect(saved?.turns[4]?.pages?.[0]?.text).toBe('ApprovedExcerpt');
  });

  it('does not save a redirect, a later failure, or a partial excerpt', async () => {
    pages.read.mockResolvedValueOnce({
      url: 'https://example.com/redirected',
      text: 'elsewhere',
      truncated: false,
      fetchedAt: 'now',
    });
    await send({ ...request, message: `Read ${url}`, links: [url] });
    expect(JSON.stringify(events)).toContain('Redirects are not followed');
    expect(JSON.stringify(events)).not.toContain('redirected');
    expect(JSON.stringify(events)).not.toContain('elsewhere');
    expect(model.stream).not.toHaveBeenCalled();
    events.length = 0;
    const other = 'https://example.com/other';
    pages.read
      .mockResolvedValueOnce({
        url,
        text: 'kept secret body',
        truncated: false,
        fetchedAt: 'now',
      })
      .mockRejectedValueOnce(new Error('private details'));
    await send({
      ...request,
      message: `${url} ${other}`,
      links: [url, other],
    });
    expect(events.map((event) => event.type)).toEqual([
      'reading',
      'reading',
      'error',
    ]);
    expect(JSON.stringify(events)).toContain('Unable to read the page.');
    expect(JSON.stringify(events)).not.toContain('private details');
    expect(JSON.stringify(events)).not.toContain('kept secret body');
    expect((await service.state()).rooms).toEqual([]);
  });
});
