// Terminals run on remote hosts, so a path a terminal prints and a session id
// an agent saved both name things on the host. The app must not look either
// up on the computer it runs on. These pin the two places it used to.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { IPC_CHANNELS } from '../../src/shared/types';

const repo = path.resolve(__dirname, '..', '..');
const read = (rel: string) => fs.readFileSync(path.join(repo, rel), 'utf8');

describe('resume ids at startup', () => {
  // A session's transcript is on its host. Checking this computer's
  // ~/.claude, ~/.qwen or the session file's path dropped ids that were valid
  // there, so a restored tab could no longer resume its conversation.
  it('startup keeps every saved resume id: it checks none against this computer\'s disk', () => {
    const main = read('src/main/index.ts');
    expect(main).not.toMatch(/pruneDead\w+Sessions|pruneRestored\w+Sessions/);
    expect(main).not.toMatch(/listKnownTranscriptIds|listKnownQwenSessionIds/);
  });
});

describe('a file path printed in a terminal', () => {
  it('has no channel or preload member that resolves it on this computer', () => {
    expect(Object.values(IPC_CHANNELS).filter((channel) => channel.startsWith('terminal:resolve'))).toEqual([]);
    expect(read('src/preload/index.ts')).not.toMatch(/resolveTerminalLink/);
    expect(read('src/main/ipc-handlers.ts')).not.toMatch(/resolveTerminalFileLink|terminal-file-link/);
  });

  it('the terminal registers no link provider for paths, only the URL ones', () => {
    const terminal = read('src/renderer/hooks/useTerminal.ts');
    expect(terminal).not.toMatch(/registerLinkProvider|terminal-file-link/);
    expect(terminal).toContain('createTerminalLinkActivation(');
  });
});
