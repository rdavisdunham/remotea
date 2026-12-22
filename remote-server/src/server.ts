/**
 * Transport: HTTP + WebSocket listeners with authentication, wired to a Hub.
 *
 * Who may connect:
 *   - a bearer token (`Authorization: Bearer <token>`), compared in constant
 *     time on its SHA-256 digest;
 *   - no `Origin` header at all. Browsers always send one on a WebSocket
 *     handshake and the remotea app (Node `ws` in Electron main) never does,
 *     so this shuts out web pages, including DNS-rebinding tricks;
 *   - an IP that has not failed authentication 10 times in the last minute.
 * The listeners bind only the configured addresses (loopback + Tailscale by
 * default), never every interface.
 *
 * Rotation is revocation. Each socket remembers the digest of the token it was
 * admitted with. When the token in effect changes (`checkToken()`, which
 * main.ts calls when the token file changes, and every handshake or upload,
 * which re-read it anyway), every socket admitted with another token stops
 * being read from or written to at once and is closed with
 * TOKEN_ROTATED_CODE. Sessions and their PTYs are not touched: the hub only
 * sees a disconnect, as for a laptop going to sleep, and an app that
 * reconnects with the new token reattaches as usual.
 */
import http from 'http';
import crypto from 'crypto';
import type { Duplex } from 'stream';
import { WebSocketServer, type WebSocket, type RawData } from 'ws';
import { BIN_INPUT, decodeFrame, parseClientMsg, LIMITS, type ServerMsg } from '../../src/shared/remote-host-protocol';
import type { Hub, HubConn } from './hub';
import { MAX_UPLOAD_BYTES, receiveUpload, type UploadStore } from './upload';
import { isLoopbackIp, type TailscaleSelf, type TailscaleWhois } from './tailscale';

export const MAX_PAYLOAD = 16 * 1024 * 1024;
const HELLO_TIMEOUT_MS = 10_000;
const PING_MS = 15_000;
const BAN_WINDOW_MS = 60_000;
const BAN_THRESHOLD = 10;

/** Close code for a socket whose token was rotated away (4001 is the hello timeout, 4002/4003 the hub's). */
export const TOKEN_ROTATED_CODE = 4401;
export const TOKEN_ROTATED_REASON = 'token rotated';
/** Close code for a Tailscale-authenticated socket whose device was removed from the approved list. */
export const DEVICE_REMOVED_CODE = 4403;
export const DEVICE_REMOVED_REASON = 'device removed';
export const DEVICE_NOT_ADDED_HEADER = 'X-Remotea-Auth';
export const DEVICE_NOT_ADDED_VALUE = 'device-not-added';
/** A revoked client that never answers the close handshake is cut off after this long. */
const REVOKE_GRACE_MS = 2_000;

export interface WantedPeer {
  tailscaleNodeId: string;
  name: string;
  tailscaleDnsName?: string;
}

export type ConnAuth =
  | { kind: 'token'; credential: Buffer }
  | { kind: 'tailscale'; tailscaleNodeId: string };

const digest = (s: string) => crypto.createHash('sha256').update(s).digest();

export function tokenMatches(header: string | undefined, token: string): boolean {
  if (!header) return false;
  const m = /^Bearer\s+(\S+)$/.exec(header);
  if (!m) return false;
  return crypto.timingSafeEqual(digest(m[1]), digest(token));
}

export class FailureTracker {
  private readonly failures = new Map<string, number[]>();
  constructor(private readonly now: () => number = Date.now) {}

  banned(ip: string): boolean {
    return this.recent(ip).length >= BAN_THRESHOLD;
  }

  fail(ip: string): void {
    const list = this.recent(ip);
    list.push(this.now());
    this.failures.set(ip, list);
  }

  private recent(ip: string): number[] {
    const cutoff = this.now() - BAN_WINDOW_MS;
    const list = (this.failures.get(ip) ?? []).filter((t) => t > cutoff);
    if (list.length) this.failures.set(ip, list);
    else this.failures.delete(ip);
    return list;
  }
}

class WsConn implements HubConn {
  device: { id: string; name: string } | null = null;
  /** Set when the token or approved device this socket was admitted with is revoked. */
  revoked = false;
  constructor(
    readonly id: number,
    private readonly ws: WebSocket,
    /** How this socket authenticated (bearer token digest or Tailscale stable node ID). */
    readonly auth: ConnAuth,
  ) {}
  get credential(): Buffer | null {
    return this.auth.kind === 'token' ? this.auth.credential : null;
  }
  get deviceId(): string {
    return this.device?.id ?? '';
  }
  sendJson(msg: ServerMsg): void {
    if (!this.revoked && this.ws.readyState === this.ws.OPEN) this.ws.send(JSON.stringify(msg));
  }
  sendBinary(buf: Uint8Array): void {
    if (!this.revoked && this.ws.readyState === this.ws.OPEN) this.ws.send(buf, { binary: true });
  }
  bufferedAmount(): number {
    return this.ws.bufferedAmount;
  }
  close(code: number, reason: string): void {
    this.ws.close(code, reason);
  }
  /** Stop all traffic now and close; a client that does not complete the close handshake is cut off. */
  revoke(code = TOKEN_ROTATED_CODE, reason = TOKEN_ROTATED_REASON): void {
    if (this.revoked) return;
    this.revoked = true;
    this.ws.close(code, reason);
    const cutoff = setTimeout(() => this.ws.terminate(), REVOKE_GRACE_MS);
    cutoff.unref?.();
    this.ws.once('close', () => clearTimeout(cutoff));
  }
}

export interface RemoteaServerOptions {
  hub: Hub;
  /** The token in effect. Read on every handshake, upload and `checkToken()`; a new value revokes older sockets. */
  token: () => string;
  log?: (msg: string) => void;
  /** S-S3: the uploads' budget, age limit and references. Absent: uploads are only capped one by one. */
  uploads?: UploadStore;
  /** Simple Connections: returns true when this Tailscale stable node ID is on the approved list. */
  isDeviceAllowed?: (stableNodeId: string) => boolean;
  /** Simple Connections: Tailscale identity lookup for tokenless non-loopback connections. */
  tailscale?: {
    self(): Promise<TailscaleSelf | null>;
    whois(ip: string): Promise<TailscaleWhois | null>;
  };
  /** Simple Connections: called when a non-added untagged node of the same Tailscale user tries to connect. */
  onWanted?: (peer: WantedPeer) => void;
}

export class RemoteaServer {
  private readonly wss: WebSocketServer;
  private readonly servers = new Map<string, http.Server>();
  private readonly failures = new FailureTracker();
  private nextConnId = 1;
  private readonly log: (msg: string) => void;
  private readonly conns = new Set<WsConn>();
  /** Digest of the token in effect when last read. */
  private current: Buffer | null = null;

  constructor(private readonly opts: RemoteaServerOptions) {
    this.log = opts.log ?? (() => {});
    this.wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD, perMessageDeflate: false });
  }

  /** Listen on one address. Resolves with the bound port (useful with port 0 in tests). */
  listen(host: string, port: number): Promise<number> {
    const server = http.createServer((req, res) => {
      if (req.url === '/healthz') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('ok\n');
        return;
      }
      if (req.method === 'POST' && req.url?.startsWith('/upload?')) {
        void this.onUpload(req, res);
        return;
      }
      res.writeHead(426, { 'content-type': 'text/plain' });
      res.end('remotea server: WebSocket only\n');
    });
    // A client that sends `Expect: 100-continue` (the app's uploader) is checked before it sends the body, so a
    // refusal reaches it as an answer instead of a connection closed under a write. Anything else is answered as usual.
    server.on('checkContinue', (req, res) => {
      if (req.method === 'POST' && req.url?.startsWith('/upload?')) void this.onUpload(req, res, true);
      else server.emit('request', req, res);
    });
    server.on('upgrade', (req, socket, head) => {
      void this.onUpgrade(req, socket, head);
    });
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        this.servers.set(host, server);
        const addr = server.address();
        resolve(typeof addr === 'object' && addr ? addr.port : port);
      });
    });
  }

  listening(host: string): boolean {
    return this.servers.has(host);
  }

  /**
   * Read the token in effect and revoke every socket admitted with another one
   * (see the header). Returns how many were revoked. Cheap: call it whenever the
   * token might have changed.
   */
  checkToken(): number {
    return this.noteToken(this.opts.token());
  }

  /** Close any open Tailscale-authenticated socket whose node is no longer on the approved list. */
  checkDevices(): number {
    if (!this.opts.isDeviceAllowed) return 0;
    let revoked = 0;
    for (const conn of this.conns) {
      if (conn.revoked || conn.auth.kind !== 'tailscale') continue;
      if (this.opts.isDeviceAllowed(conn.auth.tailscaleNodeId)) continue;
      conn.revoke(DEVICE_REMOVED_CODE, DEVICE_REMOVED_REASON);
      revoked++;
    }
    if (revoked) this.log(`device removed: closed ${revoked} Tailscale connection(s)`);
    return revoked;
  }

  private noteToken(token: string): number {
    const now = digest(token);
    if (this.current && this.current.equals(now)) return 0;
    const first = this.current === null;
    this.current = now;
    let revoked = 0;
    for (const conn of this.conns) {
      if (conn.revoked || conn.auth.kind !== 'token' || conn.auth.credential.equals(now)) continue;
      conn.revoke();
      revoked++;
    }
    if (!first) this.log(`token rotated: closed ${revoked} connection(s) admitted with the old token`);
    return revoked;
  }

  /** Who may call: Bearer token first (loopback/Glassface/CLI/Advanced), else Tailscale whois against approved devices. */
  private async admit(
    req: http.IncomingMessage,
  ): Promise<{ ok: true; auth: ConnAuth } | { ok: false; status: number; text: string; headers?: Record<string, string> }> {
    const ip = req.socket.remoteAddress ?? 'unknown';
    if (this.failures.banned(ip)) return { ok: false, status: 429, text: 'Too Many Requests' };
    if (req.headers.origin !== undefined) {
      this.log(`rejected ${ip}: browser origin ${String(req.headers.origin).slice(0, 80)}`);
      return { ok: false, status: 403, text: 'Forbidden' };
    }
    // Path 1: explicit Authorization header (loopback Glassface gateway, local CLI, Advanced token clients).
    if (req.headers.authorization !== undefined) {
      const token = this.opts.token();
      this.noteToken(token);
      if (!tokenMatches(req.headers.authorization, token)) {
        this.failures.fail(ip);
        this.log(`rejected ${ip}: bad token`);
        return { ok: false, status: 401, text: 'Unauthorized' };
      }
      return { ok: true, auth: { kind: 'token', credential: digest(token) } };
    }
    // Path 2: tokenless non-loopback caller verified via `tailscale whois` + locally saved approved-devices list.
    if (isLoopbackIp(ip) || !this.opts.tailscale || !this.opts.isDeviceAllowed) {
      this.failures.fail(ip);
      this.log(`rejected ${ip}: bad token`);
      return { ok: false, status: 401, text: 'Unauthorized' };
    }
    let self: TailscaleSelf | null = null;
    let who: TailscaleWhois | null = null;
    try {
      [self, who] = await Promise.all([this.opts.tailscale.self(), this.opts.tailscale.whois(ip)]);
    } catch {
      self = null;
      who = null;
    }
    if (!self || !who) {
      this.log(`rejected ${ip}: tailscale whois failed`);
      return { ok: false, status: 403, text: 'Forbidden' };
    }
    if (who.userId !== self.userId) {
      this.log(`rejected ${ip}: different tailscale user (${who.name})`);
      return { ok: false, status: 403, text: 'Forbidden' };
    }
    if (who.tags.length > 0) {
      this.log(`rejected ${ip}: tagged tailscale node (${who.name})`);
      return { ok: false, status: 403, text: 'Forbidden' };
    }
    if (this.opts.isDeviceAllowed(who.nodeId)) {
      return { ok: true, auth: { kind: 'tailscale', tailscaleNodeId: who.nodeId } };
    }
    this.log(`rejected ${ip}: tailscale device not added (${who.name}, ${who.nodeId})`);
    try {
      this.opts.onWanted?.({
        tailscaleNodeId: who.nodeId,
        name: who.name,
        ...(who.dnsName ? { tailscaleDnsName: who.dnsName } : {}),
      });
    } catch {
      /* never fail the HTTP refusal */
    }
    return {
      ok: false,
      status: 403,
      text: 'Forbidden',
      headers: { [DEVICE_NOT_ADDED_HEADER]: DEVICE_NOT_ADDED_VALUE },
    };
  }

  /** A file pasted or dropped onto a remote pane (see upload.ts). */
  private async onUpload(req: http.IncomingMessage, res: http.ServerResponse, expectsContinue = false): Promise<void> {
    const reply = (status: number, body: object, extraHeaders?: Record<string, string>) => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(status, { 'content-type': 'application/json', connection: 'close', ...extraHeaders });
      res.end(JSON.stringify(body));
    };
    const refuse = (status: number, error: string, extraHeaders?: Record<string, string>) => {
      // A client waiting for 100 Continue sends no body, so there is nothing to read.
      if (!expectsContinue) req.resume();
      reply(status, { error }, extraHeaders);
    };
    const admitted = await this.admit(req);
    if (!admitted.ok) return refuse(admitted.status, admitted.text, admitted.headers);
    if (res.writableEnded || res.destroyed) return;
    const q = new URL(req.url ?? '', 'http://x').searchParams;
    const surf = q.get('surf') ?? '';
    const name = q.get('name') ?? '';
    if (!/^surf-[A-Za-z0-9_-]{1,96}$/.test(surf) || !name || name.length > 255) return refuse(400, 'surf and name are required');
    // Only for a session that is running here: the file is for the program in it.
    if (!this.opts.hub.isLive(surf)) return refuse(404, 'no such live session');
    if (expectsContinue) {
      const declared = Number(req.headers['content-length']);
      if (!Number.isInteger(declared) || declared < 0) return refuse(411, 'Content-Length required');
      if (declared > MAX_UPLOAD_BYTES) return refuse(413, `larger than ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MB`);
      const room = this.opts.uploads?.admit(declared);
      if (room && !room.ok) return refuse(room.status, room.error);
      res.writeContinue();
    }
    const r = this.opts.uploads ? await this.opts.uploads.receive(req, surf, name) : await receiveUpload(req, name);
    if (!r.ok) {
      if (r.status === 507) this.log(`upload refused for ${surf}: ${r.error}`);
      return reply(r.status, { error: r.error });
    }
    this.log(`upload: ${r.bytes} bytes for ${surf}`);
    reply(200, { path: r.path });
  }

  private async onUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const ip = req.socket.remoteAddress ?? 'unknown';
    const onErr = () => {};
    socket.on('error', onErr);
    const reject = (status: number, text: string, extraHeaders?: Record<string, string>) => {
      if (socket.destroyed) return;
      const extra = extraHeaders
        ? Object.entries(extraHeaders).map(([k, v]) => `${k}: ${v}\r\n`).join('')
        : '';
      socket.write(`HTTP/1.1 ${status} ${text}\r\n${extra}Connection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
    };
    const admitted = await this.admit(req);
    socket.off('error', onErr);
    if (socket.destroyed) return;
    if (!admitted.ok) return reject(admitted.status, admitted.text, admitted.headers);
    const { auth } = admitted;
    this.wss.handleUpgrade(req, socket, head, (ws) => this.onConnection(ws, ip, auth));
  }

  private onConnection(ws: WebSocket, ip: string, auth: ConnAuth): void {
    const conn = new WsConn(this.nextConnId++, ws, auth);
    const hub = this.opts.hub;
    this.conns.add(conn);
    // The token or device list may have changed during the upgrade.
    if (auth.kind === 'token' && this.current && !this.current.equals(auth.credential)) conn.revoke();
    else if (auth.kind === 'tailscale' && this.opts.isDeviceAllowed && !this.opts.isDeviceAllowed(auth.tailscaleNodeId)) {
      conn.revoke(DEVICE_REMOVED_CODE, DEVICE_REMOVED_REASON);
    }
    hub.connect(conn);
    this.log(`connection #${conn.id} from ${ip}`);

    const helloTimer = setTimeout(() => {
      if (!conn.device) ws.close(4001, 'hello timeout');
    }, HELLO_TIMEOUT_MS);

    let alive = true;
    ws.on('pong', () => {
      alive = true;
    });
    const pinger = setInterval(() => {
      if (!alive) {
        ws.terminate();
        return;
      }
      alive = false;
      ws.ping();
    }, PING_MS);

    ws.on('message', (data: RawData, isBinary: boolean) => {
      // Frames still in flight from a revoked socket are dropped, not acted on.
      if (conn.revoked) return;
      const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
      if (isBinary) {
        if (buf.length > LIMITS.maxInputBytes + 128) return;
        const frame = decodeFrame(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
        if (frame && frame.kind === BIN_INPUT) hub.handleInput(conn, frame.id, frame.data);
        return;
      }
      let raw: unknown;
      try {
        raw = JSON.parse(buf.toString('utf8'));
      } catch {
        conn.sendJson({ t: 'error', code: 'bad-json', message: 'unparseable message' });
        return;
      }
      const msg = parseClientMsg(raw);
      if (!msg) {
        const t = typeof (raw as { t?: unknown })?.t === 'string' ? (raw as { t: string }).t : '?';
        conn.sendJson({ t: 'error', code: 'bad-request', message: `rejected message "${t.slice(0, 32)}"` });
        return;
      }
      try {
        hub.handle(conn, msg);
      } catch (err) {
        this.log(`error handling ${msg.t} from #${conn.id}: ${(err as Error).stack ?? err}`);
        conn.sendJson({ t: 'error', code: 'internal', message: (err as Error).message });
      }
    });

    ws.on('close', () => {
      clearTimeout(helloTimer);
      clearInterval(pinger);
      this.conns.delete(conn);
      hub.disconnect(conn);
      this.log(`connection #${conn.id} closed`);
    });
    ws.on('error', (err) => this.log(`connection #${conn.id} error: ${err.message}`));
  }

  async close(): Promise<void> {
    for (const client of this.wss.clients) client.terminate();
    await Promise.all([...this.servers.values()].map((s) => new Promise<void>((r) => s.close(() => r()))));
    this.servers.clear();
  }
}
