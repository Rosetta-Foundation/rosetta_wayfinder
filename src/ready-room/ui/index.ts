import 'reflect-metadata';
import { StrictMode, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Container } from 'inversify';
import { ReadyRoomApp } from './app';
import {
  BrowserRoomRepository,
  type IReadyRoomRepository,
} from './room.repository';
import { ReadyRoomHandler, type IReadyRoomHandler } from './room.handler';
import { ReadyRoomService, type IReadyRoomService } from './room.service';
import { READY_ROOM_TOKENS } from './tokens';
import './styles.css';

/**
 * Composition root for the Ready Room page. Wires the browser repository,
 * turn service, and handler, then mounts the screen. No turn rules live here.
 */
const container = new Container();
container
  .bind<IReadyRoomRepository>(READY_ROOM_TOKENS.ReadyRoomRepository)
  .to(BrowserRoomRepository);
container
  .bind<IReadyRoomService>(READY_ROOM_TOKENS.ReadyRoomService)
  .to(ReadyRoomService);
container
  .bind<IReadyRoomHandler>(READY_ROOM_TOKENS.ReadyRoomHandler)
  .to(ReadyRoomHandler);

const handler = container.get<IReadyRoomHandler>(
  READY_ROOM_TOKENS.ReadyRoomHandler,
);

if (typeof document !== 'undefined') {
  const rootElement = document.getElementById('root');
  if (rootElement !== null) {
    createRoot(rootElement).render(
      createElement(StrictMode, null, createElement(ReadyRoomApp, { handler })),
    );
  }
}
