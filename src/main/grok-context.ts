/**
 * Grok Build (xAI's `grok` CLI): the hooks file remotea registers with it. The
 * session server writes it on a host (remote-server/src/hooks-install.ts), to
 * $GROK_HOME/hooks/remotea.json.
 *
 * The same entries `applyRemoteaHooks` writes for Claude Code, byte for byte, plus
 * the two turn endings only Grok has. `StopCancelled` runs INSTEAD of `Stop`
 * when a turn ends without completing (Ctrl+C, a declined permission, the turn
 * limit) and `StopFailure` instead of it on an API error; without them an
 * interrupted Grok turn left the pane reading `working` until the trust window
 * aged it out. remotea-hook.js reports both as the turn ending.
 *
 * Duplicating the Claude entries is safe because Grok dedupes handlers across
 * sources on (event, command, url, matcher) — so with its Claude compatibility
 * on each hook runs once, and with `compat.claude.hooks = false` this file alone
 * still carries the full set. That only holds while the bytes match, which is
 * why the command strings come from claude-context.ts rather than being spelled
 * again here.
 */
import { applyRemoteaHooks, remoteaEventHookCommand } from './claude-context';

/** Grok's turn endings that Claude Code has no equivalent for. */
const GROK_ONLY_EVENTS = ['StopCancelled', 'StopFailure'] as const;

/** Pure: the whole hooks file, given the absolute path to remotea-hook.js. */
export function buildGrokHooks(hookScript: string): { hooks: Record<string, unknown[]> } {
  const hooks: Record<string, unknown[]> = { ...applyRemoteaHooks({}, hookScript).hooks };
  for (const event of GROK_ONLY_EVENTS) {
    hooks[event] = [{ hooks: [{ type: 'command', command: remoteaEventHookCommand(hookScript, event) }] }];
  }
  return { hooks };
}
