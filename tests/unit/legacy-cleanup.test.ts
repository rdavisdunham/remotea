import { describe, it, expect } from 'vitest';
import {
  countLegacyHookEntries,
  isLegacyRemoteaCommand,
  isLegacyRemoteaGrokHooksFile,
  stripLegacyHookEntries,
} from '../../src/shared/legacy-cleanup';
import type { OwnershipContext } from '../../src/shared/artifact-ownership';

const OUR_CLI = 'C:/Users/x/AppData/Local/Programs/remotea/resources/cli';
const OUR_BIN = 'C:/Users/x/AppData/Local/Programs/remotea/resources/cli-bin';
const WMUX_CLI = 'C:/Users/x/AppData/Local/Programs/wmux/resources/cli';

function ctx(files: Record<string, string> = {}): OwnershipContext {
  return { knownDirs: [OUR_CLI, OUR_BIN], readFile: (p) => files[p] ?? null };
}

const entry = (cli: string, event: string) => ({ hooks: [{ type: 'command', command: `node "${cli}/wmux-hook.js" --event ${event}` }] });
const userEntry = { hooks: [{ type: 'command', command: 'echo mine' }] };

describe('isLegacyRemoteaCommand', () => {
  it('takes this install\'s old helper', () => {
    expect(isLegacyRemoteaCommand(`node "${OUR_CLI}/wmux-hook.js" Bash`, ctx())).toBe(true);
  });
  it('never takes a wmux install\'s helper', () => {
    expect(isLegacyRemoteaCommand(`node "${WMUX_CLI}/wmux-hook.js" Bash`, ctx())).toBe(false);
  });
  it('never takes a new-named command', () => {
    expect(isLegacyRemoteaCommand(`node "${OUR_CLI}/remotea-hook.js" Bash`, ctx())).toBe(false);
  });
  it('takes a Qwen stub that requires this install\'s helper', () => {
    const stub = 'C:/Users/x/.qwen/wmux-qwen-hook.cjs';
    const files = { [stub]: `// wmux-qwen-hook: written by wmux.\nrequire(${JSON.stringify(`${OUR_CLI}/wmux-hook.js`)});\n` };
    expect(isLegacyRemoteaCommand(`node ${stub} --event Stop --provider qwen`, ctx(files))).toBe(true);
  });
  it('does not take a Qwen stub that requires a wmux helper', () => {
    const stub = 'C:/Users/x/.qwen/wmux-qwen-hook.cjs';
    const files = { [stub]: `require(${JSON.stringify(`${WMUX_CLI}/wmux-hook.js`)});\n` };
    expect(isLegacyRemoteaCommand(`node ${stub} --event Stop --provider qwen`, ctx(files))).toBe(false);
  });
});

describe('stripLegacyHookEntries', () => {
  it('removes only this install\'s old entries and keeps a wmux install\'s byte-identical', () => {
    const settings = {
      model: 'opus',
      hooks: {
        Stop: [entry(OUR_CLI, 'Stop'), entry(WMUX_CLI, 'Stop'), userEntry],
        SessionEnd: [entry(OUR_CLI, 'SessionEnd')],
      },
    };
    const before = JSON.stringify(settings.hooks.Stop[1]);
    const next = stripLegacyHookEntries(settings, ctx());
    expect(next.hooks.Stop).toHaveLength(2);
    expect(JSON.stringify(next.hooks.Stop[0])).toBe(before);
    expect(next.hooks.Stop[1]).toEqual(userEntry);
    expect('SessionEnd' in next.hooks).toBe(false);
    expect(next.model).toBe('opus');
  });

  it('returns the same object when nothing is ours', () => {
    const settings = { hooks: { Stop: [entry(WMUX_CLI, 'Stop')] } };
    expect(stripLegacyHookEntries(settings, ctx())).toBe(settings);
  });

  it('drops an emptied hooks object', () => {
    expect(stripLegacyHookEntries({ a: 1, hooks: { Stop: [entry(OUR_CLI, 'Stop')] } }, ctx())).toEqual({ a: 1 });
  });

  it('counts what it would remove', () => {
    expect(countLegacyHookEntries({ hooks: { Stop: [entry(OUR_CLI, 'Stop'), entry(WMUX_CLI, 'Stop')] } }, ctx())).toBe(1);
  });
});

describe('old whole files', () => {
  it('takes a Grok hooks file only when every handler is this install\'s', () => {
    const ours = { hooks: { Stop: [entry(OUR_CLI, 'Stop')], SessionEnd: [entry(OUR_CLI, 'SessionEnd')] } };
    expect(isLegacyRemoteaGrokHooksFile(JSON.stringify(ours), ctx())).toBe(true);
    const mixed = { hooks: { Stop: [entry(OUR_CLI, 'Stop'), userEntry] } };
    expect(isLegacyRemoteaGrokHooksFile(JSON.stringify(mixed), ctx())).toBe(false);
    const extraKey = { ...ours, note: 'mine' };
    expect(isLegacyRemoteaGrokHooksFile(JSON.stringify(extraKey), ctx())).toBe(false);
    expect(isLegacyRemoteaGrokHooksFile('{ not json', ctx())).toBe(false);
  });
});
