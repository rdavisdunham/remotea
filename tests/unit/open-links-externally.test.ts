import { describe, expect, it } from 'vitest';
import { openInSystemBrowser } from '../../src/renderer/utils/open-in-browser';

// The app has no browser of its own: a clicked link (terminal output, markdown,
// the changelog) is handed to the system browser, with or without a modifier.
describe('openInSystemBrowser', () => {
  it('hands the link to the system browser', () => {
    const opened: string[] = [];
    (globalThis as { window?: unknown }).window = { remotea: { system: { openExternal: (u: string) => opened.push(u) } } };
    try {
      openInSystemBrowser('https://example.com/a');
      expect(opened).toEqual(['https://example.com/a']);
    } finally {
      delete (globalThis as { window?: unknown }).window;
    }
  });
});
