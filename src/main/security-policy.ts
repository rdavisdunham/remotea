// Main-window privileges and the permission/openExternal decisions, as pure
// functions so the policy is pinned by unit tests rather than by reading
// index.ts. The audit these implement — setting by setting, what it was, what
// it is now and why — is docs/remotea/desktop-security.md; change both together.
//
// No runtime `electron` import here on purpose: tests load this module in plain
// Node.

import { encodeHostInfoArg, type HostInfo } from '../shared/host-info';

/**
 * A url the MAIN app window is allowed to navigate to in place — its own UI.
 * Dev loads localhost (Vite, port 5199); a packaged build loads file://. Anything
 * else is remote content the app window must never become.
 */
export function isInternalAppUrl(url: string): boolean {
  // Parsed, never prefix-matched: `http://localhost:5199@evil.com/` starts with
  // `http://localhost:` and is a request to evil.com with a userinfo of
  // `localhost:5199`. The main window has the preload and renders network
  // content (release notes, #211), so that prefix match was a way to make the
  // app window BECOME a remote page.
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol === 'file:') return true;
  return (
    u.protocol === 'http:' &&
    (u.hostname === 'localhost' || u.hostname === '127.0.0.1') &&
    u.port !== '' &&
    !u.username &&
    !u.password
  );
}

// "Where does a URL a page tries to reach actually go?": one policy for the two
// hardening handlers in index.ts (hardenWebContents), so they cannot drift
// apart. `setWindowOpenHandler` fires only for a new-window request
// (`window.open()`, a `target="_blank"` link, shift+click) and `will-navigate`
// only for a same-frame navigation, so one gesture reaches exactly one of them.

/**
 * A url the app should hand to the OS browser via `shell.openExternal`. Only
 * http/https: a `javascript:`/`data:`/`file:` url reaching openExternal would be
 * a click-triggered local execution the page was otherwise denied.
 */
export function isExternalWebUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

/**
 * Decision for `setWindowOpenHandler`, on every webContents. A new window is
 * never spawned in-app (full privileges); an http(s) target goes to the OS
 * browser, everything else is dropped.
 */
export function windowOpenPolicy(url: string): {
  openExternal: boolean;
  response: { action: 'deny' };
} {
  return { openExternal: isExternalWebUrl(url), response: { action: 'deny' } };
}

/**
 * Decision for `will-navigate`, on every webContents. Internal urls navigate
 * in place; anything else is prevented, and an http(s) one is redirected to the
 * OS browser so a legitimate external link still opens.
 */
export function willNavigatePolicy(url: string): {
  preventDefault: boolean;
  openExternal: boolean;
} {
  if (isInternalAppUrl(url)) return { preventDefault: false, openExternal: false };
  return { preventDefault: true, openExternal: isExternalWebUrl(url) };
}

/**
 * The webPreferences every app window (WindowManager.createWindow) is built
 * with. The preload is bundled into one file and needs no Node, so the renderer
 * runs in Chromium's OS sandbox; the two host facts it used `os` for arrive
 * through `additionalArguments` (shared/host-info.ts).
 *
 * `webviewTag` is off: the app embeds no web page.
 */
export function mainWindowWebPreferences(preloadPath: string, hostInfo: HostInfo): Electron.WebPreferences {
  return {
    preload: preloadPath,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    nodeIntegrationInWorker: false,
    sandbox: true,
    webSecurity: true,
    allowRunningInsecureContent: false,
    webviewTag: false,
    additionalArguments: [encodeHostInfoArg(hostInfo)],
  };
}

/**
 * A url the app may hand to `shell.openExternal` on the RENDERER's behalf
 * (`system:openExternal`): http(s) and mailto only, parsed rather than
 * prefix-matched, and nothing with control characters or whitespace in it
 * (a url Windows' ShellExecute would split or reinterpret). Every other
 * scheme — file:, ms-*, search-ms:, a custom protocol handler — is a way to
 * launch local programs, which a page or a compromised renderer must not get.
 */
export function isSafeExternalUrl(url: unknown): url is string {
  if (typeof url !== 'string' || url.length === 0 || url.length > 8192) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000- \u007f]/.test(url)) return false;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol === 'mailto:') return true;
  return (u.protocol === 'http:' || u.protocol === 'https:') && u.hostname !== '';
}

/**
 * Which permissions are granted, by whom. Everything not listed is DENIED —
 * Electron's default with no handler is to grant every request: camera,
 * microphone, geolocation, notifications under the app's name, MIDI, and
 * launching any registered protocol handler.
 *
 *  - The app's own UI uses `navigator.clipboard.writeText` (copy-on-select,
 *    Ctrl+C) and nothing else; fullscreen is harmless.
 *  - Any other content (an app window that is not showing the app's own UI)
 *    keeps what Chrome grants without a prompt: writing the clipboard after a
 *    gesture, fullscreen (video), pointer lock.
 *  - `openExternal` (a link to a non-web scheme) is granted for mailto: only.
 */
export const APP_PERMISSIONS: ReadonlySet<string> = new Set(['clipboard-sanitized-write', 'fullscreen']);
export const WEB_CONTENT_PERMISSIONS: ReadonlySet<string> = new Set(['clipboard-sanitized-write', 'fullscreen', 'pointerLock']);

export interface PermissionQuery {
  permission: string;
  /** The asking webContents is an app window (type 'window', no opener). */
  isAppContents: boolean;
  /** The URL (or origin) asking. */
  requestingUrl: string;
  /** For `openExternal`: the url the page wants opened. */
  externalUrl?: string;
}

export function decidePermission(q: PermissionQuery): boolean {
  if (q.permission === 'openExternal') {
    return typeof q.externalUrl === 'string' && /^mailto:/i.test(q.externalUrl) && isSafeExternalUrl(q.externalUrl);
  }
  // App privileges need BOTH: an app window, and that window still showing the
  // app's own UI (file:// packaged, localhost in dev).
  if (q.isAppContents && isInternalAppUrl(q.requestingUrl)) return APP_PERMISSIONS.has(q.permission);
  return WEB_CONTENT_PERMISSIONS.has(q.permission);
}
