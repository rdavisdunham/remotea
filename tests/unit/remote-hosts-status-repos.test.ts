import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { PendingIntents } from '../../src/main/remote-hosts/host-config';
import { RemoteHostClient, type SocketLike } from '../../src/main/remote-hosts/host-client';
import type { HostStatus } from '../../src/shared/remote-hosts-types';

class FakeSocket extends EventEmitter implements SocketLike {
  readyState = 1;
  sent: Array<string | Uint8Array> = [];
  send(data: string | Uint8Array): void { this.sent.push(data); }
  close(): void { this.readyState = 3; }
  terminate(): void { this.readyState = 3; }
}

const dirs: string[] = [];
function tmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'remotea-pr4-client-'));
  dirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('RemoteHostClient eridaniStatus and repos picker (PR 4)', () => {
  it('stores eridaniStatus from welcome and push frames, and handles reposList / repoToggle', async () => {
    const dir = tmpDir();
    const sock = new FakeSocket();
    const statuses: HostStatus[] = [];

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
      socket: () => sock,
      timers: { setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 2, clearInterval: () => {} },
    });

    client.start();
    sock.emit('open');
    sock.emit('message', JSON.stringify({
      t: 'welcome',
      proto: 1,
      serverId: 'srv-k7',
      bootId: 'boot-1',
      epoch: 'ep-1',
      hostname: 'k7',
      you: 'dev-win',
      groups: [],
      sessions: [],
      features: ['eridaniStatus', 'repos'],
      eridani: { state: 'lost', detail: 'Eridani link is off', everLinked: true, targetCount: 0 },
    }), false);

    expect(client.status().eridani?.state).toBe('lost');
    expect(client.status().reposAvailable).toBe(true);

    sock.emit('message', JSON.stringify({
      t: 'eridaniStatus',
      eridani: { state: 'ready', detail: 'Linked as k7', webUrl: 'https://app.eridani.app', everLinked: true, targetCount: 2 },
    }), false);
    expect(client.status().eridani?.state).toBe('ready');
    expect(statuses[statuses.length - 1].eridani?.webUrl).toBe('https://app.eridani.app');

    const listPromise = client.listRepos();
    const sentList = JSON.parse(String(sock.sent[sock.sent.length - 1]));
    expect(sentList.t).toBe('reposList');
    sock.emit('message', JSON.stringify({
      t: 'reposResult',
      rid: sentList.rid,
      ok: true,
      repos: [{ id: 'remotea', path: '/home/davin/remotea', name: 'remotea', base: 'main', enabled: false, verifyCount: 0 }],
    }), false);
    const listed = await listPromise;
    expect(listed.ok).toBe(true);
    expect(listed.repos?.[0].name).toBe('remotea');

    const togglePromise = client.toggleRepo('/home/davin/remotea', true);
    const sentToggle = JSON.parse(String(sock.sent[sock.sent.length - 1]));
    expect(sentToggle).toMatchObject({ t: 'repoToggle', path: '/home/davin/remotea', enabled: true });
    sock.emit('message', JSON.stringify({
      t: 'reposResult',
      rid: sentToggle.rid,
      ok: true,
      repos: [{ id: 'remotea', path: '/home/davin/remotea', name: 'remotea', base: 'main', enabled: true, verifyCount: 1 }],
    }), false);
    const toggled = await togglePromise;
    expect(toggled.repos?.[0].enabled).toBe(true);
  });
});
