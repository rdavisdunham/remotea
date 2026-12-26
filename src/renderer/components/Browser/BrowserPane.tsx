import { useState, useRef, useCallback, useEffect, type CSSProperties } from 'react';
import AddressBar from './AddressBar';
import { useT } from '../../i18n';
import { popupBridgeSource } from './popup-bridge';
import { BROWSER_BLANK_PAGE } from '../../utils/browser-start-page';
import { useKeepRendering } from '../../utils/browser-keep-rendering';
import {
  activeHistoryUrl,
  encodeHistoryRestoreSrc,
  sameBrowserHistory,
  sanitizeBrowserHistory,
  type BrowserHistory,
} from '../../../shared/browser-history';
import '../../styles/browser.css';

interface BrowserPaneProps {
  initialUrl?: string;
  surfaceId: string;
  workspaceId?: string;
  onUrlChange?: (url: string) => void;
  /**
   * The back/forward stack this pane had (#315), restored on mount. Used only
   * when its active entry IS `initialUrl`: the caller's URL rules (#232) stay
   * the authority on which page opens, and the history only adds Back/Forward.
   */
  initialHistory?: BrowserHistory;
  /** The stack changed — persist it beside the URL. */
  onHistoryChange?: (history: BrowserHistory) => void;
  /**
   * Is the pane on screen? False for a background tab and for every pane of an
   * inactive workspace, which an ancestor hides with `visibility: hidden`. The
   * pane cannot tell on its own in time to style the webview, so the parent
   * that does the hiding says so.
   */
  visible?: boolean;
  /**
   * Focus this pane (#388). A click inside the page is handled by the guest
   * process and never reaches the host DOM, so the split-tree leaf's onClick
   * never sees it. The <webview> ELEMENT does receive DOM focus when the guest
   * takes it, and that is the signal used here.
   */
  onActivate?: () => void;
  /**
   * Is this the focused pane? When another pane takes focus the webview is
   * blurred, or it would stay `document.activeElement` and the next click
   * into it would fire no `focus` event at all.
   */
  focused?: boolean;
}

/**
 * The src a pane mounts on: the restore sentinel when there is a stack worth
 * restoring, or null for a plain `initialUrl` load. A one-entry stack restores
 * nothing a plain load would not. Re-sanitized because session.json is a file
 * the user can edit.
 */
export function historyRestoreSrc(
  initialUrl: string,
  history: BrowserHistory | undefined,
): string | null {
  const clean = sanitizeBrowserHistory(history);
  if (!clean || clean.entries.length < 2 || activeHistoryUrl(clean) !== initialUrl) return null;
  return encodeHistoryRestoreSrc(clean);
}

/** Address-bar input → a URL. */
export function resolveInputUrl(input: string): string {
  if (/^https?:\/\//.test(input)) return input;
  if (input.includes('.') && !input.includes(' ')) return 'https://' + input;
  return `https://www.google.com/search?q=${encodeURIComponent(input)}`;
}

/**
 * A hidden webview an agent is driving: painted, transparent, out of the way.
 *
 * `visibility: visible` overrides the hidden ancestor, so Chromium keeps the
 * guest rendering (frames, requestAnimationFrame, unthrottled timers) and
 * `capturePage` / `Page.captureScreenshot` get the frame they wait for.
 * `opacity: 0` keeps it from showing over the pane the user is looking at,
 * `pointer-events: none` lets the mouse through to that pane, and
 * `tabIndex = -1` keeps Tab from walking into it: a visible webview is
 * focusable again, and without it Tab from an input of the workspace on
 * screen moved focus into the hidden page.
 *
 * Measured in a bare Electron 43 harness: the window still showed the active
 * workspace, its hit test landed on the visible pane, Tab skipped the hidden
 * webview, and CDP clicks, the accessibility snapshot and both captures still
 * worked on the hidden page.
 */
export const KEEP_RENDERING_STYLE: CSSProperties = {
  visibility: 'visible',
  opacity: 0,
  pointerEvents: 'none',
};

/**
 * The webview's own style and tab index. Pure so every case is testable
 * without a webview.
 *
 * Nothing to show (a blank page) wins: hidden is exactly what that wants, on
 * screen or off. A hidden pane goes on painting only while an agent holds a
 * lease on it (utils/browser-keep-rendering.ts); every other hidden pane
 * inherits `visibility: hidden` and stays throttled like a background tab, as
 * it always has.
 */
export function webviewHiding(s: {
  isBlank: boolean;
  visible: boolean;
  keepRendering: boolean;
}): { style?: CSSProperties; tabIndex?: number } {
  if (s.isBlank) return { style: { visibility: 'hidden' } };
  if (!s.visible && s.keepRendering) return { style: KEEP_RENDERING_STYLE, tabIndex: -1 };
  return {};
}

export default function BrowserPane({
  // Blank, not the project's own GitHub repo (#232). A browser surface nobody
  // has given a URL has nowhere to be, and shipping the vendor's page as that
  // answer meant remotea opened its own repo on every launch — then persisted it
  // as if the user had chosen it. See utils/browser-start-page.ts.
  initialUrl = BROWSER_BLANK_PAGE,
  surfaceId,
  workspaceId,
  onUrlChange,
  initialHistory,
  onHistoryChange,
  visible = true,
  onActivate,
  focused,
}: BrowserPaneProps) {
  const keepRendering = useKeepRendering(surfaceId);
  // src is fixed to the initial page; all later navigation goes through loadURL
  // (below). Binding src to a mutable url state AND calling loadURL made every
  // navigation trigger two loads of the same URL, which raced and produced a
  // spurious ERR_ABORTED (logged by the main process' guest-view handler).
  const t = useT();
  // A pane with a saved back/forward stack mounts on the restore sentinel and
  // main rebuilds the stack before the guest loads anything (#315); the active
  // entry is `initialUrl` either way, so the address bar starts on it.
  const [initialSrc] = useState(() => historyRestoreSrc(initialUrl, initialHistory) ?? initialUrl);
  const [currentUrl, setCurrentUrl] = useState(initialUrl);
  const [isLoading, setIsLoading] = useState(false);
  const [canGoBack, setCanGoBack] = useState(false);
  const [canGoForward, setCanGoForward] = useState(false);
  const webviewRef = useRef<any>(null);
  const activateRef = useRef(onActivate);
  activateRef.current = onActivate;
  const onHistoryChangeRef = useRef(onHistoryChange);
  onHistoryChangeRef.current = onHistoryChange;
  const lastHistoryRef = useRef<BrowserHistory | null>(null);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const navigate = useCallback((newUrl: string) => {
    const resolved = resolveInputUrl(newUrl);
    // Single navigation. loadURL can still reject with ERR_ABORTED for genuine
    // cases (a client-side redirect, an unreachable host, navigating again
    // mid-load); those are reflected by the did-*-load handlers below, so
    // swallow the promise rejection rather than leaving it unhandled.
    webviewRef.current?.loadURL(resolved).catch(() => {});
  }, []);

  const goBack = useCallback(() => webviewRef.current?.goBack(), []);
  const goForward = useCallback(() => webviewRef.current?.goForward(), []);
  const reload = useCallback(() => webviewRef.current?.reload(), []);
  useEffect(() => {
    const onRefresh = (event: Event) => {
      const id = (event as CustomEvent<{ surfaceId?: string }>).detail?.surfaceId;
      if (id === surfaceId) reload();
    };
    document.addEventListener('remotea:refresh-surface', onRefresh);
    return () => document.removeEventListener('remotea:refresh-surface', onRefresh);
  }, [reload, surfaceId]);
  const stop = useCallback(() => webviewRef.current?.stop(), []);
  const openDevTools = useCallback(() => {
    const wcId = webviewRef.current?.getWebContentsId?.();
    if (typeof wcId === 'number') window.remotea?.browser?.focusDevTools?.(wcId);
  }, []);

  useEffect(() => {
    const wv = webviewRef.current;
    if (!wv) return;

    // The stack after a navigation, for the caller to persist (#315). Main reads
    // it off the guest: the <webview> element exposes canGoBack, not entries.
    const refreshHistory = () => {
      if (!onHistoryChangeRef.current) return;
      let id: number | undefined;
      try { id = wv.getWebContentsId?.(); } catch { return; } // not attached yet
      if (typeof id !== 'number') return;
      window.remotea?.browser?.getHistory?.(id).then((history: BrowserHistory | null) => {
        if (!history || !mountedRef.current) return;
        if (sameBrowserHistory(history, lastHistoryRef.current)) return;
        lastHistoryRef.current = history;
        onHistoryChangeRef.current?.(history);
      }).catch(() => {});
    };

    const onNavigate = (e: any) => {
      setCurrentUrl(e.url);
      onUrlChange?.(e.url);
      setCanGoBack(wv.canGoBack());
      setCanGoForward(wv.canGoForward());
      refreshHistory();
    };
    const onStartLoad = () => setIsLoading(true);
    const onStopLoad = () => {
      setIsLoading(false);
      const finalUrl = wv.getURL();
      setCurrentUrl(finalUrl);
      onUrlChange?.(finalUrl);
      // Titles arrive after the commit; this is when the entry has its own.
      refreshHistory();
    };

    wv.addEventListener('did-navigate', onNavigate);
    wv.addEventListener('did-navigate-in-page', onNavigate);
    wv.addEventListener('did-start-loading', onStartLoad);
    wv.addEventListener('did-stop-loading', onStopLoad);

    return () => {
      wv.removeEventListener('did-navigate', onNavigate);
      wv.removeEventListener('did-navigate-in-page', onNavigate);
      wv.removeEventListener('did-start-loading', onStartLoad);
      wv.removeEventListener('did-stop-loading', onStopLoad);
    };
  }, []);

  const wcIdRef = useRef<number | null>(null);
  // Register this pane's webview as a CDP target, tagged with its surface and
  // workspace so main can route per-caller browser commands here (issues #27, #62).
  const claimCdp = useCallback(() => {
    const wcId = webviewRef.current?.getWebContentsId?.();
    if (wcId && window.remotea?.cdp?.attach) {
      wcIdRef.current = wcId;
      window.remotea.cdp.attach(wcId, surfaceId, workspaceId ?? null);
    }
  }, [surfaceId, workspaceId]);
  // `target="_blank"` links and `window.open()` used to be silently dropped by
  // a webview with no `allowpopups`, so they read as dead buttons (issue #126).
  // The bridge opens them in place; a sized popup goes native (#281).
  // Re-installed on every dom-ready because each document starts clean; the
  // bridge itself is idempotent for SPA re-entry.
  const installPopupBridge = useCallback(() => {
    webviewRef.current?.executeJavaScript?.(popupBridgeSource()).catch(() => {});
  }, []);

  // Clicking into the page focuses the pane (#388). See `onActivate`.
  useEffect(() => {
    const wv = webviewRef.current;
    if (!wv) return;
    const onFocus = () => activateRef.current?.();
    wv.addEventListener('focus', onFocus);
    return () => wv.removeEventListener('focus', onFocus);
  }, []);

  useEffect(() => {
    if (focused !== false) return;
    const wv = webviewRef.current;
    if (wv && document.activeElement === wv) wv.blur();
  }, [focused]);

  // Last automatic recovery, so a page that crashes on load can't be reloaded in
  // a tight loop. One retry per RECOVERY_COOLDOWN_MS; after that the pane stays
  // on the crash screen and the user reloads it themselves.
  const lastRecoveryRef = useRef(0);
  const RECOVERY_COOLDOWN_MS = 10000;

  useEffect(() => {
    const wv = webviewRef.current;
    if (!wv) return;
    const onDomReady = () => { claimCdp(); installPopupBridge(); };
    // A dead guest renderer used to leave a permanently stale CDP target: detach
    // was reachable only from this effect's cleanup — i.e. only from a React
    // unmount — so a webview that died while the component stayed mounted kept
    // its entry in the bridge, kept matching by surface id, and answered every
    // browser command with `browser_not_open` with no way back short of closing
    // the pane (issue #155). Attach only re-runs on dom-ready, and a dead
    // renderer does not reload itself, so nothing re-attached either.
    const onGone = () => {
      if (wcIdRef.current !== null) window.remotea?.cdp?.detach?.(wcIdRef.current);
      wcIdRef.current = null;
      const now = Date.now();
      if (now - lastRecoveryRef.current < RECOVERY_COOLDOWN_MS) return;
      lastRecoveryRef.current = now;
      // Reload so the SAME pane comes back and re-attaches on its next
      // dom-ready. Without this the bridge heals by adopting or creating a
      // different browser, leaving this surface a dead rectangle that
      // list-surfaces still advertises as a browser.
      try { wv.reload(); } catch { /* already torn down */ }
    };
    wv.addEventListener('dom-ready', onDomReady);
    wv.addEventListener('render-process-gone', onGone);
    wv.addEventListener('crashed', onGone);
    wv.addEventListener('destroyed', onGone);
    return () => {
      wv.removeEventListener('dom-ready', onDomReady);
      wv.removeEventListener('render-process-gone', onGone);
      wv.removeEventListener('crashed', onGone);
      wv.removeEventListener('destroyed', onGone);
      // Only detach if this pane still owns the connection — closing a split-tree
      // browser pane must not kill another open pane's CDP (issue #27).
      if (wcIdRef.current !== null) window.remotea?.cdp?.detach?.(wcIdRef.current);
    };
  }, [claimCdp, installPopupBridge]);

  // Listen for programmatic navigation (e.g. auto-navigate on dev server detection)
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      const targetId = detail?.surfaceId;
      if (detail?.url && (!targetId || targetId === surfaceId)) navigate(detail.url);
    };
    window.addEventListener('remotea:browser-navigate', handler);
    return () => window.removeEventListener('remotea:browser-navigate', handler);
  }, [navigate, surfaceId]);

  /**
   * Nothing to show yet — the state a surface is in when no page was asked for
   * (#232, where the old answer was to load the project's own GitHub repo).
   *
   * It needs a placeholder rather than just letting `about:blank` through,
   * because a blank guest page paints WHITE regardless of the app's theme, and a
   * white rectangle where a dark pane should be reads as a crash, not as "empty".
   * Hidden with `visibility`, never unmounting, so the webview keeps its CDP
   * registration.
   */
  const isBlank = !currentUrl || currentUrl === BROWSER_BLANK_PAGE;
  /**
   * An empty address bar, not the literal `about:blank`: the surface has no
   * page, and naming the sentinel invites the user to think it is one.
   */
  const barUrl = isBlank ? '' : currentUrl;

  return (
    <div className="browser-pane" onMouseDownCapture={claimCdp}>
      <AddressBar
        url={barUrl}
        isLoading={isLoading}
        canGoBack={canGoBack}
        canGoForward={canGoForward}
        onNavigate={navigate}
        onBack={goBack}
        onForward={goForward}
        onReload={reload}
        onStop={stop}
        onDevTools={openDevTools}
      />
      <div className="browser-pane__body">
        {/* @ts-ignore — webview is an Electron-specific HTML element */}
        <webview
          ref={webviewRef}
          src={initialSrc}
          // Lets a new-window request reach main's setWindowOpenHandler at all
          // (without it Chromium drops it silently). Main lets out only a sized
          // popup — popup sign-in, #281 — and opens the rest in place. Spread
          // as a STRING: the JSX type says boolean, but React drops a boolean
          // `true` on an element it does not know rather than writing it.
          {...{ allowpopups: 'true' }}
          className="browser-pane__webview"
          // Hidden rather than unmounted: unmounting destroys the guest page and
          // its CDP registration. Same reason keep-alive tabs use visibility. A
          // pane an agent drives keeps painting while hidden: see webviewHiding.
          {...webviewHiding({ isBlank, visible, keepRendering })}
        />
        {isBlank && (
          <div className="browser-pane__blank">
            <p className="browser-pane__blank-title">
              {t('browser.blank.title', 'No page open')}
            </p>
            <p className="browser-pane__blank-hint">
              {t(
                'browser.blank.hint',
                'Type a URL above, or set a start page in Settings → Browser.',
              )}
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
