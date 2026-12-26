// `--smoke` (src/main/smoke.ts): argument parsing, the pass/fail decision, and
// the step runner against fakes with a virtual clock. The Electron glue is
// exercised for real by .github/workflows/smoke.yml (Windows) and by
// `npx electron . --smoke` on Linux (see docs/remotea/desktop-security.md).
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SMOKE_TIMEOUT_MS,
  SMOKE_HOST,
  judgeSmoke,
  parseSmokeArgs,
  runSmoke,
  type RendererProbe,
  type SmokeDeps,
  type SmokeObservation,
} from '../../src/main/smoke';

describe('parseSmokeArgs', () => {
  it('is off for a normal launch', () => {
    expect(parseSmokeArgs(['remotea.exe'], {})).toBeNull();
    expect(parseSmokeArgs(['remotea.exe', '--smokey'], {})).toBeNull();
  });

  it('reads the flag, the out file and the timeout', () => {
    expect(parseSmokeArgs(['remotea.exe', '--smoke'], {})).toEqual({ outFile: null, timeoutMs: DEFAULT_SMOKE_TIMEOUT_MS });
    expect(parseSmokeArgs(['remotea.exe', '--smoke', '--smoke-out=C:\\a b\\r.json', '--smoke-timeout=30000'], {}))
      .toEqual({ outFile: 'C:\\a b\\r.json', timeoutMs: 30000 });
  });

  it('takes the environment too, argv winning', () => {
    expect(parseSmokeArgs(['x'], { REMOTEA_SMOKE: '1', REMOTEA_SMOKE_OUT: '/tmp/r.json', REMOTEA_SMOKE_TIMEOUT_MS: '20000' }))
      .toEqual({ outFile: '/tmp/r.json', timeoutMs: 20000 });
    expect(parseSmokeArgs(['x', '--smoke-out=/a.json'], { REMOTEA_SMOKE: '1', REMOTEA_SMOKE_OUT: '/b.json' })?.outFile).toBe('/a.json');
  });

  it('clamps nonsense timeouts', () => {
    expect(parseSmokeArgs(['--smoke', '--smoke-timeout=abc'], {})?.timeoutMs).toBe(DEFAULT_SMOKE_TIMEOUT_MS);
    expect(parseSmokeArgs(['--smoke', '--smoke-timeout=-5'], {})?.timeoutMs).toBe(DEFAULT_SMOKE_TIMEOUT_MS);
    expect(parseSmokeArgs(['--smoke', '--smoke-timeout=10'], {})?.timeoutMs).toBe(5000);
    expect(parseSmokeArgs(['--smoke', '--smoke-timeout=99999999'], {})?.timeoutMs).toBe(600000);
  });
});

const HOST = 'smoke-offline';
const SURF = 'surf-1';

/** What the renderer shows once the pane on the seeded host is up and its terminal is mounted. */
function probe(over: Partial<RendererProbe> = {}): RendererProbe {
  return { bridge: true, sandboxed: true, connectScreen: false, panes: 1, overlays: [{ paneId: 'pane-1', hostId: HOST, state: 'reconnecting', terminal: true }], ...over };
}

/** One look at an app where everything the check wants is there. */
function look(over: Partial<SmokeObservation> = {}): SmokeObservation {
  return { failure: null, probe: probe(), hostId: HOST, creates: [SURF], ...over };
}

describe('judgeSmoke', () => {
  it('passes when a pane shows the seeded host offline over a mounted terminal whose create reached the host', () => {
    expect(judgeSmoke(look())).toEqual({ kind: 'pass', paneId: 'pane-1', state: 'reconnecting', creates: [SURF] });
    expect(judgeSmoke(look({ probe: probe({ overlays: [{ paneId: 'pane-7', hostId: HOST, state: 'connecting', terminal: true }] }) })))
      .toEqual({ kind: 'pass', paneId: 'pane-7', state: 'connecting', creates: [SURF] });
  });

  it('keeps waiting on an overlay for another host, another state, or no pane', () => {
    const waits = [
      probe({ overlays: [{ paneId: 'pane-1', hostId: 'someone-else', state: 'reconnecting', terminal: true }] }),
      probe({ overlays: [{ paneId: 'pane-1', hostId: HOST, state: 'auth-failed', terminal: true }] }),
      probe({ overlays: [{ paneId: null, hostId: HOST, state: 'reconnecting', terminal: true }] }),
      probe({ panes: 0, overlays: [], connectScreen: true }),
    ];
    for (const p of waits) expect(judgeSmoke(look({ probe: p }))).toMatchObject({ kind: 'wait', missing: 'no-offline-pane' });
    // The renderer did not answer this time: not evidence of anything yet.
    expect(judgeSmoke(look({ probe: null }))).toMatchObject({ kind: 'wait', missing: 'no-offline-pane' });
    // The host was never saved, so no overlay can be the seeded host's.
    expect(judgeSmoke(look({ hostId: null }))).toMatchObject({ kind: 'wait', missing: 'no-offline-pane' });
  });

  it('does not pass on the offline banner alone: the pane must hold a mounted terminal', () => {
    const v = judgeSmoke(look({ probe: probe({ overlays: [{ paneId: 'pane-1', hostId: HOST, state: 'reconnecting', terminal: false }] }) }));
    expect(v).toEqual({
      kind: 'wait',
      missing: 'no-terminal-mounted',
      pane: { paneId: 'pane-1', state: 'reconnecting' },
      seen: `1 pane, overlays: ${HOST}=reconnecting, no terminal mounted under the banner, 1 create at the host`,
    });
  });

  it('does not pass until a terminal create for the seeded host reached its client', () => {
    expect(judgeSmoke(look({ creates: [] }))).toEqual({
      kind: 'wait',
      missing: 'no-terminal-create',
      pane: { paneId: 'pane-1', state: 'reconnecting' },
      seen: `1 pane, overlays: ${HOST}=reconnecting, terminal mounted, 0 creates at the host`,
    });
  });

  it('says what the window showed while it waits', () => {
    const v = judgeSmoke(look({ probe: probe({ panes: 0, overlays: [], connectScreen: true }), creates: [] }));
    expect(v).toEqual({ kind: 'wait', missing: 'no-offline-pane', seen: 'connect screen, 0 panes, no offline overlay' });
    const other = judgeSmoke(look({ probe: probe({ overlays: [{ paneId: 'pane-1', hostId: HOST, state: 'auth-failed', terminal: true }] }) }));
    expect(other).toEqual({ kind: 'wait', missing: 'no-offline-pane', seen: `1 pane, overlays: ${HOST}=auth-failed` });
    expect(judgeSmoke(look({ probe: probe({ panes: 0, overlays: [] }), hostId: null, creates: [] })))
      .toEqual({ kind: 'wait', missing: 'no-offline-pane', seen: 'the seeded host was not saved, 0 panes, no offline overlay' });
  });

  it('fails on a renderer crash, naming it, even when a stale probe looks fine', () => {
    expect(judgeSmoke(look({ failure: 'render-process-gone crashed (exit 5)' })))
      .toEqual({ kind: 'fail', reason: 'renderer-crashed', detail: 'render-process-gone crashed (exit 5)' });
  });

  it('fails when the preload API is absent', () => {
    const v = judgeSmoke(look({ probe: probe({ bridge: false, sandboxed: false, panes: 0, overlays: [] }) }));
    expect(v.kind).toBe('fail');
    expect(v).toMatchObject({ reason: 'preload-api-missing' });
  });

  it('fails when the preload is not sandboxed', () => {
    expect(judgeSmoke(look({ probe: probe({ sandboxed: false }) }))).toMatchObject({ kind: 'fail', reason: 'preload-not-sandboxed' });
  });
});

/**
 * A fake app with a virtual clock: a window that loads, then a pane on the
 * seeded host, then the terminal mounted in it, then its create at the host.
 */
function fakeApp(over: Partial<{
  loadFails: string;
  probeAnswersAfterMs: number;
  bridge: boolean;
  sandboxed: boolean;
  paneAfterMs: number | null;
  terminalAfterMs: number | null;
  createAfterMs: number | null;
  crashAtMs: number | null;
  hostId: string | null;
}> = {}) {
  const o = {
    loadFails: '', probeAnswersAfterMs: 500, bridge: true, sandboxed: true,
    paneAfterMs: 5000 as number | null, terminalAfterMs: 5500 as number | null, createAfterMs: 6000 as number | null,
    crashAtMs: null as number | null, hostId: HOST as string | null, ...over,
  };
  let t = 0;
  const deps: SmokeDeps = {
    now: () => t,
    sleep: async (ms) => { t += ms; },
    waitForWindowLoad: async () => { if (o.loadFails) throw new Error(o.loadFails); t += 100; },
    rendererFailure: () => (o.crashAtMs !== null && t >= o.crashAtMs ? 'render-process-gone crashed (exit 5)' : null),
    seededHostId: () => o.hostId,
    hostCreates: () => (o.createAfterMs !== null && t >= o.createAfterMs ? [SURF] : []),
    probeRenderer: async (): Promise<RendererProbe> => {
      if (t < o.probeAnswersAfterMs) throw new Error('Script failed to execute');
      const up = o.paneAfterMs !== null && t >= o.paneAfterMs;
      const terminal = o.terminalAfterMs !== null && t >= o.terminalAfterMs;
      return { bridge: o.bridge, sandboxed: o.sandboxed, connectScreen: false, panes: up ? 1 : 0, overlays: up ? [{ paneId: 'pane-1', hostId: HOST, state: 'reconnecting', terminal }] : [] };
    },
  };
  return { deps };
}

describe('runSmoke', () => {
  it('passes through every step once the terminal on the seeded host is mounted and its create is at the host', async () => {
    const { deps } = fakeApp();
    const r = await runSmoke(deps, { timeoutMs: 90_000 });
    expect(r.ok).toBe(true);
    expect(r.steps.map((s) => [s.name, s.ok])).toEqual([['window-load', true], ['renderer-bridge', true], ['offline-pane', true], ['terminal-create', true]]);
    expect(r).toMatchObject({ hostId: HOST, paneId: 'pane-1', state: 'reconnecting', creates: [SURF] });
    expect(r.error).toBeUndefined();
    // Not when the banner appeared (5000 ms), but when the create arrived.
    expect(r.durationMs).toBeGreaterThanOrEqual(6000);
    expect(r.durationMs).toBeLessThan(7000);
    expect(r.steps[2].ms).toBeLessThan(5500);
  });

  it('fails on a preload/load error, naming it', async () => {
    const { deps } = fakeApp({ loadFails: 'preload-error index.js: module not found: ../shared/host-info' });
    const r = await runSmoke(deps, { timeoutMs: 90_000 });
    expect(r.ok).toBe(false);
    expect(r.error).toBe('window-load: preload-error index.js: module not found: ../shared/host-info');
    expect(r.steps).toHaveLength(1);
  });

  it('fails at once when the preload API is absent', async () => {
    const { deps } = fakeApp({ bridge: false });
    const r = await runSmoke(deps, { timeoutMs: 90_000 });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('preload-api-missing');
    expect(r.error).toMatch(/^renderer-bridge: preload-api-missing: /);
    expect(r.durationMs).toBeLessThan(2000);
  });

  it('fails when the window is not sandboxed', async () => {
    const { deps } = fakeApp({ sandboxed: false });
    const r = await runSmoke(deps, { timeoutMs: 90_000 });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('preload-not-sandboxed');
    expect(r.error).toMatch(/^renderer-bridge: preload-not-sandboxed: /);
  });

  it('fails within its budget when no pane ever appears, saying what it saw', async () => {
    const { deps } = fakeApp({ paneAfterMs: null });
    const r = await runSmoke(deps, { timeoutMs: 20_000 });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('no-offline-pane');
    expect(r.error).toBe('offline-pane: no-offline-pane: timed out after 20000 ms (last seen: 0 panes, no offline overlay)');
    expect(r.durationMs).toBeLessThanOrEqual(20_000 + 250);
  });

  it('fails within its budget when the banner shows but no terminal is ever mounted under it', async () => {
    const { deps } = fakeApp({ terminalAfterMs: null });
    const r = await runSmoke(deps, { timeoutMs: 20_000 });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('no-terminal-mounted');
    expect(r.steps.map((s) => [s.name, s.ok])).toEqual([['window-load', true], ['renderer-bridge', true], ['offline-pane', true], ['terminal-create', false]]);
    expect(r.error).toBe(`terminal-create: no-terminal-mounted: timed out after 20000 ms (last seen: 1 pane, overlays: ${HOST}=reconnecting, no terminal mounted under the banner, 1 create at the host)`);
    expect(r.durationMs).toBeLessThanOrEqual(20_000 + 250);
  });

  it('fails within its budget when the banner and terminal show but no create ever reaches the host', async () => {
    const { deps } = fakeApp({ createAfterMs: null });
    const r = await runSmoke(deps, { timeoutMs: 20_000 });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('no-terminal-create');
    expect(r.steps.map((s) => [s.name, s.ok])).toEqual([['window-load', true], ['renderer-bridge', true], ['offline-pane', true], ['terminal-create', false]]);
    expect(r.error).toBe(`terminal-create: no-terminal-create: timed out after 20000 ms (last seen: 1 pane, overlays: ${HOST}=reconnecting, terminal mounted, 0 creates at the host)`);
    expect(r.durationMs).toBeLessThanOrEqual(20_000 + 250);
  });

  it('fails as soon as the renderer crashes, without waiting out the budget', async () => {
    const { deps } = fakeApp({ paneAfterMs: null, crashAtMs: 3000 });
    const r = await runSmoke(deps, { timeoutMs: 90_000 });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('renderer-crashed');
    expect(r.error).toBe('offline-pane: renderer-crashed: render-process-gone crashed (exit 5)');
    expect(r.durationMs).toBeLessThan(4000);
  });
});

describe('smoke wiring', () => {
  const repo = path.resolve(__dirname, '..', '..');
  it('isolates itself before anything reads the instance', () => {
    const index = fs.readFileSync(path.join(repo, 'src/main/index.ts'), 'utf8');
    const firstImport = index.split(/\r?\n/).find((l) => l.startsWith('import '));
    expect(firstImport).toBe("import './smoke-env';");
    const env = fs.readFileSync(path.join(repo, 'src/main/smoke-env.ts'), 'utf8');
    for (const v of ['REMOTEA_INSTANCE', 'REMOTEA_DISABLE_UPDATER']) expect(env).toContain(v);
  });

  it('seeds a host on this computer that nothing answers, so no session server is needed', () => {
    expect(SMOKE_HOST.url).toMatch(/^ws:\/\/127\.0\.0\.1:\d+$/);
    const env = fs.readFileSync(path.join(repo, 'src/main/smoke-env.ts'), 'utf8');
    expect(env).toContain('process.env.REMOTEA_SEED_HOST = JSON.stringify(SMOKE_HOST)');
  });

  it('prints the steps and the error from the result, in both scripts', () => {
    for (const file of ['scripts/smoke-windows.ps1', 'scripts/smoke-mac.sh']) {
      const script = fs.readFileSync(path.join(repo, file), 'utf8');
      expect(script).toContain('--smoke-timeout=');
      expect(script).toMatch(/\.steps/);
      expect(script).toMatch(/\.error/);
      // The probe types nothing, so there is no terminal screen to show.
      expect(script).not.toContain('screenTail');
    }
  });

  it('counts the creates the seeded host\'s own client holds, which only the create IPC path adds to', () => {
    const index = fs.readFileSync(path.join(repo, 'src/main/index.ts'), 'utf8');
    expect(index).toMatch(/hostCreates: \(\) => \{[^}]*remoteHosts\.client\(hostId\)\?\.restoringIds\(\)/);
  });

  it('is run by the Windows smoke workflow on the unpacked build and the installer', () => {
    const wf = fs.readFileSync(path.join(repo, '.github/workflows/smoke.yml'), 'utf8');
    expect(wf).toContain('runs-on: windows-latest');
    expect(wf).toContain('release/win-unpacked/remotea.exe');
    expect(wf).toMatch(/remotea-\$ver-setup\.exe/);
    expect(wf).toContain("tags: ['v*']");
  });

  // The Mac launch check: an unsigned (ad-hoc) arm64 build, its binary run
  // directly so the exit code comes back, with the result and crash reports
  // uploaded even when it fails.
  it('is run on macOS against the packaged app binary', () => {
    const wf = fs.readFileSync(path.join(repo, '.github/workflows/smoke.yml'), 'utf8');
    expect(wf).toContain('smoke-macos:');
    const mac = wf.slice(wf.indexOf('smoke-macos:'));
    expect(mac).toContain('runs-on: macos-15');
    expect(mac).toContain('npx electron-builder --mac dir --publish never');
    expect(mac).toContain('scripts/smoke-mac.sh release/mac-arm64/remotea.app/Contents/MacOS/remotea');
    expect(mac).toContain('DiagnosticReports');
    expect(wf).toContain("- 'scripts/smoke-mac.sh'");
    const script = fs.readFileSync(path.join(repo, 'scripts/smoke-mac.sh'), 'utf8');
    expect(script).toContain('--smoke-out=');
    expect(script).not.toMatch(/^\s*open\s/m);
  });
});
