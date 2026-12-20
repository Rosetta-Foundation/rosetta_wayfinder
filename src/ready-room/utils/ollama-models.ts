import type { LocalModel } from '../types';
import {
  OLLAMA_INVALID_LIST_MESSAGE,
  OllamaRepositoryError,
} from './ollama-errors';

/**
 * Largest installed weight reported by `/api/tags` `size` that a ready-room
 * local model may have. Forty-five billion bytes (45e9). Larger rows and
 * zero-byte rows are omitted.
 */
export const MAX_LOCAL_MODEL_BYTES = 45_000_000_000;

/**
 * Selects installed local models from an Ollama 0.40 `/api/tags` payload.
 *
 * Skips cloud stubs: a non-empty `remote_model` or `remote_host`, or a name
 * that uses Ollama's cloud source syntax (`:cloud`, a `-cloud` / `_cloud`
 * segment). `cloudless` is not a cloud marker. Digest and name are copied
 * through; template text and other tag fields are dropped.
 *
 * @throws OllamaRepositoryError when the payload is not a model list. A bad
 * entry is skipped so one cloud stub cannot hide the local rows.
 */
export function selectLocalModels(payload: unknown): LocalModel[] {
  const record = asRecord(payload);
  if (record === null) {
    throw new OllamaRepositoryError(
      'invalid_list',
      OLLAMA_INVALID_LIST_MESSAGE,
    );
  }
  const models = unknownEntries(record['models']);
  if (models === null) {
    throw new OllamaRepositoryError(
      'invalid_list',
      OLLAMA_INVALID_LIST_MESSAGE,
    );
  }
  const selected: LocalModel[] = [];
  for (const entry of models) {
    const local = toLocalModel(entry);
    if (local !== null) {
      selected.push(local);
    }
  }
  return selected;
}

function unknownEntries(value: unknown): unknown[] | null {
  if (Array.isArray(value) === false) {
    return null;
  }
  const entries: unknown[] = [];
  for (const entry of value) {
    entries.push(entry);
  }
  return entries;
}

function toLocalModel(entry: unknown): LocalModel | null {
  const record = asRecord(entry);
  if (record === null) {
    return null;
  }
  if (hasRemoteIdentity(record['remote_model'])) {
    return null;
  }
  if (hasRemoteIdentity(record['remote_host'])) {
    return null;
  }
  const name = readName(record['name'], record['model']);
  if (name === null || isCloudLabel(name)) {
    return null;
  }
  const alternate = readPlainString(record['model']);
  if (alternate !== null && isCloudLabel(alternate)) {
    return null;
  }
  if (isLocalWeight(record['size']) === false) {
    return null;
  }
  const digest = readDigest(record['digest']);
  if (digest === null) {
    return null;
  }
  return { name, digest };
}

function readName(name: unknown, model: unknown): string | null {
  const primary = readPlainString(name);
  if (primary !== null) {
    return primary;
  }
  return readPlainString(model);
}

function readPlainString(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0) {
    return null;
  }
  if (value.trim().length === 0) {
    return null;
  }
  return value;
}

function readDigest(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  return trimmed;
}

function isLocalWeight(size: unknown): boolean {
  if (typeof size !== 'number' || Number.isSafeInteger(size) === false) {
    return false;
  }
  if (size <= 0 || size > MAX_LOCAL_MODEL_BYTES) {
    return false;
  }
  return true;
}

/**
 * True when a non-empty remote identity is present. Blank strings are the
 * JSON zero value for a local manifest and are not cloud.
 */
function hasRemoteIdentity(value: unknown): boolean {
  if (value === undefined || value === null) {
    return false;
  }
  if (typeof value === 'string') {
    return value.trim().length > 0;
  }
  return true;
}

/**
 * Cloud source markers from Ollama 0.40 model refs, plus the same tokens
 * split on `:` and `/`. A segment equal to `cloud`, ending in `-cloud` or
 * `_cloud`, or starting with `cloud-` / `cloud_` is remote. `cloudless` is
 * kept.
 */
export function isCloudLabel(name: string): boolean {
  const segments = name.trim().toLowerCase().split(/[:/]/);
  for (const segment of segments) {
    if (segment.length === 0) {
      continue;
    }
    if (segment === 'cloud') {
      return true;
    }
    if (segment.endsWith('-cloud') || segment.endsWith('_cloud')) {
      return true;
    }
    if (segment.startsWith('cloud-') || segment.startsWith('cloud_')) {
      return true;
    }
  }
  return false;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}
