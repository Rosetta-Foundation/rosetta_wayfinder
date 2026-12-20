/**
 * @jest-environment jsdom
 */
import 'reflect-metadata';
import { createElement } from 'react';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { Container } from 'inversify';
import type {
  PageExcerpt,
  Room,
  RoomEvent,
  Turn,
  TurnRequest,
} from '../ready-room/types';
import { messageImagePaths } from '../ready-room/utils/image-paths';
import {
  readingStatus,
  shownSource,
  SOURCE_READ_NOTE,
  sourceFactLabel,
  sourceStatusLabel,
  withReadingUpdate,
} from '../ready-room/ui/format';
import { READY_ROOM_MESSAGE_LIMIT } from '../ready-room/ui/limits';
import { ReadyRoomMarkdown } from '../ready-room/ui/markdown';
import {
  fitEdge,
  isSendableJpeg,
  screenshotFromFile,
} from '../ready-room/ui/screenshot';
import { ReadyRoomApp } from '../ready-room/ui/app';
import type { IReadyRoomHandler } from '../ready-room/ui/room.handler';
import { ReadyRoomHandler } from '../ready-room/ui/room.handler';
import type { IReadyRoomRepository } from '../ready-room/ui/room.repository';
import {
  ReadyRoomService,
  type IReadyRoomService,
} from '../ready-room/ui/room.service';
import { READY_ROOM_TOKENS } from '../ready-room/ui/tokens';

/**
 * Screen behavior with the real handler and service. The repository is a
 * fake of the local NDJSON protocol. Nothing is auto-sent, and browser
 * storage is not written.
 */

function wire(repo: IReadyRoomRepository): IReadyRoomHandler {
  const container = new Container();
  container
    .bind<IReadyRoomRepository>(READY_ROOM_TOKENS.ReadyRoomRepository)
    .toConstantValue(repo);
  container
    .bind<IReadyRoomService>(READY_ROOM_TOKENS.ReadyRoomService)
    .to(ReadyRoomService);
  container
    .bind<IReadyRoomHandler>(READY_ROOM_TOKENS.ReadyRoomHandler)
    .to(ReadyRoomHandler);
  return container.get<IReadyRoomHandler>(READY_ROOM_TOKENS.ReadyRoomHandler);
}

function turn(overrides: Partial<Turn> = {}): Turn {
  return {
    message: 'Hi',
    answer: 'Hello there',
    model: 'local-model',
    profile: true,
    thinking: 'low',
    status: 'complete',
    createdAt: '2026-12-13T18:00:00.000Z',
    stats: {
      input: 12,
      output: 4,
      seconds: 1.5,
      tokensPerSecond: 2.7,
      memoryBytes: 1048576,
      omitted: 2,
    },
    ...overrides,
  };
}

function sourcePage(
  fields: PageExcerpt & {
    format?: 'html' | 'text' | 'pdf' | 'image';
    pageCount?: number;
    ocrPages?: number[];
  },
): PageExcerpt {
  return fields;
}

function room(overrides: Partial<Room> = {}): Room {
  return {
    id: 'room-1',
    title: 'Hello chat',
    updatedAt: '2026-12-13T18:00:00.000Z',
    context: '',
    turns: [turn()],
    ...overrides,
  };
}

function repo(
  overrides: Partial<IReadyRoomRepository> = {},
): jest.Mocked<IReadyRoomRepository> {
  return {
    getState: jest.fn().mockResolvedValue({
      models: ['local-model', 'other-model'],
      profileAvailable: true,
      rooms: [
        {
          id: 'room-9',
          title: 'First chat',
          updatedAt: '2026-12-13T12:00:00.000Z',
        },
      ],
    }),
    getRoom: jest.fn().mockResolvedValue(
      room({
        id: 'room-9',
        title: 'First chat',
        context: 'prior notes',
        turns: [
          turn({
            message: 'Line one\n\nLine two',
            answer: 'First paragraph.\n\nSecond paragraph.',
          }),
        ],
      }),
    ),
    streamChat: jest.fn(async function* () {
      throw new Error('unexpected send');
    }),
    readLocalImage: jest.fn(async () => {
      throw new Error('unexpected local read');
    }),
    ...overrides,
  } as jest.Mocked<IReadyRoomRepository>;
}

async function boot(ui: jest.Mocked<IReadyRoomRepository>): Promise<void> {
  render(createElement(ReadyRoomApp, { handler: wire(ui) }));
  await waitFor(() => {
    expect((screen.getByLabelText('Model') as HTMLSelectElement).value).toBe(
      'local-model',
    );
  });
}

describe('Ready Room screen', () => {
  let setItem: jest.SpyInstance;

  beforeEach(() => {
    setItem = jest.spyOn(Storage.prototype, 'setItem');
  });

  afterEach(() => {
    setItem.mockRestore();
  });

  it('recovers from a startup error and a missing room without sending a draft', async () => {
    const ui = repo();
    ui.getState.mockRejectedValueOnce(Error('Offline'));
    ui.getRoom.mockRejectedValueOnce(Error('Chat missing'));
    render(createElement(ReadyRoomApp, { handler: wire(ui) }));
    expect(await screen.findByText('Offline')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    fireEvent.click(await screen.findByRole('button', { name: /First chat/ }));
    expect(await screen.findByText('Chat missing')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'New chat' }));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(ui.streamChat).not.toHaveBeenCalled();
  });

  it('allows switching models and clearing the profile independently of chat history', async () => {
    const ui = repo();
    await boot(ui);
    const first = screen.getByRole('button', { name: /First chat/ });
    fireEvent.click(first);
    await screen.findByText('prior notes');
    fireEvent.click(first);
    expect(ui.getRoom).toHaveBeenCalledTimes(1);
    fireEvent.scroll(screen.getByRole('region', { name: 'Conversation' }));
    fireEvent.click(screen.getByRole('button', { name: 'New chat' }));
    fireEvent.change(screen.getByLabelText('Model'), {
      target: { value: 'other-model' },
    });
    fireEvent.click(screen.getByLabelText('Addi profile'));
    expect((screen.getByLabelText('Model') as HTMLSelectElement).value).toBe(
      'other-model',
    );
    expect(
      (screen.getByLabelText('Addi profile') as HTMLInputElement).checked,
    ).toBe(false);
    expect(
      (screen.getByLabelText('Context for this chat') as HTMLTextAreaElement)
        .value,
    ).toBe('');
    expect(screen.queryByText('prior notes')).toBeNull();
  });

  it('loads quietly: profile on, reasoning low, and nothing is sent or stored', async () => {
    const ui = repo();
    await boot(ui);

    expect(
      (
        screen.getByRole('checkbox', {
          name: 'Addi profile',
        }) as HTMLInputElement
      ).checked,
    ).toBe(true);
    expect(
      (screen.getByLabelText('Reasoning') as HTMLSelectElement).value,
    ).toBe('low');
    expect(screen.getByLabelText('Context for this chat')).toBeTruthy();
    expect(screen.getByText(/Chats are saved on this computer/)).toBeTruthy();
    expect(
      screen.getByText(/sees the URL and your IP, not this chat/),
    ).toBeTruthy();
    expect(screen.getByText(/excerpt is saved/)).toBeTruthy();
    expect(screen.queryByText(/Local only/)).toBeNull();
    expect(screen.getByText(/Included with each turn/)).toBeTruthy();
    expect(
      (screen.getByLabelText('Message') as HTMLTextAreaElement).getAttribute(
        'autocomplete',
      ),
    ).toBe('off');
    expect(ui.streamChat).not.toHaveBeenCalled();
    expect(ui.getRoom).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /First chat/ }));
    expect(await screen.findByText('prior notes')).toBeTruthy();
    const plain = Array.from(document.querySelectorAll('.rr-user-text')).map(
      (node) => node.textContent,
    );
    expect(plain).toContain('Line one\n\nLine two');
    expect(screen.getAllByText(/paragraph/)).toHaveLength(2);
    expect(
      screen.getByRole('link', { name: 'Export JSON' }).getAttribute('href'),
    ).toBe('/api/rooms/room-9/export');
    expect(screen.queryByLabelText('Context for this chat')).toBeNull();
    expect(ui.streamChat).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
  });

  it('keeps the profile off when it is not available', async () => {
    const ui = repo({
      getState: jest.fn().mockResolvedValue({
        models: ['local-model'],
        profileAvailable: false,
        rooms: [],
      }),
    });
    await boot(ui);
    const checkbox = screen.getByRole('checkbox', {
      name: 'Addi profile',
    }) as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    expect(checkbox.disabled).toBe(true);
    expect(
      screen.getByText('Addi profile is not available on this machine.'),
    ).toBeTruthy();

    ui.streamChat.mockImplementation(async function* (body: TurnRequest) {
      yield { type: 'start', id: 'room-off' };
      yield {
        type: 'done',
        room: room({
          id: 'room-off',
          context: '',
          turns: [turn({ message: body.message, profile: false })],
        }),
      };
    });
    fireEvent.change(screen.getByLabelText('Message'), {
      target: { value: 'Plain' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await screen.findByText('Reply ready.');
    expect(ui.streamChat.mock.calls[0][0].profile).toBe(false);
  });

  it('sends a new chat only on Enter, with context, then continues without it', async () => {
    const ui = repo({
      getState: jest.fn().mockResolvedValue({
        models: ['local-model'],
        profileAvailable: true,
        rooms: [],
      }),
    });
    const seen: TurnRequest[] = [];
    ui.streamChat.mockImplementation(async function* (body: TurnRequest) {
      seen.push(body);
      const id = body.id ?? 'room-1';
      yield { type: 'start', id };
      yield { type: 'delta', text: 'Visible reply' };
      yield {
        type: 'done',
        room: room({
          id,
          context: body.context ?? 'pasted notes',
          turns: [
            turn({
              message: body.message,
              answer: 'First paragraph.\n\n**Second** paragraph.',
            }),
          ],
        }),
      };
    });
    await boot(ui);
    expect(ui.streamChat).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('Context for this chat'), {
      target: { value: 'pasted notes' },
    });
    const message = screen.getByLabelText('Message') as HTMLTextAreaElement;
    fireEvent.change(message, { target: { value: 'Hi' } });
    const shift = fireEvent.keyDown(message, { key: 'Enter', shiftKey: true });
    expect(shift).toBe(true);
    expect(ui.streamChat).not.toHaveBeenCalled();

    const sent = fireEvent.keyDown(message, { key: 'Enter' });
    expect(sent).toBe(false);
    await screen.findByText('Reply ready.');
    expect(seen[0]).toEqual({
      message: 'Hi',
      model: 'local-model',
      profile: true,
      thinking: 'low',
      context: 'pasted notes',
    });
    expect(screen.getByText('Second').tagName).toBe('STRONG');
    expect(
      screen.getByText(
        /local-model · Addi profile · Reasoning low · 12 in · 4 out · 1\.5 s · 2\.7 tok\/s · 1 MB · 2 omitted/,
      ),
    ).toBeTruthy();
    expect(screen.getByText('Addi')).toBeTruthy();
    expect(
      screen.getByRole('link', { name: 'Export JSON' }).getAttribute('href'),
    ).toBe('/api/rooms/room-1/export');

    fireEvent.change(screen.getByLabelText('Reasoning'), {
      target: { value: 'off' },
    });
    fireEvent.change(screen.getByLabelText('Message'), {
      target: { value: 'Next' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => {
      expect(seen.length).toBe(2);
    });
    expect(seen[1]?.id).toBe('room-1');
    expect(seen[1]?.thinking).toBe('off');
    expect(Object.prototype.hasOwnProperty.call(seen[1], 'context')).toBe(
      false,
    );
    expect(setItem).not.toHaveBeenCalled();
  });

  it('shows Thinking until text arrives, and does not render a reasoning trace', async () => {
    const ui = repo({
      getState: jest.fn().mockResolvedValue({
        models: ['local-model'],
        profileAvailable: true,
        rooms: [],
      }),
    });
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    ui.streamChat.mockImplementation(async function* () {
      yield { type: 'start', id: 'room-think' };
      await gate;
      yield { type: 'delta', text: 'Visible reply' };
      yield {
        type: 'done',
        room: room({
          id: 'room-think',
          turns: [turn({ answer: 'Visible reply' })],
        }),
      };
    });
    await boot(ui);
    fireEvent.change(screen.getByLabelText('Message'), {
      target: { value: 'Hi' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByRole('status')).toHaveProperty(
      'textContent',
      'Thinking…',
    );
    expect(screen.queryByText(/chain of thought/i)).toBeNull();
    release();
    expect(await screen.findByText('Visible reply')).toBeTruthy();
    await screen.findByText('Reply ready.');
  });

  it('stops with the button and shows the partial saved on disk', async () => {
    const ui = repo({
      getState: jest.fn().mockResolvedValue({
        models: ['local-model'],
        profileAvailable: true,
        rooms: [],
      }),
    });
    ui.streamChat.mockImplementation(async function* (_body, signal) {
      yield { type: 'start', id: 'room-stop' };
      yield { type: 'delta', text: 'streaming-token' };
      await new Promise((_resolve, reject) => {
        if (signal.aborted === true) {
          reject(new DOMException('aborted', 'AbortError'));
          return;
        }
        signal.addEventListener('abort', () => {
          reject(new DOMException('aborted', 'AbortError'));
        });
      });
    });
    ui.getRoom.mockResolvedValue(
      room({
        id: 'room-stop',
        title: 'Stopped chat',
        turns: [
          turn({
            answer: 'saved-partial',
            status: 'stopped',
            stats: undefined,
          }),
        ],
      }),
    );
    await boot(ui);
    fireEvent.change(screen.getByLabelText('Message'), {
      target: { value: 'Hi' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText('streaming-token')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(await screen.findByText('saved-partial')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toMatch(/stored on disk/);
    expect(screen.getByText(/Reasoning low · Stopped/)).toBeTruthy();
    expect(screen.queryByText('streaming-token')).toBeNull();
    expect(ui.getRoom).toHaveBeenCalledWith('room-stop');
    expect(setItem).not.toHaveBeenCalled();
  });

  it('stops on Escape', async () => {
    const ui = repo({
      getState: jest.fn().mockResolvedValue({
        models: ['local-model'],
        profileAvailable: true,
        rooms: [],
      }),
    });
    ui.streamChat.mockImplementation(async function* (_body, signal) {
      yield { type: 'start', id: 'room-esc' };
      yield { type: 'delta', text: 'still-going' };
      await new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          reject(new DOMException('aborted', 'AbortError'));
        });
      });
    });
    ui.getRoom.mockResolvedValue(
      room({
        id: 'room-esc',
        turns: [turn({ answer: 'esc-partial', status: 'stopped' })],
      }),
    );
    await boot(ui);
    fireEvent.change(screen.getByLabelText('Message'), {
      target: { value: 'Hi' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await screen.findByText('still-going');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(await screen.findByText('esc-partial')).toBeTruthy();
  });

  it('shows a stream error without sending on its own, and restores an unsent draft', async () => {
    const ui = repo({
      getState: jest.fn().mockResolvedValue({
        models: ['local-model'],
        profileAvailable: true,
        rooms: [],
      }),
    });
    ui.streamChat.mockImplementation(async function* () {
      throw new Error('Model unavailable');
    });
    await boot(ui);
    const message = screen.getByLabelText('Message') as HTMLTextAreaElement;
    fireEvent.change(message, { target: { value: 'Keep me' } });
    fireEvent.keyDown(message, { key: 'Enter' });
    expect((await screen.findByRole('alert')).textContent).toContain(
      'Model unavailable',
    );
    expect(
      (screen.getByLabelText('Message') as HTMLTextAreaElement).value,
    ).toBe('Keep me');
    expect(ui.getRoom).not.toHaveBeenCalled();
  });

  it('does not send an empty message or one past the limit', async () => {
    const ui = repo({
      getState: jest.fn().mockResolvedValue({
        models: ['local-model'],
        profileAvailable: true,
        rooms: [],
      }),
    });
    await boot(ui);
    const message = screen.getByLabelText('Message') as HTMLTextAreaElement;
    fireEvent.keyDown(message, { key: 'Enter' });
    expect(ui.streamChat).not.toHaveBeenCalled();
    expect(
      (screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    fireEvent.change(message, {
      target: { value: 'a'.repeat(READY_ROOM_MESSAGE_LIMIT + 1) },
    });
    fireEvent.keyDown(message, { key: 'Enter' });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(ui.streamChat).not.toHaveBeenCalled();
    expect(screen.getByText(/10000/)).toBeTruthy();
  });

  it('ignores Enter during IME composition', async () => {
    const ui = repo({
      getState: jest.fn().mockResolvedValue({
        models: ['local-model'],
        profileAvailable: true,
        rooms: [],
      }),
      streamChat: jest.fn(async function* (
        body: TurnRequest,
        signal: AbortSignal,
      ) {
        if (signal.aborted === true) {
          throw new DOMException('aborted', 'AbortError');
        }
        yield { type: 'start' as const, id: 'room-ime' };
        yield {
          type: 'done' as const,
          room: room({
            id: 'room-ime',
            turns: [turn({ message: body.message, answer: 'ok' })],
          }),
        };
      }),
    });
    await boot(ui);
    const message = screen.getByLabelText('Message');
    fireEvent.change(message, { target: { value: 'こんにちは' } });
    fireEvent.compositionStart(message);
    fireEvent.keyDown(message, { key: 'Enter' });
    fireEvent.compositionEnd(message);
    fireEvent.keyDown(message, { key: 'Enter' });
    expect(ui.streamChat).not.toHaveBeenCalled();
    fireEvent.keyDown(message, { key: 'Enter', isComposing: true });
    expect(ui.streamChat).not.toHaveBeenCalled();

    await act(async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
    });
    fireEvent.keyDown(message, { key: 'Enter' });
    await screen.findByText('Reply ready.');
    expect(ui.streamChat).toHaveBeenCalledTimes(1);
  });
});

describe('next message while a reply is in progress', () => {
  const nextHint =
    'Draft your next message. Wait until this reply finishes to send.';

  function box(): HTMLTextAreaElement {
    const node = screen.getByLabelText('Message');
    if (node instanceof HTMLTextAreaElement === false) {
      throw new Error('message box missing');
    }
    return node;
  }

  it('lets the next message be typed before the first token', async () => {
    const seen: TurnRequest[] = [];
    const ui = repo({
      getState: jest.fn().mockResolvedValue({
        models: ['local-model'],
        profileAvailable: true,
        rooms: [],
      }),
    });
    ui.streamChat.mockImplementation(async function* (
      body: TurnRequest,
      signal: AbortSignal,
    ) {
      seen.push(body);
      await new Promise<void>((_resolve, reject) => {
        const fail = (): void => {
          reject(new DOMException('aborted', 'AbortError'));
        };
        if (signal.aborted === true) {
          fail();
          return;
        }
        signal.addEventListener('abort', fail);
      });
      yield { type: 'start', id: 'room-next' };
      yield { type: 'delta', text: 'token' };
      yield {
        type: 'done',
        room: room({
          id: 'room-next',
          turns: [turn({ message: body.message, answer: 'token' })],
        }),
      };
    });
    await boot(ui);
    fireEvent.change(box(), { target: { value: 'Original' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText(nextHint)).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('Thinking…');
    expect(screen.queryByText('token')).toBeNull();
    expect(box().disabled).toBe(false);
    expect(box().value).toBe('');
    expect(screen.queryByRole('button', { name: 'Send' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy();
    expect((screen.getByLabelText('Model') as HTMLSelectElement).disabled).toBe(
      true,
    );
    expect(
      (screen.getByLabelText('Reasoning') as HTMLSelectElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByLabelText('Addi profile') as HTMLInputElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByLabelText('Add screenshot') as HTMLInputElement).disabled,
    ).toBe(true);
    expect(screen.queryByLabelText('Context for this chat')).toBeNull();

    fireEvent.change(box(), { target: { value: 'while thinking' } });
    const log = screen.getByRole('region', { name: 'Conversation' });
    expect(log.textContent).toContain('Original');
    expect(log.textContent).not.toContain('while thinking');
    expect(fireEvent.keyDown(box(), { key: 'Enter' })).toBe(false);
    expect(fireEvent.keyDown(box(), { key: 'Enter', shiftKey: true })).toBe(
      true,
    );
    expect(box().value).toBe('while thinking');
    expect(ui.streamChat).toHaveBeenCalledTimes(1);
    expect(seen[0]?.message).toBe('Original');

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(
      await screen.findByText(/Stopped before anything was saved/),
    ).toBeTruthy();
    expect(box().value).toBe('while thinking');
    expect(box().disabled).toBe(false);
    expect(ui.streamChat).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Send' })).toBeTruthy();
  });

  it('keeps an identical next draft when the reply finishes', async () => {
    const seen: TurnRequest[] = [];
    const ui = repo({
      getState: jest.fn().mockResolvedValue({
        models: ['local-model'],
        profileAvailable: true,
        rooms: [],
      }),
    });
    let held = true;
    let release: () => void = () => undefined;
    ui.streamChat.mockImplementation(async function* (body: TurnRequest) {
      seen.push(body);
      if (held === true) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        yield { type: 'start', id: 'room-next' };
        yield { type: 'delta', text: 'Visible reply' };
        yield {
          type: 'done',
          room: room({
            id: 'room-next',
            turns: [turn({ message: body.message, answer: 'Visible reply' })],
          }),
        };
        return;
      }
      yield { type: 'start', id: 'room-next' };
      yield {
        type: 'done',
        room: room({
          id: 'room-next',
          turns: [
            turn({ message: 'Same line', answer: 'Visible reply' }),
            turn({ message: body.message, answer: 'again' }),
          ],
        }),
      };
    });
    await boot(ui);
    fireEvent.change(box(), { target: { value: 'Same line' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText(nextHint)).toBeTruthy();
    expect(box().value).toBe('');
    fireEvent.change(box(), { target: { value: 'Same line' } });
    expect(screen.queryByText('Visible reply')).toBeNull();
    await act(async () => {
      release();
    });
    expect(await screen.findByText('Reply ready.')).toBeTruthy();
    expect(box().value).toBe('Same line');
    expect(screen.queryByText(nextHint)).toBeNull();
    expect(ui.streamChat).toHaveBeenCalledTimes(1);
    expect(seen[0]?.message).toBe('Same line');
    held = false;
    expect(fireEvent.keyDown(box(), { key: 'Enter' })).toBe(false);
    expect(await screen.findByText('again')).toBeTruthy();
    expect(ui.streamChat).toHaveBeenCalledTimes(2);
    expect(seen[1]?.message).toBe('Same line');
  });

  it('keeps the next draft when the reply is stopped', async () => {
    const seen: TurnRequest[] = [];
    const ui = repo({
      getState: jest.fn().mockResolvedValue({
        models: ['local-model'],
        profileAvailable: true,
        rooms: [],
      }),
    });
    ui.streamChat.mockImplementation(async function* (
      body: TurnRequest,
      signal: AbortSignal,
    ) {
      seen.push(body);
      yield { type: 'start', id: 'room-stop' };
      yield { type: 'delta', text: 'partial-token' };
      await new Promise((_resolve, reject) => {
        const fail = (): void => {
          reject(new DOMException('aborted', 'AbortError'));
        };
        if (signal.aborted === true) {
          fail();
          return;
        }
        signal.addEventListener('abort', fail);
      });
    });
    ui.getRoom.mockResolvedValue(
      room({
        id: 'room-stop',
        title: 'Stopped chat',
        turns: [
          turn({
            message: 'Original',
            answer: 'saved-partial',
            status: 'stopped',
            stats: undefined,
          }),
        ],
      }),
    );
    await boot(ui);
    fireEvent.change(box(), { target: { value: 'Original' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText('partial-token')).toBeTruthy();
    fireEvent.change(box(), { target: { value: 'next after stop' } });
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(await screen.findByText('saved-partial')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toMatch(/stored on disk/);
    expect(box().value).toBe('next after stop');
    expect(ui.streamChat).toHaveBeenCalledTimes(1);
    expect(seen[0]?.message).toBe('Original');
    expect(screen.getByRole('button', { name: 'Send' })).toBeTruthy();
  });

  it('keeps the next draft when the reply fails', async () => {
    const seen: TurnRequest[] = [];
    const ui = repo({
      getState: jest.fn().mockResolvedValue({
        models: ['local-model'],
        profileAvailable: true,
        rooms: [],
      }),
    });
    let fail = false;
    let release: () => void = () => undefined;
    ui.streamChat.mockImplementation(async function* (body: TurnRequest) {
      seen.push(body);
      await new Promise<void>((resolve, reject) => {
        release = () => {
          if (fail === true) reject(new Error('Model unavailable'));
          else resolve();
        };
      });
      yield { type: 'start', id: 'room-err' };
      yield {
        type: 'done',
        room: room({
          id: 'room-err',
          turns: [turn({ message: body.message, answer: 'ok' })],
        }),
      };
    });
    await boot(ui);
    fireEvent.change(box(), { target: { value: 'Send me' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText(nextHint)).toBeTruthy();
    expect(box().value).toBe('');
    fireEvent.change(box(), { target: { value: 'Keep the next one' } });
    fail = true;
    await act(async () => {
      release();
    });
    expect((await screen.findByRole('alert')).textContent).toContain(
      'Model unavailable',
    );
    expect(box().value).toBe('Keep the next one');
    expect(ui.streamChat).toHaveBeenCalledTimes(1);
    expect(seen[0]?.message).toBe('Send me');
    expect(screen.queryByText(nextHint)).toBeNull();
  });

  it('does not restore a sent image after the reply has started', async () => {
    const seen: TurnRequest[] = [];
    const ui = repo({
      getState: jest.fn().mockResolvedValue({
        models: ['local-model'],
        profileAvailable: true,
        rooms: [],
      }),
    });
    let release: () => void = () => undefined;
    ui.streamChat.mockImplementation(async function* (body: TurnRequest) {
      seen.push(body);
      yield { type: 'start', id: 'room-err' };
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      yield { type: 'error', message: 'Model unavailable' };
    });
    ui.getRoom.mockResolvedValue(
      room({
        id: 'room-err',
        title: 'Failed chat',
        turns: [
          turn({
            message: 'Original',
            answer: '',
            status: 'failed',
            stats: undefined,
            screenshotSha256: 'abc',
          }),
        ],
      }),
    );
    const codec = installCodec({ width: 20, height: 12 });
    try {
      await boot(ui);
      pasteFile(imageFile('shot.png', 'image/png'));
      expect(await screen.findByAltText('Screenshot preview')).toBeTruthy();
      fireEvent.change(box(), { target: { value: 'Original' } });
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));
      expect(await screen.findByText(nextHint)).toBeTruthy();
      expect(screen.queryByAltText('Screenshot preview')).toBeNull();
      expect(box().value).toBe('');
      fireEvent.change(box(), { target: { value: 'still here' } });
      await act(async () => {
        release();
      });
      expect((await screen.findByRole('alert')).textContent).toContain(
        'Model unavailable',
      );
      expect(box().value).toBe('still here');
      expect(screen.queryByAltText('Screenshot preview')).toBeNull();
      expect(screen.getByText('Screenshot included')).toBeTruthy();
      expect(seen[0]?.message).toBe('Original');
      expect(seen[0]?.screenshot?.startsWith('/9j/')).toBe(true);
      expect(ui.streamChat).toHaveBeenCalledTimes(1);
    } finally {
      codec.restore();
    }
  });

  it('keeps the link choice, then a separate next draft', async () => {
    const url = 'https://example.com/docs';
    const seen: TurnRequest[] = [];
    const ui = repo({
      getState: jest.fn().mockResolvedValue({
        models: ['local-model'],
        profileAvailable: true,
        rooms: [],
      }),
    });
    let mode: 'ask' | 'wait' = 'ask';
    let release: () => void = () => undefined;
    ui.streamChat.mockImplementation(async function* (body: TurnRequest) {
      seen.push(body);
      if (mode === 'ask') {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        yield { type: 'link-request', links: [url], byModel: false };
        return;
      }
      yield { type: 'start', id: 'room-link' };
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      yield { type: 'delta', text: 'fetched' };
      yield {
        type: 'done',
        room: room({
          id: 'room-link',
          turns: [turn({ message: body.message, answer: 'fetched' })],
        }),
      };
    });
    await boot(ui);
    fireEvent.change(box(), { target: { value: `See ${url}` } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => {
      expect(box().disabled).toBe(true);
    });
    expect(box().value).toBe(`See ${url}`);
    expect(screen.getByRole('status').textContent).toBe('Thinking…');
    expect(screen.queryByText(nextHint)).toBeNull();
    expect(fireEvent.keyDown(box(), { key: 'Enter' })).toBe(false);
    expect(ui.streamChat).toHaveBeenCalledTimes(1);

    await act(async () => {
      release();
    });
    expect(
      await screen.findByRole('region', { name: 'Confirm page reads' }),
    ).toBeTruthy();
    expect(box().disabled).toBe(false);
    expect(box().value).toBe(`See ${url}`);
    expect(screen.queryByText(nextHint)).toBeNull();

    mode = 'wait';
    fireEvent.click(screen.getByRole('button', { name: 'Read and send' }));
    expect(await screen.findByText(nextHint)).toBeTruthy();
    expect(box().disabled).toBe(false);
    expect(box().value).toBe('');
    fireEvent.change(box(), { target: { value: 'after the pages' } });
    expect(fireEvent.keyDown(box(), { key: 'Enter' })).toBe(false);
    expect(ui.streamChat).toHaveBeenCalledTimes(2);
    expect(seen[1]?.message).toBe(`See ${url}`);
    expect(seen[1]?.linkDecision).toBe('manual');
    expect(seen[1]?.links).toEqual([url]);
    const log = screen.getByRole('region', { name: 'Conversation' });
    expect(log.textContent).toContain(`See ${url}`);
    expect(log.textContent).not.toContain('after the pages');

    await act(async () => {
      release();
    });
    expect(await screen.findByText('fetched')).toBeTruthy();
    expect(box().value).toBe('after the pages');
    expect(ui.streamChat).toHaveBeenCalledTimes(2);
  });

  it('drops a draft when the chat changes', async () => {
    const seen: TurnRequest[] = [];
    const ui = repo();
    ui.streamChat.mockImplementation(async function* (
      body: TurnRequest,
      signal: AbortSignal,
    ) {
      seen.push(body);
      await new Promise<void>((_resolve, reject) => {
        const fail = (): void => {
          reject(new DOMException('aborted', 'AbortError'));
        };
        if (signal.aborted === true) {
          fail();
          return;
        }
        signal.addEventListener('abort', fail);
      });
    });
    await boot(ui);
    fireEvent.change(box(), { target: { value: 'unsaved' } });
    fireEvent.click(screen.getByRole('button', { name: /First chat/ }));
    expect(await screen.findByText('prior notes')).toBeTruthy();
    expect(box().value).toBe('');
    expect(screen.queryByDisplayValue('unsaved')).toBeNull();

    fireEvent.change(box(), { target: { value: 'room only' } });
    fireEvent.click(screen.getByRole('button', { name: 'New chat' }));
    expect(box().value).toBe('');
    expect(screen.queryByDisplayValue('room only')).toBeNull();

    fireEvent.change(box(), { target: { value: 'Original' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => {
      expect(box().value).toBe('');
    });
    fireEvent.change(box(), { target: { value: 'next room' } });
    fireEvent.click(screen.getByRole('button', { name: /First chat/ }));
    expect(await screen.findByText('prior notes')).toBeTruthy();
    expect(box().value).toBe('');
    expect(screen.queryByDisplayValue('next room')).toBeNull();
    expect(seen[0]?.message).toBe('Original');
    expect(ui.streamChat).toHaveBeenCalledTimes(1);
    await act(async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
    });
    expect(box().value).toBe('');
    expect(screen.queryByDisplayValue('next room')).toBeNull();
  });
});

function jpegBytes(size: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(new ArrayBuffer(Math.max(5, size)));
  bytes[0] = 0xff;
  bytes[1] = 0xd8;
  bytes[2] = 0xff;
  bytes[bytes.length - 2] = 0xff;
  bytes[bytes.length - 1] = 0xd9;
  return bytes;
}

function jpegBlob(byteLength: number, reportedSize = byteLength): Blob {
  const blob = new Blob([jpegBytes(byteLength)], { type: 'image/jpeg' });
  if (reportedSize !== byteLength) {
    Object.defineProperty(blob, 'size', { value: reportedSize });
  }
  return blob;
}

function installCodec(options?: {
  width?: number;
  height?: number;
  bytesFor?: (canvasWidth: number) => Blob;
  create?: typeof createImageBitmap;
}): {
  restore: () => void;
  widths: number[];
  paint: { fill: string; whiteBeforeDraw: boolean };
} {
  const widths: number[] = [];
  const paint = { fill: '', whiteBeforeDraw: false };
  const previousBitmap = globalThis.createImageBitmap;
  const previousContext = HTMLCanvasElement.prototype.getContext;
  const previousToBlob = HTMLCanvasElement.prototype.toBlob;
  const width = options?.width ?? 3200;
  const height = options?.height ?? 800;
  globalThis.createImageBitmap =
    options?.create ??
    (jest.fn(async () => {
      return { width, height, close() {} } as ImageBitmap;
    }) as typeof createImageBitmap);
  HTMLCanvasElement.prototype.getContext = function getContext(
    this: HTMLCanvasElement,
  ) {
    widths.push(this.width);
    return {
      set fillStyle(value: string) {
        paint.fill = value;
      },
      get fillStyle() {
        return paint.fill;
      },
      fillRect() {},
      drawImage() {
        paint.whiteBeforeDraw = paint.fill === '#ffffff';
      },
    } as unknown as CanvasRenderingContext2D;
  } as unknown as typeof HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.toBlob = function toBlob(
    this: HTMLCanvasElement,
    callback,
    _type,
  ) {
    const blob =
      options?.bytesFor === undefined
        ? jpegBlob(32)
        : options.bytesFor(this.width);
    callback(blob);
  };
  return {
    widths,
    paint,
    restore() {
      globalThis.createImageBitmap = previousBitmap;
      HTMLCanvasElement.prototype.getContext = previousContext;
      HTMLCanvasElement.prototype.toBlob = previousToBlob;
    },
  };
}

function imageFile(name: string, type: string): File {
  return new File([new Uint8Array([1, 2, 3, 4])], name, { type });
}

function pasteFile(file: File): boolean {
  return pasteFiles([file]);
}

function pasteFiles(files: readonly File[]): boolean {
  return fireEvent.paste(screen.getByLabelText('Message'), {
    clipboardData: {
      items: files.map((file) => ({
        kind: 'file',
        type: file.type,
        getAsFile: () => file,
      })),
    },
  });
}

function noticeScroll(): {
  calls: Array<{ node: Element; block: string | undefined }>;
  restore: () => void;
} {
  const calls: Array<{ node: Element; block: string | undefined }> = [];
  const previous = HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView = function scrollIntoView(
    this: HTMLElement,
    options?: boolean | ScrollIntoViewOptions,
  ) {
    const block =
      typeof options === 'object' && options !== null
        ? options.block
        : undefined;
    calls.push({ node: this, block });
  };
  return {
    calls,
    restore() {
      HTMLElement.prototype.scrollIntoView = previous;
    },
  };
}

function scrollComposerDown(): void {
  const composer = document.querySelector('.rr-composer');
  if (composer instanceof HTMLElement === false) {
    throw new Error('composer missing');
  }
  composer.scrollTop = 800;
}

describe('screenshot preparation', () => {
  it('rejects the wrong type or a file over 16 MiB before decoding', async () => {
    const gif = new File(['gif'], 'a.gif', { type: 'image/gif' });
    const empty = new File([], 'empty.png', { type: 'image/png' });
    const huge = new File(['x'], 'big.png', { type: 'image/png' });
    Object.defineProperty(huge, 'size', { value: 16 * 1024 * 1024 + 1 });
    await expect(screenshotFromFile(gif)).rejects.toThrow(/PNG, JPEG, or WebP/);
    await expect(screenshotFromFile(empty)).rejects.toThrow(
      /could not be read/,
    );
    await expect(screenshotFromFile(huge)).rejects.toThrow(/16 MiB/);
  });

  it('prepares a typed image, and refuses a blank or impossible canvas', async () => {
    const typed = new File([Uint8Array.from([1, 2, 3, 4])], 'a.png', {
      type: 'image/png;charset=utf-8',
    });
    const codec = installCodec({ width: 12, height: 8 });
    try {
      expect((await screenshotFromFile(typed)).startsWith('/9j/')).toBe(true);
    } finally {
      codec.restore();
    }
    const blank = installCodec({
      create: (async () => {
        return { width: 0, height: 8, close() {} } as ImageBitmap;
      }) as typeof createImageBitmap,
    });
    try {
      await expect(screenshotFromFile(typed)).rejects.toThrow(
        /could not be read/,
      );
    } finally {
      blank.restore();
    }
    const blocked = installCodec({ width: 8, height: 8 });
    HTMLCanvasElement.prototype.getContext = (() =>
      null) as typeof HTMLCanvasElement.prototype.getContext;
    try {
      await expect(screenshotFromFile(typed)).rejects.toThrow(/cannot prepare/);
    } finally {
      blocked.restore();
    }
  });

  it('uses an HTML image when bitmap decode refuses the file', async () => {
    const PreviousImage = globalThis.Image;
    const previousCreate = URL.createObjectURL;
    const previousRevoke = URL.revokeObjectURL;
    URL.createObjectURL = () => 'blob:shot';
    URL.revokeObjectURL = () => undefined;
    class FallbackImage {
      naturalWidth = 24;
      naturalHeight = 12;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_value: string) {
        this.onload?.();
      }
    }
    globalThis.Image = FallbackImage as unknown as typeof Image;
    const codec = installCodec({
      width: 24,
      height: 12,
      create: (async () => {
        throw new Error('decode refused');
      }) as typeof createImageBitmap,
    });
    try {
      const jpeg = await screenshotFromFile(
        new File([Uint8Array.from([1, 2, 3, 4])], 'a.png', {
          type: 'image/png',
        }),
      );
      expect(jpeg.startsWith('/9j/')).toBe(true);
      class BrokenImage {
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        set src(_value: string) {
          this.onerror?.();
        }
      }
      globalThis.Image = BrokenImage as unknown as typeof Image;
      await expect(
        screenshotFromFile(
          new File([Uint8Array.from([1, 2, 3, 4])], 'a.png', {
            type: 'image/png',
          }),
        ),
      ).rejects.toThrow(/could not be read/);
    } finally {
      globalThis.Image = PreviousImage;
      URL.createObjectURL = previousCreate;
      URL.revokeObjectURL = previousRevoke;
      codec.restore();
    }
  });

  it('rejects an encoded screenshot the browser cannot read back', async () => {
    const codec = installCodec({ width: 8, height: 8 });
    const previous = globalThis.FileReader;
    let mode: 'number' | 'plain' | 'error' = 'number';
    class Reader {
      result: unknown = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readAsDataURL(): void {
        if (mode === 'error') {
          this.onerror?.();
          return;
        }
        this.result = mode === 'number' ? 1 : 'data:image/jpeg,not-base64';
        this.onload?.();
      }
    }
    globalThis.FileReader = Reader as unknown as typeof FileReader;
    const file = new File([Uint8Array.from([1, 2, 3, 4])], 'a.png', {
      type: 'image/png',
    });
    try {
      await expect(screenshotFromFile(file)).rejects.toThrow(
        /could not be prepared/,
      );
      mode = 'plain';
      await expect(screenshotFromFile(file)).rejects.toThrow(
        /could not be prepared/,
      );
      mode = 'error';
      await expect(screenshotFromFile(file)).rejects.toThrow(
        /could not be prepared/,
      );
    } finally {
      globalThis.FileReader = previous;
      codec.restore();
    }
  });

  it('stops when every compressed JPEG stays over the limit', async () => {
    const codec = installCodec({
      width: 40,
      height: 20,
      bytesFor: () => jpegBlob(32, 4 * 1024 * 1024),
    });
    try {
      await expect(
        screenshotFromFile(
          new File([Uint8Array.from([1, 2, 3, 4])], 'a.png', {
            type: 'image/png',
          }),
        ),
      ).rejects.toThrow(/over 3 MiB/);
    } finally {
      codec.restore();
    }
  });

  it('fits the longest edge, paints white, and shrinks an oversized JPEG', async () => {
    expect(fitEdge(3200, 800, 1600)).toEqual({ width: 1600, height: 400 });
    expect(fitEdge(100, 40, 1600)).toEqual({ width: 100, height: 40 });
    const raw = Buffer.from([0xff, 0xd8, 0xff, 0xff, 0xd9]).toString('base64');
    expect(isSendableJpeg(raw)).toBe(true);
    expect(isSendableJpeg('data:image/jpeg;base64,' + raw)).toBe(false);

    const codec = installCodec({
      bytesFor: (canvasWidth) =>
        canvasWidth >= 1600 ? jpegBlob(32, 3 * 1024 * 1024 + 8) : jpegBlob(32),
    });
    try {
      const encoded = await screenshotFromFile(
        new File([new Uint8Array([1, 2, 3, 4])], 'shot.png', {
          type: 'image/png',
        }),
      );
      expect(codec.widths[0]).toBe(1600);
      expect(codec.widths.some((width) => width > 1600)).toBe(false);
      expect(codec.widths).toContain(1200);
      expect(codec.paint.whiteBeforeDraw).toBe(true);
      expect(encoded.startsWith('/9j/')).toBe(true);
      expect(isSendableJpeg(encoded)).toBe(true);
    } finally {
      codec.restore();
    }
  });
});

describe('Ready Room screenshots and links', () => {
  it('leaves link choices unchecked and sends at most three', async () => {
    const urls = [1, 2, 3, 4].map((item) => `https://example.com/p${item}`);
    const seen: TurnRequest[] = [];
    const ui = repo({
      getState: jest.fn().mockResolvedValue({
        models: ['local-model'],
        profileAvailable: true,
        rooms: [],
      }),
    });
    ui.streamChat.mockImplementation(async function* (body: TurnRequest) {
      seen.push(body);
      const id = body.id ?? 'room-links';
      yield { type: 'start', id };
      yield {
        type: 'done',
        room: room({
          id,
          turns: [turn({ message: body.message, answer: 'ok' })],
        }),
      };
    });
    await boot(ui);
    const message = screen.getByLabelText('Message');
    fireEvent.change(message, {
      target: {
        value: `http://example.com/nope ${urls[0]} ${urls[1]}`,
      },
    });
    expect(
      screen.queryByRole('checkbox', { name: 'http://example.com/nope' }),
    ).toBeNull();
    const first = screen.getByRole('checkbox', {
      name: urls[0],
    }) as HTMLInputElement;
    const second = screen.getByRole('checkbox', {
      name: urls[1],
    }) as HTMLInputElement;
    expect(first.checked).toBe(false);
    expect(second.checked).toBe(false);
    expect(screen.getByText(/Nothing is fetched until you send/)).toBeTruthy();
    expect(screen.getByText(SOURCE_READ_NOTE)).toBeTruthy();
    expect(screen.getByText(/total page count/)).toBeTruthy();
    expect(screen.getByText(/miss or misread text/)).toBeTruthy();
    expect(
      screen.getAllByText(/sees the URL and your IP, not this chat/).length,
    ).toBe(2);
    expect(ui.streamChat).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await screen.findByText('Reply ready.');
    expect(seen[0]?.links).toBeUndefined();
    expect(seen[0]?.linkDecision).toBeUndefined();
    expect(seen[0]?.screenshot).toBeUndefined();
    expect(seen[0]?.screenshots).toBeUndefined();

    fireEvent.change(screen.getByLabelText('Message'), {
      target: { value: urls.join(' ') },
    });
    for (const url of urls.slice(0, 3)) {
      fireEvent.click(screen.getByRole('checkbox', { name: url }));
    }
    const fourth = screen.getByRole('checkbox', {
      name: urls[3],
    }) as HTMLInputElement;
    expect(fourth.disabled).toBe(true);
    expect(fourth.checked).toBe(false);
    fireEvent.click(screen.getByRole('checkbox', { name: urls[0] }));
    expect(fourth.disabled).toBe(false);
    fireEvent.click(fourth);
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => {
      expect(seen.length).toBe(2);
    });
    expect(seen[1]?.links).toEqual([urls[1], urls[2], urls[3]]);
    expect(seen[1]?.linkDecision).toBeUndefined();
    expect(ui.streamChat).toHaveBeenCalledTimes(2);
    expect(
      screen.queryByRole('region', { name: 'Confirm page reads' }),
    ).toBeNull();
  });

  it('pastes or picks one screenshot and clears it after the turn is saved', async () => {
    const seen: TurnRequest[] = [];
    const ui = repo({
      getState: jest.fn().mockResolvedValue({
        models: ['local-model'],
        profileAvailable: true,
        rooms: [],
      }),
    });
    ui.streamChat.mockImplementation(async function* (body: TurnRequest) {
      seen.push(body);
      yield { type: 'start', id: 'room-shot' };
      yield {
        type: 'done',
        room: room({
          id: 'room-shot',
          turns: [
            turn({
              message: body.message,
              answer: 'saw it',
              screenshotSha256: 'abc',
            }),
          ],
        }),
      };
    });
    const codec = installCodec({ width: 800, height: 400 });
    try {
      await boot(ui);
      const textPaste = fireEvent.paste(screen.getByLabelText('Message'), {
        clipboardData: {
          items: [
            {
              kind: 'string',
              type: 'text/plain',
              getAsFile: () => null,
            },
          ],
        },
      });
      expect(textPaste).toBe(true);
      expect(screen.queryByAltText('Screenshot preview')).toBeNull();

      const pasted = pasteFile(imageFile('shot.png', 'image/png'));
      expect(pasted).toBe(false);
      const preview = (await screen.findByAltText(
        'Screenshot preview',
      )) as HTMLImageElement;
      expect(
        preview.getAttribute('src')?.startsWith('data:image/jpeg;base64,/9j/'),
      ).toBe(true);
      fireEvent.click(
        screen.getByRole('button', { name: 'Remove screenshot' }),
      );
      expect(screen.queryByAltText('Screenshot preview')).toBeNull();

      const input = screen.getByLabelText('Add screenshot');
      fireEvent.change(input, {
        target: { files: [imageFile('anim.gif', 'image/gif')] },
      });
      expect((await screen.findByRole('alert')).textContent).toMatch(
        /PNG, JPEG, or WebP/,
      );
      expect(screen.queryByAltText('Screenshot preview')).toBeNull();

      pasteFile(imageFile('shot.png', 'image/png'));
      await screen.findByAltText('Screenshot preview');
      fireEvent.change(screen.getByLabelText('Message'), {
        target: { value: 'What is in this image?' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));
      expect(await screen.findByText('saw it')).toBeTruthy();
      expect(screen.getAllByText('Screenshot included').length).toBeGreaterThan(
        0,
      );
      expect(screen.queryByAltText('Screenshot preview')).toBeNull();
      expect(seen[0]?.screenshot?.startsWith('/9j/')).toBe(true);
      expect(seen[0]?.screenshots).toBeUndefined();
      expect(seen[0]?.linkDecision).toBeUndefined();
      expect(seen[0]?.message).toBe('What is in this image?');
    } finally {
      codec.restore();
    }
  });

  it('keeps the draft, image, and checked link when an existing chat fails before start', async () => {
    const ui = repo();
    ui.streamChat.mockImplementation(async function* (body: TurnRequest) {
      expect(body.id).toBe('room-9');
      expect(body.links).toEqual(['https://example.com/docs']);
      expect(body.screenshot?.startsWith('/9j/')).toBe(true);
      yield {
        type: 'error',
        message: 'Link 1: Unavailable. Uncheck it to send without fetching.',
      };
    });
    const codec = installCodec({ width: 120, height: 80 });
    try {
      await boot(ui);
      fireEvent.click(screen.getByRole('button', { name: /First chat/ }));
      expect(await screen.findByText('prior notes')).toBeTruthy();
      fireEvent.change(screen.getByLabelText('Message'), {
        target: { value: 'Read https://example.com/docs' },
      });
      fireEvent.click(
        screen.getByRole('checkbox', { name: 'https://example.com/docs' }),
      );
      pasteFile(imageFile('shot.png', 'image/png'));
      expect(await screen.findByAltText('Screenshot preview')).toBeTruthy();
      const opens = ui.getRoom.mock.calls.length;
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));
      expect((await screen.findByRole('alert')).textContent).toContain(
        'Unavailable',
      );
      expect(
        (screen.getByLabelText('Message') as HTMLTextAreaElement).value,
      ).toBe('Read https://example.com/docs');
      expect(
        (
          screen.getByRole('checkbox', {
            name: 'https://example.com/docs',
          }) as HTMLInputElement
        ).checked,
      ).toBe(true);
      expect(screen.getByAltText('Screenshot preview')).toBeTruthy();
      expect(screen.getByText('prior notes')).toBeTruthy();
      expect(ui.getRoom.mock.calls.length).toBe(opens);
    } finally {
      codec.restore();
    }
  });

  it('drops a screenshot that finishes after the chat changes', async () => {
    const ui = repo();
    let release: (bitmap: ImageBitmap) => void = () => undefined;
    const gate = new Promise<ImageBitmap>((resolve) => {
      release = resolve;
    });
    const codec = installCodec({
      create: (() => gate) as typeof createImageBitmap,
    });
    try {
      await boot(ui);
      pasteFile(imageFile('shot.png', 'image/png'));
      expect(await screen.findByText('Preparing screenshot…')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: /First chat/ }));
      await act(async () => {
        release({ width: 30, height: 20, close() {} } as ImageBitmap);
        await gate;
        await new Promise((resolve) => {
          setTimeout(resolve, 0);
        });
      });
      expect(await screen.findByText('prior notes')).toBeTruthy();
      expect(screen.queryByAltText('Screenshot preview')).toBeNull();
      expect(screen.queryByText('Preparing screenshot…')).toBeNull();
    } finally {
      codec.restore();
    }
  });

  it('clears a prepared screenshot when starting over or switching chats', async () => {
    const ui = repo();
    const codec = installCodec({ width: 40, height: 20 });
    try {
      await boot(ui);
      pasteFile(imageFile('shot.png', 'image/png'));
      expect(await screen.findByAltText('Screenshot preview')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'New chat' }));
      expect(screen.queryByAltText('Screenshot preview')).toBeNull();

      pasteFile(imageFile('shot.png', 'image/png'));
      expect(await screen.findByAltText('Screenshot preview')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: /First chat/ }));
      expect(await screen.findByText('prior notes')).toBeTruthy();
      expect(screen.queryByAltText('Screenshot preview')).toBeNull();
    } finally {
      codec.restore();
    }
  });

  it('shows a saved screenshot indicator and plain-text excerpts', async () => {
    const ui = repo();
    ui.getRoom.mockResolvedValue(
      room({
        id: 'room-9',
        title: 'First chat',
        context: 'prior notes',
        turns: [
          turn({
            message: 'Look',
            answer: 'Noted',
            screenshotSha256: 'abc123',
            pages: [
              {
                url: 'https://example.com/a',
                text: 'Quoted <script>alert(1)</script>',
                truncated: true,
                fetchedAt: '2026-12-13T18:00:00.000Z',
              },
              {
                url: 'https://example.com/b',
                text: 'Second page',
                truncated: false,
                fetchedAt: '2026-12-13T18:01:00.000Z',
              },
            ],
          }),
        ],
      }),
    );
    await boot(ui);
    fireEvent.click(screen.getByRole('button', { name: /First chat/ }));
    expect(await screen.findByText('Screenshot included')).toBeTruthy();
    expect(screen.getByText('Page excerpts (2)')).toBeTruthy();
    expect(screen.queryByAltText('Screenshot preview')).toBeNull();
    const excerpts = document.querySelector('.rr-excerpts');
    expect(excerpts).toBeInstanceOf(HTMLDetailsElement);
    if (excerpts instanceof HTMLDetailsElement) {
      expect(excerpts.open).toBe(false);
    }
    const summary = excerpts?.querySelector('summary');
    expect(summary?.textContent).toContain('Page excerpts (2)');
    expect(summary?.textContent).toContain('https://example.com/a');
    expect(summary?.textContent).toContain('Excerpt truncated.');
    expect(summary?.textContent).toContain('https://example.com/b');
    expect(summary?.textContent).toContain('Not truncated.');
    expect(summary?.textContent).not.toContain('Quoted <script>');
    expect(summary?.textContent).not.toContain('Second page');
    expect(summary?.textContent).not.toContain('OCR');
    expect(summary?.textContent).not.toContain('PDF');
    expect(excerpts?.querySelector('script')).toBeNull();
    expect(excerpts?.querySelector('img')).toBeNull();
    expect(excerpts?.querySelector('a')).toBeNull();
    expect(excerpts?.textContent).toContain('<script>alert(1)</script>');
    expect(excerpts?.textContent).toContain('https://example.com/a');
    expect(excerpts?.textContent).toContain('Excerpt truncated.');
    expect(excerpts?.textContent).toContain('Second page');
    expect(screen.getByText('Noted')).toBeTruthy();
  });

  it('names format, page count, truncation, and OCR pages before the excerpt opens', async () => {
    const ui = repo();
    ui.getRoom.mockResolvedValue(
      room({
        id: 'room-9',
        title: 'First chat',
        turns: [
          turn({
            message: 'Sources',
            answer: 'Noted',
            pages: [
              sourcePage({
                url: 'https://example.com/scan.png',
                text: '<img src=x onerror=alert(1)>',
                truncated: false,
                fetchedAt: '2026-12-13T18:00:00.000Z',
                format: 'image',
                pageCount: 1,
                ocrPages: [1],
              }),
              sourcePage({
                url: 'https://example.com/note.json',
                text: '{"ok":true}',
                truncated: false,
                fetchedAt: '2026-12-13T18:01:00.000Z',
                format: 'text',
                pageCount: 3,
              }),
              sourcePage({
                url: 'https://example.com/page.html',
                text: '<b>visible</b>',
                truncated: true,
                fetchedAt: '2026-12-13T18:02:00.000Z',
                format: 'html',
              }),
              {
                url: 'https://example.com/<script>',
                text: 'plain',
                truncated: true,
                fetchedAt: '2026-12-13T18:03:00.000Z',
                format: '<img>',
                pageCount: -4,
                ocrPages: [0, -1],
              } as unknown as PageExcerpt,
            ],
          }),
        ],
      }),
    );
    await boot(ui);
    fireEvent.click(screen.getByRole('button', { name: /First chat/ }));
    expect(await screen.findByText('Noted')).toBeTruthy();
    expect(screen.getByText('Page excerpts (4)')).toBeTruthy();
    const details = document.querySelector('.rr-excerpts');
    expect(details).toBeInstanceOf(HTMLDetailsElement);
    if (details instanceof HTMLDetailsElement) {
      expect(details.open).toBe(false);
    }
    const summary = details?.querySelector('summary');
    const summaryText = summary?.textContent ?? '';
    expect(summaryText).toContain(
      'https://example.com/scan.png · Image · 1 page total · Not truncated. · OCR used on page 1. It can miss or misread text.',
    );
    expect(summaryText).toContain(
      'https://example.com/note.json · Text · 3 pages total · Not truncated.',
    );
    expect(summaryText).toContain(
      'https://example.com/page.html · HTML · Excerpt truncated.',
    );
    expect(summaryText).toContain(
      'https://example.com/<script> · Excerpt truncated.',
    );
    expect(summaryText).not.toContain('<img>');
    expect(summaryText).not.toContain('{"ok":true}');
    expect(summaryText).not.toMatch(/accurat|perfectly|exact transcription/i);
    expect(details?.querySelector('script')).toBeNull();
    expect(details?.querySelector('img')).toBeNull();
    expect(details?.querySelector('a')).toBeNull();
    expect(details?.querySelector('b')).toBeNull();
    expect(details?.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(details?.textContent).toContain('<b>visible</b>');
    const summaryNode = details?.querySelector('summary');
    if (summaryNode !== null && summaryNode !== undefined) {
      fireEvent.click(summaryNode);
    }
    if (details instanceof HTMLDetailsElement) {
      expect(details.open).toBe(true);
    }
  });

  it('keeps pasted and dropped screenshots in order and lets one be removed', async () => {
    const seen: TurnRequest[] = [];
    const ui = repo({
      getState: jest.fn().mockResolvedValue({
        models: ['local-model'],
        profileAvailable: true,
        rooms: [],
      }),
    });
    ui.streamChat.mockImplementation(async function* (body: TurnRequest) {
      seen.push(body);
      yield { type: 'start', id: 'room-shots' };
      yield {
        type: 'done',
        room: room({
          id: 'room-shots',
          turns: [turn({ message: body.message, answer: 'saw both' })],
        }),
      };
    });
    let n = 0;
    const codec = installCodec({
      create: (async () => {
        n += 1;
        const width = n === 1 ? 10 : 20;
        return { width, height: 8, close() {} } as ImageBitmap;
      }) as typeof createImageBitmap,
      bytesFor: (canvasWidth) => jpegBlob(canvasWidth === 10 ? 32 : 48),
    });
    try {
      await boot(ui);
      expect(
        pasteFiles([
          imageFile('a.png', 'image/png'),
          imageFile('b.webp', 'image/webp'),
        ]),
      ).toBe(false);
      expect(await screen.findByAltText('Screenshot preview 2')).toBeTruthy();
      expect(screen.getByText('2 of 4')).toBeTruthy();
      fireEvent.change(screen.getByLabelText('Message'), {
        target: { value: 'two shots' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));
      expect(await screen.findByText('saw both')).toBeTruthy();
      expect(seen[0]?.screenshots).toEqual([
        Buffer.from(jpegBytes(32)).toString('base64'),
        Buffer.from(jpegBytes(48)).toString('base64'),
      ]);
      expect(seen[0]?.screenshot).toBeUndefined();
      expect(screen.queryByAltText('Screenshot preview 1')).toBeNull();

      const composer = document.querySelector('.rr-composer');
      expect(composer).toBeInstanceOf(HTMLElement);
      if (composer === null) {
        throw new Error('composer missing');
      }
      fireEvent.drop(composer, {
        dataTransfer: {
          files: [
            imageFile('c.png', 'image/png'),
            imageFile('d.jpeg', 'image/jpeg'),
          ],
        },
      });
      expect(await screen.findByAltText('Screenshot preview 2')).toBeTruthy();
      fireEvent.click(
        screen.getByRole('button', { name: 'Remove screenshot 1' }),
      );
      expect(await screen.findByAltText('Screenshot preview')).toBeTruthy();
      expect(screen.queryByAltText('Screenshot preview 2')).toBeNull();
      expect(screen.getAllByRole('img')).toHaveLength(1);
    } finally {
      codec.restore();
    }
  });

  it('picks several files, ignores overflow, and keeps a good image after a bad one', async () => {
    const ui = repo();
    const codec = installCodec({ width: 30, height: 20 });
    try {
      await boot(ui);
      const input = screen.getByLabelText('Add screenshot') as HTMLInputElement;
      expect(input.multiple).toBe(true);
      pasteFile(imageFile('first.png', 'image/png'));
      expect(await screen.findByAltText('Screenshot preview')).toBeTruthy();
      pasteFile(imageFile('second.png', 'image/png'));
      expect(await screen.findByAltText('Screenshot preview 2')).toBeTruthy();

      fireEvent.change(input, {
        target: { files: [imageFile('anim.gif', 'image/gif')] },
      });
      expect((await screen.findByRole('alert')).textContent).toMatch(
        /PNG, JPEG, or WebP/,
      );
      expect(screen.getByAltText('Screenshot preview 1')).toBeTruthy();
      expect(screen.getByAltText('Screenshot preview 2')).toBeTruthy();

      fireEvent.click(
        screen.getByRole('button', { name: 'Remove screenshot 1' }),
      );
      fireEvent.click(
        screen.getByRole('button', { name: 'Remove screenshot' }),
      );
      expect(screen.queryByRole('img')).toBeNull();

      pasteFiles(
        [1, 2, 3, 4, 5].map((item) => imageFile(`n${item}.png`, 'image/png')),
      );
      expect(await screen.findByAltText('Screenshot preview 4')).toBeTruthy();
      expect(screen.getAllByRole('img')).toHaveLength(4);
      expect((await screen.findByRole('alert')).textContent).toMatch(
        /Only 4 screenshots/,
      );
      expect(screen.queryByAltText('Screenshot preview 5')).toBeNull();
    } finally {
      codec.restore();
    }
  });

  it('accepts a FileList from the picker', async () => {
    const ui = repo();
    const codec = installCodec({ width: 20, height: 12 });
    try {
      await boot(ui);
      const input = screen.getByLabelText('Add screenshot') as HTMLInputElement;
      const picked = imageFile('picked.png', 'image/png');
      const list = Object.create(FileList.prototype) as FileList;
      Object.defineProperty(list, 'length', { value: 2 });
      list.item = (index: number) => (index === 1 ? picked : null);
      Object.defineProperty(input, 'files', {
        configurable: true,
        value: list,
      });
      fireEvent.change(input);
      expect(await screen.findByAltText('Screenshot preview')).toBeTruthy();
      expect(list).toBeInstanceOf(FileList);

      fireEvent.click(
        screen.getByRole('button', { name: 'Remove screenshot' }),
      );
      fireEvent.change(input, {
        target: { files: [undefined, imageFile('next.png', 'image/png')] },
      });
      expect(await screen.findByAltText('Screenshot preview')).toBeTruthy();
    } finally {
      codec.restore();
    }
  });

  it('shows pasted paths and does not read them until Attach or a text-only send', async () => {
    const seen: TurnRequest[] = [];
    const ui = repo();
    const scroll = noticeScroll();
    ui.streamChat.mockImplementation(async function* (body: TurnRequest) {
      seen.push(body);
      yield { type: 'start', id: 'room-path' };
      yield {
        type: 'done',
        room: room({
          id: 'room-path',
          turns: [turn({ message: body.message, answer: 'text only' })],
        }),
      };
    });
    try {
      await boot(ui);
      const message = screen.getByLabelText('Message');
      const samples = [
        '/Users/russ/Desktop/shot.png',
        '~/Desktop/shot.png',
        'file:///Users/russ/Desktop/shot.png',
        '"/Users/russ/Desktop/Screen Shot.png"',
      ];
      for (const typed of samples) {
        fireEvent.change(message, { target: { value: typed } });
        const paths = messageImagePaths(typed);
        expect(paths.length).toBeGreaterThan(0);
        const files = screen.getByRole('region', { name: 'Local files' });
        for (const path of paths) {
          expect(within(files).getByText(path)).toBeTruthy();
          expect(
            screen.getByRole('button', { name: `Attach ${path}` }),
          ).toBeTruthy();
        }
      }
      expect(ui.readLocalImage).not.toHaveBeenCalled();
      expect(
        screen.getByText(/not a screenshot until you attach it/),
      ).toBeTruthy();

      const only = '/Users/russ/Desktop/shot.png';
      fireEvent.change(message, { target: { value: only } });
      scrollComposerDown();
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));
      expect(ui.streamChat).not.toHaveBeenCalled();
      const warning = screen.getByRole('region', { name: 'Unattached paths' });
      await waitFor(() => {
        expect(document.activeElement).toBe(warning);
      });
      expect(warning.tabIndex).toBe(-1);
      expect(
        scroll.calls.some(
          (call) => call.node === warning && call.block === 'start',
        ),
      ).toBe(true);
      expect(warning.textContent).toMatch(/will not open them/);
      expect(warning.textContent).toContain(only);
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));
      expect(ui.streamChat).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'Send text only' }));
      expect(await screen.findByText('text only')).toBeTruthy();
      expect(ui.readLocalImage).not.toHaveBeenCalled();
      expect(seen[0]?.message).toBe(only);
      expect(seen[0]?.screenshot).toBeUndefined();
      expect(seen[0]?.screenshots).toBeUndefined();
    } finally {
      scroll.restore();
    }
  });

  it('sends an already attached screenshot and leaves the other path as text', async () => {
    const seen: TurnRequest[] = [];
    const ui = repo();
    ui.readLocalImage.mockResolvedValue(
      new Blob([Uint8Array.from([1, 2, 3, 4])], { type: 'image/png' }),
    );
    ui.streamChat.mockImplementation(async function* (body: TurnRequest) {
      seen.push(body);
      yield { type: 'start', id: 'room-path' };
      yield {
        type: 'done',
        room: room({
          id: 'room-path',
          turns: [turn({ message: body.message, answer: 'kept the shot' })],
        }),
      };
    });
    const codec = installCodec({ width: 24, height: 16 });
    try {
      await boot(ui);
      const first = '/Users/russ/Desktop/one.png';
      const second = '/Users/russ/Desktop/two.png';
      const typed = `${first} ${second}`;
      fireEvent.change(screen.getByLabelText('Message'), {
        target: { value: typed },
      });
      expect(ui.readLocalImage).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: `Attach ${first}` }));
      expect(await screen.findByAltText('Screenshot preview')).toBeTruthy();
      expect(ui.readLocalImage).toHaveBeenCalledTimes(1);
      expect(ui.readLocalImage.mock.calls[0]?.[0]).toBe(first);
      expect(
        screen.getByRole('button', { name: `Attached ${first}` }),
      ).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));
      expect(ui.streamChat).not.toHaveBeenCalled();
      const warning = screen.getByRole('region', { name: 'Unattached paths' });
      expect(warning.textContent).toContain(second);
      expect(warning.textContent).not.toContain(first);
      fireEvent.click(screen.getByRole('button', { name: 'Send text only' }));
      expect(await screen.findByText('kept the shot')).toBeTruthy();
      expect(ui.readLocalImage).toHaveBeenCalledTimes(1);
      expect(seen[0]?.message).toBe(typed);
      expect(seen[0]?.screenshot?.startsWith('/9j/')).toBe(true);
      expect(seen[0]?.screenshots).toBeUndefined();
    } finally {
      codec.restore();
    }
  });

  it('attaches every pasted path in order and posts screenshots', async () => {
    const seen: TurnRequest[] = [];
    const ui = repo();
    ui.readLocalImage.mockResolvedValue(
      new Blob([Uint8Array.from([1, 2, 3, 4])], { type: 'image/png' }),
    );
    ui.streamChat.mockImplementation(async function* (body: TurnRequest) {
      seen.push(body);
      yield { type: 'start', id: 'room-path' };
      yield {
        type: 'done',
        room: room({
          id: 'room-path',
          turns: [turn({ message: body.message, answer: 'both files' })],
        }),
      };
    });
    const codec = installCodec({ width: 24, height: 16 });
    try {
      await boot(ui);
      const first = '/Users/russ/Desktop/one.png';
      const second = '/Users/russ/Desktop/two.webp';
      fireEvent.change(screen.getByLabelText('Message'), {
        target: { value: `${first}\n${second}` },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Attach all' }));
      expect(await screen.findByAltText('Screenshot preview 2')).toBeTruthy();
      expect(ui.readLocalImage.mock.calls.map((call) => call[0])).toEqual([
        first,
        second,
      ]);
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));
      expect(await screen.findByText('both files')).toBeTruthy();
      expect(ui.streamChat).toHaveBeenCalledTimes(1);
      expect(seen[0]?.screenshot).toBeUndefined();
      expect(seen[0]?.screenshots).toHaveLength(2);
      expect(seen[0]?.screenshots?.[0]?.startsWith('/9j/')).toBe(true);
      expect(seen[0]?.screenshots?.[1]?.startsWith('/9j/')).toBe(true);
    } finally {
      codec.restore();
    }
  });

  it('shows a local read error and does not send the path on its own', async () => {
    const ui = repo();
    ui.readLocalImage.mockRejectedValue(new Error('Not an image'));
    await boot(ui);
    const path = '/Users/russ/Desktop/shot.png';
    fireEvent.change(screen.getByLabelText('Message'), {
      target: { value: path },
    });
    expect(ui.readLocalImage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: `Attach ${path}` }));
    expect((await screen.findByRole('alert')).textContent).toContain(
      'Not an image',
    );
    expect(screen.queryByAltText('Screenshot preview')).toBeNull();
    expect(ui.streamChat).not.toHaveBeenCalled();
    expect(ui.readLocalImage).toHaveBeenCalledTimes(1);
  });

  it('drops an in-flight local read when the chat changes', async () => {
    const ui = repo();
    let signal: AbortSignal | undefined;
    ui.readLocalImage.mockImplementation(
      (_path: string, next?: AbortSignal) =>
        new Promise((_resolve, reject) => {
          signal = next;
          const fail = (): void => {
            reject(new DOMException('aborted', 'AbortError'));
          };
          if (next === undefined || next.aborted === true) {
            fail();
            return;
          }
          next.addEventListener('abort', fail);
        }),
    );
    await boot(ui);
    const path = '/Users/russ/Desktop/shot.png';
    fireEvent.change(screen.getByLabelText('Message'), {
      target: { value: path },
    });
    fireEvent.click(screen.getByRole('button', { name: `Attach ${path}` }));
    await waitFor(() => {
      expect(ui.readLocalImage).toHaveBeenCalledTimes(1);
    });
    fireEvent.click(screen.getByRole('button', { name: /First chat/ }));
    expect(await screen.findByText('prior notes')).toBeTruthy();
    expect(signal?.aborted).toBe(true);
    await act(async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
    });
    expect(screen.queryByAltText('Screenshot preview')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(ui.streamChat).not.toHaveBeenCalled();
  });

  it('sends screenshots without message text', async () => {
    const seen: TurnRequest[] = [];
    const ui = repo();
    ui.streamChat.mockImplementation(async function* (body: TurnRequest) {
      seen.push(body);
      yield { type: 'start', id: 'room-shot' };
      yield {
        type: 'done',
        room: room({
          id: 'room-shot',
          turns: [turn({ message: body.message, answer: 'image only' })],
        }),
      };
    });
    const codec = installCodec({ width: 20, height: 12 });
    try {
      await boot(ui);
      pasteFile(imageFile('only.png', 'image/png'));
      expect(await screen.findByAltText('Screenshot preview')).toBeTruthy();
      const send = screen.getByRole('button', {
        name: 'Send',
      }) as HTMLButtonElement;
      expect(send.disabled).toBe(false);
      fireEvent.click(send);
      expect(await screen.findByText('image only')).toBeTruthy();
      expect(seen[0]?.message).toBe('');
      expect(seen[0]?.screenshot?.startsWith('/9j/')).toBe(true);
      expect(seen[0]?.screenshots).toBeUndefined();
    } finally {
      codec.restore();
    }
  });

  it('confirms a suggested page before reading and keeps the draft', async () => {
    const older = 'https://example.com/older';
    const seen: TurnRequest[] = [];
    const ui = repo({
      getState: jest.fn().mockResolvedValue({
        models: ['local-model'],
        profileAvailable: true,
        rooms: [],
      }),
    });
    let ask = true;
    ui.streamChat.mockImplementation(async function* (body: TurnRequest) {
      seen.push(body);
      if (ask === true) {
        yield { type: 'link-request', links: [older], byModel: true };
        return;
      }
      yield { type: 'start', id: 'room-link' };
      yield {
        type: 'done',
        room: room({
          id: 'room-link',
          turns: [
            turn({
              message: body.message,
              answer: 'fetched',
              pages: [
                {
                  url: older,
                  text: 'Quoted page',
                  truncated: false,
                  fetchedAt: '2026-12-13T18:00:00.000Z',
                },
              ],
            }),
          ],
        }),
      };
    });
    const codec = installCodec({ width: 20, height: 12 });
    const scroll = noticeScroll();
    try {
      await boot(ui);
      pasteFile(imageFile('shot.png', 'image/png'));
      expect(await screen.findByAltText('Screenshot preview')).toBeTruthy();
      fireEvent.change(screen.getByLabelText('Message'), {
        target: { value: 'What next?' },
      });
      scrollComposerDown();
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));
      expect(
        await screen.findByRole('button', { name: 'Read and send' }),
      ).toBeTruthy();
      const card = screen.getByRole('region', { name: 'Confirm page reads' });
      await waitFor(() => {
        expect(document.activeElement).toBe(card);
      });
      expect(card.tabIndex).toBe(-1);
      expect(
        scroll.calls.some(
          (call) => call.node === card && call.block === 'start',
        ),
      ).toBe(true);
      expect(card.textContent).toContain(older);
      expect(card.textContent).toMatch(/A model asked to read these pages/);
      expect(card.textContent).toContain(
        'Public PDF, HTML, and text can be read.',
      );
      expect(card.textContent).toContain('total page count');
      expect(card.textContent).toContain('miss or misread text');
      expect(
        (screen.getByLabelText('Message') as HTMLTextAreaElement).value,
      ).toBe('What next?');
      expect(screen.getByAltText('Screenshot preview')).toBeTruthy();
      expect(screen.queryByRole('checkbox', { name: older })).toBeNull();
      await act(async () => {
        await new Promise((resolve) => {
          setTimeout(resolve, 20);
        });
      });
      expect(ui.streamChat).toHaveBeenCalledTimes(1);
      expect(seen[0]?.links).toBeUndefined();
      expect(seen[0]?.linkDecision).toBeUndefined();
      expect(seen[0]?.screenshot?.startsWith('/9j/')).toBe(true);

      ask = false;
      fireEvent.click(screen.getByRole('button', { name: 'Read and send' }));
      expect(await screen.findByText('Quoted page')).toBeTruthy();
      expect(screen.getByText('Page excerpt')).toBeTruthy();
      expect(ui.streamChat).toHaveBeenCalledTimes(2);
      expect(seen[1]?.linkDecision).toBe('approve');
      expect(seen[1]?.links).toEqual([older]);
      expect(seen[1]?.message).toBe('What next?');
      expect(seen[1]?.screenshot?.startsWith('/9j/')).toBe(true);
    } finally {
      scroll.restore();
      codec.restore();
    }
  });

  it('sends a manual read or skips fetching when the model did not ask', async () => {
    const older = 'https://example.com/docs';
    const seen: TurnRequest[] = [];
    const ui = repo({
      getState: jest.fn().mockResolvedValue({
        models: ['local-model'],
        profileAvailable: true,
        rooms: [],
      }),
    });
    let mode: 'ask' | 'manual' | 'skip-ask' | 'skip' = 'ask';
    ui.streamChat.mockImplementation(async function* (body: TurnRequest) {
      seen.push(body);
      if (mode === 'ask' || mode === 'skip-ask') {
        yield { type: 'link-request', links: [older], byModel: false };
        return;
      }
      yield { type: 'start', id: 'room-link' };
      yield {
        type: 'done',
        room: room({
          id: 'room-link',
          turns: [turn({ message: body.message, answer: 'sent' })],
        }),
      };
    });
    await boot(ui);
    fireEvent.change(screen.getByLabelText('Message'), {
      target: { value: `See ${older}` },
    });
    expect(
      (screen.getByRole('checkbox', { name: older }) as HTMLInputElement)
        .checked,
    ).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    const card = await screen.findByRole('region', {
      name: 'Confirm page reads',
    });
    expect(card.textContent).toMatch(/Read these pages before sending/);
    expect(card.textContent).toContain(older);
    expect(ui.streamChat).toHaveBeenCalledTimes(1);
    mode = 'manual';
    fireEvent.click(screen.getByRole('button', { name: 'Read and send' }));
    expect(await screen.findByText('sent')).toBeTruthy();
    expect(seen[1]?.linkDecision).toBe('manual');
    expect(seen[1]?.links).toEqual([older]);

    mode = 'skip-ask';
    fireEvent.change(screen.getByLabelText('Message'), {
      target: { value: `Again ${older}` },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(
      await screen.findByRole('button', { name: 'Send without fetching' }),
    ).toBeTruthy();
    expect(ui.streamChat).toHaveBeenCalledTimes(3);
    mode = 'skip';
    fireEvent.click(
      screen.getByRole('button', { name: 'Send without fetching' }),
    );
    expect(await screen.findByText(`Not fetched: ${older}`)).toBeTruthy();
    expect(seen[3]?.linkDecision).toBe('skip');
    expect(seen[3]?.links).toBeUndefined();
    expect(seen[3]?.message).toBe(`Again ${older}`);
  });

  it('cancels a page prompt when the draft changes and does not resend', async () => {
    const older = 'https://example.com/older';
    const ui = repo();
    ui.streamChat.mockImplementation(async function* () {
      yield { type: 'link-request', links: [older], byModel: true };
    });
    await boot(ui);
    const message = screen.getByLabelText('Message');
    fireEvent.change(message, { target: { value: 'What next?' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(
      await screen.findByRole('button', { name: 'Read and send' }),
    ).toBeTruthy();
    fireEvent.change(message, { target: { value: 'What next?!' } });
    expect(
      screen.queryByRole('region', { name: 'Confirm page reads' }),
    ).toBeNull();
    expect(ui.streamChat).toHaveBeenCalledTimes(1);

    fireEvent.change(message, { target: { value: 'What next?' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(
      await screen.findByRole('button', { name: 'Read and send' }),
    ).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Model'), {
      target: { value: 'other-model' },
    });
    expect(screen.queryByRole('button', { name: 'Read and send' })).toBeNull();
    expect(ui.streamChat).toHaveBeenCalledTimes(2);
  });

  it('cancels a page prompt when switching chats', async () => {
    const ui = repo();
    ui.streamChat.mockImplementation(async function* () {
      yield {
        type: 'link-request',
        links: ['https://example.com/older'],
        byModel: false,
      };
    });
    await boot(ui);
    fireEvent.change(screen.getByLabelText('Message'), {
      target: { value: 'What next?' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(
      await screen.findByRole('region', { name: 'Confirm page reads' }),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /First chat/ }));
    expect(await screen.findByText('prior notes')).toBeTruthy();
    expect(
      screen.queryByRole('region', { name: 'Confirm page reads' }),
    ).toBeNull();
    expect(ui.streamChat).toHaveBeenCalledTimes(1);
  });

  it('keeps the draft while pages are read and shows a failed read', async () => {
    const ui = repo();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    ui.streamChat.mockImplementation(async function* () {
      yield { type: 'reading', url: 'https://example.com/a' };
      yield { type: 'reading', url: 'https://example.com/b' };
      await gate;
      yield { type: 'error', message: 'Unavailable' };
    });
    const codec = installCodec({ width: 20, height: 12 });
    try {
      await boot(ui);
      fireEvent.change(screen.getByLabelText('Message'), {
        target: {
          value: 'Read https://example.com/a and https://example.com/b',
        },
      });
      fireEvent.click(
        screen.getByRole('checkbox', { name: 'https://example.com/a' }),
      );
      pasteFile(imageFile('shot.png', 'image/png'));
      expect(await screen.findByAltText('Screenshot preview')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));
      expect(
        await screen.findByText('Reading https://example.com/b'),
      ).toBeTruthy();
      const reading = screen.getByRole('list', { name: 'Pages being read' });
      expect(reading.textContent).toContain('https://example.com/a');
      expect(reading.textContent).toContain('https://example.com/b');
      expect(
        screen.getByRole('region', { name: 'Conversation' }).textContent,
      ).toContain(SOURCE_READ_NOTE);
      expect(document.querySelector('.rr-composer')?.textContent).toContain(
        SOURCE_READ_NOTE,
      );
      expect(
        (screen.getByLabelText('Message') as HTMLTextAreaElement).value,
      ).toBe('Read https://example.com/a and https://example.com/b');
      expect(screen.getByAltText('Screenshot preview')).toBeTruthy();
      await act(async () => {
        release();
      });
      expect((await screen.findByRole('alert')).textContent).toContain(
        'Unavailable',
      );
      expect(
        screen.getByText(
          'Failed while reading: https://example.com/a https://example.com/b',
        ),
      ).toBeTruthy();
      expect(
        (screen.getByLabelText('Message') as HTMLTextAreaElement).value,
      ).toBe('Read https://example.com/a and https://example.com/b');
      expect(
        (
          screen.getByRole('checkbox', {
            name: 'https://example.com/a',
          }) as HTMLInputElement
        ).checked,
      ).toBe(true);
      expect(screen.getByAltText('Screenshot preview')).toBeTruthy();
      expect(ui.getRoom).not.toHaveBeenCalled();
    } finally {
      codec.restore();
    }
  });

  it('shows PDF page count, truncation, and OCR pages while the read is in progress', async () => {
    const pdfUrl = 'https://example.com/file.pdf';
    const ui = repo({
      getState: jest.fn().mockResolvedValue({
        models: ['local-model'],
        profileAvailable: true,
        rooms: [],
      }),
    });
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    ui.streamChat.mockImplementation(async function* () {
      yield {
        type: 'reading',
        url: pdfUrl,
        format: 'pdf',
        pageCount: 14,
        truncated: true,
        ocrPages: [5, 2],
      } as RoomEvent;
      await gate;
      yield { type: 'start', id: 'room-pdf' };
      yield {
        type: 'done',
        room: room({
          id: 'room-pdf',
          turns: [
            turn({
              message: `Read ${pdfUrl}`,
              answer: 'fetched',
              pages: [
                sourcePage({
                  url: pdfUrl,
                  text: 'BODY-MARKER <script>alert(1)</script>',
                  truncated: true,
                  fetchedAt: '2026-12-13T18:00:00.000Z',
                  format: 'pdf',
                  pageCount: 14,
                  ocrPages: [2, 5],
                }),
              ],
            }),
          ],
        }),
      };
    });
    await boot(ui);
    fireEvent.change(screen.getByLabelText('Message'), {
      target: { value: `Read ${pdfUrl}` },
    });
    fireEvent.click(screen.getByRole('checkbox', { name: pdfUrl }));
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    const reading = await screen.findByRole('list', {
      name: 'Pages being read',
    });
    expect(screen.getByText(`Reading ${pdfUrl}`)).toBeTruthy();
    expect(reading.textContent).toContain(
      `${pdfUrl} · PDF · 14 pages total · Excerpt truncated. · OCR used on pages 2 and 5. It can miss or misread text.`,
    );
    expect(reading.textContent).not.toMatch(
      /accurat|perfectly|exact transcription/i,
    );
    const log = screen.getByRole('region', { name: 'Conversation' });
    expect(log.textContent).toContain(SOURCE_READ_NOTE);
    expect(log.textContent).toContain('14 pages total');
    expect(log.textContent).toContain(
      'OCR used on pages 2 and 5. It can miss or misread text.',
    );
    await act(async () => {
      release();
    });
    expect(await screen.findByText('fetched')).toBeTruthy();
    const details = document.querySelector('.rr-excerpts');
    expect(details).toBeInstanceOf(HTMLDetailsElement);
    if (details instanceof HTMLDetailsElement) {
      expect(details.open).toBe(false);
    }
    const summaryText = details?.querySelector('summary')?.textContent ?? '';
    expect(summaryText).toContain('Page excerpt');
    expect(summaryText).toContain(
      `${pdfUrl} · PDF · 14 pages total · Excerpt truncated. · OCR used on pages 2 and 5. It can miss or misread text.`,
    );
    expect(summaryText).not.toContain('BODY-MARKER');
    expect(details?.textContent).toContain(
      'BODY-MARKER <script>alert(1)</script>',
    );
    expect(details?.querySelector('script')).toBeNull();
    expect(details?.querySelector('img')).toBeNull();
  });

  it('shows a screenshot count from hashes and still shows an older hash', async () => {
    const ui = repo();
    ui.getRoom.mockResolvedValue(
      room({
        id: 'room-9',
        title: 'First chat',
        turns: [
          turn({
            message: 'Legacy',
            answer: 'Old',
            screenshotSha256: 'abc123',
          }),
          turn({
            message: 'Pair',
            answer: 'Two',
            screenshotSha256: 'ignored',
            screenshotHashes: ['aa', 'bb'],
          }),
          turn({
            message: 'Single',
            answer: 'One',
            screenshotHashes: ['aa'],
          }),
          turn({
            message: 'Fallback',
            answer: 'Back',
            screenshotHashes: [],
            screenshotSha256: 'abc123',
          }),
        ],
      }),
    );
    await boot(ui);
    fireEvent.click(screen.getByRole('button', { name: /First chat/ }));
    expect(await screen.findByText('2 screenshots included')).toBeTruthy();
    expect(screen.getAllByText('Screenshot included')).toHaveLength(3);
    const pair = screen.getByText('Pair').closest('article');
    expect(pair?.textContent).toContain('2 screenshots included');
    expect(pair?.textContent).not.toContain('Screenshot included');
  });
});

describe('source read labels', () => {
  it('states page count, truncation, and OCR limits without grading accuracy', () => {
    const pdf = shownSource({
      url: 'https://example.com/a.pdf',
      text: '<script>alert(1)</script>',
      truncated: true,
      fetchedAt: '2026-12-13T18:00:00.000Z',
      format: 'pdf',
      pageCount: 14,
      ocrPages: [5, 2, 5],
    });
    expect(pdf?.text).toBe('<script>alert(1)</script>');
    expect(sourceStatusLabel(pdf ?? { url: '' })).toBe(
      'https://example.com/a.pdf · PDF · 14 pages total · Excerpt truncated. · OCR used on pages 2 and 5. It can miss or misread text.',
    );
    expect(sourceFactLabel(pdf ?? {})).not.toMatch(
      /accurat|perfectly|exact transcription/i,
    );

    const image = shownSource({
      url: 'https://example.com/a.png',
      text: 'maybe',
      truncated: false,
      fetchedAt: '2026-12-13T18:00:00.000Z',
      format: 'image',
      pageCount: 1,
      ocrPages: [1],
    });
    expect(sourceFactLabel(image ?? {})).toBe(
      'Image · 1 page total · Not truncated. · OCR used on page 1. It can miss or misread text.',
    );
    const imageOnly = shownSource({
      url: 'https://example.com/a.png',
      text: 'maybe',
      truncated: false,
      fetchedAt: '2026-12-13T18:00:00.000Z',
      format: 'image',
    });
    expect(sourceFactLabel(imageOnly ?? {})).toBe(
      'Image · Not truncated. · OCR used on this image. It can miss or misread text.',
    );

    const html = shownSource({
      url: 'https://example.com/a',
      text: 'Hi',
      truncated: true,
      fetchedAt: '2026-12-13T18:00:00.000Z',
      format: 'html',
    });
    expect(sourceFactLabel(html ?? {})).toBe('HTML · Excerpt truncated.');

    const text = shownSource({
      url: 'https://example.com/a',
      text: '{}',
      truncated: false,
      fetchedAt: '2026-12-13T18:00:00.000Z',
      format: 'text',
      pageCount: 3,
    });
    expect(sourceFactLabel(text ?? {})).toBe(
      'Text · 3 pages total · Not truncated.',
    );

    const many = [
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21,
    ];
    const longOcr = shownSource({
      url: 'https://example.com/a.pdf',
      text: 'x',
      truncated: true,
      fetchedAt: '2026-12-13T18:00:00.000Z',
      format: 'pdf',
      ocrPages: many,
    });
    expect(sourceFactLabel(longOcr ?? {})).toContain(
      '1 more page was also reported.',
    );
    expect(sourceFactLabel(longOcr ?? {})).toContain(
      'It can miss or misread text.',
    );
    expect(sourceFactLabel(longOcr ?? {})).not.toContain('page 21');
  });

  it('drops malformed metadata and keeps a legacy excerpt', () => {
    expect(shownSource({ url: 'https://example.com/a' })).toBeNull();
    expect(shownSource(null)).toBeNull();
    const legacy = shownSource({
      url: 'https://example.com/a',
      text: 'Hi',
      truncated: false,
      fetchedAt: '2026-12-13T18:00:00.000Z',
    });
    expect(sourceFactLabel(legacy ?? {})).toBe('Not truncated.');
    expect(legacy?.format).toBeUndefined();
    expect(legacy?.pageCount).toBeUndefined();
    expect(legacy?.ocrPages).toBeUndefined();

    const messy = shownSource({
      url: 'https://example.com/a',
      text: 'Hi',
      truncated: true,
      fetchedAt: 't',
      format: '<img src=x>',
      pageCount: 1.2,
      ocrPages: [-1, 0, '2', 4],
      secret: 'hidden',
    });
    expect(messy?.format).toBeUndefined();
    expect(messy?.pageCount).toBeUndefined();
    expect(messy?.ocrPages).toEqual([4]);
    expect(sourceFactLabel(messy ?? {})).toBe(
      'Excerpt truncated. · OCR used on page 4. It can miss or misread text.',
    );
    expect(messy).not.toHaveProperty('secret');

    const read = readingStatus({
      url: 'https://example.com/a',
      format: 'text',
      secret: 'nope',
    });
    expect(read).toEqual({ url: 'https://example.com/a', format: 'text' });
    expect(read).not.toHaveProperty('secret');

    const first = { url: 'https://example.com/a', format: 'pdf' as const };
    const second = readingStatus({
      url: 'https://example.com/a',
      pageCount: 8,
      truncated: false,
    });
    expect(withReadingUpdate([first], second ?? { url: '' })).toEqual([
      {
        url: 'https://example.com/a',
        format: 'pdf',
        pageCount: 8,
        truncated: false,
      },
    ]);
  });
});

describe('ReadyRoomMarkdown', () => {
  it('keeps paragraphs and links, and does not load images or scripts', () => {
    const { container } = render(
      createElement(ReadyRoomMarkdown, {
        markdown: [
          'First paragraph.',
          '',
          'Second paragraph.',
          '',
          'See [docs](https://example.com/prd)',
          '',
          '![diagram](https://evil.test/a.png)',
          '',
          '[click](javascript:alert(1))',
          '',
          '[offsite](//evil.test/a)',
          '',
          'Hello <script>alert(1)</script>',
        ].join('\n'),
      }),
    );

    const paragraphs = container.querySelectorAll('.rr-answer p');
    expect(paragraphs[0]?.textContent).toBe('First paragraph.');
    expect(paragraphs[1]?.textContent).toBe('Second paragraph.');
    const docs = screen.getByRole('link', { name: 'docs' });
    expect(docs.getAttribute('href')).toBe('https://example.com/prd');
    expect(docs.getAttribute('rel')).toContain('noreferrer');
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('script')).toBeNull();
    expect(container.innerHTML).not.toContain('https://evil.test');
    expect(container.innerHTML).not.toContain('javascript:');
    expect(container.innerHTML).not.toContain('//evil.test');
    expect(screen.getByText('diagram').tagName).toBe('SPAN');
  });
});
