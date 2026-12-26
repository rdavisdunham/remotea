import { describe, it, expect, beforeEach } from 'vitest';
import { AgentIdentityTracker } from '../../src/main/agent-identity';

let tracker: AgentIdentityTracker;
const surf = 'surf-1';
const other = 'surf-2';
const NOW = 1_000_000;

beforeEach(() => {
  tracker = new AgentIdentityTracker();
});

describe('layer 1 — shell spec', () => {
  it('names a pane remotea launched as an agent', () => {
    tracker.setSurfaceShell(surf, 'claude --resume', NOW);
    expect(tracker.identify(surf)).toEqual({ kind: 'claude', source: 'shell-spec', at: NOW });
  });

  it('claims nothing for an ordinary shell', () => {
    tracker.setSurfaceShell(surf, 'pwsh -NoLogo');
    expect(tracker.identify(surf)).toBeNull();
  });

  it('clears when the surface stops being an agent pane', () => {
    tracker.setSurfaceShell(surf, 'claude');
    tracker.setSurfaceShell(surf, 'pwsh');
    expect(tracker.identify(surf)).toBeNull();
  });
});

describe('layer 2 — reported command', () => {
  it('names an agent typed into an ordinary shell', () => {
    tracker.setSurfaceShell(surf, 'pwsh');
    tracker.reportCommand(surf, 'codex exec "fix it"', undefined, NOW);
    expect(tracker.identify(surf)).toEqual({ kind: 'codex', source: 'command', at: NOW });
  });

  /**
   * The layer is what the pane is doing NOW. A non-agent command is not noise
   * to skip past — it is evidence the previous agent has been replaced.
   */
  it('a non-agent command clears a previous agent', () => {
    tracker.reportCommand(surf, 'claude');
    tracker.reportCommand(surf, 'git status');
    expect(tracker.identify(surf)).toBeNull();
  });

  it('is cleared when the shell returns to its prompt', () => {
    tracker.reportCommand(surf, 'claude');
    tracker.clearReported(surf);
    expect(tracker.identify(surf)).toBeNull();
  });

  it('falls back to the shell spec once the command is cleared', () => {
    tracker.setSurfaceShell(surf, 'claude', NOW);
    tracker.reportCommand(surf, 'git log');
    tracker.clearReported(surf);
    expect(tracker.identify(surf)?.source).toBe('shell-spec');
  });
});

describe('sequence discipline', () => {
  /**
   * Without this, a slow report_command landing after the report_shell_state
   * meant to clear it pins an agent that already exited — permanently, since
   * nothing else will clear that layer.
   */
  it('drops a report that arrives out of order behind a clear', () => {
    tracker.reportCommand(surf, 'claude', 5);
    tracker.clearReported(surf, 6);
    tracker.reportCommand(surf, 'claude', 4); // the straggler
    expect(tracker.identify(surf)).toBeNull();
  });

  it('accepts an equal sequence — a retry of the same event is not a replay', () => {
    tracker.reportCommand(surf, 'claude', 7);
    tracker.clearReported(surf, 7);
    expect(tracker.identify(surf)).toBeNull();
  });

  it('keeps sequences per surface', () => {
    tracker.reportCommand(surf, 'claude', 9);
    tracker.reportCommand(other, 'codex', 1);
    expect(tracker.identify(other)?.kind).toBe('codex');
  });

  it('an unsequenced report is always accepted', () => {
    tracker.reportCommand(surf, 'claude', 9);
    tracker.reportCommand(surf, 'codex');
    expect(tracker.identify(surf)?.kind).toBe('codex');
  });
});

describe('list and forget', () => {
  it('lists one entry per attributed surface, at its winning source', () => {
    tracker.setSurfaceShell(surf, 'claude', NOW);
    tracker.reportCommand(other, 'codex', undefined, NOW);

    expect(tracker.list().sort((a, b) => a.surfaceId.localeCompare(b.surfaceId))).toEqual([
      { surfaceId: surf, kind: 'claude', source: 'shell-spec', at: NOW },
      { surfaceId: other, kind: 'codex', source: 'command', at: NOW },
    ]);
  });

  it('omits a surface whose layers all cleared', () => {
    tracker.reportCommand(surf, 'claude');
    tracker.clearReported(surf);
    expect(tracker.list()).toEqual([]);
  });

  it('forget drops every layer including the sequence guard', () => {
    tracker.setSurfaceShell(surf, 'claude');
    tracker.reportCommand(surf, 'codex', 5);
    tracker.forget(surf);
    expect(tracker.identify(surf)).toBeNull();

    // The guard is gone too, so a recycled surface id starts clean.
    tracker.reportCommand(surf, 'codex', 1);
    expect(tracker.identify(surf)?.kind).toBe('codex');
  });
});
