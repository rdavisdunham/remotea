import { describe, it, expect } from 'vitest';
import { decodeLaunch, encodeLaunch, launchWarnings, executionCapability, resolveLaunchDirectory, isFormerlyLocalLaunch, isWindowsPath, defaultHostSpec } from '../../src/shared/execution-location';

describe('compatible launch locations', () => {
  it('round trips saved local shells and host commands without rewriting them', () => {
    for (const shell of ['', 'pwsh.exe -NoLogo', 'remote:desk', 'remote:desk claude --resume abc']) {
      const launch = decodeLaunch(shell);
      expect(encodeLaunch(launch.location, launch.command)).toBe(shell);
    }
  });
  it('resolves host profile paths with host separators and preserves home paths', () => {
    expect(resolveLaunchDirectory('./server', '/repo', 'remote:desk')).toBe('/repo/server');
    expect(resolveLaunchDirectory('~/server', '/repo', 'remote:desk')).toBe('~/server');
    expect(resolveLaunchDirectory('./server', 'C:\\repo', 'pwsh.exe')).toBe('C:\\repo\\server');
    expect(decodeLaunch('local:')).toEqual({ location: { kind: 'local' }, command: '' });
  });
  it('keeps a missing host remote and explains failure instead of local fallback', () => {
    expect(decodeLaunch('remote:removed codex').location).toEqual({ kind: 'remote', hostId: 'removed' });
    expect(launchWarnings('remote:removed codex', '/repo', {})).toEqual([expect.stringContaining('will not run on this computer')]);
    expect(launchWarnings('remote:removed', '', {}, false)).toEqual([]);
  });
  it('distinguishes host paths from desktop paths without rewriting either', () => {
    expect(launchWarnings('remote:desk', 'C:\\repo', { desk: { name: 'Desk' } })).toEqual([expect.stringContaining('host paths')]);
    for (const cwd of ['/repo', '~', '~/repo', '']) expect(launchWarnings('remote:desk', cwd, { desk: { name: 'Desk' } })).toEqual([]);
  });
  it('does not infer full Git or agent execution from remote file support', () => {
    const host = { kind: 'remote', hostId: 'desk' } as const;
    expect(executionCapability(host, 'files').state).toBe('available');
    expect(executionCapability(host, 'diffStats').state).toBe('available');
    for (const op of ['gitReview', 'worktrees', 'osOpen'] as const) expect(executionCapability(host, op).state).toBe('unavailable');
    expect(executionCapability(host, 'agentLaunch').state).toBe('unknown');
    expect(executionCapability({ kind: 'local' }, 'eridani').state).toBe('unavailable');
  });
});

describe('saved launches written for this computer', () => {
  it('a launch that names a shell which is not a host is formerly local', () => {
    expect(isFormerlyLocalLaunch('pwsh.exe', undefined)).toBe(true);
    expect(isFormerlyLocalLaunch('local:', '/home/x')).toBe(true);
    expect(isFormerlyLocalLaunch('wsl.exe -d Ubuntu', '/home/x')).toBe(true);
    expect(isFormerlyLocalLaunch('remote:???', undefined)).toBe(true);
  });

  it('a launch that names a host is never formerly local, whatever its directory', () => {
    expect(isFormerlyLocalLaunch('remote:k7', '/home/x/repo')).toBe(false);
    expect(isFormerlyLocalLaunch('remote:k7 claude', 'C:\\Users\\x')).toBe(false);
  });

  it('a launch that names nothing is formerly local only when its directory is a Windows path', () => {
    expect(isFormerlyLocalLaunch(undefined, 'C:\\Users\\x\\repo')).toBe(true);
    expect(isFormerlyLocalLaunch('', '\\\\server\\share')).toBe(true);
    expect(isFormerlyLocalLaunch(undefined, '/home/x/repo')).toBe(false);
    expect(isFormerlyLocalLaunch(undefined, undefined)).toBe(false);
    expect(isFormerlyLocalLaunch('', 'src/app')).toBe(false);
  });

  it('tells a Windows path from a host path', () => {
    expect(isWindowsPath('C:\\Users\\x')).toBe(true);
    expect(isWindowsPath('d:/work')).toBe(true);
    expect(isWindowsPath('\\\\wsl.localhost\\Ubuntu\\home')).toBe(true);
    expect(isWindowsPath('/home/x')).toBe(false);
    expect(isWindowsPath('~/src')).toBe(false);
  });
});

describe('the default host for a host list', () => {
  it('keeps a default that names a known host', () => {
    expect(defaultHostSpec('remote:desk claude', ['k7', 'desk'])).toBe('remote:desk claude');
  });

  it('takes the first host when the default names none of them', () => {
    expect(defaultHostSpec('', ['k7', 'desk'])).toBe('remote:k7');
    expect(defaultHostSpec('cmd.exe', ['k7'])).toBe('remote:k7');
    expect(defaultHostSpec('remote:gone', ['k7'])).toBe('remote:k7');
  });

  it('is empty when there is no host', () => {
    expect(defaultHostSpec('remote:gone', [])).toBe('');
    expect(defaultHostSpec('pwsh.exe', [])).toBe('');
  });
});
