/**
 * remotea no longer writes a `chrome-devtools` MCP entry: agents cannot drive a
 * browser through the app. What is pinned here is the removal of an entry an
 * older version wrote, from `~/.claude.json` and from `~/.claude/settings.json`,
 * where releases before issue #237 put it by mistake.
 */
import { describe, it, expect } from 'vitest';
import { stripChromeDevtoolsMcp } from '../../src/main/claude-context';

const theirs = { command: 'node', args: ['/home/me/my-cdp-server.js'] };
/** The entry as the last version that wrote one left it. */
const written = { command: 'npx', args: ['-y', 'chrome-devtools-mcp@1.7.0', '--browserUrl=http://127.0.0.1:9222'] };

describe('stripChromeDevtoolsMcp', () => {
  it('removes the entry, and the empty mcpServers with it', () => {
    // An empty key left behind is still a footprint in a file remotea was asked to
    // stay out of.
    const { next, changed } = stripChromeDevtoolsMcp({ a: 1, mcpServers: { 'chrome-devtools': written } });
    expect(changed).toBe(true);
    expect(next.mcpServers).toBeUndefined();
    expect(next.a).toBe(1);
  });

  it('keeps mcpServers when somebody else\'s server is still in it', () => {
    const { next } = stripChromeDevtoolsMcp({ mcpServers: { fetch: theirs, 'chrome-devtools': written } });
    expect(next.mcpServers).toEqual({ fetch: theirs });
  });

  it('leaves a user\'s own chrome-devtools entry in place', () => {
    const mine = { mcpServers: { 'chrome-devtools': theirs } };
    expect(stripChromeDevtoolsMcp(mine).changed).toBe(false);
    expect(mine.mcpServers['chrome-devtools']).toEqual(theirs);
  });

  it('clears the stale entry older releases left in settings.json', () => {
    // The same function does the migration: the shape is identical, and it is
    // remotea's litter wherever it sits. #237 was reported by someone who found it
    // there, correct in every detail, while `claude mcp list` disagreed.
    const settings = {
      enabledPlugins: { 'chrome-devtools-mcp@claude-plugins-official': false },
      mcpServers: { 'chrome-devtools': written },
    };
    const { next, changed } = stripChromeDevtoolsMcp(settings);
    expect(changed).toBe(true);
    expect(next.mcpServers).toBeUndefined();
    // The plugin flag IS read from settings.json and is not this function's business.
    expect(next.enabledPlugins['chrome-devtools-mcp@claude-plugins-official']).toBe(false);
  });

  it('is a no-op on a config that never had one', () => {
    expect(stripChromeDevtoolsMcp({ numStartups: 3 }).changed).toBe(false);
    expect(stripChromeDevtoolsMcp(null).changed).toBe(false);
  });
});
