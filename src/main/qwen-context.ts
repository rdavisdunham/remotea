/**
 * Qwen Code (Alibaba's `qwen` CLI): the hook entries remotea registers in its
 * settings.json. The session server writes them on a host
 * (remote-server/src/hooks-install.ts), into ~/.qwen/settings.json.
 *
 * Qwen Code is a Gemini CLI fork whose hooks (0.14.0+) were rebuilt on Claude
 * Code's contract: the same event names, the same `{matcher, hooks:[{type:
 * 'command', command}]}` entries, the same snake_case stdin payload with
 * `session_id` on every event. Unlike Grok it does NOT read
 * ~/.claude/settings.json, so the Claude set is written again into Qwen's own
 * file, plus StopFailure.
 *
 * ── Why every hook carries `--provider qwen` ────────────────────────────────
 *
 * The payload is shaped like Claude's, so without a tag remotea-hook.js would
 * forward Qwen's `session_id` as a Claude session and a restore would type
 * `claude --resume <qwen-id>`. The tag makes the hook tell main whose id it is,
 * and lets the helper translate the two places Qwen's payload differs: tool
 * names (`run_shell_command`, not `Bash`) and `UserPromptSubmit`, which Qwen
 * also fires for tool-result continuations (only `submitted_prompt` is text a
 * human typed).
 */

/** Appended to every command remotea registers in Qwen's settings. */
export const QWEN_PROVIDER_ARG = '--provider qwen';

/**
 * Tools tracked by a per-tool PostToolUse entry, in Claude's spelling. Qwen
 * accepts Claude tool names as exact matcher aliases (`Bash` matches
 * `run_shell_command`), so the matchers stay Claude's, and the helper's argv
 * carries the name every consumer in remotea already understands.
 */
const QWEN_TRACKED_TOOLS = ['Bash', 'Read', 'Write', 'Edit', 'Grep', 'Glob', 'Agent', 'WebSearch', 'WebFetch', 'Skill'];

/**
 * Lifecycle events, and whether each runs in the background. Claude's set
 * (src/shared/claude-hooks.ts) plus StopFailure, which Qwen fires
 * INSTEAD of Stop on an API error or loop detection — without it such a turn
 * left the pane reading `working`. remotea-hook.js reports it as `Stop`.
 * `async` needs Qwen 0.15.0+; older versions ignore the field.
 */
const QWEN_EVENT_HOOKS: ReadonlyArray<{ event: string; async: boolean }> = [
  { event: 'Notification', async: false },
  { event: 'Stop', async: false },
  { event: 'StopFailure', async: false },
  { event: 'SubagentStop', async: false },
  { event: 'SubagentStart', async: true },
  { event: 'SessionStart', async: false },
  { event: 'UserPromptSubmit', async: true },
  { event: 'PreToolUse', async: true },
  { event: 'SessionEnd', async: false },
];

/** Every hook array remotea writes into — and therefore the only ones it removes from. */
export const QWEN_HOOK_EVENTS = ['PostToolUse', ...QWEN_EVENT_HOOKS.map(h => h.event)];

/**
 * The hook script as it appears on Qwen's command line: bare when it can be,
 * quoted only when it must.
 *
 * Bare is not cosmetic. Launched from PowerShell or cmd (no `MSYSTEM`), Qwen
 * runs a hook as `spawn(ComSpec, ['/d', '/s', '/c', command], {shell: false})`
 * WITHOUT `windowsVerbatimArguments` — so Node escapes every `"` in the command
 * as `\"`, cmd.exe does not unescape it, and node receives a literal quote:
 * `node "C:/Users/me/OneDrive - Org/…/remotea-hook.js"` arrived as
 * `"C:/Users/me/OneDrive` and died on MODULE_NOT_FOUND, so a Qwen pane started
 * from pwsh never reported a single event. Measured on Qwen 0.26.1; from Git
 * Bash it picks bash instead, which is why a probe run THERE passes. A command
 * with no quotes at all reads the same to cmd, bash and PowerShell.
 */
export function qwenHookTarget(hookScript: string): string {
  return /^[\w.:/~-]+$/.test(hookScript) ? hookScript : `"${hookScript}"`;
}

export function qwenToolHookCommand(hookScript: string, tool: string): string {
  return `node ${qwenHookTarget(hookScript)} ${tool} ${QWEN_PROVIDER_ARG}`;
}

export function qwenEventHookCommand(hookScript: string, event: string): string {
  return `node ${qwenHookTarget(hookScript)} --event ${event} ${QWEN_PROVIDER_ARG}`;
}

/**
 * Every shape remotea has written: the bare or quoted path to remotea-hook.js,
 * and the path to the `remotea-qwen-hook.cjs` stub the desktop app once put in
 * Qwen's home.
 */
const REMOTEA_QWEN_COMMAND_RE = /^node (?:"[^"]*(?:remotea-hook\.js|remotea-qwen-hook\.cjs)"|\S*(?:remotea-hook\.js|remotea-qwen-hook\.cjs)) .*--provider qwen$/;

function isRemoteaQwenEntry(entry: unknown): boolean {
  const hooks = (entry as { hooks?: unknown })?.hooks;
  return Array.isArray(hooks) && hooks.some((h: any) => typeof h?.command === 'string' && REMOTEA_QWEN_COMMAND_RE.test(h.command));
}

const stripRemoteaEntries = (entries: unknown): unknown[] =>
  (Array.isArray(entries) ? entries : []).filter(e => !isRemoteaQwenEntry(e));

function isRecord(v: unknown): v is Record<string, any> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Pure: `settings` with remotea's Qwen hooks in place — any earlier remotea entry
 * replaced, every user hook and every other key kept. Returns a new object.
 */
export function applyQwenHooks(settings: unknown, hookScript: string): Record<string, any> {
  const next: Record<string, any> = { ...(isRecord(settings) ? settings : {}) };
  const hooks: Record<string, any> = { ...(isRecord(next.hooks) ? next.hooks : {}) };

  hooks.PostToolUse = [
    ...stripRemoteaEntries(hooks.PostToolUse),
    ...QWEN_TRACKED_TOOLS.map(tool => ({
      matcher: tool,
      hooks: [{ type: 'command', command: qwenToolHookCommand(hookScript, tool), async: true }],
    })),
  ];
  for (const { event, async } of QWEN_EVENT_HOOKS) {
    const handler = { type: 'command', command: qwenEventHookCommand(hookScript, event), ...(async ? { async: true } : {}) };
    hooks[event] = [...stripRemoteaEntries(hooks[event]), { hooks: [handler] }];
  }
  next.hooks = hooks;
  return next;
}

/**
 * Pure inverse of {@link applyQwenHooks}. Arrays left empty are deleted, and a
 * `hooks` object left empty goes too — a declined integration leaves the file
 * indistinguishable from one remotea never touched.
 */
export function removeQwenHooksFrom(settings: unknown): Record<string, any> {
  const next: Record<string, any> = { ...(isRecord(settings) ? settings : {}) };
  if (!isRecord(next.hooks)) return next;
  const hooks: Record<string, any> = { ...next.hooks };
  for (const event of QWEN_HOOK_EVENTS) {
    if (!(event in hooks)) continue;
    const kept = stripRemoteaEntries(hooks[event]);
    if (kept.length > 0) hooks[event] = kept;
    else delete hooks[event];
  }
  if (Object.keys(hooks).length === 0) delete next.hooks;
  else next.hooks = hooks;
  return next;
}
