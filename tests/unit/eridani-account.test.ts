import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EridaniAccount } from '../../src/main/remote-hosts/eridani-account';
import { HostStore, type SecretBox } from '../../src/main/remote-hosts/host-config';
import type { EridaniAccountState } from '../../src/shared/remote-hosts-types';

const dirs: string[] = [];
function tmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'remotea-eridani-acct-'));
  dirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const fakeBox: SecretBox = {
  isEncryptionAvailable: () => true,
  encryptString: (plain) => Buffer.from(`enc:${plain}`, 'utf8'),
  decryptString: (enc) => {
    const s = enc.toString('utf8');
    if (!s.startsWith('enc:')) throw new Error('bad cipher');
    return s.slice(4);
  },
};

describe('EridaniAccount device-approval sign-in', () => {
  it('starts pairing, opens browser, polls until approved, encrypts app key, and fetches servers/wanted', async () => {
    const dir = tmpDir();
    const states: EridaniAccountState[] = [];
    const opened: string[] = [];
    let signedInCount = 0;
    let poll = 0;

    const fakeFetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const s = String(url);
      if (s.endsWith('/api/v1/auth/device/start')) {
        const body = JSON.parse(String(init?.body));
        expect(body.kind).toBe('app');
        expect(body.tailscale_node_id).toBe('n-win');
        return new Response(JSON.stringify({
          device_code: 'dev-code-abcdef123456',
          user_code: 'WXYZ-2345',
          verification_url: 'https://app.eridani.app/?pair=WXYZ-2345',
          expires_at: new Date(Date.now() + 600_000).toISOString(),
          interval_seconds: 1,
        }), { status: 200 });
      }
      if (s.endsWith('/api/v1/auth/device/collect')) {
        poll += 1;
        if (poll === 1) return new Response(JSON.stringify({ status: 'pending', interval_seconds: 1 }), { status: 200 });
        return new Response(JSON.stringify({
          status: 'approved',
          device_id: 'app-dev-1',
          name: 'DavisPC',
          web_url: 'https://app.eridani.app',
          app_key: 'eri_bot_appkey123456',
        }), { status: 200 });
      }
      if (s.endsWith('/api/v1/external/remotea/servers')) {
        expect((init?.headers as Record<string, string>)?.authorization).toBe('Bearer eri_bot_appkey123456');
        return new Response(JSON.stringify({
          servers: [{
            id: 'srv-dev-1',
            name: 'k7',
            machine_id: 'srv-uuid-1',
            tailscale_node_id: 'n-k7',
            tailscale_dns_name: 'k7.tail957c2.ts.net',
            port: 7717,
            url: 'ws://k7.tail957c2.ts.net:7717',
          }],
        }), { status: 200 });
      }
      if (s.endsWith('/api/v1/external/remotea/devices')) {
        return new Response(JSON.stringify({
          devices: [],
          wanted: [{ id: 'w-1', tailscale_node_id: 'n-surf', name: 'Surface', tailscale_dns_name: 'surface.ts.net' }],
        }), { status: 200 });
      }
      if (s.endsWith('/api/v1/external/remotea/wanted/w-1/approve')) {
        return new Response(JSON.stringify({ id: 'app-dev-2', kind: 'app', name: 'Surface' }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    });

    const signedInPromise = new Promise<void>((resolve) => {
      const acct = new EridaniAccount({
        file: path.join(dir, 'eridani-account.json'),
        box: fakeBox,
        appVersion: '1.0.0',
        fetch: fakeFetch as unknown as typeof fetch,
        tailscaleSelf: async () => ({ nodeId: 'n-win', dnsName: 'davispc.tail957c2.ts.net', hostname: 'DavisPC' }),
        hostname: () => 'DavisPC',
        openExternal: (u) => { opened.push(u); },
        sleep: async () => {},
        onState: (st) => states.push(st),
        onSignedIn: () => {
          signedInCount += 1;
          resolve();
        },
      });
      void acct.startSignIn().then(() => {
        expect(opened).toEqual(['https://app.eridani.app/?pair=WXYZ-2345']);
      });
    });

    await signedInPromise;
    expect(signedInCount).toBe(1);
    expect(states.some((s) => s.status === 'pending' && s.userCode === 'WXYZ-2345')).toBe(true);
    expect(states[states.length - 1].status).toBe('signed-in');

    // Stored file must not contain plaintext key.
    const rawFile = fs.readFileSync(path.join(dir, 'eridani-account.json'), 'utf8');
    expect(rawFile).not.toContain('eri_bot_appkey123456');

    // Reloading reads encrypted key and calls authenticated endpoints.
    const reloaded = new EridaniAccount({
      file: path.join(dir, 'eridani-account.json'),
      box: fakeBox,
      appVersion: '1.0.0',
      fetch: fakeFetch as unknown as typeof fetch,
      onState: () => {},
    });
    expect(reloaded.signedIn).toBe(true);
    const servers = await reloaded.fetchServers();
    expect(servers).toHaveLength(1);
    expect(servers[0].name).toBe('k7');
    const devs = await reloaded.fetchDevices();
    expect(devs.wanted[0].id).toBe('w-1');
    const approved = await reloaded.approveWanted('w-1');
    expect(approved.name).toBe('Surface');

    reloaded.signOut();
    expect(reloaded.signedIn).toBe(false);
    expect(fs.existsSync(path.join(dir, 'eridani-account.json'))).toBe(false);
  });

  it('HostStore.upsertEridaniServer adds Tailscale hosts and preserves manually disabled hosts', () => {
    const dir = tmpDir();
    const store = new HostStore(path.join(dir, 'remote-hosts.json'), fakeBox);
    const first = store.upsertEridaniServer({
      id: 'srv-1',
      name: 'k7',
      server_id: 'sid-1',
      tailscale_node_id: 'n-k7',
      tailscale_dns_name: 'k7.tail957c2.ts.net',
      port: 7717,
      url: 'ws://k7.tail957c2.ts.net:7717',
    });
    expect(first?.created).toBe(true);
    expect(first?.host.authMode).toBe('tailscale');
    expect(first?.host.enabled).toBe(true);
    expect(first?.host.tokenEnc).toBeUndefined();

    // Refuse non-Tailscale plain ws:// auto-discovery.
    expect(store.upsertEridaniServer({
      id: 'srv-plain',
      name: 'unsafe',
      url: 'ws://example.com:7717',
    })).toBeNull();

    // Disable k7 manually; re-sync must keep it disabled.
    store.save({ id: first!.host.id, name: 'k7', url: first!.host.url, enabled: false, authMode: 'tailscale' });
    const resynced = store.upsertEridaniServer({
      id: 'srv-1',
      name: 'k7',
      server_id: 'sid-1',
      tailscale_node_id: 'n-k7',
      tailscale_dns_name: 'k7.tail957c2.ts.net',
      port: 7717,
      url: 'ws://k7.tail957c2.ts.net:7717',
    });
    expect(resynced?.host.enabled).toBe(false);
  });
});
