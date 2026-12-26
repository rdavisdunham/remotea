import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Mutable fakes for the two things v2-browser reaches out to: Electron's
 * windows and the CDP bridge (which lives in ipc-handlers, a module that pulls
 * in node-pty and most of the main process at import time). Hoisted so the
 * `vi.mock` factories can close over them.
 */
const env = vi.hoisted(() => ({
  windows: [] as any[],
  wcIdBySurface: new Map<string, number>(),
}));

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => env.windows, getFocusedWindow: () => env.windows[0] ?? null },
}));
vi.mock('../../src/main/ipc-handlers', () => ({
  cdpBridge: {
    wcIdForSurface: (id: string) => env.wcIdBySurface.get(id) ?? null,
    get isAttached() { return env.wcIdBySurface.size > 0; },
    get attachedWebContentsId() { return [...env.wcIdBySurface.values()][0] ?? null; },
  },
}));

import {
  handleBrowserV2,
  resolveBrowserTarget,
  runBrowserCommandForTarget,
  type BrowserDeps,
  type BrowserTarget,
} from '../../src/main/v2-browser';

// ── routing ────────────────────────────────────────────────────────────────

const SNAPSHOT = { tree: '- button "OK" [ref=e1]', refCount: 1 };

/** Every bridge method a verb can reach, each recording its own call. */
function makeBridge() {
  return {
    navigate: vi.fn(async () => {}),
    snapshot: vi.fn(async () => SNAPSHOT),
    click: vi.fn(async () => {}),
    type: vi.fn(async () => {}),
    fill: vi.fn(async () => {}),
    screenshot: vi.fn(async () => 'BASE64'),
    getText: vi.fn(async () => 'hello page'),
    evaluate: vi.fn(async () => 42),
    wait: vi.fn(async () => {}),
    goBack: vi.fn(async () => {}),
    goForward: vi.fn(async () => {}),
    reload: vi.fn(async () => {}),
  };
}

function deps(bridge: any): BrowserDeps {
  return { bridge: bridge as any };
}

const target = (wcId = 7): BrowserTarget => ({ wcId });

/** Every verb remotea exposes, with params good enough to run it. */
const ALL_VERBS: Array<[string, any]> = [
  ['browser.navigate', { url: 'https://a' }],
  ['browser.snapshot', {}],
  ['browser.click', { ref: 'e1' }],
  ['browser.type', { ref: 'e1', text: 'hi' }],
  ['browser.fill', { ref: 'e1', value: 'v' }],
  ['browser.screenshot', {}],
  ['browser.get_text', {}],
  ['browser.eval', { js: '1+1' }],
  ['browser.wait', { ref: 'e1' }],
  ['browser.back', {}],
  ['browser.forward', {}],
  ['browser.reload', {}],
];

describe('runBrowserCommandForTarget', () => {
  it('sends a verb to the CDP bridge for the target\'s webContents', async () => {
    const bridge = makeBridge();
    const res = await runBrowserCommandForTarget('browser.navigate', { url: 'https://a' }, target(7), deps(bridge));

    expect(bridge.navigate).toHaveBeenCalledWith('https://a', undefined, 7);
    expect(res).toEqual({ ok: true });
  });

  it('threads every verb\'s arguments through in the order cdp-bridge expects', async () => {
    const bridge = makeBridge();
    const d = deps(bridge);
    await runBrowserCommandForTarget('browser.navigate', { url: 'u', timeout: 1234 }, target(3), d);
    await runBrowserCommandForTarget('browser.click', { ref: 'e1' }, target(3), d);
    await runBrowserCommandForTarget('browser.type', { ref: 'e1', text: 't' }, target(3), d);
    await runBrowserCommandForTarget('browser.fill', { ref: 'e1', value: 'v' }, target(3), d);
    await runBrowserCommandForTarget('browser.screenshot', { fullPage: true }, target(3), d);
    await runBrowserCommandForTarget('browser.get_text', { ref: 'e2' }, target(3), d);
    await runBrowserCommandForTarget('browser.eval', { js: '1+1' }, target(3), d);
    await runBrowserCommandForTarget('browser.wait', { ref: 'e1', timeout: 99 }, target(3), d);
    await runBrowserCommandForTarget('browser.back', {}, target(3), d);
    await runBrowserCommandForTarget('browser.forward', {}, target(3), d);
    await runBrowserCommandForTarget('browser.reload', {}, target(3), d);

    expect(bridge.navigate).toHaveBeenCalledWith('u', 1234, 3);
    expect(bridge.click).toHaveBeenCalledWith('e1', 3);
    expect(bridge.type).toHaveBeenCalledWith('e1', 't', 3);
    expect(bridge.fill).toHaveBeenCalledWith('e1', 'v', 3);
    expect(bridge.screenshot).toHaveBeenCalledWith(true, 3);
    expect(bridge.getText).toHaveBeenCalledWith('e2', 3);
    expect(bridge.evaluate).toHaveBeenCalledWith('1+1', 3);
    expect(bridge.wait).toHaveBeenCalledWith('e1', 99, 3);
    expect(bridge.goBack).toHaveBeenCalledWith(3);
    expect(bridge.goForward).toHaveBeenCalledWith(3);
    expect(bridge.reload).toHaveBeenCalledWith(3);
  });

  it('rejects an unknown verb with the JSON-RPC method-not-found code', async () => {
    const err = await runBrowserCommandForTarget('browser.nope', {}, target(), deps(makeBridge()))
      .then(() => null, (e: any) => e);

    expect(err.message).toBe('Unknown: browser.nope');
    expect(err.rpcCode).toBe(-32601);
  });

  it('answers ok:true for the action verbs', async () => {
    const bridge = makeBridge();
    for (const method of ['browser.navigate', 'browser.click', 'browser.type', 'browser.fill', 'browser.wait', 'browser.back', 'browser.forward', 'browser.reload']) {
      const params = { url: 'u', ref: 'e1', text: 't', value: 'v' };
      expect(await runBrowserCommandForTarget(method, params, target(), deps(bridge)), method).toEqual({ ok: true });
    }
  });
});

// ── target resolution ──────────────────────────────────────────────────────

/**
 * A renderer window that answers the three `window.__remotea_*` globals
 * `resolveBrowserTarget` reaches for. Dispatch is on the global's name and the
 * first quoted argument, because that string of JS is genuinely how main talks
 * to the store.
 */
function fakeWindow(opts: {
  workspaceOf?: Record<string, string>;
  browsersIn?: Record<string, string[]>;
  created?: string;
}) {
  const calls: string[] = [];
  return {
    calls,
    isDestroyed: () => false,
    webContents: {
      executeJavaScript: async (js: string) => {
        calls.push(js);
        const arg = /"([^"]+)"/.exec(js)?.[1] ?? '';
        if (js.includes('__remotea_getWorkspaceIdForSurface')) return opts.workspaceOf?.[arg] ?? null;
        if (js.includes('__remotea_listBrowserSurfaces')) return opts.browsersIn?.[arg] ?? [];
        if (js.includes('__remotea_splitPane')) return opts.created ? { surfaceId: opts.created } : null;
        return null;
      },
    },
  };
}

// Module state (the #62 caller→browser binding) lives for the whole file, so
// every test uses its own caller id rather than trying to reset it.
let callerSeq = 0;
const nextCaller = () => `surf-caller-${++callerSeq}`;

function resetEnv(): void {
  env.windows = [];
  env.wcIdBySurface = new Map();
}

describe('resolveBrowserTarget', () => {
  beforeEach(resetEnv);

  it('routes a caller to the browser surface of its workspace', async () => {
    const caller = nextCaller();
    env.windows = [fakeWindow({
      workspaceOf: { [caller]: 'ws-1' },
      browsersIn: { 'ws-1': ['surf-web'] },
    })];
    env.wcIdBySurface.set('surf-web', 11);

    expect(await resolveBrowserTarget(caller)).toEqual({ wcId: 11 });
  });

  /**
   * `remotea browser <verb> --surface <browser-surface>` — the browser's own id as
   * the caller. It used to be read as a new terminal: the workspace's browser
   * was already bound to the agent's terminal, so a fresh pane was split for
   * it, and targeting THAT pane split another, one per command.
   */
  it('drives a browser surface named as the caller instead of splitting a new pane', async () => {
    const terminal = nextCaller();
    const win = fakeWindow({
      workspaceOf: { [terminal]: 'ws-1', 'surf-named': 'ws-1' },
      browsersIn: { 'ws-1': ['surf-named'] },
      created: 'surf-SPLIT',
    });
    env.windows = [win];
    env.wcIdBySurface.set('surf-named', 21);

    // The terminal binds the workspace's browser first, as an agent's plain
    // `remotea browser open` does…
    expect(await resolveBrowserTarget(terminal)).toEqual({ wcId: 21 });
    // …then the same browser is named explicitly, twice.
    expect(await resolveBrowserTarget('surf-named')).toEqual({ wcId: 21 });
    expect(await resolveBrowserTarget('surf-named')).toEqual({ wcId: 21 });

    expect(win.calls.some((js) => js.includes('__remotea_splitPane'))).toBe(false);
  });

  // Naming a pane is not owning it: a terminal agent arriving later must still
  // be able to adopt it rather than split a pane of its own.
  it('leaves a named browser surface adoptable by a terminal', async () => {
    const terminal = nextCaller();
    const win = fakeWindow({
      workspaceOf: { [terminal]: 'ws-1', 'surf-shared': 'ws-1' },
      browsersIn: { 'ws-1': ['surf-shared'] },
      created: 'surf-SPLIT',
    });
    env.windows = [win];
    env.wcIdBySurface.set('surf-shared', 31);

    await resolveBrowserTarget('surf-shared');
    expect(await resolveBrowserTarget(terminal)).toEqual({ wcId: 31 });
    expect(win.calls.some((js) => js.includes('__remotea_splitPane'))).toBe(false);
  });
});

describe('handleBrowserV2 error codes', () => {
  beforeEach(resetEnv);

  const respondTo = (method: string, params: any) =>
    new Promise<{ code?: number; message?: string; result?: any }>((resolve) => {
      handleBrowserV2(method, params, (result) => resolve({ result }), (code, message) => resolve({ code, message }));
    });

  /**
   * The batch loop already forwarded `err.rpcCode ?? -32000` while this path
   * responded a flat -32000, so an unknown verb reported -32601 inside a batch
   * and -32000 as a single command.
   */
  it('forwards the JSON-RPC code an unknown verb threw, rather than flattening it', async () => {
    const caller = nextCaller();
    env.windows = [fakeWindow({
      workspaceOf: { [caller]: 'ws-1' },
      browsersIn: { 'ws-1': ['surf-codes'] },
    })];
    env.wcIdBySurface.set('surf-codes', 4);

    const single = await respondTo('browser.nope', { caller });
    expect(single.code).toBe(-32601);
    expect(single.message).toBe('Unknown: browser.nope');
  });

  it('agrees with the batch path on that code', async () => {
    const caller = nextCaller();
    env.windows = [fakeWindow({
      workspaceOf: { [caller]: 'ws-1' },
      browsersIn: { 'ws-1': ['surf-codes2'] },
    })];
    env.wcIdBySurface.set('surf-codes2', 4);

    const batch = await respondTo('browser.batch', { caller, commands: [{ method: 'browser.nope', params: {} }] });
    expect(batch.result.results[0].error.code).toBe(-32601);
  });

  it('still reports a browser that could not be opened as -32000', async () => {
    // No window at all: resolution returns null and nothing was ever attempted.
    const answer = await respondTo('browser.snapshot', { caller: nextCaller() });
    expect(answer.code).toBe(-32000);
    expect(answer.message).toBe('Could not open browser panel');
  });
});

/**
 * A browser pane an agent drives keeps painting while the user is on another
 * workspace (browser-keep-rendering.ts). The lease is renewed by the runner,
 * the one place both the single-command and the batch path go through.
 */
describe('runBrowserCommandForTarget — keeps a hidden pane painting', () => {
  it('renews the lease before the verb runs, so a screenshot finds the pane painting', async () => {
    const order: string[] = [];
    const bridge = makeBridge();
    bridge.screenshot.mockImplementation(async () => { order.push('screenshot'); return 'BASE64'; });
    const keepRendering = vi.fn(async (wcId: number) => { order.push(`lease ${wcId}`); });
    await runBrowserCommandForTarget('browser.screenshot', {}, target(7), { ...deps(bridge), keepRendering });
    expect(order).toEqual(['lease 7', 'screenshot']);
  });

  it('renews it for every verb, not only screenshots', async () => {
    const keepRendering = vi.fn(async () => {});
    const d = { ...deps(makeBridge()), keepRendering };
    for (const [method, params] of ALL_VERBS) await runBrowserCommandForTarget(method, params, target(5), d);
    expect(keepRendering).toHaveBeenCalledTimes(ALL_VERBS.length);
    expect(keepRendering.mock.calls.every(([wcId]) => wcId === 5)).toBe(true);
  });

  it('runs the verb anyway when the lease cannot be granted', async () => {
    const bridge = makeBridge();
    const keepRendering = vi.fn(async () => { throw new Error('renderer went away'); });
    const res = await runBrowserCommandForTarget('browser.eval', { js: '1+1' }, target(7), { ...deps(bridge), keepRendering });
    expect(res).toEqual({ result: 42 });
  });
});
