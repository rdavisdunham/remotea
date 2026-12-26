import { describe, it, expect } from 'vitest';
import { buildGrokHooks } from '../../src/main/grok-context';
import { applyRemoteaHooks, remoteaEventHookCommand } from '../../src/main/claude-context';

/**
 * Grok Build reads Claude Code's files by default, so what this suite pins is
 * the part that is Grok's own: a hooks file whose entries dedupe against the
 * Claude ones byte for byte.
 */
describe('grok hooks file', () => {
  it('hook entries match the Claude ones exactly, plus the Grok-only turn endings', () => {
    const script = 'C:/remotea/resources/cli/remotea-hook.js';
    const { hooks } = buildGrokHooks(script);
    // Grok dedupes on (event, command, matcher): any drift here runs every hook twice.
    for (const [event, entries] of Object.entries(applyRemoteaHooks({}, script).hooks)) {
      expect(hooks[event]).toEqual(entries);
    }
    expect(JSON.stringify(hooks.StopCancelled)).toContain(`"node \\"${script}\\" --event StopCancelled"`);
    expect(JSON.stringify(hooks.StopFailure)).toContain('--event StopFailure');
  });

  it('the shared command builder spells exactly what Claude Code has always been given', () => {
    // Extracted from applyRemoteaHooks so Grok's file carries the same bytes. A
    // change here rewrites every host's ~/.claude/settings.json at its next install.
    expect(remoteaEventHookCommand('C:/remotea/resources/cli/remotea-hook.js', 'Stop'))
      .toBe('node "C:/remotea/resources/cli/remotea-hook.js" --event Stop');
    const { hooks } = applyRemoteaHooks({}, 'C:/w/remotea-hook.js');
    const flags = (event: string) => hooks[event].flatMap((g: any) => g.hooks.map((h: any) => h.async));
    for (const event of ['PreToolUse', 'PostToolUse', 'UserPromptSubmit']) {
      expect(flags(event).every((a: unknown) => a === true)).toBe(true);
    }
    for (const event of ['SessionStart', 'Stop', 'SessionEnd']) {
      expect(flags(event).every((a: unknown) => a === undefined)).toBe(true);
    }
  });
});
