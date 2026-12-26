import { openInSystemBrowser } from './open-in-browser';

/**
 * The one protocol gate for a URL arriving from outside the renderer.
 *
 * Both a terminal's OSC 8/WebLinks link and a browser-open request from a CLI
 * or agent (`remotea open` -> `link.open`) end up here, so `javascript:`, `file:` and
 * malformed values are refused in one place rather than two.
 */
export function isHttpUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    const protocol = new URL(value).protocol;
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * `link.open` from main, i.e. a URL an agent or CLI asked remotea to open.
 *
 * It opens in the system browser, like a clicked link.
 */
export function openLinkFromBridge(url: unknown): boolean {
  if (!isHttpUrl(url)) return false;
  openInSystemBrowser(url);
  return true;
}
