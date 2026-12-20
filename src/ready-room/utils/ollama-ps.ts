/**
 * Best-effort resident size from `GET /api/ps`.
 *
 * Prefers the process `size` (total allocation) and falls back to
 * `size_vram`. A digest match wins over a name match. Failure to find a
 * positive byte count returns undefined so a missing process list cannot
 * fail a completed turn.
 */
export function memoryBytesFromPs(
  payload: unknown,
  model: string,
  digest: string,
): number | undefined {
  const record = asRecord(payload);
  if (record === null) {
    return undefined;
  }
  const listed = record['models'];
  if (Array.isArray(listed) === false) {
    return undefined;
  }
  const models: unknown[] = [];
  for (const entry of listed) {
    models.push(entry);
  }
  let nameMatch: number | undefined;
  for (const entry of models) {
    const row = asRecord(entry);
    if (row === null) {
      continue;
    }
    const bytes = allocationBytes(row['size'], row['size_vram']);
    if (bytes === undefined) {
      continue;
    }
    const rowDigest = typeof row['digest'] === 'string' ? row['digest'] : '';
    if (rowDigest.length > 0 && digestKey(rowDigest) === digestKey(digest)) {
      return bytes;
    }
    if (nameMatch !== undefined) {
      continue;
    }
    const rowName = rowLabel(row);
    if (rowName === model) {
      nameMatch = bytes;
    }
  }
  return nameMatch;
}

function allocationBytes(size: unknown, sizeVram: unknown): number | undefined {
  if (isByteCount(size)) {
    return size;
  }
  if (isByteCount(sizeVram)) {
    return sizeVram;
  }
  return undefined;
}

function isByteCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function rowLabel(row: Record<string, unknown>): string {
  if (typeof row['name'] === 'string' && row['name'].length > 0) {
    return row['name'];
  }
  if (typeof row['model'] === 'string') {
    return row['model'];
  }
  return '';
}

function digestKey(digest: string): string {
  const trimmed = digest.trim().toLowerCase();
  const prefix = 'sha256:';
  if (trimmed.startsWith(prefix)) {
    return trimmed.slice(prefix.length);
  }
  return trimmed;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}
