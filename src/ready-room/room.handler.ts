import { inject, injectable } from 'inversify';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { once } from 'node:events';
import {
  LOCAL_IMAGE_BYTE_CAP,
  LOCAL_IMAGE_ERROR,
  type IImageService,
} from './image.service';
import type { IRoomService } from './room.service';
import type { IRuntimeRepository } from './repositories/runtime.repository';
import { ROOM_TOKENS } from './tokens';
import type { ServerConfig } from './types';
import {
  imageSignatureMatches,
  type ImageMediaType,
} from './utils/image-paths';

/**
 * Four 3 MiB JPEG binaries, each base64-encoded to 4 MiB, plus the text
 * envelope. One image used to be 4 MiB of base64.
 */
export const CHAT_REQUEST_BYTE_CAP = 16 * 1024 * 1024 + 100000;

/** One `{path}` document. Not an image body. */
export const LOCAL_IMAGE_REQUEST_BYTE_CAP = 8192;

export interface IRoomHandler {
  start(): Promise<void>;
  handle(req: IncomingMessage, res: ServerResponse): Promise<void>;
}

/**
 * Local browser transport for the Ready Room.
 *
 * Same-origin checks only. No CORS allowlist and no external listener.
 * A path written in chat is not opened. `/api/local-image` reads one path
 * after the browser posts it, and only returns PNG, JPEG, or WebP bytes.
 */
@injectable()
export class RoomHandler implements IRoomHandler {
  constructor(
    @inject(ROOM_TOKENS.Config) private readonly _config: ServerConfig,
    @inject(ROOM_TOKENS.Service) private readonly _service: IRoomService,
    @inject(ROOM_TOKENS.Runtime) private readonly _runtime: IRuntimeRepository,
    @inject(ROOM_TOKENS.ImageService)
    private readonly _images: IImageService,
  ) {}

  /** Bind only after offline startup. Shut down the pair together. */
  async start() {
    const server = createServer((req, res) => {
      void this.handle(req, res);
    });
    const stop = () => {
      server.close();
      server.closeAllConnections();
      this._runtime.stop();
    };
    for (const signal of ['SIGINT', 'SIGHUP', 'SIGTERM'])
      process.once(signal, stop);
    try {
      await this._runtime.start(stop);
      server.listen(this._config.port, '127.0.0.1');
      await once(server, 'listening');
      console.log(
        `Ready Room: http://127.0.0.1:${this._config.port}/  (Ctrl+C to stop)`,
      );
    } catch {
      stop();
      throw Error(
        'Could not start the Ready Room. Check that Ollama is installed, cloud disabling is supported and both local ports are free.',
      );
    }
  }

  /** A disconnected browser stops inference. Never return exception details or source paths. */
  async handle(req: IncomingMessage, res: ServerResponse) {
    const url = req.url ?? '';
    const host = `127.0.0.1:${this._config.port}`;
    res.setHeader('Cache-Control', 'no-store');
    // Merely showing a quoted hostname should not trigger speculative lookups.
    res.setHeader('X-DNS-Prefetch-Control', 'off');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    const json = (value: unknown, status = 200) => {
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(JSON.stringify(value));
    };
    const origin = req.headers.origin;
    const site = req.headers['sec-fetch-site'];
    if (
      req.headers.host !== host ||
      (origin !== undefined && origin !== `http://${host}`) ||
      (url.startsWith('/api/') && site !== undefined && site !== 'same-origin')
    ) {
      return json({ error: 'Local access only.' }, 403);
    }
    try {
      if (req.method === 'POST' && url === '/api/chat') {
        if (
          origin !== `http://${host}` ||
          req.headers['content-type']?.split(';')[0] !== 'application/json'
        ) {
          return json({ error: 'Expected same-origin JSON.' }, 403);
        }
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > CHAT_REQUEST_BYTE_CAP)
            return json({ error: 'Request too large.' }, 413);
          chunks.push(chunk);
        }
        let input: unknown;
        try {
          input = JSON.parse(Buffer.concat(chunks).toString());
        } catch {
          return json({ error: 'Invalid JSON.' }, 400);
        }
        const abort = new AbortController();
        res.once('close', () => abort.abort());
        res.writeHead(200, {
          'Content-Type': 'application/x-ndjson; charset=utf-8',
        });
        await this._service.chat(
          input,
          (event) => {
            if (!res.destroyed) res.write(JSON.stringify(event) + '\n');
          },
          abort.signal,
        );
        res.end();
        return;
      }
      if (url === '/api/local-image') {
        if (req.method !== 'POST')
          return json({ error: 'Unsupported method.' }, 405);
        const contentType = req.headers['content-type'];
        const media =
          typeof contentType === 'string' ? contentType.split(';')[0] : '';
        if (origin !== `http://${host}` || media !== 'application/json') {
          return json({ error: 'Expected same-origin JSON.' }, 403);
        }
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > LOCAL_IMAGE_REQUEST_BYTE_CAP)
            return json({ error: 'Request too large.' }, 413);
          chunks.push(chunk);
        }
        let input: unknown;
        try {
          input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          return json({ error: 'Invalid JSON.' }, 400);
        }
        const requested = requestedPath(input);
        if (requested === null) return json({ error: 'Invalid request.' }, 400);
        try {
          const opened = await this._images.open(requested);
          if (opened.ok === false) {
            return json({ error: LOCAL_IMAGE_ERROR }, 404);
          }
          const preview = previewType(
            opened.image.mediaType,
            opened.image.bytes,
          );
          if (preview === null) return json({ error: LOCAL_IMAGE_ERROR }, 404);
          res.setHeader('Content-Disposition', 'inline');
          res.writeHead(200, { 'Content-Type': preview });
          res.end(opened.image.bytes);
        } catch {
          if (res.headersSent === false) {
            return json({ error: LOCAL_IMAGE_ERROR }, 500);
          }
        }
        return;
      }
      if (req.method !== 'GET')
        return json({ error: 'Unsupported method.' }, 405);
      if (url === '/api/state') return json(await this._service.state());
      const match = /^\/api\/rooms\/([a-f0-9-]+)(\/export)?$/.exec(url);
      if (match !== null) {
        const room = await this._service.open(match[1]);
        if (room === null) return json({ error: 'Chat not found.' }, 404);
        if (match[2] !== undefined)
          res.setHeader(
            'Content-Disposition',
            `attachment; filename="ready-room-${room.id}.json"`,
          );
        return json(room);
      }
      const asset = await this._service.asset(url);
      if (asset === null) return json({ error: 'Not found.' }, 404);
      res.setHeader(
        'Content-Type',
        url.endsWith('.js')
          ? 'text/javascript'
          : url.endsWith('.css')
            ? 'text/css'
            : 'text/html; charset=utf-8',
      );
      res.end(asset);
    } catch {
      const error =
        'Local service error. Check that the room is running and the chat directory is writable.';
      if (!res.headersSent) return json({ error }, 500);
      if (!res.destroyed)
        res.end(JSON.stringify({ type: 'error', message: error }) + '\n');
    }
  }
}

function requestedPath(input: unknown): string | null {
  if (typeof input !== 'object' || input === null) return null;
  if (Array.isArray(input) === true) return null;
  const path = (input as { path?: unknown }).path;
  if (typeof path !== 'string') return null;
  return path;
}

function asMediaType(value: string): ImageMediaType | null {
  if (
    value === 'image/png' ||
    value === 'image/jpeg' ||
    value === 'image/webp'
  ) {
    return value;
  }
  return null;
}

function previewType(mediaType: string, bytes: Buffer): ImageMediaType | null {
  if (bytes.length < 1 || bytes.length > LOCAL_IMAGE_BYTE_CAP) return null;
  const media = asMediaType(mediaType);
  if (media === null) return null;
  if (imageSignatureMatches(bytes, media) === false) return null;
  return media;
}
