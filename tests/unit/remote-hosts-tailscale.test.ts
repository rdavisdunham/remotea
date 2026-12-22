import { EventEmitter } from 'events';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseTailscaleSelf } from '../../src/main/remote-hosts/tailscale';
import { PendingIntents } from '../../src/main/remote-hosts/host-config';
import {
  DEVICE_NOT_ADDED_HEADER,
  DEVICE_NOT_ADDED_VALUE,
  DEVICE_REMOVED_CLOSE,
  RemoteHostClient,
  type SocketLike,
} from '../../src/main/remote-hosts/host-client';
import { uploadFile } from '../../src/main/remote-hosts/upload';
import type { HostStatus } from '../../src/shared/remote-hosts-types';
import type { WantedDeviceInfo } from '../../src/shared/remote-host-protocol';

class FakeSocket extends EventEmitter implements SocketLike {
  readyState = 0;
  sent: Array<string | Uint8Array> = [];
  headers: Record<string, string>;
  constructor(headers: Record<string, string>) {
    super();
    this.headers = headers;
  }
  send(data: string | Uint8Array): void { this.sent.push(data); }
  close(): void { this.readyState = 3; }
  terminate(): void { this.readyState = 3; }
}

const dirs: string[] = [];
function tmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'remotea-ts-client-'));
  dirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('Tailscale app self lookup', () => {
  it('parses Self.ID and strips trailing dot from DNSName', () => {
    expect(parseTailscaleSelf(JSON.stringify({
      Self: { ID: 'nWin123', DNSName: 'DavisPC.tail957c2.ts.net.', HostName: 'DavisPC' },
    }))).toEqual({ nodeId: 'nWin123', dnsName: 'davispc.tail957c2.ts.net', hostname: 'DavisPC' });
    expect(parseTailscaleSelf('{}')).toBeNull();
  });
});

describe('tokenless RemoteHostClient (authMode: tailscale)', () => {
  it('connects without Authorization header, enters awaiting-approval on 403 device-not-added and close 4403, and forwards wantedDevices', () => {
    const dir = tmpDir();
    const sockets: FakeSocket[] = [];
    const statuses: HostStatus[] = [];
    let wanted: WantedDeviceInfo[] = [];

    const client = new RemoteHostClient({
      hostId: 'k7',
      url: () => 'ws://k7.tail957c2.ts.net:7717',
      token: () => null,
      authMode: () => 'tailscale',
      device: { id: 'dev-win', name: 'DavisPC' },
      appVersion: '1.0.0',
      pinnedServerId: () => undefined,
      pinServer: () => {},
      intents: new PendingIntents(path.join(dir, 'pending.json')),
      onStatus: (s) => statuses.push(s),
      onWantedDevices: (list) => { wanted = list; },
      socket: (_url, headers) => {
        const s = new FakeSocket(headers);
        sockets.push(s);
        return s;
      },
      timers: {
        setTimeout: () => 1,
        clearTimeout: () => {},
        setInterval: () => 2,
        clearInterval: () => {},
      },
    });

    client.start();
    expect(sockets).toHaveLength(1);
    expect(sockets[0].headers.Authorization).toBeUndefined();

    // 403 with X-Remotea-Auth: device-not-added -> awaiting-approval (not auth-failed)
    sockets[0].emit('unexpected-response', {}, {
      statusCode: 403,
      headers: { [DEVICE_NOT_ADDED_HEADER]: DEVICE_NOT_ADDED_VALUE },
    });
    expect(client.state).toBe('awaiting-approval');

    // Retry connects again; simulate welcome + wantedDevices + close 4403.
    client.wake();
    expect(sockets).toHaveLength(2);
    sockets[1].readyState = 1;
    sockets[1].emit('open');
    sockets[1].emit('message', JSON.stringify({
      t: 'welcome',
      proto: 1,
      serverId: 'srv-k7',
      bootId: 'boot-1',
      epoch: 'ep-1',
      hostname: 'k7',
      you: 'dev-win',
      groups: [],
      sessions: [],
    }), false);
    expect(client.ready).toBe(true);

    sockets[1].emit('message', JSON.stringify({
      t: 'wantedDevices',
      devices: [{ tailscaleNodeId: 'n-surf', name: 'Surface', lastSeenAt: 1234 }],
    }), false);
    expect(wanted).toEqual([{ tailscaleNodeId: 'n-surf', name: 'Surface', lastSeenAt: 1234 }]);

    sockets[1].emit('close', DEVICE_REMOVED_CLOSE, Buffer.from('device removed'));
    expect(client.state).toBe('awaiting-approval');
    expect(statuses[statuses.length - 1].error).toContain('removed');
  });

  it('uploadFile omits Authorization header when token is null (Tailscale auth)', async () => {
    const dir = tmpDir();
    const localFile = path.join(dir, 'note.txt');
    fs.writeFileSync(localFile, 'hi');
    let seenAuth: string | undefined = 'unset';
    const srv = http.createServer((req, res) => {
      seenAuth = req.headers.authorization;
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ path: '/tmp/note.txt' }));
      });
    });
    srv.on('checkContinue', (req, res) => {
      seenAuth = req.headers.authorization;
      res.writeContinue();
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ path: '/tmp/note.txt' }));
      });
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = (srv.address() as { port: number }).port;
    try {
      const r = await uploadFile({
        hostUrl: `ws://127.0.0.1:${port}`,
        token: null,
        surfaceId: 'surf-1',
        localPath: localFile,
      });
      expect(r).toEqual({ ok: true, path: '/tmp/note.txt' });
      expect(seenAuth).toBeUndefined();
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});
