/**
 * Locally cached list of Eridani-approved Tailscale devices (`devices.json`).
 *
 * Eridani pushes the authoritative list over the link (`devices.sync`) at
 * connect and whenever a device is added or removed. Saving it on disk lets
 * already-added apps keep connecting when Eridani is unreachable.
 *
 * `remotea devices remove <name-or-id>` removes a device locally right away
 * and records a timestamped tombstone in `localRevoked` so a stale sync
 * cannot silently resurrect it before the removal reaches Eridani.
 */
import fs from 'fs';
import path from 'path';

export const DEVICES_FILE = 'devices.json';

export interface AddedDevice {
  id: string;
  kind: 'server' | 'app';
  name: string;
  tailscale_node_id: string;
  tailscale_dns_name?: string | null;
  updated_at?: number;
}

export interface DevicesFileData {
  v: 1;
  updatedAt: number;
  revision: string;
  devices: AddedDevice[];
  localRevoked?: Record<string, number>;
}

function emptyData(): DevicesFileData {
  return { v: 1, updatedAt: 0, revision: '', devices: [], localRevoked: {} };
}

function readFile(file: string): DevicesFileData {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<DevicesFileData>;
    const devices = Array.isArray(raw.devices)
      ? raw.devices.filter((d): d is AddedDevice =>
          !!d && typeof d === 'object' && typeof d.id === 'string' && typeof d.name === 'string'
          && typeof d.tailscale_node_id === 'string' && d.tailscale_node_id.length > 0
          && (d.kind === 'server' || d.kind === 'app'))
      : [];
    const localRevoked: Record<string, number> = {};
    if (raw.localRevoked && typeof raw.localRevoked === 'object') {
      for (const [k, v] of Object.entries(raw.localRevoked)) {
        if (typeof v === 'number' && Number.isFinite(v)) localRevoked[k] = v;
      }
    }
    return {
      v: 1,
      updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
      revision: typeof raw.revision === 'string' ? raw.revision : '',
      devices,
      localRevoked,
    };
  } catch {
    return emptyData();
  }
}

function writeAtomic(file: string, data: DevicesFileData): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

export function devicesFilePath(dir: string): string {
  return path.join(dir, DEVICES_FILE);
}

export class DeviceStore {
  private readonly file: string | null;
  private data: DevicesFileData;
  private readonly now: () => number;

  constructor(dir: string | null, opts: { now?: () => number } = {}) {
    this.file = dir ? devicesFilePath(dir) : null;
    this.now = opts.now ?? Date.now;
    this.data = this.file ? readFile(this.file) : emptyData();
  }

  /** Re-read from disk (used when another process ran `remotea devices remove`). */
  reload(): DevicesFileData {
    if (this.file) this.data = readFile(this.file);
    return this.data;
  }

  list(): AddedDevice[] {
    return this.data.devices.map((d) => ({ ...d }));
  }

  revision(): string {
    return this.data.revision;
  }

  hasNode(stableNodeId: string): boolean {
    if (!stableNodeId) return false;
    return this.data.devices.some((d) => d.tailscale_node_id === stableNodeId);
  }

  /** Replace cached list with Eridani's authoritative `devices.sync` payload. */
  applySync(devices: AddedDevice[], revision: string): AddedDevice[] {
    const tombstones = { ...(this.data.localRevoked ?? {}) };
    const kept: AddedDevice[] = [];
    for (const d of devices) {
      if (!d.tailscale_node_id) continue;
      const revokedAt = tombstones[d.tailscale_node_id];
      const deviceUpdated = typeof d.updated_at === 'number' ? d.updated_at : 0;
      if (revokedAt !== undefined && deviceUpdated <= revokedAt) {
        // Removed locally after Eridani last updated this device: keep it blocked until re-added.
        continue;
      }
      if (revokedAt !== undefined && deviceUpdated > revokedAt) {
        delete tombstones[d.tailscale_node_id];
      }
      kept.push({ ...d });
    }
    // Drop tombstones for nodes no longer present in Eridani's list (Eridani caught up).
    const incomingNodes = new Set(devices.map((d) => d.tailscale_node_id));
    for (const nodeId of Object.keys(tombstones)) {
      if (!incomingNodes.has(nodeId)) delete tombstones[nodeId];
    }
    this.data = {
      v: 1,
      updatedAt: this.now(),
      revision,
      devices: kept,
      localRevoked: tombstones,
    };
    if (this.file) writeAtomic(this.file, this.data);
    return this.list();
  }

  /** Remove one device locally by id, Tailscale node ID, or case-insensitive name. */
  removeLocal(query: string): AddedDevice | null {
    this.reload();
    const q = query.trim();
    if (!q) return null;
    const lower = q.toLowerCase();
    const match = this.data.devices.find(
      (d) => d.id === q || d.tailscale_node_id === q || d.name.toLowerCase() === lower,
    );
    if (!match) return null;
    const tombstones = { ...(this.data.localRevoked ?? {}), [match.tailscale_node_id]: this.now() };
    this.data = {
      v: 1,
      updatedAt: this.now(),
      revision: this.data.revision,
      devices: this.data.devices.filter((d) => d.tailscale_node_id !== match.tailscale_node_id),
      localRevoked: tombstones,
    };
    if (this.file) writeAtomic(this.file, this.data);
    return { ...match };
  }
}

/** Watch `devices.json` for external edits (`remotea devices remove`), with a 2 s poll fallback. */
export function watchDevicesFile(dir: string, onChange: () => void): { close(): void } {
  const file = devicesFilePath(dir);
  let lastStamp = '';
  const stamp = () => {
    try {
      const st = fs.statSync(file);
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return '';
    }
  };
  lastStamp = stamp();
  const check = () => {
    const next = stamp();
    if (next === lastStamp) return;
    lastStamp = next;
    onChange();
  };
  let watcher: fs.FSWatcher | null = null;
  try {
    watcher = fs.watch(dir, (_ev, name) => {
      if (!name || name === DEVICES_FILE) check();
    });
    watcher.on('error', () => {});
  } catch {
    /* poll fallback covers this */
  }
  const timer = setInterval(check, 2_000);
  timer.unref?.();
  return {
    close() {
      clearInterval(timer);
      watcher?.close();
    },
  };
}
