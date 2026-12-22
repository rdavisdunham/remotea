import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { evaluate, wasLinkedBefore, type DoctorFacts } from '../src/doctor';
import { Hub, type HubConn } from '../src/hub';
import { Registry } from '../src/registry';
import { PROTO, type EridaniLinkSummary, type RemoteRepoItem, type ServerMsg } from '../../src/shared/remote-host-protocol';

const dirs: string[] = [];
function tmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'remotea-status-repos-'));
  dirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function baseFacts(eridani: DoctorFacts['eridani']): DoctorFacts {
  return {
    now: Date.now(),
    hostname: 'k7',
    home: '/home/davin',
    probed: false,
    service: { unitFile: '/home/davin/.config/systemd/user/remotea.service', installed: true, active: 'active', enabled: 'enabled', user: 'davin', path: '/usr/bin' },
    listener: { port: 7717, accepting: true, healthy: true, hookPort: 7718, hookAccepting: true, token: true },
    running: null,
    diskBuild: { sha: 'abc123456789', dirty: false, builtAt: null, proto: 1, capsVersion: 1 },
    helper: { installed: null, shipped: null },
    agentHooks: [],
    eridani,
    collector: { sqlite: null, stateMtime: null, scan: null },
    targets: [],
    readiness: [],
    readinessSource: 'disk',
    serviceEnv: {},
    bwrap: null,
    disks: [],
    uploads: null,
    worktrees: null,
    registry: null,
  };
}

describe('doctor lost-link detection (PR 4)', () => {
  it('detects prior link from everLinked, disabled eridani.json, targets, or eridani files', () => {
    const clean = tmpDir();
    expect(wasLinkedBefore(clean)).toBe(false);

    const withToken = tmpDir();
    fs.writeFileSync(path.join(withToken, 'eridani-token'), 'eri_bot_abc12345');
    expect(wasLinkedBefore(withToken)).toBe(true);

    const withTargets = tmpDir();
    fs.writeFileSync(path.join(withTargets, 'eridani.json'), JSON.stringify({ enabled: false, url: 'wss://app.eridani.app/x', targets: [{ id: 'r1' }] }));
    expect(wasLinkedBefore(withTargets)).toBe(true);
  });

  it('warns when a server that was linked before has no active link', () => {
    const lost = evaluate(baseFacts({ configured: false, enabled: false, keyPresent: false, everLinked: true, mode: 'authoritative', link: null }));
    const item = lost.find((i) => i.id === 'eridani.link');
    expect(item?.level).toBe('warn');
    expect(item?.summary).toContain('linked before');
    expect(item?.fix).toContain('remotea login');

    const fresh = evaluate(baseFacts({ configured: false, enabled: false, keyPresent: false, everLinked: false, mode: 'authoritative', link: null }));
    expect(fresh.find((i) => i.id === 'eridani.link')?.level).toBe('ok');
  });
});

describe('Hub eridaniStatus and reposList/repoToggle (PR 4)', () => {
  it('sends eridaniStatus to desktop apps, broadcasts updates, allows reposList/repoToggle, and refuses Glassface', async () => {
    const dir = tmpDir();
    const registry = Registry.load({ file: path.join(dir, 'registry.json'), bootId: 'b1' });
    let repos: RemoteRepoItem[] = [
      { id: 'remotea', path: '/home/davin/remotea', name: 'remotea', base: 'main', enabled: false, verifyCount: 0 },
    ];
    let summary: EridaniLinkSummary = { state: 'lost', detail: 'Eridani link is off', everLinked: true, targetCount: 0 };
    const hub = new Hub({
      registry,
      spawn: () => ({ pid: 1, cols: 80, rows: 24, onData: () => ({ dispose: () => {} }), onExit: () => ({ dispose: () => {} }), write: () => {}, resize: () => {}, kill: () => {} }),
      bootId: 'b1',
      serverId: 'srv-1',
      glassfaceDeviceId: 'glass-1',
      eridaniSummary: () => summary,
      repos: {
        list: async () => repos,
        toggle: async (repoPath, enabled) => {
          repos = repos.map((r) => r.path === repoPath ? { ...r, enabled } : r);
          return repos;
        },
      },
    });

    const appMsgs: ServerMsg[] = [];
    const glassMsgs: ServerMsg[] = [];
    const appConn: HubConn = { id: 1, device: null, sendBinary: () => {}, sendJson: (m) => appMsgs.push(m as ServerMsg), close: () => {} };
    const glassConn: HubConn = { id: 2, device: null, sendBinary: () => {}, sendJson: (m) => glassMsgs.push(m as ServerMsg), close: () => {} };
    hub.connect(appConn);
    hub.connect(glassConn);

    hub.handle(appConn, { t: 'hello', proto: PROTO, device: { id: 'dev-win', name: 'DavisPC' }, app: { name: 'remotea', version: '1.0' } });
    hub.handle(glassConn, { t: 'hello', proto: PROTO, device: { id: 'glass-1', name: 'Glass' }, app: { name: 'glass', version: '1.0' }, features: ['glassfaceGateway'] });

    const appWelcome = appMsgs.find((m) => m.t === 'welcome') as Extract<ServerMsg, { t: 'welcome' }>;
    expect(appWelcome.features).toContain('eridaniStatus');
    expect(appWelcome.features).toContain('repos');
    expect(appWelcome.eridani?.state).toBe('lost');

    const glassWelcome = glassMsgs.find((m) => m.t === 'welcome') as Extract<ServerMsg, { t: 'welcome' }>;
    expect(glassWelcome.features).not.toContain('repos');
    expect(glassWelcome.eridani).toBeUndefined();

    // Desktop can list and toggle repos.
    hub.handle(appConn, { t: 'reposList', rid: 1 });
    await new Promise((r) => setTimeout(r, 10));
    expect(appMsgs.find((m) => m.t === 'reposResult' && m.rid === 1)).toMatchObject({ ok: true, repos: [{ name: 'remotea', enabled: false }] });

    hub.handle(appConn, { t: 'repoToggle', rid: 2, path: '/home/davin/remotea', enabled: true });
    await new Promise((r) => setTimeout(r, 10));
    expect(appMsgs.find((m) => m.t === 'reposResult' && m.rid === 2)).toMatchObject({ ok: true, repos: [{ name: 'remotea', enabled: true }] });

    // Glassface is refused.
    hub.handle(glassConn, { t: 'reposList', rid: 3 });
    await new Promise((r) => setTimeout(r, 10));
    expect(glassMsgs.find((m) => m.t === 'reposResult' && m.rid === 3)).toMatchObject({ ok: false, error: 'not permitted' });

    // Broadcast eridaniStatus reaches desktop only.
    summary = { state: 'ready', detail: 'Linked as k7', everLinked: true, targetCount: 1 };
    hub.broadcastEridaniStatus(summary);
    expect(appMsgs.some((m) => m.t === 'eridaniStatus' && m.eridani.state === 'ready')).toBe(true);
    expect(glassMsgs.some((m) => m.t === 'eridaniStatus')).toBe(false);
  });
});
