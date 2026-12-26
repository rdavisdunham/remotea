/**
 * v2-browser.ts — Per-caller browser routing for V2 pipe handlers (issue #62).
 *
 * Each distinct caller (an agent's terminal surface, identified by its
 * REMOTEA_SURFACE_ID and sent as `params.caller`) is bound to its OWN browser
 * surface, created in that caller's workspace. The CDPBridge tracks every
 * attached browser independently, so concurrent agents no longer share — and
 * clobber — a single browser window. With no caller (manual human use) we fall
 * back to the legacy shared browser.
 */
import { BrowserWindow } from 'electron';
import { cdpBridge } from './ipc-handlers';
import { keepRenderingLeases } from './browser-keep-rendering';

type Respond = (result: any) => void;
type RespondError = (code: number, message: string) => void;

/**
 * A resolved place to run a browser verb: the guest webContents id the
 * CDPBridge addresses.
 */
export interface BrowserTarget {
  wcId: number;
}

/** Injected so routing is unit-testable with no Electron and no CDP. */
export interface BrowserDeps {
  bridge: typeof cdpBridge;
  /**
   * An agent is driving this web pane: keep it painting while it is hidden
   * (browser-keep-rendering.ts). Optional, so fakes that do not care need not
   * provide it.
   */
  keepRendering?: (wcId: number) => Promise<void>;
}

function firstWindow(): BrowserWindow | null {
  const win = BrowserWindow.getAllWindows()[0];
  return win && !win.isDestroyed() ? win : null;
}

/**
 * Auto-create a shared browser panel if none exists, then wait for CDP to
 * attach. Legacy single-browser path used when a command has no caller context.
 */
async function ensureBrowserPanel(): Promise<boolean> {
  if (cdpBridge.isAttached) return true;
  const win = firstWindow();
  if (!win) return false;
  await win.webContents.executeJavaScript(
    `window.__remotea_splitPane?.({ direction: 'horizontal', type: 'browser' })`,
  );
  const deadline = Date.now() + 5000;
  while (!cdpBridge.isAttached && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
  }
  return cdpBridge.isAttached;
}

// caller terminal surface → its own browser surface. boundBrowserSurfaces tracks
// which browser surfaces are already owned so a second agent never adopts the
// first agent's browser.
const callerBrowserSurface = new Map<string, string>();
const boundBrowserSurfaces = new Set<string>();

async function pollSurfaceWcId(surfaceId: string, timeoutMs: number): Promise<number | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const wcId = cdpBridge.wcIdForSurface(surfaceId);
    if (wcId !== null) return wcId;
    await new Promise((r) => setTimeout(r, 100));
  }
  return cdpBridge.wcIdForSurface(surfaceId);
}

async function legacyWcId(): Promise<number | null> {
  return (await ensureBrowserPanel()) ? cdpBridge.attachedWebContentsId : null;
}

/**
 * Resolve which browser webContents a command should run against, creating /
 * binding a per-caller browser surface as needed. Returns the wcId, or null if
 * no browser could be readied.
 */
async function resolveBrowserWcId(caller?: string): Promise<number | null> {
  const win = firstWindow();
  if (!win) return null;
  if (!caller) return legacyWcId();

  // Reuse this caller's already-bound browser if it's still live.
  const bound = callerBrowserSurface.get(caller);
  if (bound) {
    const wcId = cdpBridge.wcIdForSurface(bound);
    if (wcId !== null) return wcId;
    callerBrowserSurface.delete(caller);
    // A caller bound to ITSELF (see below) never claimed the surface, so it has
    // no ownership to give back — the terminal that does own it keeps it.
    if (bound !== caller) boundBrowserSurfaces.delete(bound);
  }

  const workspaceId: string | null = await win.webContents.executeJavaScript(
    `window.__remotea_getWorkspaceIdForSurface?.(${JSON.stringify(caller)}) ?? null`,
  );
  if (!workspaceId) return legacyWcId();

  // Adopt an existing unowned browser surface in the workspace (e.g. one the user
  // opened manually); otherwise spawn a fresh browser pane in that workspace.
  const existing: string[] = await win.webContents.executeJavaScript(
    `window.__remotea_listBrowserSurfaces?.(${JSON.stringify(workspaceId)}) ?? []`,
  );

  // `--surface <id>` may name a BROWSER surface — the documented meaning of the
  // flag is "whose browser to drive" — rather than a terminal that owns one.
  // Without this, the browser's id was treated as a brand-new terminal caller:
  // every browser in the workspace was already bound, so a fresh pane was split
  // for it, and an agent that then targeted the pane it could see (the newest)
  // split another on every command.
  // Bound to itself so later commands take the fast path above, but NOT added
  // to `boundBrowserSurfaces`: naming a pane is not owning it, and a terminal
  // agent may still adopt it.
  if (existing.includes(caller)) {
    callerBrowserSurface.set(caller, caller);
    return pollSurfaceWcId(caller, 5000);
  }

  let browserSurfaceId = existing.find((id) => !boundBrowserSurfaces.has(id)) ?? null;
  if (!browserSurfaceId) {
    const created = await win.webContents.executeJavaScript(
      `window.__remotea_splitPane?.({ direction: 'horizontal', type: 'browser', workspaceId: ${JSON.stringify(workspaceId)} }) ?? null`,
    );
    browserSurfaceId = created?.surfaceId ?? null;
  }
  if (!browserSurfaceId) return legacyWcId();

  callerBrowserSurface.set(caller, browserSurfaceId);
  boundBrowserSurfaces.add(browserSurfaceId);
  return pollSurfaceWcId(browserSurfaceId, 5000);
}

/**
 * Resolve where a command should run: this caller's browser, readied. Null
 * when no browser could be readied.
 */
export async function resolveBrowserTarget(caller?: string): Promise<BrowserTarget | null> {
  const wcId = await resolveBrowserWcId(caller);
  return wcId === null ? null : { wcId };
}

/**
 * Run one browser verb against an already-resolved target. Shared by the
 * single-command and batch paths so there's one source of truth (and no deeply
 * nested handler maps).
 */
export async function runBrowserCommandForTarget(
  method: string,
  params: any,
  target: BrowserTarget,
  deps: BrowserDeps,
): Promise<any> {
  const { wcId } = target;
  const bridge = deps.bridge;
  // Before the verb, so a pane on another workspace is painting again by the
  // time a screenshot waits for its frame. A lease that cannot be granted
  // leaves the verb to run exactly as it did before leases existed.
  if (deps.keepRendering) await deps.keepRendering(wcId).catch(() => {});
  switch (method) {
    case 'browser.navigate':
      await bridge.navigate(params?.url, params?.timeout, wcId);
      return { ok: true };
    case 'browser.snapshot':
      return bridge.snapshot(wcId);
    case 'browser.click':
      await bridge.click(params?.ref, wcId);
      return { ok: true };
    case 'browser.type':
      await bridge.type(params?.ref, params?.text, wcId);
      return { ok: true };
    case 'browser.fill':
      await bridge.fill(params?.ref, params?.value, wcId);
      return { ok: true };
    case 'browser.screenshot':
      return { data: await bridge.screenshot(params?.fullPage, wcId) };
    case 'browser.get_text':
      return { text: await bridge.getText(params?.ref, wcId) };
    case 'browser.eval':
      return { result: await bridge.evaluate(params?.js, wcId) };
    case 'browser.wait':
      await bridge.wait(params?.ref, params?.timeout, wcId);
      return { ok: true };
    case 'browser.back':
      await bridge.goBack(wcId);
      return { ok: true };
    case 'browser.forward':
      await bridge.goForward(wcId);
      return { ok: true };
    case 'browser.reload':
      await bridge.reload(wcId);
      return { ok: true };
    default:
      throw Object.assign(new Error(`Unknown: ${method}`), { rpcCode: -32601 });
  }
}

/** The real machine behind `BrowserDeps`. Every production call uses this. */
const defaultDeps: BrowserDeps = {
  bridge: cdpBridge,
  keepRendering: async (wcId) => keepRenderingLeases.touch(wcId, cdpBridge.surfaceIdFor(wcId)),
};

async function handleBrowserBatch(params: any, respond: Respond, respondError: RespondError): Promise<void> {
  const target = await resolveBrowserTarget(params?.caller);
  if (target === null) { respondError(-32000, 'Could not open browser panel'); return; }
  const results: any[] = [];
  for (const cmd of params?.commands || []) {
    try {
      results.push({ result: await runBrowserCommandForTarget(cmd.method, cmd.params, target, defaultDeps) });
    } catch (err: any) {
      results.push({ error: { code: err.rpcCode ?? -32000, message: err.message } });
      break;
    }
  }
  respond({ results });
}

/** Entry point: handle any `browser.*` V2 method. */
export function handleBrowserV2(
  method: string,
  params: any,
  respond: Respond,
  respondError: RespondError,
): void {
  (async () => {
    if (method === 'browser.batch') {
      await handleBrowserBatch(params, respond, respondError);
      return;
    }
    const target = await resolveBrowserTarget(params?.caller);
    if (target === null) { respondError(-32000, 'Could not open browser panel'); return; }
    respond(await runBrowserCommandForTarget(method, params, target, defaultDeps));
    // `err.rpcCode ?? -32000`, matching the batch loop, so an unknown verb
    // reports -32601 as a single command exactly as it does inside a batch.
  })().catch((err: any) => respondError(err?.rpcCode ?? -32000, err?.message));
}
