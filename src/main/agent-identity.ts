/**
 * agent-identity.ts — which agent, if any, is running in each surface.
 *
 * Nothing can ask a terminal on another machine what owns it, so the answer
 * comes from two signals of decreasing authority:
 *
 *   1. Shell spec — the pane's launch spec carries a command line
 *                   (`remote:desk claude --resume x`). If that command line is
 *                   an agent, the pane is that agent for as long as it lives.
 *                   Authoritative and free.
 *   2. Command    — a shell reported the command the user just submitted.
 *                   Covers an agent typed into a shell pane, and is cleared
 *                   the moment the shell is back at its prompt, which is what
 *                   makes it safe to trust.
 *
 * A wrong answer here is cosmetic: a mislabelled pane.
 */
import { identifyAgentCommand } from './agent-argv';

export type IdentitySource = 'shell-spec' | 'command';

export interface AgentIdentity {
  /** Canonical agent kind — see AGENT_ALIASES. */
  kind: string;
  source: IdentitySource;
  /** When this answer was established. */
  at: number;
}

/** Same bound, and the same reason, as agent-state.ts's record map. */
const MAX_TRACKED_SURFACES = 256;

/** The number in a `seq=<n>` marker (or a bare number), when it is one. */
export function sequenceFrom(value: string | number | undefined): number | undefined {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  const match = /^seq=(\d+)$/.exec(value ?? '');
  if (!match) return undefined;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

/**
 * Split a `seq=<n> <rest>` report into its marker and its payload.
 *
 * Hand-written rather than a regex because the payload is a whole command line
 * of arbitrary length and `^(seq=\d+)\s+(.*)$` over it is a backtracking
 * liability for no benefit. This walks the prefix once and slices.
 */
export function splitSequencedReport(raw: string): { sequence?: string; rest: string } {
  if (!raw.startsWith('seq=')) return { rest: raw };
  let digits = 'seq='.length;
  while (digits < raw.length && raw[digits] >= '0' && raw[digits] <= '9') digits += 1;
  if (digits === 'seq='.length) return { rest: raw };
  let payload = digits;
  while (payload < raw.length && /\s/.test(raw[payload])) payload += 1;
  // `seq=7` with nothing after it is not a sequenced report, it is a payload
  // that happens to look like a marker. Treat it as the payload.
  if (payload === digits) return { rest: raw };
  return { sequence: raw.slice(0, digits), rest: raw.slice(payload) };
}

export class AgentIdentityTracker {
  /** Layer 1: the pane's own shell command line resolved to an agent. */
  private shellSpec = new Map<string, AgentIdentity>();
  /** Layer 2: what the preexec hook says is running right now. */
  private command = new Map<string, AgentIdentity>();
  /** Monotonic per-surface guard: an older report never replaces a newer one. */
  private lastSequence = new Map<string, number>();

  private evictIfFull(map: Map<string, unknown>): void {
    if (map.size < MAX_TRACKED_SURFACES) return;
    // Oldest insertion first — Map preserves it, and a surface that has not been
    // written since is the safest thing to lose.
    const oldest = map.keys().next();
    if (!oldest.done) map.delete(oldest.value);
  }

  /**
   * A sequenced report is accepted only if it is newer than the last one seen.
   *
   * The shell hooks emit `seq=N` so a slow `report_command` cannot land after
   * the `report_shell_state` that was meant to clear it — the pane would then
   * show an agent that had already exited, forever.
   */
  private acceptSequence(surfaceId: string, value: number | undefined): boolean {
    if (value === undefined) return true;
    const previous = this.lastSequence.get(surfaceId) ?? 0;
    if (value < previous) return false;
    this.lastSequence.set(surfaceId, value);
    return true;
  }

  /** Layer 1. Called at pane create and whenever the surface's shell changes. */
  setSurfaceShell(surfaceId: string, shell: string | undefined, now = Date.now()): void {
    const kind = shell ? identifyAgentCommand(shell) : null;
    if (!kind) {
      this.shellSpec.delete(surfaceId);
      return;
    }
    this.evictIfFull(this.shellSpec);
    this.shellSpec.set(surfaceId, { kind, source: 'shell-spec', at: now });
  }

  /**
   * Layer 2. The preexec hook reporting a submitted command line.
   *
   * A command that is not an agent CLEARS the layer rather than being ignored:
   * the user running `git status` in a pane where they previously ran Claude
   * means Claude is no longer what that pane is doing.
   */
  reportCommand(surfaceId: string, commandLine: string, sequence?: number, now = Date.now()): void {
    if (!this.acceptSequence(surfaceId, sequence)) return;
    const kind = identifyAgentCommand(commandLine);
    if (!kind) {
      this.command.delete(surfaceId);
      return;
    }
    this.evictIfFull(this.command);
    this.command.set(surfaceId, { kind, source: 'command', at: now });
  }

  /**
   * The shell is back at its prompt, so whatever it was running has exited.
   * False when the report was older than one already applied: that prompt came
   * BEFORE the current command, which is still running.
   */
  clearReported(surfaceId: string, sequence?: number): boolean {
    if (!this.acceptSequence(surfaceId, sequence)) return false;
    this.command.delete(surfaceId);
    return true;
  }

  /** The answer for one surface, or null when no layer claims it. */
  identify(surfaceId: string): AgentIdentity | null {
    const spec = this.shellSpec.get(surfaceId);
    if (spec) return spec;

    const reported = this.command.get(surfaceId);
    if (reported) return reported;

    return null;
  }

  /** Every surface currently attributed to an agent. */
  list(): Array<AgentIdentity & { surfaceId: string }> {
    const ids = new Set([...this.shellSpec.keys(), ...this.command.keys()]);
    const out: Array<AgentIdentity & { surfaceId: string }> = [];
    for (const surfaceId of ids) {
      const identity = this.identify(surfaceId);
      if (identity) out.push({ surfaceId, ...identity });
    }
    return out;
  }

  /** Drop everything for a closed surface. */
  forget(surfaceId: string): void {
    this.shellSpec.delete(surfaceId);
    this.command.delete(surfaceId);
    this.lastSequence.delete(surfaceId);
  }

  /** Tests only. */
  reset(): void {
    this.shellSpec.clear();
    this.command.clear();
    this.lastSequence.clear();
  }
}

/**
 * The one tracker.
 *
 * Exported from the module that DEFINES it rather than from ipc-handlers:
 * agent-state-rpc needs to read it to answer `pane.agent_state`, and
 * ipc-handlers already imports agent-state-rpc — so hanging the singleton off
 * ipc-handlers would close an import cycle.
 */
export const agentIdentity = new AgentIdentityTracker();
