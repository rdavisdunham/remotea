import { describe, it, expect } from 'vitest';
import {
  applyQwenHooks,
  QWEN_HOOK_EVENTS,
  qwenEventHookCommand,
  qwenHookTarget,
  removeQwenHooksFrom,
} from '../../src/main/qwen-context';

/**
 * Qwen Code does not read Claude Code's files, so the Claude hook set is
 * written again into Qwen's own settings.json. What this suite pins is that
 * those entries stay guests in a file Qwen owns: every user key and hook kept,
 * and an exact inverse.
 */
describe('qwen hooks', () => {
  const HOOK = 'C:/remotea/resources/cli/remotea-hook.js';

  const userSettings = () => ({
    $version: 3,
    model: { name: 'qwen27-32k' },
    hooks: { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] },
    mcpServers: { mine: { command: 'my-server' } },
  });

  describe('hooks (pure)', () => {
    it('registers every event with --provider qwen, plus per-tool PostToolUse', () => {
      const next = applyQwenHooks({}, HOOK);
      for (const event of QWEN_HOOK_EVENTS) expect(next.hooks[event]?.length).toBeGreaterThan(0);
      expect(next.hooks.StopFailure[0].hooks[0].command).toBe(qwenEventHookCommand(HOOK, 'StopFailure'));
      expect(next.hooks.StopFailure[0].hooks[0].command).toBe(`node ${HOOK} --event StopFailure --provider qwen`);
      const bash = next.hooks.PostToolUse.find((e: any) => e.matcher === 'Bash');
      expect(bash.hooks[0].command).toBe(`node ${HOOK} Bash --provider qwen`);
    });

    // Qwen on Windows runs a hook through cmd.exe /d /s /c WITHOUT verbatim
    // arguments, so Node turns every `"` into `\"` that cmd never unescapes and
    // node gets a literal quote. A path that needs no quotes must get none.
    it('writes a space-free script path bare, and quotes only one that needs it', () => {
      expect(qwenHookTarget('C:/Users/me/.qwen/remotea-qwen-hook.cjs')).toBe('C:/Users/me/.qwen/remotea-qwen-hook.cjs');
      expect(qwenHookTarget('C:/Users/John Smith/.qwen/remotea-qwen-hook.cjs')).toBe('"C:/Users/John Smith/.qwen/remotea-qwen-hook.cjs"');
      expect(qwenHookTarget('C:/a&b/x.cjs')).toBe('"C:/a&b/x.cjs"');
    });

    it('replaces the quoted ≤ 2.42.0 entry pointing into a spaced install path', () => {
      const legacy = 'node "C:/Users/me/OneDrive - Org/remotea/resources/cli/remotea-hook.js" --event Stop --provider qwen';
      const old = { hooks: { Stop: [{ hooks: [{ type: 'command', command: legacy }] }] } };
      const next = applyQwenHooks(old, 'C:/Users/me/.qwen/remotea-qwen-hook.cjs');
      expect(next.hooks.Stop).toHaveLength(1);
      expect(next.hooks.Stop[0].hooks[0].command).toBe('node C:/Users/me/.qwen/remotea-qwen-hook.cjs --event Stop --provider qwen');
      expect(removeQwenHooksFrom(next)).toEqual({});
    });

    it('keeps user hooks and keys, and is idempotent', () => {
      const once = applyQwenHooks(userSettings(), HOOK);
      const twice = applyQwenHooks(once, HOOK);
      expect(twice).toEqual(once);
      expect(once.$version).toBe(3);
      expect(once.hooks.Stop[0].hooks[0].command).toBe('say done');
      expect(once.hooks.Stop).toHaveLength(2);
    });

    it('removal is the exact inverse', () => {
      const original = userSettings();
      expect(removeQwenHooksFrom(applyQwenHooks(original, HOOK))).toEqual(original);
      expect(removeQwenHooksFrom(applyQwenHooks({ a: 1 }, HOOK))).toEqual({ a: 1 });
    });

    it('re-registers over a remotea entry written from another install path', () => {
      const old = applyQwenHooks({}, 'D:/old/remotea-hook.js');
      const next = applyQwenHooks(old, HOOK);
      expect(JSON.stringify(next)).not.toContain('D:/old');
    });
  });
});
