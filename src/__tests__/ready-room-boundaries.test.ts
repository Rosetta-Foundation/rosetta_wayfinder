import {
  parseRoom,
  parseRoomEvent,
  parseRoomState,
} from '../ready-room/ui/parse';
import { readApiError, publicErrorMessage } from '../ready-room/ui/errors';
import {
  assertInferenceInput,
  isExplicitContextOverflow,
  readChatStream,
  rejectIfNotOk,
} from '../ready-room/utils/ollama-chat';
import { selectLocalModels } from '../ready-room/utils/ollama-models';
import { memoryBytesFromPs } from '../ready-room/utils/ollama-ps';
import { assertResponseOrigin } from '../ready-room/utils/ollama-url';
import type { InferenceInput } from '../ready-room/types';

describe('partial or malformed local responses', () => {
  it('distinguishes an empty room from malformed saved data', () => {
    const state = { models: [], rooms: [], profileAvailable: false };
    expect(parseRoomState(state)).toEqual(state);
    for (const value of [
      null,
      {},
      { ...state, rooms: [null] },
      { ...state, models: [3] },
    ]) {
      expect(() => parseRoomState(value)).toThrow('room list');
    }
    const room = {
      id: 'abc',
      title: 'test',
      updatedAt: 'now',
      context: '',
      turns: [],
    };
    expect(parseRoom(room)).toEqual(room);
    for (const bad of [null, {}, { message: 'test' }, { answer: 0 }]) {
      expect(() => parseRoom({ ...room, turns: [bad] })).toThrow('saved chat');
    }
    for (const line of ['null', '{}', 'bad', '{"type":"done","room":{}}']) {
      expect(() => parseRoomEvent(line)).toThrow('event');
    }
    expect(parseRoomEvent('{"type":"error","message":"busy"}')).toEqual({
      type: 'error',
      message: 'busy',
    });
    expect(readApiError({ error: 'x'.repeat(1000) })).toHaveLength(300);
    expect(readApiError({ error: ' ' })).toBeNull();
    expect(publicErrorMessage(null, 'unknown')).toBe('unknown');
  });

  it('requires a valid input before contacting inference', () => {
    const good = {
      model: 'm',
      digest: 'abc',
      thinking: 'low',
      messages: [{ role: 'user', content: 'test' }],
    };
    for (const bad of [
      null,
      { model: '' },
      { digest: '' },
      { thinking: 'bad' },
      { messages: [] },
      { messages: [null] },
      { messages: [{ role: 'tool' }] },
      { messages: [{ role: 'user' }] },
    ]) {
      const value = bad === null ? null : { ...good, ...bad };
      expect(() =>
        assertInferenceInput(value as unknown as InferenceInput),
      ).toThrow();
    }
    const page = {
      url: 'https://example.com/a.pdf',
      text: 'body',
      truncated: false,
      fetchedAt: '2026-12-13T00:00:00.000Z',
    };
    expect(() =>
      assertInferenceInput({
        ...good,
        toolPages: [page],
      } as unknown as InferenceInput),
    ).not.toThrow();
    expect(() =>
      assertInferenceInput({
        ...good,
        toolPages: [
          Object.assign({}, page, {
            format: 'pdf',
            pageCount: 11,
            ocrPages: [2, 11],
          }),
        ],
      } as unknown as InferenceInput),
    ).not.toThrow();
    for (const extra of [
      { format: 'docx' },
      { pageCount: 1.5 },
      { pageCount: 0 },
      { ocrPages: ['2'] },
      { ocrPages: Array.from({ length: 513 }, () => 1) },
    ]) {
      expect(() =>
        assertInferenceInput({
          ...good,
          toolPages: [Object.assign({}, page, extra)],
        } as unknown as InferenceInput),
      ).toThrow();
    }
  });

  it('separates context errors from network and protocol failures without copying prompts', async () => {
    for (const text of [
      'context_length_exceeded',
      'exceeds the available context',
      'input length exceeds',
      'truncated context',
      'exceed_context_size_error',
      'longer than the context length',
      'exceeds the context length',
    ]) {
      expect(
        isExplicitContextOverflow({
          error: [null, { message: 'private', code: text }],
        }),
      ).toBe(true);
    }
    expect(
      isExplicitContextOverflow({
        error: { error: { error: { error: { error: 'truncated context' } } } },
      }),
    ).toBe(false);
    await expect(
      rejectIfNotOk(new Response('private'.repeat(5000), { status: 500 })),
    ).rejects.not.toThrow('private');
    const consumed = new Response('private', { status: 500 });
    await consumed.text();
    await expect(rejectIfNotOk(consumed)).rejects.toThrow();
  });

  it('rejects missing, truncated and nonterminal data even after some output', async () => {
    const signal = new AbortController().signal;
    const emit = jest.fn();
    await expect(readChatStream(null, emit, signal)).rejects.toThrow();
    for (const frame of [
      'null\n',
      '\r\n{"done":false,"error":null}',
      '{"error":{"code":"context_length_exceeded"}}',
      '{"done":true,"done_reason":"truncated"}',
      '{"done":true,"done_reason":"other"}',
    ]) {
      await expect(
        readChatStream(new Response(frame).body, emit, signal),
      ).rejects.toThrow();
    }
    const body = new Response('{"done":true,"error":false}\n').body;
    await expect(readChatStream(body, emit, signal)).resolves.toMatchObject({
      output: 0,
    });
    await expect(
      readChatStream(new Response('data').body, emit, AbortSignal.abort()),
    ).rejects.toThrow();
    for (const error of [new TypeError('disconnect'), Error('broken stream')]) {
      const broken = new ReadableStream<Uint8Array>({
        start(c) {
          c.error(error);
        },
      });
      await expect(readChatStream(broken, emit, signal)).rejects.toThrow();
    }
    expect(emit).not.toHaveBeenCalled();
  });

  it('filters incomplete and remote manifests, and accepts only matching allocation records', () => {
    expect(() => selectLocalModels(null)).toThrow();
    const row = { model: 'small', digest: 'abc', size: 1 };
    expect(
      selectLocalModels({
        models: [
          row,
          { ...row, name: 'local', model: 'x:cloud' },
          { ...row, model: '  ' },
          { ...row, digest: null },
          { ...row, remote_host: true },
        ],
      }),
    ).toEqual([{ name: 'small', digest: 'abc' }]);
    for (const payload of [
      null,
      {},
      { models: [null, { size: -1 }, { size: 2 }] },
    ]) {
      expect(memoryBytesFromPs(payload, 'small', 'abc')).toBeUndefined();
    }
    expect(
      memoryBytesFromPs(
        {
          models: [
            { model: 'small', size_vram: 2 },
            { size: 3 },
            { digest: 'abc', size: 4 },
          ],
        },
        'small',
        'abc',
      ),
    ).toBe(4);
    const origin = 'http://127.0.0.1:11439';
    for (const url of [
      'bad',
      'https://127.0.0.1:11439',
      'http://127.0.0.1:11434',
    ]) {
      expect(() =>
        assertResponseOrigin({ url, redirected: false } as Response, origin),
      ).toThrow();
    }
  });
});
