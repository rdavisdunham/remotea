/**
 * Agent status hooks are installed on a remote host by that host's server. The
 * app's part: a connected host that reports an agent without the hooks raises
 * the install prompt (`hooks.prompt` in its status, which RemoteHooksPrompt
 * shows), and accepting it asks the server to install them.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { RemoteHostClient, type ClientTimers, type SocketLike } from '../../src/main/remote-hosts/host-client';
import { PendingIntents } from '../../src/main/remote-hosts/host-config';
import type { HookAgentStatus } from '../../src/shared/remote-host-protocol';

class Socket implements SocketLike {
  readyState = 0;
  readonly sent: Array<Record<string, unknown>> = [];
  private handlers = new Map<string, Array<(...args: unknown[]) => void>>();
  on(event: string, callback: (...args: never[]) => void) {
    const callbacks = this.handlers.get(event) || [];
    callbacks.push(callback as (...args: unknown[]) => void);
    this.handlers.set(event, callbacks);
    return this;
  }
  emit(event: string, ...args: unknown[]) {
    this.handlers.get(event)?.forEach((callback) => callback(...args));
  }
  send(data: string | Uint8Array) {
    if (typeof data === 'string') this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
  }
  terminate() {
    this.close();
  }
  receive(message: unknown) {
    this.emit('message', JSON.stringify(message), false);
  }
}

const dirs: string[] = [];
const clients: RemoteHostClient[] = [];
afterEach(() => {
  clients.splice(0).forEach((client) => client.stop());
  dirs.splice(0).forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }));
});

function connect(hooks: HookAgentStatus[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remotea-hooks-prompt-'));
  dirs.push(dir);
  const socket = new Socket();
  const timers: ClientTimers = { setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {} };
  const client = new RemoteHostClient({
    hostId: 'desk',
    url: () => 'ws://desk:7717',
    token: () => 'synthetic-token',
    device: { id: 'device-test', name: 'Test' },
    appVersion: 'test',
    pinnedServerId: () => undefined,
    pinServer: () => {},
    intents: new PendingIntents(path.join(dir, 'pending.json')),
    onStatus: () => {},
    socket: () => socket,
    timers,
  });
  clients.push(client);
  client.start();
  socket.readyState = 1;
  socket.emit('open');
  socket.receive({
    t: 'welcome', proto: 1, serverId: 'server', bootId: 'boot', epoch: 'epoch', hostname: 'desk',
    you: 'device-test', groups: [], sessions: [], features: ['hooks', 'remoteaNames'], hooks,
  });
  return { client, socket };
}

describe('remote host status hooks', () => {
  it('prompts for a host that has an agent without the hooks, and accepting asks the server to install them', async () => {
    const { client, socket } = connect([
      { agent: 'claude', present: true, installed: false },
      { agent: 'codex', present: false, installed: false },
    ]);
    expect(client.status().hooks?.prompt).toBe(true);

    const result = client.installHooks();
    const request = socket.sent.find((msg) => msg.t === 'hooksInstall');
    expect(request).toBeDefined();
    socket.receive({ t: 'ack', rid: request!.rid, ok: true });
    expect(await result).toMatchObject({ ok: true });

    socket.receive({ t: 'hooksStatus', hooks: [{ agent: 'claude', present: true, installed: true }] });
    expect(client.status().hooks?.prompt).toBe(false);
  });
});
