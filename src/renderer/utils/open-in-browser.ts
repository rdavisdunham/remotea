/**
 * Open a URL in the system browser. The app has no browser of its own, so this
 * is where every clicked link goes (terminal output, markdown, the changelog,
 * and a `remotea open <url>` request).
 */
export function openInSystemBrowser(url: string): void {
  window.remotea?.system?.openExternal?.(url);
}
