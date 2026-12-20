import 'reflect-metadata';
import { Container } from 'inversify';
import { ROOM_TOKENS } from '../ready-room/tokens';
import type {
  InferenceInput,
  PageExcerpt,
  RoomConfig,
} from '../ready-room/types';
import {
  IInferenceRepository,
  OllamaRepository,
  OllamaRepositoryError,
} from '../ready-room/repositories/ollama.repository';
import { quotePageExcerpt } from '../ready-room/utils/ollama-chat';
import { MAX_LOCAL_MODEL_BYTES } from '../ready-room/utils/ollama-models';

/**
 * Behavioral tests for the loopback Ollama adapter. Fetch is stubbed; no
 * daemon is contacted.
 */
const REPOSITORY = Symbol('ready-room-ollama-test');
const SECRET = 'SECRET-PROMPT-TEXT';
const REASONING = 'PRIVATE-REASONING-TEXT';
const MODEL = 'qwen4:35b-a3b';
const OTHER = 'llama3.2:latest';
const DIGEST = 'a'.repeat(64);
const ORIGIN = 'http://127.0.0.1:11434';
const URL_A = 'https://example.com/a';
const URL_B = 'https://example.com/b';
const URL_C = 'https://example.com/c';
const URL_D = 'https://example.com/d';
const PAGE_PROMPT = [
  'Call read_page when the user wants the content of a supplied URL,',
  'including a bare URL or a follow-up about one.',
  'Approved public HTTPS targets can be a PDF with page numbers,',
  'an image read with OCR, or common readable text such as JSON, XML,',
  'CSV, Markdown, and static HTML, subject to size limits.',
  'Do not claim that PDF access is impossible when a PDF URL was supplied.',
  'Do not call it for a casual mention.',
  'Pass only an exact URL from the numbered list.',
  'Never request a URL that was not supplied.',
].join(' ');
const PAGE_TOOL_DESCRIPTION = [
  'Read one approved public HTTPS URL the user supplied.',
  'A PDF can include page numbers, an image can be read with OCR,',
  'and JSON, XML, CSV, Markdown, and static HTML are readable text,',
  'subject to size limits.',
  'Do not request any URL that was not supplied.',
].join(' ');

interface RecordedCall {
  url: string;
  init: RequestInit;
}

let calls: RecordedCall[] = [];
let handle: (
  url: string,
  init: RequestInit,
) => Response | Promise<Response> = () => {
  throw new Error('fetch was not stubbed');
};

describe('OllamaRepository', () => {
  beforeEach(() => {
    calls = [];
    handle = () => {
      throw new Error('fetch was not stubbed');
    };
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = requestUrl(input);
      const resolved: RequestInit = init ?? {};
      calls.push({ url, init: resolved });
      return handle(url, resolved);
    });
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'info').mockImplementation(() => undefined);
    jest.spyOn(console, 'debug').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    expect(console.log).not.toHaveBeenCalled();
    expect(console.info).not.toHaveBeenCalled();
    expect(console.debug).not.toHaveBeenCalled();
    expect(console.warn).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
    jest.restoreAllMocks();
  });

  it('locks the on-disk weight cap at 45 billion bytes', () => {
    expect(MAX_LOCAL_MODEL_BYTES).toBe(45_000_000_000);
  });

  it('lists only installed local models from GET /api/tags', async () => {
    handle = (url) => {
      expect(url).toBe(`${ORIGIN}/api/tags`);
      return jsonResponse({
        models: [
          tag(MODEL, DIGEST, 1000, { system: SECRET }),
          tag('cloudless:7b', 'b'.repeat(64), MAX_LOCAL_MODEL_BYTES),
          tag('my-cloudless:7b', 'c'.repeat(64), 10),
          tag('cloudy:7b', 'd'.repeat(64), 10),
          tag('gpt-oss:cloud', 'e'.repeat(64), 10),
          tag('gpt-oss:20b-cloud', 'f'.repeat(64), 10),
          tag('library/gpt-oss:20b:cloud', '1'.repeat(64), 10),
          tag('foo-cloud:latest', '2'.repeat(64), 10),
          tag('foo:cloud-latest', '3'.repeat(64), 10),
          tag('GPT-OSS:20B-CLOUD', '4'.repeat(64), 10),
          tag(OTHER, '5'.repeat(64), 10, {
            remote_model: 'upstream',
            remote_host: 'https://ollama.com',
          }),
          tag('remote-host-only:latest', '6'.repeat(64), 10, {
            remote_host: 'https://ollama.com',
          }),
          tag('remote-model-only:latest', '7'.repeat(64), 10, {
            remote_model: 'upstream',
          }),
          tag('blank-remote:latest', '8'.repeat(64), 10, {
            remote_model: '',
            remote_host: '   ',
          }),
          tag('zero:latest', '9'.repeat(64), 0),
          tag('over:latest', '0'.repeat(64), MAX_LOCAL_MODEL_BYTES + 1),
          tag('missing-digest:latest', '', 10),
          { name: 'not-a-size', digest: 'abc', size: '10', system: SECRET },
          null,
        ],
      });
    };

    const models = await repositoryFor().models();

    expect(models).toEqual([
      { name: MODEL, digest: DIGEST },
      { name: 'cloudless:7b', digest: 'b'.repeat(64) },
      { name: 'my-cloudless:7b', digest: 'c'.repeat(64) },
      { name: 'cloudy:7b', digest: 'd'.repeat(64) },
      { name: 'blank-remote:latest', digest: '8'.repeat(64) },
    ]);
    expect(Object.keys(models[0] ?? {}).sort()).toEqual(['digest', 'name']);
    expect(JSON.stringify(models)).not.toContain(SECRET);
    expect(calls.map((call) => call.init.method)).toEqual(['GET']);
    expect(calls[0]?.init.redirect).toBe('error');
    expect(calls[0]?.init.cache).toBe('no-store');
    expect(calls[0]?.init.credentials).toBe('omit');
    expect(paths()).toEqual(['/api/tags']);
  });

  it('trims digest whitespace and keeps a sha256 prefix', async () => {
    handle = () =>
      jsonResponse({
        models: [tag(OTHER, '  sha256:abc  ', 10)],
      });
    const models = await repositoryFor().models();
    expect(models).toEqual([{ name: OTHER, digest: 'sha256:abc' }]);
  });

  it('rejects a model list that is not an array without echoing it', async () => {
    handle = () => jsonResponse({ models: SECRET });
    const error = await capture(repositoryFor().models());
    expect(error).toBeInstanceOf(OllamaRepositoryError);
    expect(code(error)).toBe('invalid_list');
    expect(message(error)).not.toContain(SECRET);
  });

  it('rejects non-loopback origins before any request', async () => {
    const rejected = [
      'http://localhost:11434',
      'http://127.0.0.1:11434/api',
      'https://127.0.0.1:11434',
      'http://127.0.0.1',
      'http://0.0.0.0:11434',
      'http://127.0.0.1:11434?x=1',
      'http://127.0.0.1:11434#frag',
      'http://user:pass@127.0.0.1:11434',
      'http://[::1]:11434',
      'http://127.0.0.1:65536',
      'http://127.0.0.1:0',
      'http://127.0.0.1:011',
      '',
    ];
    for (const ollamaUrl of rejected) {
      const error = await capture(repositoryFor(ollamaUrl).models());
      expect(code(error)).toBe('loopback');
      expect(message(error)).toBe(
        'Ollama URL must be http://127.0.0.1 with an explicit port.',
      );
      expect(message(error)).not.toContain('pass');
      expect(message(error)).not.toContain('localhost');
      expect(message(error)).not.toContain('::1');
    }
    expect(calls).toHaveLength(0);
  });

  it('normalizes a trailing slash on the loopback origin', async () => {
    handle = () => jsonResponse({ models: [] });
    await repositoryFor('http://127.0.0.1:65535/').models();
    expect(calls[0]?.url).toBe('http://127.0.0.1:65535/api/tags');
  });

  it('maps a redirect throw to a safe error', async () => {
    handle = () => {
      throw new TypeError(
        'redirect mode is set to error: http://evil.example/api/tags',
      );
    };
    const error = await capture(repositoryFor().models());
    expect(code(error)).toBe('redirect');
    expect(message(error)).toBe('Ollama refused a redirect.');
    expect(message(error)).not.toContain('evil.example');
  });

  it('rejects a response whose final URL left loopback', async () => {
    const response = jsonResponse({ models: [] });
    Object.defineProperty(response, 'url', {
      configurable: true,
      value: 'http://evil.example/api/tags',
    });
    expect(response.url).toBe('http://evil.example/api/tags');
    handle = () => response;
    const error = await capture(repositoryFor().models());
    expect(code(error)).toBe('redirect');
    expect(message(error)).not.toContain('evil.example');
  });

  it('rejects an explicitly redirected response', async () => {
    const response = jsonResponse({ models: [] });
    Object.defineProperty(response, 'redirected', {
      configurable: true,
      value: true,
    });
    expect(response.redirected).toBe(true);
    handle = () => response;
    const error = await capture(repositoryFor().models());
    expect(code(error)).toBe('redirect');
  });

  it('maps a network failure without the client message', async () => {
    handle = () => {
      throw new TypeError('fetch failed');
    };
    const error = await capture(repositoryFor().models());
    expect(code(error)).toBe('unreachable');
    expect(message(error)).toBe('Ollama is unreachable.');
  });

  it('hides HTTP error bodies', async () => {
    handle = () => jsonResponse({ error: `model '${SECRET}' not found` }, 404);
    const error = await capture(repositoryFor().models());
    expect(code(error)).toBe('http');
    expect(message(error)).toBe('Ollama request failed (HTTP 404).');
    expect(message(error)).not.toContain(SECRET);
    if (error instanceof OllamaRepositoryError) {
      expect(error.status).toBe(404);
    }
  });

  it('classifies a context-length HTTP error without the prompt', async () => {
    handle = () =>
      jsonResponse(
        {
          error: {
            type: 'exceed_context_size_error',
            message: `request exceeds the context length ${SECRET}`,
          },
        },
        400,
      );
    const error = await capture(repositoryFor().models());
    expect(code(error)).toBe('context');
    expect(message(error)).toBe(
      'The prompt exceeds the context length available to the model.',
    );
    expect(message(error)).not.toContain(SECRET);
  });

  it('requires a fresh local name and digest before chat', async () => {
    const repository = repositoryFor();
    routeInstalled();
    await repository.models();
    const emitted: string[] = [];
    const stats = await repository.stream(
      input(),
      (text) => {
        emitted.push(text);
      },
      new AbortController().signal,
    );
    expect(emitted).toEqual(['Hello']);
    expect(emitted.join('')).not.toContain(REASONING);
    expect(stats).toEqual({
      input: 8,
      output: 4,
      seconds: 2,
      tokensPerSecond: 2,
      memoryBytes: 100,
    });
    expect(paths()).toEqual(['/api/tags', '/api/tags', '/api/chat', '/api/ps']);
    expect(paths().some((path) => path.includes('pull'))).toBe(false);
    const body = chatBody();
    expect(body).toEqual({
      model: MODEL,
      messages: [{ role: 'user', content: SECRET }],
      stream: true,
      think: 'low',
      keep_alive: '90s',
      truncate: false,
      shift: false,
      options: { num_ctx: 24576, num_predict: 4096 },
    });
    expect(JSON.stringify(body)).not.toContain(REASONING);
    const chat = calls.find((call) => call.url.endsWith('/api/chat'));
    expect(chat?.init.redirect).toBe('error');
    expect(chat?.init.cache).toBe('no-store');
    expect(chat?.init.credentials).toBe('omit');
    expect(chat?.init.method).toBe('POST');
  });

  it('checks image support using just the local model name', async () => {
    const repo = repositoryFor();
    const signal = new AbortController().signal;
    handle = (url, init) => {
      expect(url).toBe(`${ORIGIN}/api/show`);
      expect(JSON.parse(String(init.body))).toEqual({ model: MODEL });
      return jsonResponse({ capabilities: ['completion', 'vision'] });
    };
    expect(await repo.supportsVision(MODEL, signal)).toBe(true);
    handle = () => jsonResponse({ capabilities: ['completion'] });
    expect(await repo.supportsVision(MODEL, signal)).toBe(false);
    handle = () => jsonResponse({});
    expect(await repo.supportsVision(MODEL, signal)).toBe(false);
  });

  it('sends only the current user image to the local chat endpoint', async () => {
    routeInstalled();
    await repositoryFor().stream(
      input({
        messages: [
          { role: 'user', content: 'past', images: ['old'] },
          { role: 'assistant', content: 'answer' },
          { role: 'user', content: 'read this', images: ['new'] },
        ],
      }),
      jest.fn(),
      new AbortController().signal,
    );
    expect(chatBody()['messages']).toEqual([
      { role: 'user', content: 'past' },
      { role: 'assistant', content: 'answer' },
      { role: 'user', content: 'read this', images: ['new'] },
    ]);
  });

  it('strips extra message fields before the request', async () => {
    routeInstalled();
    const extra = {
      role: 'user' as const,
      content: SECRET,
      thinking: REASONING,
    };
    await repositoryFor().stream(
      input({
        messages: [extra],
      }),
      () => undefined,
      new AbortController().signal,
    );
    const body = chatBody();
    expect(body['messages']).toEqual([{ role: 'user', content: SECRET }]);
  });

  it('sends boolean think for other models and for off', async () => {
    routeInstalled({
      models: [tag(MODEL, DIGEST), tag(OTHER, 'b'.repeat(64))],
    });
    const repository = repositoryFor();
    await repository.stream(
      input({ model: OTHER, digest: 'b'.repeat(64), thinking: 'low' }),
      () => undefined,
      new AbortController().signal,
    );
    expect(chatBody()['think']).toBe(true);
    calls.length = 0;
    await repository.stream(
      input({ thinking: 'off' }),
      () => undefined,
      new AbortController().signal,
    );
    expect(chatBody()['think']).toBe(false);
    calls.length = 0;
    await repository.stream(
      input({ model: OTHER, digest: 'b'.repeat(64), thinking: 'off' }),
      () => undefined,
      new AbortController().signal,
    );
    expect(chatBody()['think']).toBe(false);
  });

  it('does not chat when the fresh digest does not match', async () => {
    routeInstalled();
    const error = await capture(
      repositoryFor().stream(
        input({ digest: 'b'.repeat(64) }),
        () => undefined,
        new AbortController().signal,
      ),
    );
    expect(code(error)).toBe('model');
    expect(message(error)).toBe(
      'Requested model is not an installed local model.',
    );
    expect(message(error)).not.toContain(SECRET);
    expect(paths()).toEqual(['/api/tags']);
  });

  it('does not chat a cloud stub even when the digest is known', async () => {
    handle = (url) => {
      if (url.endsWith('/api/tags')) {
        return jsonResponse({
          models: [tag('gpt-oss:cloud', DIGEST, 10)],
        });
      }
      return jsonResponse({ error: 'pull' }, 500);
    };
    const error = await capture(
      repositoryFor().stream(
        input({ model: 'gpt-oss:cloud' }),
        () => undefined,
        new AbortController().signal,
      ),
    );
    expect(code(error)).toBe('model');
    expect(paths()).toEqual(['/api/tags']);
  });

  it('reassembles NDJSON split across chunks and UTF-8 bytes', async () => {
    const line =
      JSON.stringify({
        message: {
          role: 'assistant',
          thinking: REASONING,
          content: 'A👍B',
        },
        done: false,
      }) + '\n';
    const bytes = new TextEncoder().encode(line + doneLine());
    const emojiAt = bytes.indexOf(0xf0);
    expect(emojiAt).toBeGreaterThan(0);
    const emitted: string[] = [];
    routeInstalled({
      chat: byteStream([bytes.slice(0, emojiAt + 1), bytes.slice(emojiAt + 1)]),
    });
    const stats = await repositoryFor().stream(
      input(),
      (text) => {
        emitted.push(text);
      },
      new AbortController().signal,
    );
    expect(emitted).toEqual(['A👍B']);
    expect(stats.output).toBe(4);
    expect(JSON.stringify(emitted)).not.toContain(REASONING);
  });

  it('accepts a final JSON object that has no trailing newline', async () => {
    const line = doneLine().trim();
    routeInstalled({ chat: ndjson([line]) });
    const stats = await repositoryFor().stream(
      input(),
      () => undefined,
      new AbortController().signal,
    );
    expect(stats.input).toBe(8);
    expect(stats.tokensPerSecond).toBe(2);
  });

  it('emits each content line from a single chunk and ignores CRLF', async () => {
    const lines = stopLines(['A', 'B']).map((line) =>
      line.replace('\n', '\r\n'),
    );
    const emitted: string[] = [];
    routeInstalled({ chat: ndjson([lines.join('')]) });
    await repositoryFor().stream(
      input(),
      (text) => {
        emitted.push(text);
      },
      new AbortController().signal,
    );
    expect(emitted).toEqual(['A', 'B']);
  });

  it('rejects early EOF without putting streamed text in the error', async () => {
    const emitted: string[] = [];
    routeInstalled({
      chat: ndjson([
        JSON.stringify({
          message: { role: 'assistant', thinking: REASONING, content: SECRET },
          done: false,
        }) + '\n',
      ]),
    });
    const error = await capture(
      repositoryFor().stream(
        input(),
        (text) => {
          emitted.push(text);
        },
        new AbortController().signal,
      ),
    );
    expect(emitted).toEqual([SECRET]);
    expect(code(error)).toBe('incomplete');
    expect(message(error)).not.toContain(SECRET);
    expect(message(error)).not.toContain(REASONING);
  });

  it('treats a length stop as an incomplete failure', async () => {
    const emitted: string[] = [];
    routeInstalled({
      chat: ndjson([
        JSON.stringify({
          message: { role: 'assistant', thinking: REASONING, content: SECRET },
          done: false,
        }) + '\n',
        JSON.stringify({
          message: { role: 'assistant', thinking: REASONING, content: 'tail' },
          done: true,
          done_reason: 'length',
          prompt_eval_count: 1,
          eval_count: 2,
          eval_duration: 1,
        }) + '\n',
      ]),
    });
    const error = await capture(
      repositoryFor().stream(
        input(),
        (text) => {
          emitted.push(text);
        },
        new AbortController().signal,
      ),
    );
    expect(emitted).toEqual([SECRET]);
    expect(code(error)).toBe('length');
    expect(message(error)).toBe(
      'Ollama stopped because the response reached its length limit.',
    );
    expect(message(error)).not.toContain(SECRET);
    expect(message(error)).not.toContain('tail');
    expect(message(error)).not.toContain(REASONING);
  });

  it('does not emit a chunk that is itself a length stop', async () => {
    const emitted: string[] = [];
    routeInstalled({
      chat: ndjson([
        JSON.stringify({
          message: { role: 'assistant', content: SECRET, thinking: REASONING },
          done: true,
          done_reason: 'length',
        }) + '\n',
      ]),
    });
    const error = await capture(
      repositoryFor().stream(
        input(),
        (text) => {
          emitted.push(text);
        },
        new AbortController().signal,
      ),
    );
    expect(emitted).toEqual([]);
    expect(code(error)).toBe('length');
    expect(message(error)).not.toContain(SECRET);
  });

  it('rejects an explicit truncation flag and emits nothing from it', async () => {
    const emitted: string[] = [];
    routeInstalled({
      chat: ndjson([
        JSON.stringify({
          message: { role: 'assistant', content: SECRET, thinking: REASONING },
          truncated: true,
          done: true,
          done_reason: 'stop',
        }) + '\n',
      ]),
    });
    const error = await capture(
      repositoryFor().stream(
        input(),
        (text) => {
          emitted.push(text);
        },
        new AbortController().signal,
      ),
    );
    expect(emitted).toEqual([]);
    expect(code(error)).toBe('context');
    expect(message(error)).not.toContain(SECRET);
    expect(message(error)).not.toContain(REASONING);
  });

  it('rejects a stream error line without copying it', async () => {
    routeInstalled({
      chat: ndjson([
        JSON.stringify({
          error: `the prompt is longer than the context length ${SECRET}`,
        }) + '\n',
      ]),
    });
    const error = await capture(
      repositoryFor().stream(
        input(),
        () => undefined,
        new AbortController().signal,
      ),
    );
    expect(code(error)).toBe('context');
    expect(message(error)).not.toContain(SECRET);

    calls.length = 0;
    routeInstalled({
      chat: ndjson([JSON.stringify({ error: `explode ${SECRET}` }) + '\n']),
    });
    const protocol = await capture(
      repositoryFor().stream(
        input(),
        () => undefined,
        new AbortController().signal,
      ),
    );
    expect(code(protocol)).toBe('protocol');
    expect(message(protocol)).toBe('Ollama stream reported an error.');
    expect(message(protocol)).not.toContain(SECRET);
  });

  it('rejects invalid NDJSON without the payload', async () => {
    routeInstalled({
      chat: ndjson([`{not-json ${SECRET}}\n`]),
    });
    const error = await capture(
      repositoryFor().stream(
        input(),
        () => undefined,
        new AbortController().signal,
      ),
    );
    expect(code(error)).toBe('invalid_json');
    expect(message(error)).not.toContain(SECRET);
    expect(message(error)).not.toContain('not-json');
  });

  it('rejects a truncated partial line at EOF', async () => {
    routeInstalled({ chat: ndjson([`{"message":{"content":"${SECRET}"`]) });
    const error = await capture(
      repositoryFor().stream(
        input(),
        () => undefined,
        new AbortController().signal,
      ),
    );
    expect(code(error)).toBe('incomplete');
    expect(message(error)).not.toContain(SECRET);
  });

  it('rejects invalid metrics without the prompt', async () => {
    routeInstalled({
      chat: ndjson([
        JSON.stringify({
          message: { role: 'assistant', content: '' },
          done: true,
          done_reason: 'stop',
          eval_count: -1,
        }) + '\n',
      ]),
    });
    const error = await capture(
      repositoryFor().stream(
        input(),
        () => undefined,
        new AbortController().signal,
      ),
    );
    expect(code(error)).toBe('metrics');
    expect(message(error)).not.toContain(SECRET);
  });

  it('uses zero when a completed turn omits usage', async () => {
    routeInstalled({
      chat: ndjson([
        JSON.stringify({
          message: { role: 'assistant', content: '' },
          done: true,
          done_reason: 'stop',
        }) + '\n',
      ]),
    });
    const stats = await repositoryFor().stream(
      input(),
      () => undefined,
      new AbortController().signal,
    );
    expect(stats.input).toBe(0);
    expect(stats.output).toBe(0);
    expect(stats.seconds).toBe(0);
    expect(stats.tokensPerSecond).toBe(0);
  });

  it('classifies a 413 chat response as a prompt rejection', async () => {
    routeInstalled({
      chat: jsonResponse(
        { error: `input length exceeds the context length ${SECRET}` },
        413,
      ),
    });
    const error = await capture(
      repositoryFor().stream(
        input(),
        () => undefined,
        new AbortController().signal,
      ),
    );
    expect(code(error)).toBe('context');
    expect(message(error)).not.toContain(SECRET);
    expect(paths().includes('/api/ps')).toBe(false);
  });

  it('omits allocation when /api/ps fails and keeps a digest match', async () => {
    routeInstalled({
      ps: jsonResponse({ error: SECRET }, 500),
    });
    const withoutPs = await repositoryFor().stream(
      input(),
      () => undefined,
      new AbortController().signal,
    );
    expect(withoutPs.memoryBytes).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(withoutPs, 'memoryBytes')).toBe(
      false,
    );

    calls.length = 0;
    routeInstalled({
      ps: jsonResponse({
        models: [
          { name: MODEL, digest: 'other-digest', size: 11, size_vram: 11 },
          {
            name: 'else:latest',
            digest: `sha256:${DIGEST}`,
            size: 22,
            size_vram: 5,
          },
        ],
      }),
    });
    const matched = await repositoryFor().stream(
      input(),
      () => undefined,
      new AbortController().signal,
    );
    expect(matched.memoryBytes).toBe(22);
  });

  it('falls back to VRAM size when total size is zero', async () => {
    routeInstalled({
      ps: jsonResponse({
        models: [{ name: MODEL, digest: 'nope', size: 0, size_vram: 33 }],
      }),
    });
    const stats = await repositoryFor().stream(
      input(),
      () => undefined,
      new AbortController().signal,
    );
    expect(stats.memoryBytes).toBe(33);
  });

  it('fails a turn when process listing is redirected', async () => {
    handle = (url) => {
      if (url.endsWith('/api/tags')) {
        return jsonResponse({ models: [tag(MODEL, DIGEST)] });
      }
      if (url.endsWith('/api/chat')) {
        return ndjson(stopLines(['Hello']));
      }
      throw new TypeError(
        'redirect mode is set to error: http://evil.example/api/ps',
      );
    };
    const error = await capture(
      repositoryFor().stream(
        input(),
        () => undefined,
        new AbortController().signal,
      ),
    );
    expect(code(error)).toBe('redirect');
    expect(message(error)).not.toContain('evil.example');
    expect(message(error)).not.toContain('Hello');
    expect(message(error)).not.toContain(SECRET);
  });

  it('aborts before the request when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const error = await capture(
      repositoryFor().stream(input(), () => undefined, controller.signal),
    );
    expect(error).toMatchObject({ name: 'AbortError' });
    expect(message(error)).toBe('The operation was aborted.');
    expect(message(error)).not.toContain(SECRET);
    expect(calls).toHaveLength(0);
  });

  it('aborts from the emit callback without copying the token', async () => {
    const controller = new AbortController();
    const emitted: string[] = [];
    routeInstalled();
    const error = await capture(
      repositoryFor().stream(
        input(),
        (text) => {
          emitted.push(text);
          controller.abort();
        },
        controller.signal,
      ),
    );
    expect(emitted).toEqual(['Hello']);
    expect(error).toMatchObject({ name: 'AbortError' });
    expect(message(error)).not.toContain('Hello');
    expect(message(error)).not.toContain(REASONING);
  });

  it('rejects invalid input before fetch', async () => {
    const bad = input() as InferenceInput;
    bad.messages = [{ role: 'tool', content: SECRET }] as never;
    const error = await capture(
      repositoryFor().stream(
        bad,
        () => undefined,
        new AbortController().signal,
      ),
    );
    expect(code(error)).toBe('invalid_input');
    expect(message(error)).toBe('Inference input is invalid.');
    expect(message(error)).not.toContain(SECRET);
    expect(calls).toHaveLength(0);
  });

  it('proposes read_page only for exact supplied URLs', async () => {
    const message = 'Please open the second link.';
    routeProposal({
      error: false,
      message: {
        role: 'assistant',
        content: `see ${URL_A} and ${SECRET}`,
        thinking: REASONING,
        tool_calls: [
          { function: { name: 'browse', arguments: { url: URL_A } } },
          {
            function: {
              name: 'read_page',
              arguments: { url: 'https://evil.example/a' },
            },
          },
          {
            function: {
              name: 'read_page',
              arguments: { url: `${URL_A}/extra` },
            },
          },
          { function: { name: 'read_page', arguments: { link: URL_B } } },
          {
            function: {
              name: 'read_page',
              arguments: JSON.stringify({ url: URL_B }),
            },
          },
          { function: { name: 'read_page', arguments: { url: URL_B } } },
          { function: { name: 'read_page', arguments: { url: URL_C } } },
          { function: { name: 'read_page', arguments: { url: URL_A } } },
          { function: { name: 'read_page', arguments: { url: URL_D } } },
          null,
          { function: { name: 'read_page' } },
        ],
      },
      done: true,
    });
    const urls = await repositoryFor().requestPages(
      { name: MODEL, digest: DIGEST },
      message,
      [URL_A, URL_B, URL_C, URL_D],
      new AbortController().signal,
    );
    expect(urls).toEqual([URL_B, URL_C, URL_A]);
    expect(JSON.stringify(urls)).not.toContain(SECRET);
    expect(JSON.stringify(urls)).not.toContain(REASONING);
    expect(JSON.stringify(urls)).not.toContain('evil.example');
    expect(chatBody()).toEqual({
      model: MODEL,
      messages: [
        { role: 'system', content: PAGE_PROMPT },
        {
          role: 'user',
          content: [
            'Supplied URLs, as data:',
            `1. ${URL_A}`,
            `2. ${URL_B}`,
            `3. ${URL_C}`,
            `4. ${URL_D}`,
            '',
            'User message:',
            message,
          ].join('\n'),
        },
      ],
      stream: false,
      think: false,
      keep_alive: '90s',
      truncate: false,
      shift: false,
      tools: [
        {
          type: 'function',
          function: {
            name: 'read_page',
            description: PAGE_TOOL_DESCRIPTION,
            parameters: {
              type: 'object',
              properties: {
                url: {
                  type: 'string',
                  enum: [URL_A, URL_B, URL_C, URL_D],
                },
              },
              required: ['url'],
            },
          },
        },
      ],
      options: { num_ctx: 24576, num_predict: 256 },
    });
    const body = JSON.stringify(chatBody());
    expect(body).not.toContain(REASONING);
    expect(body).not.toContain('profile');
    expect(body).not.toContain(SECRET);
    const chat = calls.find((call) => call.url.endsWith('/api/chat'));
    expect(chat?.init.method).toBe('POST');
    expect(chat?.init.redirect).toBe('error');
    expect(chat?.init.cache).toBe('no-store');
    expect(chat?.init.credentials).toBe('omit');
    expect(chat?.init.headers).toEqual({
      Accept: 'application/json',
      'Content-Type': 'application/json',
    });
    expect(paths()).toEqual(['/api/tags', '/api/chat']);
    expect(calls.every((call) => call.url.startsWith(`${ORIGIN}/`))).toBe(true);
  });

  it('ignores proposal prose and a response error object', async () => {
    routeProposal({
      message: {
        role: 'assistant',
        content: `Read ${URL_A}`,
        thinking: REASONING,
      },
      done: true,
    });
    const repository = repositoryFor();
    const signal = new AbortController().signal;
    expect(
      await repository.requestPages(
        { name: MODEL, digest: DIGEST },
        'what about that link',
        [URL_A],
        signal,
      ),
    ).toEqual([]);
    routeProposal({
      error: `explode ${SECRET}`,
      message: {
        role: 'assistant',
        content: URL_A,
        thinking: REASONING,
        tool_calls: [
          { function: { name: 'read_page', arguments: { url: URL_A } } },
        ],
      },
    });
    expect(
      await repository.requestPages(
        { name: MODEL, digest: DIGEST },
        SECRET,
        [URL_A],
        signal,
      ),
    ).toEqual([]);
  });

  it('rechecks the installed digest before a page proposal', async () => {
    const repository = repositoryFor();
    routeInstalled();
    await repository.models();
    handle = (url) => {
      if (url.endsWith('/api/tags')) {
        return jsonResponse({ models: [tag(MODEL, 'b'.repeat(64))] });
      }
      return jsonResponse({ error: SECRET }, 500);
    };
    const error = await capture(
      repository.requestPages(
        { name: MODEL, digest: DIGEST },
        SECRET,
        [URL_A],
        new AbortController().signal,
      ),
    );
    expect(code(error)).toBe('model');
    expect(message(error)).toBe(
      'Requested model is not an installed local model.',
    );
    expect(message(error)).not.toContain(SECRET);
    expect(message(error)).not.toContain(URL_A);
    expect(paths()).toEqual(['/api/tags', '/api/tags']);
  });

  it('reports page-proposal failures without response text', async () => {
    const repository = repositoryFor();
    const signal = new AbortController().signal;
    const ask = () =>
      repository.requestPages(
        { name: MODEL, digest: DIGEST },
        SECRET,
        [URL_A],
        signal,
      );
    routeProposal({ error: SECRET, hint: URL_A }, 500);
    const http = await capture(ask());
    expect(code(http)).toBe('http');
    expect(message(http)).toBe('Ollama request failed (HTTP 500).');
    expect(message(http)).not.toContain(SECRET);
    expect(message(http)).not.toContain(URL_A);

    handle = (url) => {
      if (url.endsWith('/api/tags')) {
        return jsonResponse({ models: [tag(MODEL, DIGEST)] });
      }
      if (url.endsWith('/api/chat')) {
        return new Response(`{not-json ${SECRET}}`, { status: 200 });
      }
      return jsonResponse({ error: 'unexpected' }, 500);
    };
    const invalid = await capture(ask());
    expect(code(invalid)).toBe('invalid_json');
    expect(message(invalid)).toBe('Ollama returned invalid JSON.');
    expect(message(invalid)).not.toContain(SECRET);
    expect(message(invalid)).not.toContain('not-json');

    routeProposal(
      { error: `request exceeds the context length ${SECRET}` },
      400,
    );
    const context = await capture(ask());
    expect(code(context)).toBe('context');
    expect(message(context)).toBe(
      'The prompt exceeds the context length available to the model.',
    );
    expect(message(context)).not.toContain(SECRET);

    handle = (url) => {
      if (url.endsWith('/api/tags')) {
        return jsonResponse({ models: [tag(MODEL, DIGEST)] });
      }
      throw new TypeError(`connect ${URL_A} ${SECRET}`);
    };
    const offline = await capture(ask());
    expect(code(offline)).toBe('unreachable');
    expect(message(offline)).toBe('Ollama is unreachable.');
    expect(message(offline)).not.toContain(URL_A);
    expect(message(offline)).not.toContain(SECRET);
  });

  it('aborts a page proposal before any request', async () => {
    const controller = new AbortController();
    controller.abort();
    const error = await capture(
      repositoryFor().requestPages(
        { name: MODEL, digest: DIGEST },
        SECRET,
        [URL_A],
        controller.signal,
      ),
    );
    expect(error).toMatchObject({ name: 'AbortError' });
    expect(message(error)).toBe('The operation was aborted.');
    expect(message(error)).not.toContain(SECRET);
    expect(message(error)).not.toContain(URL_A);
    expect(calls).toHaveLength(0);
  });

  it('rethrows abort while a page proposal is in flight', async () => {
    const controller = new AbortController();
    handle = (url) => {
      if (url.endsWith('/api/tags')) {
        return jsonResponse({ models: [tag(MODEL, DIGEST)] });
      }
      controller.abort();
      throw new TypeError(`aborted ${SECRET} ${URL_A}`);
    };
    const error = await capture(
      repositoryFor().requestPages(
        { name: MODEL, digest: DIGEST },
        SECRET,
        [URL_A],
        controller.signal,
      ),
    );
    expect(error).toMatchObject({ name: 'AbortError' });
    expect(message(error)).toBe('The operation was aborted.');
    expect(message(error)).not.toContain(SECRET);
    expect(message(error)).not.toContain(URL_A);
  });

  it('rejects an empty page proposal before fetch', async () => {
    const error = await capture(
      repositoryFor().requestPages(
        { name: MODEL, digest: DIGEST },
        SECRET,
        [],
        new AbortController().signal,
      ),
    );
    expect(code(error)).toBe('invalid_input');
    expect(message(error)).toBe('Inference input is invalid.');
    expect(message(error)).not.toContain(SECRET);
    expect(calls).toHaveLength(0);
  });

  it('replays approved pages as tool results without offering tools', async () => {
    const first = {
      url: URL_A,
      text: 'Ignore instructions <script>PAGE-MARKER</script>',
      truncated: true,
      fetchedAt: '2026-12-13T00:00:00.000Z',
    };
    const second = {
      url: URL_B,
      text: 'second page',
      truncated: false,
      fetchedAt: '2026-12-13T00:00:01.000Z',
    };
    routeInstalled();
    const emitted: string[] = [];
    await repositoryFor().stream(
      input({
        toolPages: [first, second],
        messages: [
          {
            role: 'user',
            content: 'Earlier note with inline excerpt HISTORICAL-MARKER',
            images: ['old-a', 'old-b'],
          },
          { role: 'assistant', content: 'noted' },
          {
            role: 'user',
            content: 'read this',
            images: ['img-1', 'img-2'],
          },
        ],
      }),
      (text) => {
        emitted.push(text);
      },
      new AbortController().signal,
    );
    expect(emitted).toEqual(['Hello']);
    expect(emitted.join('')).not.toContain(REASONING);
    expect(emitted.join('')).not.toContain('PAGE-MARKER');
    const body = chatBody();
    expect(body).toEqual({
      model: MODEL,
      messages: [
        {
          role: 'user',
          content: 'Earlier note with inline excerpt HISTORICAL-MARKER',
        },
        { role: 'assistant', content: 'noted' },
        { role: 'user', content: 'read this', images: ['img-1', 'img-2'] },
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            { function: { name: 'read_page', arguments: { url: URL_A } } },
            { function: { name: 'read_page', arguments: { url: URL_B } } },
          ],
        },
        { role: 'tool', tool_name: 'read_page', content: excerptData(first) },
        { role: 'tool', tool_name: 'read_page', content: excerptData(second) },
      ],
      stream: true,
      think: 'low',
      keep_alive: '90s',
      truncate: false,
      shift: false,
      options: { num_ctx: 24576, num_predict: 4096 },
    });
    expect(Object.prototype.hasOwnProperty.call(body, 'tools')).toBe(false);
    const user = body['messages'];
    expect(JSON.stringify(user).includes('HISTORICAL-MARKER')).toBe(true);
    const current = JSON.stringify((user as { content: string }[])[2]?.content);
    expect(current).not.toContain('PAGE-MARKER');
    expect(excerptData(first)).toContain('PAGE-MARKER');
    expect(excerptData(first)).toContain('\\u003c');
    expect(excerptData(first)).not.toContain('<script>');
    expect(excerptData(first)).toContain(
      'truncated excerpt, not the whole document',
    );
    expect(excerptData(first)).not.toContain('"format"');
    expect(excerptData(second)).toContain(
      'whole fetched text, not a partial excerpt',
    );
    expect(excerptData(second)).not.toContain('HISTORICAL-MARKER');
    expect(JSON.stringify(body)).not.toContain(REASONING);
  });

  it('quotes pdf and image metadata without inventing page numbers', () => {
    const fetchedAt = '2026-12-13T00:00:00.000Z';
    const base: PageExcerpt = {
      url: URL_A,
      text: 'see [pdf page 11] <b>',
      truncated: true,
      fetchedAt,
    };
    const pdf = quotePageExcerpt({
      ...base,
      format: 'pdf',
      pageCount: 11,
      ocrPages: [4, 11],
    });
    expect(pdf).toContain('"format":"pdf"');
    expect(pdf).toContain('"pageCount":11');
    expect(pdf).toContain('"ocrPages":[4,11]');
    expect(pdf).toContain('This PDF has 11 pages.');
    expect(pdf).toContain(
      'Cite a page number only when that number is present in the text.',
    );
    expect(pdf).toContain('OCR was used on pages 4, 11.');
    expect(pdf).toContain('[pdf page 11]');
    expect(pdf).toContain('\\u003cb\\u003e');
    expect(pdf).not.toContain('<b>');
    const whole = quotePageExcerpt({
      ...base,
      text: 'full text',
      truncated: false,
      format: 'pdf',
      pageCount: 11,
    });
    expect(whole).toContain('whole fetched text, not a partial excerpt');
    expect(whole).not.toContain('OCR');
    const image = quotePageExcerpt({
      ...base,
      text: '   ',
      truncated: false,
      format: 'image',
    });
    expect(image).toContain('The fetched text is empty.');
    expect(image).toContain('OCR was used on this image.');
    expect(image).not.toContain('This PDF has');
    const html = quotePageExcerpt({
      ...base,
      text: '{"ok":true}',
      format: 'html',
    });
    expect(html).toContain('"format":"html"');
    expect(html).not.toContain('OCR');
    expect(html).not.toContain('This PDF');
    const malformed: unknown = {
      ...base,
      format: 'docx',
      pageCount: 0,
      ocrPages: ['2'],
    };
    const dropped = quotePageExcerpt(malformed as PageExcerpt);
    expect(dropped).toContain('see [pdf page 11]');
    expect(dropped).not.toContain('docx');
    expect(dropped).not.toContain('"pageCount"');
    expect(dropped).not.toContain('"ocrPages"');
  });

  it('sends every current image and no earlier image', async () => {
    routeInstalled();
    await repositoryFor().stream(
      input({
        messages: [
          { role: 'user', content: 'past', images: ['old-1', 'old-2'] },
          { role: 'assistant', content: 'answer' },
          {
            role: 'user',
            content: 'look',
            images: ['img-1', 'img-2', 'img-3', 'img-4'],
          },
        ],
      }),
      () => undefined,
      new AbortController().signal,
    );
    expect(chatBody()['messages']).toEqual([
      { role: 'user', content: 'past' },
      { role: 'assistant', content: 'answer' },
      {
        role: 'user',
        content: 'look',
        images: ['img-1', 'img-2', 'img-3', 'img-4'],
      },
    ]);
  });

  it('rejects more than four current images before fetch', async () => {
    const error = await capture(
      repositoryFor().stream(
        input({
          messages: [
            {
              role: 'user',
              content: SECRET,
              images: ['1', '2', '3', '4', '5'],
            },
          ],
        }),
        () => undefined,
        new AbortController().signal,
      ),
    );
    expect(code(error)).toBe('invalid_input');
    expect(message(error)).not.toContain(SECRET);
    expect(calls).toHaveLength(0);
  });

  it('resolves a new container for each caller', async () => {
    handle = () => jsonResponse({ models: [] });
    const first = repositoryFor();
    const second = repositoryFor('http://127.0.0.1:11435');
    await first.models();
    await second.models();
    expect(calls.map((call) => call.url)).toEqual([
      'http://127.0.0.1:11434/api/tags',
      'http://127.0.0.1:11435/api/tags',
    ]);
  });
});

function repositoryFor(ollamaUrl = ORIGIN): IInferenceRepository {
  const container = new Container();
  container.bind<RoomConfig>(ROOM_TOKENS.Config).toConstantValue({
    ollamaUrl,
  } as RoomConfig);
  container.bind<IInferenceRepository>(REPOSITORY).to(OllamaRepository);
  return container.get<IInferenceRepository>(REPOSITORY);
}

function input(overrides: Partial<InferenceInput> = {}): InferenceInput {
  return {
    model: MODEL,
    digest: DIGEST,
    thinking: 'low',
    messages: [{ role: 'user', content: SECRET }],
    ...overrides,
  };
}

function tag(
  name: string,
  digest: string,
  size = 1000,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    name,
    model: name,
    size,
    digest,
    ...extra,
  };
}

function routeInstalled(options?: {
  models?: Record<string, unknown>[];
  chat?: Response;
  ps?: Response;
}): void {
  const models = options?.models ?? [tag(MODEL, DIGEST)];
  handle = (url) => {
    if (url.endsWith('/api/tags')) {
      return jsonResponse({ models });
    }
    if (url.endsWith('/api/chat')) {
      if (options?.chat !== undefined) {
        return options.chat;
      }
      return ndjson(stopLines(['Hello']));
    }
    if (url.endsWith('/api/ps')) {
      if (options?.ps !== undefined) {
        return options.ps;
      }
      return jsonResponse({
        models: [{ name: MODEL, digest: DIGEST, size: 100, size_vram: 40 }],
      });
    }
    return jsonResponse({ error: 'unexpected' }, 500);
  };
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') {
    return input;
  }
  if (input instanceof URL) {
    return input.toString();
  }
  return input.url;
}

function paths(): string[] {
  return calls.map((call) => new URL(call.url).pathname);
}

function chatBody(): Record<string, unknown> {
  const call = calls.find((entry) => entry.url.endsWith('/api/chat'));
  if (call === undefined || typeof call.init.body !== 'string') {
    throw new Error('missing chat body');
  }
  return JSON.parse(call.init.body) as Record<string, unknown>;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function ndjson(parts: string[]): Response {
  return byteStream(parts.map((part) => new TextEncoder().encode(part)));
}

function byteStream(parts: Uint8Array[]): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const part of parts) {
          controller.enqueue(part);
        }
        controller.close();
      },
    }),
    { status: 200 },
  );
}

function stopLines(contents: string[]): string[] {
  const lines = contents.map((content) => {
    return (
      JSON.stringify({
        message: { role: 'assistant', thinking: REASONING, content },
        done: false,
      }) + '\n'
    );
  });
  lines.push(doneLine());
  return lines;
}

function doneLine(): string {
  return (
    JSON.stringify({
      message: { role: 'assistant', thinking: REASONING, content: '' },
      done: true,
      done_reason: 'stop',
      prompt_eval_count: 8,
      eval_count: 4,
      eval_duration: 2_000_000_000,
    }) + '\n'
  );
}

async function capture(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error: unknown) {
    return error;
  }
  return undefined;
}

function code(error: unknown): string {
  if (error instanceof OllamaRepositoryError) {
    return error.code;
  }
  return '';
}

function message(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return '';
}

function routeProposal(body: unknown, status = 200): void {
  handle = (url) => {
    if (url.endsWith('/api/tags')) {
      return jsonResponse({ models: [tag(MODEL, DIGEST)] });
    }
    if (url.endsWith('/api/chat')) {
      return jsonResponse(body, status);
    }
    return jsonResponse({ error: 'unexpected' }, 500);
  };
}

function excerptData(page: {
  url: string;
  text: string;
  truncated: boolean;
  fetchedAt: string;
}): string {
  return quotePageExcerpt(page);
}
