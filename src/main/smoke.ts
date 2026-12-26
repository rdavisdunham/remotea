// `--smoke`: a release smoke test the PACKAGED app runs on itself (the smoke
// workflow, .github/workflows/smoke.yml; README "Releases").
//
//   remotea.exe --smoke [--smoke-out=<result.json>] [--smoke-timeout=<ms>]
//
// Terminals run on remote hosts only, and a CI runner has no session server.
// So the run seeds one host at an address on this computer that nothing
// answers (smoke-env.ts sets REMOTEA_SEED_HOST), opens the normal main window,
// and waits for the renderer to open its first terminal on that host and show
// the offline banner over it (RemoteOverlay's `data-state` / `data-host-id`).
// A pass means window, sandboxed preload, renderer, host list and the
// remote-pane path all work in the shipped binary. Writes a JSON result and
// exits 0 (pass) or 1 (fail) within the timeout.
//
// This file is the pure part (argument parsing, the pass/fail decision, the
// step runner), unit-tested with fakes in tests/unit/smoke.test.ts. The
// Electron glue is runSmokeMode in index.ts; the env isolation (own instance,
// no updater, the seeded host) is smoke-env.ts, imported first by index.ts.

export const SMOKE_FLAG = '--smoke';
export const DEFAULT_SMOKE_TIMEOUT_MS = 90_000;

/**
 * The host a smoke run seeds. Port 1 on this computer: nothing listens there,
 * so the connection is refused and the host stays connecting / reconnecting.
 * The URL is already in the form the host store saves, so it finds the host again.
 */
export const SMOKE_HOST = { name: 'smoke-offline', url: 'ws://127.0.0.1:1', token: 'smoke' } as const;

export interface SmokeOptions {
  /** Where the JSON result goes; null = the caller's default (app data dir). */
  outFile: string | null;
  timeoutMs: number;
}

function argValue(argv: readonly string[], name: string): string | undefined {
  const prefix = `${name}=`;
  const hit = argv.find((a) => a.startsWith(prefix));
  return hit === undefined ? undefined : hit.slice(prefix.length);
}

/** Smoke options from argv/env, or null when this is a normal launch. */
export function parseSmokeArgs(argv: readonly string[], env: Record<string, string | undefined>): SmokeOptions | null {
  const enabled = argv.includes(SMOKE_FLAG) || env.REMOTEA_SMOKE === '1';
  if (!enabled) return null;
  const outFile = argValue(argv, '--smoke-out') || env.REMOTEA_SMOKE_OUT || null;
  const rawTimeout = Number(argValue(argv, '--smoke-timeout') ?? env.REMOTEA_SMOKE_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0
    ? Math.min(Math.max(Math.floor(rawTimeout), 5_000), 600_000)
    : DEFAULT_SMOKE_TIMEOUT_MS;
  return { outFile, timeoutMs };
}

export interface RendererProbe {
  /** `window.remotea` exists with its remote-host API — the preload ran. */
  bridge: boolean;
  /** The preload reports `process.sandboxed` — the window really is sandboxed. */
  sandboxed: boolean;
  /** The connect screen is up: the renderer found no host to open a terminal on. */
  connectScreen: boolean;
  /** How many panes the window shows. */
  panes: number;
  /** Every offline banner on the page, with the pane it sits in. */
  overlays: { paneId: string | null; hostId: string | null; state: string | null }[];
}

/**
 * Run in the page (Electron's executeJavaScript); answers a RendererProbe. It
 * reads the DOM and the preload API only, so it works before the renderer app
 * has booted and needs nothing the app exposes for automation.
 */
export const SMOKE_PROBE_SCRIPT = `({
  bridge: typeof window.remotea === 'object' && window.remotea !== null && typeof window.remotea.remoteHosts?.list === 'function',
  sandboxed: window.remotea?.system?.sandboxed === true,
  connectScreen: document.querySelector('.connect-screen') !== null,
  panes: document.querySelectorAll('[data-pane-id]').length,
  overlays: Array.from(document.querySelectorAll('.remote-overlay'), (el) => ({
    paneId: el.closest('[data-pane-id]')?.getAttribute('data-pane-id') ?? null,
    hostId: el.getAttribute('data-host-id'),
    state: el.getAttribute('data-state'),
  })),
})`;

/** The states a host that refuses connections moves between. */
const OFFLINE_STATES: readonly string[] = ['connecting', 'reconnecting'];

export type SmokeFailReason = 'renderer-crashed' | 'preload-api-missing' | 'preload-not-sandboxed' | 'no-offline-pane';

export type SmokeVerdict =
  | { kind: 'pass'; paneId: string; state: string }
  | { kind: 'fail'; reason: SmokeFailReason; detail: string }
  | { kind: 'wait'; seen: string };

export interface SmokeObservation {
  /** A load failure or renderer crash main saw, or null. */
  failure: string | null;
  /** What the page answered, or null when it did not answer this time. */
  probe: RendererProbe | null;
  /** The id the seeded host was saved under, or null when it was not saved. */
  hostId: string | null;
}

/**
 * The whole pass/fail decision, from one look at the app. Pass: a pane shows
 * the seeded host's offline banner. Fail: the renderer is gone, or the preload
 * API is absent or unsandboxed (both settled once the page has loaded, so no
 * waiting helps). Anything else is `wait`, with what the window showed, which
 * becomes the timeout's message.
 */
export function judgeSmoke(obs: SmokeObservation): SmokeVerdict {
  if (obs.failure) return { kind: 'fail', reason: 'renderer-crashed', detail: obs.failure };
  const p = obs.probe;
  if (!p) return { kind: 'wait', seen: 'the page did not answer' };
  if (!p.bridge) return { kind: 'fail', reason: 'preload-api-missing', detail: 'window.remotea.remoteHosts is not there: the preload did not run or did not expose its API' };
  // The window is built with sandbox: true (security-policy.ts). A preload
  // that is not sandboxed means that setting regressed in the shipped app.
  if (!p.sandboxed) return { kind: 'fail', reason: 'preload-not-sandboxed', detail: 'process.sandboxed !== true in the preload' };
  const hit = obs.hostId === null ? undefined : p.overlays.find((o) => o.hostId === obs.hostId && o.paneId !== null && o.state !== null && OFFLINE_STATES.includes(o.state));
  if (hit) return { kind: 'pass', paneId: hit.paneId as string, state: hit.state as string };
  const seen = [
    ...(obs.hostId === null ? ['the seeded host was not saved'] : []),
    ...(p.connectScreen ? ['connect screen'] : []),
    `${p.panes} ${p.panes === 1 ? 'pane' : 'panes'}`,
    p.overlays.length ? `overlays: ${p.overlays.map((o) => `${o.hostId}=${o.state}`).join(', ')}` : 'no offline overlay',
  ];
  return { kind: 'wait', seen: seen.join(', ') };
}

export interface SmokeStep {
  name: string;
  ok: boolean;
  ms: number;
  detail?: string;
}

export interface SmokeDeps {
  now(): number;
  sleep(ms: number): Promise<void>;
  /** Resolves when the main window finished loading; rejects on a load/preload failure. */
  waitForWindowLoad(): Promise<void>;
  /** A load failure or renderer crash seen so far, or null. */
  rendererFailure(): string | null;
  /** The id the seeded host was saved under, or null when it was not saved. */
  seededHostId(): string | null;
  /** Runs SMOKE_PROBE_SCRIPT in the page. */
  probeRenderer(): Promise<RendererProbe>;
}

export interface SmokeRunResult {
  ok: boolean;
  durationMs: number;
  steps: SmokeStep[];
  error?: string;
  /** Why it failed, when the decision (not the window load) failed it. */
  reason?: SmokeFailReason;
  hostId?: string;
  /** The pane that showed the seeded host offline, and the state it showed. */
  paneId?: string;
  state?: string;
}

const POLL_MS = 250;

class StepFailed extends Error {
  constructor(step: string, readonly reason?: SmokeFailReason) { super(step); }
}

/** A failed decision: the message is what the step reports. */
class SmokeFailure extends Error {
  constructor(readonly reason: SmokeFailReason, detail: string) { super(`${reason}: ${detail}`); }
}

export async function runSmoke(deps: SmokeDeps, opts: { timeoutMs: number }): Promise<SmokeRunResult> {
  const start = deps.now();
  const deadline = start + opts.timeoutMs;
  const steps: SmokeStep[] = [];

  const step = async <T>(name: string, fn: () => Promise<{ value: T; detail?: string }>): Promise<T> => {
    const t0 = deps.now();
    try {
      const { value, detail } = await fn();
      steps.push({ name, ok: true, ms: deps.now() - t0, ...(detail ? { detail } : {}) });
      return value;
    } catch (err) {
      steps.push({ name, ok: false, ms: deps.now() - t0, detail: err instanceof Error ? err.message : String(err) });
      throw new StepFailed(name, err instanceof SmokeFailure ? err.reason : undefined);
    }
  };

  /** Look until `done` accepts what was seen; a `fail` verdict or the deadline fails the step. */
  const until = async <T>(done: (v: SmokeVerdict, answered: boolean) => T | undefined): Promise<T> => {
    for (;;) {
      const probe = deps.rendererFailure() ? null : await deps.probeRenderer().catch(() => null);
      const v = judgeSmoke({ failure: deps.rendererFailure(), probe, hostId: deps.seededHostId() });
      if (v.kind === 'fail') throw new SmokeFailure(v.reason, v.detail);
      const value = done(v, probe !== null);
      if (value !== undefined) return value;
      if (deps.now() >= deadline) {
        throw new SmokeFailure('no-offline-pane', `timed out after ${opts.timeoutMs} ms (last seen: ${v.kind === 'wait' ? v.seen : 'the offline pane'})`);
      }
      await deps.sleep(POLL_MS);
    }
  };

  try {
    await step('window-load', async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timed out waiting for did-finish-load')), Math.max(0, deadline - deps.now()));
      });
      try {
        await Promise.race([deps.waitForWindowLoad(), timeout]);
      } finally {
        if (timer) clearTimeout(timer);
      }
      return { value: undefined };
    });

    // The page answered and its preload API is there and sandboxed.
    await step('renderer-bridge', async () => {
      await until((_v, answered) => (answered ? true : undefined));
      return { value: undefined, detail: 'sandboxed' };
    });

    const hit = await step('offline-pane', async () => {
      const pass = await until((v) => (v.kind === 'pass' ? v : undefined));
      return { value: pass, detail: `pane ${pass.paneId}, host ${deps.seededHostId()} ${pass.state}` };
    });

    return { ok: true, durationMs: deps.now() - start, steps, hostId: deps.seededHostId() ?? undefined, paneId: hit.paneId, state: hit.state };
  } catch (err) {
    const failed = err instanceof StepFailed ? steps[steps.length - 1] : undefined;
    return {
      ok: false,
      durationMs: deps.now() - start,
      steps,
      error: failed ? `${failed.name}: ${failed.detail ?? 'failed'}` : (err instanceof Error ? err.message : String(err)),
      ...(err instanceof StepFailed && err.reason ? { reason: err.reason } : {}),
    };
  }
}
