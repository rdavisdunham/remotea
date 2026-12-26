import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const BLOCK = fs.readFileSync(
  path.join(__dirname, '..', '..', 'resources', 'claude-instructions.md'),
  'utf-8',
);

/**
 * The block wmux writes lands in three GLOBAL files — ~/.claude/CLAUDE.md,
 * ~/.config/opencode/AGENTS.md and ~/.kiro/steering/remotea.md — so it is read by
 * every session on the machine, not only the ones inside wmux (issue #152).
 *
 * It used to open by asserting "You are running inside wmux…" and then, on the
 * strength of that claim, forbid the agent's own web tooling. A Claude Code
 * Desktop session with no wmux process running believed it and burned turns
 * driving a CLI that could not reach anything. The claim is a WRITE-time fact
 * being read at an arbitrarily later time by someone else — so the block has to
 * be checkable by its reader, not asserted by its writer.
 */
describe('global agent-context block (issue #152)', () => {
  it('never states as fact that the reader is inside wmux', () => {
    // The specific sentence that misled the reported session, in the tense that
    // made it a claim about the reader.
    expect(BLOCK).not.toMatch(/You are running inside wmux/);
    expect(BLOCK).not.toMatch(/^wmux is a terminal multiplexer.*\bthat you are\b/mi);
  });

  it('discovers endpoint capabilities before selecting a command family', () => {
    const beforeCommands = BLOCK.substring(0, BLOCK.indexOf('## Markdown'));
    expect(beforeCommands).toContain('remotea identify');
    expect(beforeCommands).toContain('remotea capabilities');
    expect(beforeCommands).toMatch(/successful `remotea ping`[^]*does \*\*not\*\* establish/);
    expect(beforeCommands).toContain('features: ["status"]');
  });

  it('keeps normal tools available when discovery fails without claiming the app stopped', () => {
    expect(BLOCK).toMatch(/endpoint is unavailable to this session/i);
    expect(BLOCK).toMatch(/use your\s+(normal|own)\s+tools/i);
    expect(BLOCK).toMatch(/failure does not prove the app or host is stopped/i);
  });

  it('checks the install directly when PATH names a missing or different CLI', () => {
    expect(BLOCK).toMatch(/anything else[^]*do not\s+conclude yet/i);
    expect(BLOCK).toMatch(/PATH may omit this install or name a different\s+program/i);
    const absolute = BLOCK.indexOf('{{REMOTEA_CLI_BIN}}/remotea" identify');
    const capabilities = BLOCK.indexOf('{{REMOTEA_CLI_BIN}}/remotea" capabilities');
    const conclusion = BLOCK.search(/endpoint is unavailable to this session/i);
    expect(absolute).toBeGreaterThan(-1);
    expect(capabilities).toBeGreaterThan(absolute);
    expect(conclusion).toBeGreaterThan(capabilities);
    expect(BLOCK).toMatch(/Do not redirect a\s+host session to an unrelated desktop/);
  });

  it('never removes the reader\'s alternatives outright', () => {
    // The load-bearing part of the old text was not that it OFFERED wmux browser
    // — it was "Do NOT use Playwright, Firecrawl, or WebSearch", which leaves an
    // agent that believes it with no reason to look for another way.
    expect(BLOCK).not.toMatch(/Do NOT use Playwright/);
  });
});

/**
 * The same block is the reference every agent gets — pi's reference.md, the
 * OpenCode, Qwen, Kiro and omp context files — not only Claude Code's skill.
 * A sentence addressed to Claude Code reads as a wrong claim about the agent
 * reading it (issue #430).
 */
describe('agent-neutral command reference (issue #430)', () => {
  it('does not name Claude Code in the shared block', () => {
    expect(BLOCK).not.toMatch(/Claude Code/);
  });
});
