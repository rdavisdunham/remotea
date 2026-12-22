import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import WebSocket from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Registry } from '../src/registry';
import { Hub } from '../src/hub';
import { DEVICE_NOT_ADDED_HEADER, DEVICE_NOT_ADDED_VALUE, DEVICE_REMOVED_CODE, RemoteaServer } from '../src/server';
import { DeviceStore } from '../src/devices';
import { parseTailscaleSelf, parseTailscaleWhois, type TailscaleSelf, type TailscaleWhois } from '../src/tailscale';
import { devicesCommand, loginCommand } from '../src/eridani-login';
import { parseDownFrame } from '../../src/shared/eridani-link-protocol';
import { PROTO } from '../../src/shared/remote-host-protocol';

const dirs: string[] = [];
function tmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'remotea-simple-conn-'));
  dirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const SELF: TailscaleSelf = {
  nodeId: 'neBHGgm8Qn11CNTRL',
  userId: '5531674205057127',
  hostname: 'k7',
  dnsName: 'k7.tail957c2.ts.net',
  tags: [],
};

function makeFakePty() {
  return {
    pid: 1234,
    cols: 80,
    rows: 24,
    onData: () => ({ dispose: () => {} }),
    onExit: () => ({ dispose: () => {} }),
    write: () => {},
    resize: () => {},
    kill: () => {},
  };
}

async function setupServer(opts: {
  dir?: string;
  whois: TailscaleWhois | null;
  devices?: DeviceStore;
  glassfaceDeviceId?: string;
}) {
  const dir = opts.dir ?? tmpDir();
  const registry = Registry.load({ file: path.join(dir, 'registry.json'), bootId: 'b1' });
  const hub = new Hub({
    registry,
    spawn: () => makeFakePty(),
    bootId: 'b1',
    serverId: 'srv-1',
    hostname: 'k7',
    glassfaceDeviceId: opts.glassfaceDeviceId,
    glassfaceSharedGroups: !!opts.glassfaceDeviceId,
  });
  const devices = opts.devices ?? new DeviceStore(dir);
  const wanted: Array<{ tailscaleNodeId: string; name: string; tailscaleDnsName?: string }> = [];
  const server = new RemoteaServer({
    hub,
    token: () => 'secret-tok',
    isDeviceAllowed: (id) => devices.hasNode(id),
    tailscale: {
      self: async () => SELF,
      whois: async () => opts.whois,
    },
    onWanted: (peer) => {
      wanted.push(peer);
      hub.reportWanted(peer);
    },
  });
  // Listen on a non-loopback-looking check? Node tests dial 127.0.0.1, so we mock isLoopbackIp via whois tests below.
  const port = await server.listen('127.0.0.1', 0);
  return { dir, hub, registry, devices, wanted, server, port };
}

describe('tailscale JSON parsing', () => {
  it('reads Self.ID from status --json and Node.StableID (not numeric Node.ID) from whois --json', () => {
    const self = parseTailscaleSelf(JSON.stringify({
      Self: { ID: 'neBHGgm8Qn11CNTRL', UserID: 5531674205057127, HostName: 'k7', DNSName: 'k7.tail957c2.ts.net.', Tags: null },
    }));
    expect(self).toEqual(SELF);

    const who = parseTailscaleWhois(JSON.stringify({
      Node: {
        ID: 5813918118034481,
        StableID: 'nX4BR9abEC11CNTRL',
        Name: 'surfacedavy.tail957c2.ts.net.',
        ComputedName: 'surfacedavy',
        User: 5531674205057127,
        Tags: null,
      },
    }));
    expect(who).toEqual({
      nodeId: 'nX4BR9abEC11CNTRL',
      userId: '5531674205057127',
      name: 'surfacedavy',
      dnsName: 'surfacedavy.tail957c2.ts.net',
      tags: [],
    });
  });

  it('returns null when whois lacks StableID or errors', () => {
    expect(parseTailscaleWhois(JSON.stringify({ Node: { ID: 123, User: 456 } }))).toBeNull();
    expect(parseTailscaleWhois('not json')).toBeNull();
  });
});

describe('DeviceStore and local removal (works while Eridani is down)', () => {
  it('persists synced devices, removes locally immediately, and refuses stale sync resurrection', () => {
    const dir = tmpDir();
    const store = new DeviceStore(dir, { now: () => 5_000 });
    store.applySync([
      { id: 'd1', kind: 'app', name: 'DavisPC', tailscale_node_id: 'n-pc', updated_at: 1_000 },
      { id: 'd2', kind: 'app', name: 'Surface', tailscale_node_id: 'n-surf', updated_at: 1_000 },
    ], 'rev-1');
    expect(store.hasNode('n-pc')).toBe(true);
    expect(store.hasNode('n-surf')).toBe(true);

    // Local remove via CLI helper.
    const out: string[] = [];
    expect(devicesCommand(dir, ['remove', 'surface'], (s) => out.push(s))).toBe(0);
    expect(out.join('')).toContain('Surface');
    store.reload();
    expect(store.hasNode('n-surf')).toBe(false);

    // Stale sync with updated_at <= revokedAt must not resurrect Surface.
    store.applySync([
      { id: 'd1', kind: 'app', name: 'DavisPC', tailscale_node_id: 'n-pc', updated_at: 1_000 },
      { id: 'd2', kind: 'app', name: 'Surface', tailscale_node_id: 'n-surf', updated_at: 1_000 },
    ], 'rev-1');
    expect(store.hasNode('n-surf')).toBe(false);

    // Re-adding in Eridani with newer updated_at restores Surface.
    store.applySync([
      { id: 'd1', kind: 'app', name: 'DavisPC', tailscale_node_id: 'n-pc', updated_at: 1_000 },
      { id: 'd2', kind: 'app', name: 'Surface', tailscale_node_id: 'n-surf', updated_at: Date.now() + 60_000 },
    ], 'rev-2');
    expect(store.hasNode('n-surf')).toBe(true);
  });
});

describe('RemoteaServer dual auth (Bearer loopback/Glassface + Tailscale whois)', () => {
  it('keeps Bearer token over loopback working for Glassface gateway', async () => {
    const ctx = await setupServer({ whois: null, glassfaceDeviceId: 'glassface-m1-gateway' });
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${ctx.port}`, {
        headers: { Authorization: 'Bearer secret-tok' },
      });
      const welcome = await new Promise<Record<string, unknown>>((resolve, reject) => {
        ws.once('open', () => ws.send(JSON.stringify({
          t: 'hello',
          proto: PROTO,
          device: { id: 'glassface-m1-gateway', name: 'Glassface' },
          app: { name: 'glassface', version: '1.0.0' },
          features: ['glassfaceGateway'],
        })));
        ws.once('message', (data) => resolve(JSON.parse(data.toString())));
        ws.once('error', reject);
      });
      expect(welcome.t).toBe('welcome');
      expect((welcome.features as string[])).toContain('glassfaceSharedGroups');
      ws.close();
    } finally {
      await ctx.server.close();
    }
  });

  it('requires a token on loopback when no Authorization header is sent', async () => {
    const ctx = await setupServer({
      whois: { nodeId: 'n-pc', userId: SELF.userId, name: 'DavisPC', dnsName: 'davispc.ts.net', tags: [] },
    });
    ctx.devices.applySync([{ id: 'd1', kind: 'app', name: 'DavisPC', tailscale_node_id: 'n-pc' }], 'r1');
    try {
      const uploadStatus = await new Promise<number>((resolve) => {
        const req = http.request(
          `http://127.0.0.1:${ctx.port}/upload?surf=surf-1&name=a.txt`,
          { method: 'POST' },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on('error', () => resolve(0));
        req.end('hello');
      });
      expect(uploadStatus).toBe(401);

      const wsStatus = await new Promise<number>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${ctx.port}`);
        ws.once('unexpected-response', (_req, res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        ws.once('open', () => {
          ws.close();
          resolve(101);
        });
        ws.once('error', () => {
          /* handled by unexpected-response */
        });
      });
      expect(wsStatus).toBe(401);
    } finally {
      await ctx.server.close();
    }
  });

  it('admits added Tailscale node, refuses not-added (wanted + header), another user, tagged node, whois failure, and closes removed sockets', async () => {
    const ctx = await setupServer({ whois: null });
    try {
      const admit = (ctx.server as unknown as {
        admit(req: http.IncomingMessage): Promise<{ ok: boolean; status?: number; headers?: Record<string, string> }>;
      }).admit.bind(ctx.server);
      const fakeReq = () => ({ socket: { remoteAddress: '100.119.65.125' }, headers: {} } as unknown as http.IncomingMessage);

      // whois failure -> 403 fail closed
      let r = await admit(fakeReq());
      expect(r.ok).toBe(false);
      expect(r.status).toBe(403);
      expect(ctx.wanted).toHaveLength(0);

      // another Tailscale user -> 403, not wanted
      (ctx.server as unknown as { opts: { tailscale: { whois(): Promise<TailscaleWhois> } } }).opts.tailscale.whois = async () => ({
        nodeId: 'n-other', userId: '9999999', name: 'StrangersPC', dnsName: 'stranger.ts.net', tags: [],
      });
      r = await admit(fakeReq());
      expect(r.ok).toBe(false);
      expect(r.status).toBe(403);
      expect(ctx.wanted).toHaveLength(0);

      // tagged node -> 403, not wanted
      (ctx.server as unknown as { opts: { tailscale: { whois(): Promise<TailscaleWhois> } } }).opts.tailscale.whois = async () => ({
        nodeId: 'n-tag', userId: SELF.userId, name: 'TaggedBox', dnsName: 'tag.ts.net', tags: ['tag:server'],
      });
      r = await admit(fakeReq());
      expect(r.ok).toBe(false);
      expect(r.status).toBe(403);
      expect(ctx.wanted).toHaveLength(0);

      // owner untagged node, not added yet -> 403 + X-Remotea-Auth: device-not-added + wanted reported
      (ctx.server as unknown as { opts: { tailscale: { whois(): Promise<TailscaleWhois> } } }).opts.tailscale.whois = async () => ({
        nodeId: 'n-davispc', userId: SELF.userId, name: 'DavisPC', dnsName: 'davispc.ts.net', tags: [],
      });
      r = await admit(fakeReq());
      expect(r.ok).toBe(false);
      expect(r.status).toBe(403);
      expect(r.headers?.[DEVICE_NOT_ADDED_HEADER]).toBe(DEVICE_NOT_ADDED_VALUE);
      expect(ctx.wanted).toHaveLength(1);
      expect(ctx.wanted[0].tailscaleNodeId).toBe('n-davispc');

      // Now add DavisPC -> admitted!
      ctx.devices.applySync([{ id: 'd1', kind: 'app', name: 'DavisPC', tailscale_node_id: 'n-davispc' }], 'r1');
      r = await admit(fakeReq());
      expect(r.ok).toBe(true);

      // Removing DavisPC closes any open Tailscale socket with 4403.
      const fakeWs = { close: vi.fn(), terminate: vi.fn(), once: vi.fn(), readyState: 1 };
      (ctx.server as unknown as { conns: Set<unknown> }).conns.add({
        auth: { kind: 'tailscale', tailscaleNodeId: 'n-davispc' },
        revoked: false,
        revoke(code = DEVICE_REMOVED_CODE) { this.revoked = true; fakeWs.close(code); },
      });
      ctx.devices.removeLocal('DavisPC');
      expect(ctx.server.checkDevices()).toBe(1);
      expect(fakeWs.close).toHaveBeenCalledWith(DEVICE_REMOVED_CODE);
    } finally {
      await ctx.server.close();
    }
  });
});

describe('devices.sync frame and remotea login target preservation', () => {
  it('parses devices.sync down-frame', () => {
    const f = parseDownFrame({
      v: 1,
      id: 'm1',
      conn_epoch: 1,
      t: 'devices.sync',
      at: Date.now(),
      revision: 'abc123',
      devices: [{ id: 'd1', kind: 'app', name: 'DavisPC', tailscale_node_id: 'n-pc' }],
    });
    expect(f?.t).toBe('devices.sync');
  });

  it('preserves existing targets in eridani.json when running remotea login', async () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'eridani.json'), JSON.stringify({
      enabled: false,
      url: 'wss://app.eridani.app/api/v1/external/agents/link',
      targets: [{ id: 'my-repo', repo: '/home/davin/my-repo', worktreeRoot: '/tmp/wt', base: 'main', launch: { claude: { enabled: true } }, verify: [] }],
    }));
    const calls: string[] = [];
    const fakeFetch = vi.fn(async (url: string | URL) => {
      const s = String(url);
      calls.push(s);
      if (s.endsWith('/api/v1/auth/device/start')) {
        return new Response(JSON.stringify({
          device_code: 'dev-code-1234567890',
          user_code: 'ABCD-EFGH',
          verification_url: 'https://app.eridani.app/?pair=ABCD-EFGH',
          expires_at: '2026-12-22T02:00:00Z',
          interval_seconds: 1,
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        status: 'approved',
        device_id: 'dev-uuid-1',
        web_url: 'https://app.eridani.app',
        link_url: 'wss://app.eridani.app/api/v1/external/agents/link',
        mcp_url: 'https://app.eridani.app/api/v1/external/mcp/',
        link_key: 'eri_bot_linkkeyexample12345',
        mcp_key: 'eri_bot_mcpkeyexample12345',
      }), { status: 200 });
    });

    const out: string[] = [];
    const code = await loginCommand(dir, ['--url', 'https://app.eridani.app', '--machine', 'k7', '--no-open'], {
      fetch: fakeFetch as unknown as typeof fetch,
      tailscaleExec: async () => JSON.stringify({
        Self: { ID: 'neBHGgm8Qn11CNTRL', UserID: 1, HostName: 'k7', DNSName: 'k7.ts.net.', Tags: null },
      }),
      write: (s) => out.push(s),
      sleep: async () => {},
      pollLimit: 3,
    });
    expect(code).toBe(0);
    expect(fs.readFileSync(path.join(dir, 'eridani-token'), 'utf8').trim()).toBe('eri_bot_linkkeyexample12345');
    expect(fs.readFileSync(path.join(dir, 'eridani-mcp-token'), 'utf8').trim()).toBe('eri_bot_mcpkeyexample12345');
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'eridani.json'), 'utf8'));
    expect(saved.enabled).toBe(true);
    expect(saved.everLinked).toBe(true);
    expect(saved.targets).toHaveLength(1);
    expect(saved.targets[0].id).toBe('my-repo');
    expect(calls).toHaveLength(2);
  });
});
