/**
 * Eridani desktop-app sign-in and discovery client (Simple Connections PR 3).
 *
 * Uses the device-approval flow (`/api/v1/auth/device/start` -> browser approval
 * -> `/api/v1/auth/device/collect`) so the user never pastes a URL, token, or
 * setup code. The issued `eri_bot_...` key (`remotea:app` scope) is encrypted
 * with Electron's `safeStorage` (`SecretBox`) and never sent to the renderer.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import type {
  EridaniAccountState,
  EridaniDeviceInfo,
  EridaniServerInfo,
  EridaniWantedItem,
} from '../../shared/remote-hosts-types';
import type { SecretBox } from './host-config';
import { getTailscaleSelf, type TailscaleSelf } from './tailscale';

export const DEFAULT_ERIDANI_ORIGIN = 'https://app.eridani.app';

interface StoredAccount {
  origin: string;
  deviceId: string;
  deviceName: string;
  tailscaleNodeId?: string;
  tailscaleDnsName?: string;
  keyEnc: string;
  signedInAt: string;
}

interface StartResponse {
  device_code: string;
  user_code: string;
  verification_url: string;
  expires_at: string;
  interval_seconds?: number;
}

interface CollectResponse {
  status: 'pending' | 'approved';
  interval_seconds?: number;
  device_id?: string;
  name?: string;
  web_url?: string;
  app_key?: string;
}

export interface EridaniAccountDeps {
  file: string;
  box: SecretBox;
  appVersion: string;
  onState: (state: EridaniAccountState) => void;
  onSignedIn?: () => void;
  onSignedOut?: () => void;
  openExternal?: (url: string) => void | Promise<void>;
  fetch?: typeof fetch;
  tailscaleSelf?: () => Promise<TailscaleSelf | null>;
  hostname?: () => string;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (msg: string) => void;
}

export function normalizeEridaniOrigin(raw?: string): string {
  const input = (raw?.trim() || DEFAULT_ERIDANI_ORIGIN);
  const u = new URL(input);
  const loopback = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) {
    throw new Error('Eridani URL must use https:// (or http:// on loopback)');
  }
  return u.origin;
}

function writeJsonAtomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

export class EridaniAccount {
  private stored: StoredAccount | null;
  private pending: {
    origin: string;
    userCode: string;
    verificationUrl: string;
    expiresAt: string;
    cancelled: boolean;
  } | null = null;
  private lastError: string | undefined;
  private readonly fetchFn: typeof fetch;
  private readonly tsSelf: () => Promise<TailscaleSelf | null>;
  private readonly hostname: () => string;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly log: (msg: string) => void;

  constructor(private readonly deps: EridaniAccountDeps) {
    const raw = readJson<StoredAccount>(deps.file);
    this.stored = raw && typeof raw.origin === 'string' && typeof raw.keyEnc === 'string' ? raw : null;
    this.fetchFn = deps.fetch ?? globalThis.fetch;
    this.tsSelf = deps.tailscaleSelf ?? (() => getTailscaleSelf());
    this.hostname = deps.hostname ?? (() => os.hostname());
    this.sleepFn = deps.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? (() => {});
  }

  get signedIn(): boolean {
    return !!this.stored && this.readKey() !== null;
  }

  getState(): EridaniAccountState {
    if (this.pending) {
      return {
        status: 'pending',
        origin: this.pending.origin,
        userCode: this.pending.userCode,
        verificationUrl: this.pending.verificationUrl,
        expiresAt: this.pending.expiresAt,
      };
    }
    if (this.stored) {
      return {
        status: 'signed-in',
        origin: this.stored.origin,
        deviceId: this.stored.deviceId,
        deviceName: this.stored.deviceName,
        tailscaleNodeId: this.stored.tailscaleNodeId,
        tailscaleDnsName: this.stored.tailscaleDnsName,
        signedInAt: this.stored.signedInAt,
        error: this.lastError,
      };
    }
    return {
      status: 'signed-out',
      origin: DEFAULT_ERIDANI_ORIGIN,
      error: this.lastError,
    };
  }

  private emitState(): void {
    this.deps.onState(this.getState());
  }

  private readKey(): string | null {
    if (!this.stored?.keyEnc) return null;
    try {
      return this.deps.box.decryptString(Buffer.from(this.stored.keyEnc, 'base64'));
    } catch {
      return null;
    }
  }

  private headers(withKey = true): Record<string, string> {
    const h: Record<string, string> = {
      'content-type': 'application/json',
      'user-agent': `remotea-app/${this.deps.appVersion}`,
    };
    if (withKey) {
      const key = this.readKey();
      if (!key) throw new Error('Not signed in to Eridani');
      h.authorization = `Bearer ${key}`;
    }
    return h;
  }

  async startSignIn(rawOrigin?: string): Promise<EridaniAccountState> {
    this.cancelSignIn();
    this.lastError = undefined;
    const origin = normalizeEridaniOrigin(rawOrigin);
    if (!this.deps.box.isEncryptionAvailable()) {
      throw new Error('Secure storage is not available on this machine');
    }
    const ts = await this.tsSelf();
    const deviceName = (this.hostname().trim() || 'Remotea app').slice(0, 100);
    const startRes = await this.fetchFn(`${origin}/api/v1/auth/device/start`, {
      method: 'POST',
      headers: this.headers(false),
      body: JSON.stringify({
        kind: 'app',
        name: deviceName,
        tailscale_node_id: ts?.nodeId ?? null,
        tailscale_dns_name: ts?.dnsName || null,
      }),
    });
    if (!startRes.ok) {
      const msg = await this.readError(startRes, `Could not start sign-in (HTTP ${startRes.status})`);
      this.lastError = msg;
      this.emitState();
      throw new Error(msg);
    }
    const started = (await startRes.json()) as StartResponse;
    const session = {
      origin,
      userCode: started.user_code,
      verificationUrl: started.verification_url,
      expiresAt: started.expires_at,
      cancelled: false,
    };
    this.pending = session;
    this.emitState();
    try {
      await this.deps.openExternal?.(started.verification_url);
    } catch (err) {
      this.log(`could not open browser: ${(err as Error).message}`);
    }
    void this.pollUntilDone(session, started.device_code, Math.max(1, started.interval_seconds ?? 2) * 1000, deviceName, ts);
    return this.getState();
  }

  private async pollUntilDone(
    session: NonNullable<EridaniAccount['pending']>,
    deviceCode: string,
    intervalMs: number,
    deviceName: string,
    ts: TailscaleSelf | null,
  ): Promise<void> {
    const expiresMs = Date.parse(session.expiresAt);
    const deadline = Number.isFinite(expiresMs) ? expiresMs : this.now() + 10 * 60_000;
    while (!session.cancelled && this.pending === session && this.now() < deadline) {
      await this.sleepFn(intervalMs);
      if (session.cancelled || this.pending !== session) return;
      try {
        const res = await this.fetchFn(`${session.origin}/api/v1/auth/device/collect`, {
          method: 'POST',
          headers: this.headers(false),
          body: JSON.stringify({ device_code: deviceCode }),
        });
        if (!res.ok) {
          const msg = await this.readError(res, `Sign-in failed (HTTP ${res.status})`);
          if (this.pending === session) {
            this.pending = null;
            this.lastError = msg;
            this.emitState();
          }
          return;
        }
        const body = (await res.json()) as CollectResponse;
        if (body.status === 'approved') {
          if (!body.app_key || !body.device_id) {
            this.pending = null;
            this.lastError = 'Eridani did not return an app key';
            this.emitState();
            return;
          }
          const saved: StoredAccount = {
            origin: body.web_url ? normalizeEridaniOrigin(body.web_url) : session.origin,
            deviceId: body.device_id,
            deviceName: body.name || deviceName,
            tailscaleNodeId: ts?.nodeId,
            tailscaleDnsName: ts?.dnsName || undefined,
            keyEnc: this.deps.box.encryptString(body.app_key).toString('base64'),
            signedInAt: new Date(this.now()).toISOString(),
          };
          writeJsonAtomic(this.deps.file, saved);
          this.stored = saved;
          this.pending = null;
          this.lastError = undefined;
          this.emitState();
          this.deps.onSignedIn?.();
          return;
        }
      } catch (err) {
        this.log(`pairing poll error: ${(err as Error).message}`);
      }
    }
    if (!session.cancelled && this.pending === session) {
      this.pending = null;
      this.lastError = 'Sign-in expired. Click Sign in with Eridani to try again.';
      this.emitState();
    }
  }

  cancelSignIn(): void {
    if (!this.pending) return;
    this.pending.cancelled = true;
    this.pending = null;
    this.emitState();
  }

  signOut(): void {
    this.cancelSignIn();
    this.stored = null;
    this.lastError = undefined;
    try {
      fs.rmSync(this.deps.file, { force: true });
    } catch {
      /* already gone */
    }
    this.emitState();
    this.deps.onSignedOut?.();
  }

  private async authedJson<T>(method: 'GET' | 'POST', apiPath: string): Promise<T> {
    if (!this.stored) throw new Error('Not signed in to Eridani');
    const res = await this.fetchFn(`${this.stored.origin}${apiPath}`, {
      method,
      headers: this.headers(true),
    });
    if (res.status === 401) {
      const msg = await this.readError(res, 'Eridani session expired or this device was removed');
      this.lastError = msg;
      this.emitState();
      throw new Error(msg);
    }
    if (!res.ok) {
      throw new Error(await this.readError(res, `Eridani request failed (HTTP ${res.status})`));
    }
    this.lastError = undefined;
    return (await res.json()) as T;
  }

  async fetchServers(): Promise<EridaniServerInfo[]> {
    const data = await this.authedJson<{ servers?: EridaniServerInfo[] }>('GET', '/api/v1/external/remotea/servers');
    return Array.isArray(data.servers) ? data.servers : [];
  }

  async fetchDevices(): Promise<{ devices: EridaniDeviceInfo[]; wanted: EridaniWantedItem[] }> {
    const data = await this.authedJson<{ devices?: EridaniDeviceInfo[]; wanted?: EridaniWantedItem[] }>('GET', '/api/v1/external/remotea/devices');
    return {
      devices: Array.isArray(data.devices) ? data.devices : [],
      wanted: Array.isArray(data.wanted) ? data.wanted : [],
    };
  }

  async approveWanted(wantedId: string): Promise<EridaniDeviceInfo> {
    return this.authedJson<EridaniDeviceInfo>('POST', `/api/v1/external/remotea/wanted/${encodeURIComponent(wantedId)}/approve`);
  }

  async dismissWanted(wantedId: string): Promise<{ dismissed: boolean; id: string }> {
    return this.authedJson<{ dismissed: boolean; id: string }>('POST', `/api/v1/external/remotea/wanted/${encodeURIComponent(wantedId)}/dismiss`);
  }

  private async readError(res: Response, fallback: string): Promise<string> {
    try {
      const body = (await res.json()) as { error?: { message?: string }; detail?: string };
      if (body?.error?.message) return body.error.message;
      if (typeof body?.detail === 'string') return body.detail;
    } catch {
      /* ignore */
    }
    return fallback;
  }
}
