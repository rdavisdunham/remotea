// The desktop app does not set up coding agents on the computer it runs on: it
// writes no hooks, plugins or instruction blocks into the user's home. Agents
// on a remote host are set up by that host's server. These pin the absence at
// the three places the app could reach an installer from: its own source, the
// preload bridge and the IPC channel list.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { IPC_CHANNELS } from '../../src/shared/types';

const repo = path.resolve(__dirname, '..', '..');
const read = (rel: string) => fs.readFileSync(path.join(repo, rel), 'utf8');

/** Modules that write agent config files. The session server imports them; the app must not. */
const INSTALLERS = ['agy-context', 'claude-context', 'grok-context', 'qwen-context'];

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(path.join(repo, dir), { withFileTypes: true }).flatMap((entry) => {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return sourceFiles(rel);
    return /\.tsx?$/.test(entry.name) ? [rel] : [];
  });
}

describe('agent integration on this computer', () => {
  it('no app source imports a module that writes agent config files', () => {
    const importsInstaller = new RegExp(`(?:from\\s+|require\\(|import\\()['"][^'"]*/(?:${INSTALLERS.join('|')})['"]`);
    const offenders = sourceFiles('src')
      .filter((rel) => !INSTALLERS.some((name) => rel === `src/main/${name}.ts`))
      .filter((rel) => importsInstaller.test(read(rel)));
    expect(offenders).toEqual([]);
  });

  it('startup and the move command run no agent set-up step', () => {
    for (const rel of ['src/main/index.ts', 'src/main/move-mode.ts', 'src/main/ipc-handlers.ts']) {
      expect(read(rel), rel).not.toMatch(/agent-integration|initAgentIntegration|applyConsent|readConsent/);
    }
  });

  it('the preload bridge and the channel list have no integration member', () => {
    expect(read('src/preload/index.ts')).not.toMatch(/\bintegration\s*:/);
    expect(read('src/preload/index.ts')).not.toMatch(/'integration:/);
    expect(read('src/main/ipc-handlers.ts')).not.toMatch(/'integration:/);
    expect(Object.values(IPC_CHANNELS).filter((channel) => channel.startsWith('integration:'))).toEqual([]);
  });
});

// `agent.spawn` started a process on this computer through AgentManager, which
// is built on the local PTY manager and never passes through the terminal
// router, so the router's refusal of local shells would not have stopped it.
describe('spawning an agent on this computer over the pipe', () => {
  it('the pipe has no agent.spawn or agent.spawn_batch method, so both answer "Method not found"', () => {
    const main = read('src/main/index.ts');
    expect(main).not.toMatch(/case 'agent\.spawn(_batch)?'/);
    expect(main).toContain('respondError(-32601, `Method not found: ${request.method}`)');
  });

  it('nothing in the app calls AgentManager.spawn', () => {
    const callers = sourceFiles('src')
      .filter((rel) => rel !== 'src/main/agent-manager.ts')
      .filter((rel) => /agentManager\.spawn\(/.test(read(rel)));
    expect(callers).toEqual([]);
  });
});

