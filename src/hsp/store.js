// Named snapshot registry backed by a directory of immutable HSPK files.
// Every successful load is fully decoded and its graph built BEFORE the
// registry or disk is touched, so a bad package leaves PID and loaded items
// unchanged. Files are written atomically (temp + rename) and survive restart.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { HspFormatError } from './format.js';
import { loadGraphFromPackage } from './load.js';

export const DEFAULT_VOLUME_LIMIT = 16 * 1024 * 1024; // 16 MiB

export class StoreError extends Error {
  constructor(code, reason, status = 422) {
    super(reason);
    this.name = 'StoreError';
    this.code = code;
    this.status = status;
  }
}

export function validateName(name) {
  if (typeof name !== 'string') {
    throw new StoreError('BAD_PARAM', 'snapshot name must be a string');
  }
  const chars = [...name];
  if (chars.length === 0) {
    throw new StoreError('EMPTY_NAME', 'snapshot name must not be empty');
  }
  if (chars.length > 128) {
    throw new StoreError('BAD_PARAM', 'snapshot name must be at most 128 characters');
  }
  if (/[\x00-\x1f\x7f]/.test(name)) {
    throw new StoreError('BAD_PARAM', 'snapshot name must not contain control characters');
  }
  return name;
}

// Reversible, filesystem-safe filename for an arbitrary UTF-8 name.
export function nameToFileName(name) {
  const b64 = Buffer.from(name, 'utf8').toString('base64url');
  return `n_${b64}.hsp`;
}

export function fileNameToName(fileName) {
  const m = /^n_([A-Za-z0-9_-]+)\.hsp$/.exec(fileName);
  if (!m) return null;
  try {
    return Buffer.from(m[1], 'base64url').toString('utf8');
  } catch {
    return null;
  }
}

export class SnapshotStore {
  constructor({ dataDir, volumeLimitBytes = DEFAULT_VOLUME_LIMIT, decodeLimits = {}, logger = console } = {}) {
    this.dataDir = dataDir;
    this.volumeLimitBytes = volumeLimitBytes;
    this.decodeLimits = decodeLimits;
    this.logger = logger;
    /** @type {Map<string, SnapshotEntry>} */
    this.entries = new Map();
    this.diskBytes = 0;
    this.startedAt = Date.now();
  }

  async init() {
    await fs.promises.mkdir(this.dataDir, { recursive: true, mode: 0o755 });
    const dirents = await fs.promises.readdir(this.dataDir, { withFileTypes: true });
    for (const d of dirents) {
      if (!d.isFile()) continue;
      const name = fileNameToName(d.name);
      if (name === null) continue; // temp/quarantine/other files ignored
      const file = path.join(this.dataDir, d.name);
      try {
        const raw = await fs.promises.readFile(file);
        const graph = await loadGraphFromPackage(raw, this.decodeLimits);
        this.entries.set(name, {
          name,
          fileName: d.name,
          raw,
          graph,
          loadedAt: Date.now(),
          source: 'disk',
        });
        this.diskBytes += raw.length;
      } catch (err) {
        this.logger.error?.(`[store] failed to load persisted snapshot ${d.name}: ${err.code ?? err.name} ${err.message}`);
        try {
          const qdir = path.join(this.dataDir, 'quarantine');
          await fs.promises.mkdir(qdir, { recursive: true });
          await fs.promises.rename(file, path.join(qdir, `${d.name}.${Date.now()}.bad`));
        } catch { /* best effort */ }
      }
    }
    this.logger.info?.(`[store] ready: ${this.entries.size} snapshot(s), ${this.diskBytes} bytes on disk (limit ${this.volumeLimitBytes})`);
    return this;
  }

  get(name) {
    return this.entries.get(name) ?? null;
  }

  has(name) {
    return this.entries.has(name);
  }

  list() {
    return [...this.entries.values()]
      .map((e) => ({
        name: e.name,
        bytes: e.raw.length,
        fileName: e.fileName,
        loadedAt: new Date(e.loadedAt).toISOString(),
        ...e.graph.summary(),
      }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  // Validate + build first, then persist and publish atomically.
  async put(name, raw) {
    validateName(name);
    if (!Buffer.isBuffer(raw) || raw.length === 0) {
      throw new StoreError('EMPTY_BODY', 'request body must be a non-empty HSPK package');
    }
    if (raw.length > this.volumeLimitBytes) {
      // A single package cannot exceed the whole volume budget.
      throw new StoreError('VOLUME_LIMIT_EXCEEDED', `package is ${raw.length} bytes; volume limit is ${this.volumeLimitBytes}`);
    }

    // Full decode + compact graph construction happen before any mutation.
    let graph;
    try {
      graph = await loadGraphFromPackage(raw, this.decodeLimits);
    } catch (err) {
      if (err instanceof HspFormatError) {
        throw new StoreError(err.code, err.message, 422);
      }
      throw err;
    }

    const existing = this.entries.get(name) ?? null;
    const fileName = nameToFileName(name);
    const projectedDisk = this.diskBytes - (existing ? existing.raw.length : 0) + raw.length;
    if (projectedDisk > this.volumeLimitBytes) {
      throw new StoreError(
        'VOLUME_LIMIT_EXCEEDED',
        `volume would use ${projectedDisk} bytes; limit is ${this.volumeLimitBytes} (delete snapshots first)`,
        422,
      );
    }

    // Atomic persistence: temp file in the same directory, then rename.
    const tmp = path.join(this.dataDir, `.${fileName}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
    try {
      await fs.promises.writeFile(tmp, raw, { mode: 0o644 });
      await fs.promises.rename(tmp, path.join(this.dataDir, fileName));
    } catch (err) {
      await fs.promises.unlink(tmp).catch(() => {});
      throw new StoreError('PERSIST_FAILED', `could not persist snapshot: ${err.message}`, 500);
    }

    const entry = { name, fileName, raw, graph, loadedAt: Date.now(), source: 'api' };
    this.entries.set(name, entry);
    this.diskBytes = projectedDisk;
    return { entry, replaced: existing !== null };
  }

  async delete(name) {
    validateName(name);
    const existing = this.entries.get(name);
    if (!existing) return false;
    await fs.promises.unlink(path.join(this.dataDir, existing.fileName)).catch((err) => {
      if (err.code !== 'ENOENT') throw err;
    });
    this.entries.delete(name);
    this.diskBytes = Math.max(0, this.diskBytes - existing.raw.length);
    return true;
  }

  volumeInfo() {
    return {
      data_dir: this.dataDir,
      used_bytes: this.diskBytes,
      limit_bytes: this.volumeLimitBytes,
      snapshot_count: this.entries.size,
    };
  }
}
