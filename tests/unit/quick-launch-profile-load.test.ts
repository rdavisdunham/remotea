import { describe, it, expect, vi, afterEach } from 'vitest';

// Quick-launch profiles the user made in Settings are stored whole. One whose
// kind the app no longer has must not come back: there is nothing it can open.

const PROFILES_KEY = 'remotea-quick-launch-profiles';

// The settings file is read once at module load, so stored state is injected by
// stubbing window before a fresh import of the slice.
async function loadWith(profiles: unknown) {
  vi.resetModules();
  vi.stubGlobal('window', {
    remotea: { settings: { getAllSync: () => ({ [PROFILES_KEY]: profiles }), set: () => {} } },
  });
  const mod = await import('../../src/renderer/store/settings-slice');
  return mod.loadQuickLaunchProfiles();
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('stored quick-launch profiles', () => {
  it('leaves out a profile of a kind the app does not have and keeps a terminal profile as stored', async () => {
    const terminal = { id: 'p-1', name: 'Agent', type: 'terminal', shell: 'remote:k7', startupCommands: ['claude'] };
    const profiles = await loadWith([{ id: 'p-0', name: 'Old panel', type: 'legacy-kind' }, terminal]);
    expect(profiles).toEqual([terminal]);
  });

  it('leaves out a terminal profile written for this computer', async () => {
    const onHost = { id: 'p-host', name: 'Agent', type: 'terminal', shell: 'remote:k7', cwd: '/srv/app' };
    const bare = { id: 'p-bare', name: 'Shell', type: 'terminal', cwd: 'src/app' };
    const profiles = await loadWith([
      { id: 'p-pwsh', name: 'PowerShell', type: 'terminal', shell: 'pwsh.exe', startupCommands: ['dir'] },
      { id: 'p-win', name: 'Repo', type: 'terminal', cwd: 'C:\\Users\\x\\repo' },
      onHost,
      bare,
    ]);
    expect(profiles).toEqual([onHost, bare]);
  });

  it('keeps a host profile saved with a Windows folder, without the folder', async () => {
    const profiles = await loadWith([{ id: 'p-1', name: 'Agent', type: 'terminal', shell: 'remote:k7', cwd: 'C:\\Users\\x', startupCommands: ['claude'] }]);
    expect(profiles).toEqual([{ id: 'p-1', name: 'Agent', type: 'terminal', shell: 'remote:k7', startupCommands: ['claude'] }]);
  });
});
