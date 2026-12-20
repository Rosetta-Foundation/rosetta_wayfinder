import { inject, injectable } from 'inversify';
import { spawn, type ChildProcess } from 'node:child_process';
import { ROOM_TOKENS } from '../tokens';
import type { ServerConfig } from '../types';
import { OLLAMA_NUM_CTX } from '../utils/ollama-chat';

export interface IRuntimeRepository {
  start(onExit: () => void): Promise<void>;
  stop(): void;
}

/**
 * Own an isolated Ollama listener. Never attach to the desktop daemon or
 * inherit API keys, proxy settings or request logging from the parent.
 * `OLLAMA_CONTEXT_LENGTH` matches chat `num_ctx` so a page proposal and
 * the following generation reuse one loaded context.
 */
@injectable()
export class RuntimeRepository implements IRuntimeRepository {
  private child?: ChildProcess;
  constructor(
    @inject(ROOM_TOKENS.Config) private readonly _config: ServerConfig,
  ) {}

  /** Fail closed unless this child confirms the expected listener and offline mode. */
  start(onExit: () => void): Promise<void> {
    const host = new URL(this._config.ollamaUrl).host;
    const child = spawn('ollama', ['serve'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: this._config.path,
        HOME: this._config.home,
        OLLAMA_HOST: host,
        OLLAMA_NO_CLOUD: '1',
        OLLAMA_NOPRUNE: '1',
        OLLAMA_CONTEXT_LENGTH: String(OLLAMA_NUM_CTX),
        OLLAMA_MAX_LOADED_MODELS: '1',
        OLLAMA_NUM_PARALLEL: '1',
        OLLAMA_DEBUG_LOG_REQUESTS: '0',
      },
    });
    this.child = child;
    return new Promise((resolve, reject) => {
      let ready = false;
      let startup = '';
      const fail = () => {
        clearTimeout(timeout);
        this.stop();
        reject(
          Error(
            `Cannot start offline Ollama on ${host}. Check Ollama and whether the room is already running.`,
          ),
        );
      };
      const timeout = setTimeout(fail, 15000);
      const inspect = (chunk: Buffer) => {
        if (ready) return;
        startup = (startup + chunk.toString()).slice(-32768);
        if (
          startup.includes('Ollama cloud disabled: true') &&
          startup.includes(`Listening on ${host} `)
        ) {
          ready = true;
          clearTimeout(timeout);
          startup = '';
          resolve();
        }
      };
      child.stdout.on('data', inspect);
      child.stderr.on('data', inspect);
      child.once('error', fail);
      child.once('exit', () => {
        this.child = undefined;
        if (ready) onExit();
        else fail();
      });
    });
  }

  /** Stop only the daemon started for this room. */
  stop() {
    this.child?.kill('SIGTERM');
  }
}
