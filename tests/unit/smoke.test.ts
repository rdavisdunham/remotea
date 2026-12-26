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

/** What the renderer shows once the pane on the seeded host is up. */
function probe(over: Partial<RendererProbe> = {}): RendererProbe {
  return { bridge: true, sandboxed: true, connectScreen: false, panes: 1, overlays: [{ paneId: 'pane-1', hostId: HOST, state: 'reconnecting' }], ...over };
}

describe('judgeSmoke', () => {
  it('passes when a pane shows the seeded host reconnecting or connecting', () => {
    expect(judgeSmoke({ failure: null, probe: probe(), hostId: HOST }))
      .toEqual({ kind: 'pass', paneId: 'pane-1', state: 'reconnecting' });
    expect(judgeSmoke({ failure: null, probe: probe({ overlays: [{ paneId: 'pane-7', hostId: HOST, state: 'connecting' }] }), hostId: HOST }))
      .toEqual({ kind: 'pass', paneId: 'pane-7', state: 'connecting' });
  });

  it('keeps waiting on an overlay for another host, another state, or no pane', () => {
    const waits = [
      probe({ overlays: [{ paneId: 'pane-1', hostId: 'someone-else', state: 'reconnecting' }] }),
      probe({ overlays: [{ paneId: 'pane-1', hostId: HOST, state: 'auth-failed' }] }),
      probe({ overlays: [{ paneId: null, hostId: HOST, state: 'reconnecting' }] }),
      probe({ panes: 0, overlays: [], connectScreen: true }),
    ];
    for (const p of waits) expect(judgeSmoke({ failure: null, probe: p, hostId: HOST }).kind).toBe('wait');
    // The renderer did not answer this time: not evidence of anything yet.
    expect(judgeSmoke({ failure: null, probe: null, hostId: HOST }).kind).toBe('wait');
    // The host was never saved, so no overlay can be the seeded host's.
    expect(judgeSmoke({ failure: null, probe: probe(), hostId: null }).kind).toBe('wait');
  });

  it('says what the window showed while it waits', () => {
    const v = judgeSmoke({ failure: null, probe: probe({ panes: 0, overlays: [], connectScreen: true }), hostId: HOST });
    expect(v).toEqual({ kind: 'wait', seen: 'connect screen, 0 panes, no offline overlay' });
    const other = judgeSmoke({ failure: null, probe: probe({ overlays: [{ paneId: 'pane-1', hostId: HOST, state: 'auth-failed' }] }), hostId: HOST });
    expect(other).toEqual({ kind: 'wait', seen: `1 pane, overlays: ${HOST}=auth-failed` });
    expect(judgeSmoke({ failure: null, probe: probe({ panes: 0, overlays: [] }), hostId: null }))
      .toEqual({ kind: 'wait', seen: 'the seeded host was not saved, 0 panes, no offline overlay' });
  });

  it('fails on a renderer crash, naming it, even when a stale probe looks fine', () => {
    expect(judgeSmoke({ failure: 'render-process-gone crashed (exit 5)', probe: probe(), hostId: HOST }))
      .toEqual({ kind: 'fail', reason: 'renderer-crashed', detail: 'render-process-gone crashed (exit 5)' });
  });

  it('fails when the preload API is absent', () => {
    const v = judgeSmoke({ failure: null, probe: probe({ bridge: false, sandboxed: false, panes: 0, overlays: [] }), hostId: HOST });
    expect(v.kind).toBe('fail');
    expect(v).toMatchObject({ reason: 'preload-api-missing' });
  });

  it('fails when the preload is not sandboxed', () => {
    expect(judgeSmoke({ failure: null, probe: probe({ sandboxed: false }), hostId: HOST })).toMatchObject({ kind: 'fail', reason: 'preload-not-sandboxed' });
  });
});

/** A fake app with a virtual clock: a window that loads, then a pane on the seeded host. */
function fakeApp(over: Partial<{
  loadFails: string;
  probeAnswersAfterMs: number;
  bridge: boolean;
  sandboxed: boolean;
  paneAfterMs: number | null;
  crashAtMs: number | null;
  hostId: string | null;
}> = {}) {
  const o = { loadFails: '', probeAnswersAfterMs: 500, bridge: true, sandboxed: true, paneAfterMs: 5000 as number | null, crashAtMs: null as number | null, hostId: HOST as string | null, ...over };
  let t = 0;
  const deps: SmokeDeps = {
    now: () => t,
    sleep: async (ms) => { t += ms; },
    waitForWindowLoad: async () => { if (o.loadFails) throw new Error(o.loadFails); t += 100; },
    rendererFailure: () => (o.crashAtMs !== null && t >= o.crashAtMs ? 'render-process-gone crashed (exit 5)' : null),
    seededHostId: () => o.hostId,
    probeRenderer: async (): Promise<RendererProbe> => {
      if (t < o.probeAnswersAfterMs) throw new Error('Script failed to execute');
      const up = o.paneAfterMs !== null && t >= o.paneAfterMs;
      return { bridge: o.bridge, sandboxed: o.sandboxed, connectScreen: false, panes: up ? 1 : 0, overlays: up ? [{ paneId: 'pane-1', hostId: HOST, state: 'reconnecting' }] : [] };
    },
  };
  return { deps };
}

describe('runSmoke', () => {
  it('passes through every step once the pane on the seeded host shows it offline', async () => {
    const { deps } = fakeApp();
    const r = await runSmoke(deps, { timeoutMs: 90_000 });
    expect(r.ok).toBe(true);
    expect(r.steps.map((s) => [s.name, s.ok])).toEqual([['window-load', true], ['renderer-bridge', true], ['offline-pane', true]]);
    expect(r).toMatchObject({ hostId: HOST, paneId: 'pane-1', state: 'reconnecting' });
    expect(r.error).toBeUndefined();
    expect(r.durationMs).toBeGreaterThanOrEqual(5000);
    expect(r.durationMs).toBeLessThan(6000);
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
