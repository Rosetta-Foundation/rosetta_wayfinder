import 'reflect-metadata';
import { Container } from 'inversify';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { ROOM_TOKENS as T } from './tokens';
import type { ServerConfig } from './types';
import {
  LocalRepository,
  type ILocalRepository,
} from './repositories/local.repository';
import {
  RuntimeRepository,
  type IRuntimeRepository,
} from './repositories/runtime.repository';
import {
  OllamaRepository,
  type IInferenceRepository,
} from './repositories/ollama.repository';
import { RoomService, type IRoomService } from './room.service';
import { RoomHandler, type IRoomHandler } from './room.handler';
import {
  PageRepository,
  type IPageRepository,
} from './repositories/page.repository';
import {
  DocumentRepository,
  type IDocumentRepository,
} from './repositories/document.repository';
import {
  ImageRepository,
  type IImageRepository,
} from './repositories/image.repository';
import { ImageService, type IImageService } from './image.service';

const container = new Container();
const home = homedir();
const testing = process.env.READY_ROOM_TEST === '1';
const port = Number(process.env.READY_ROOM_PORT ?? (testing ? 4188 : 4178));
const config: ServerConfig = {
  port,
  home,
  path: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
  ollamaUrl: testing ? 'http://127.0.0.1:11440' : 'http://127.0.0.1:11439',
  storage: resolve(
    home,
    '.local/share/rosetta/ready-room',
    testing ? 'synthetic-tests' : 'chats',
  ),
  assets: resolve('.ready-room', testing ? 'test-client' : 'client'),
  profilePath:
    process.env.READY_ROOM_PROFILE ??
    resolve('../.cursor/rules/personal-agent.mdc'),
};
container.bind<ServerConfig>(T.Config).toConstantValue(config);
container.bind<ILocalRepository>(T.Storage).to(LocalRepository);
container.bind<IRuntimeRepository>(T.Runtime).to(RuntimeRepository);
container.bind<IInferenceRepository>(T.Inference).to(OllamaRepository);
container
  .bind<string>(T.DocumentReader)
  .toConstantValue(resolve('.ready-room', 'read-document'));
container.bind<IDocumentRepository>(T.Documents).to(DocumentRepository);
container.bind<IPageRepository>(T.Pages).to(PageRepository);
container.bind<IImageRepository>(T.Images).to(ImageRepository);
container.bind<IImageService>(T.ImageService).to(ImageService);
container.bind<IRoomService>(T.Service).to(RoomService).inSingletonScope();
container.bind<IRoomHandler>(T.Handler).to(RoomHandler);
await container.get<IRoomHandler>(T.Handler).start();
