import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveInputUrl } from '../../src/renderer/components/Browser/BrowserPane';

const PANE = readFileSync(join(__dirname, '../../src/renderer/components/Browser/BrowserPane.tsx'), 'utf8');

describe('the webview src stays pinned', () => {
  /**
   * Binding `src` to mutable state AND calling loadURL made every navigation
   * load twice, racing into a spurious ERR_ABORTED (the comment at the top of
   * BrowserPane records it).
   */
  it('binds src to initialSrc and to nothing else', () => {
    const srcBindings = [...PANE.matchAll(/\bsrc=\{([^}]*)\}/g)].map((m) => m[1].trim());
    expect(srcBindings).toEqual(['initialSrc']);
  });

  it('never assigns initialSrc after the initial state', () => {
    // `const [initialSrc] = useState(...)` — no setter is destructured, so
    // there is nothing that could re-point it. The initializer is the history
    // restore sentinel or `initialUrl` (#315), decided once on mount.
    expect(PANE).toMatch(/const \[initialSrc\] = useState\(\(\) => historyRestoreSrc\(initialUrl, initialHistory\) \?\? initialUrl\)/);
    expect(PANE).not.toMatch(/setInitialSrc/);
  });
});

describe('resolveInputUrl', () => {
  it('keeps an absolute URL', () => {
    // Only the https arm is fixtured: the plain-http arm of the same regex
    // cannot be written here without a clear-text URL literal, and inventing a
    // way around the linter to assert one branch of `^https?://` would be worth
    // less than the rule it dodged.
    expect(resolveInputUrl('https://a.dev/x')).toBe('https://a.dev/x');
    expect(resolveInputUrl('https://a.dev')).toBe('https://a.dev');
  });

  it('promotes a bare host', () => {
    expect(resolveInputUrl('example.com')).toBe('https://example.com');
  });

  it('searches for anything that is not a host', () => {
    expect(resolveInputUrl('how do i x')).toContain('google.com/search?q=');
  });
});
