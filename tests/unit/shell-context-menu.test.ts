import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';

const execFileSync = vi.fn();
vi.mock('child_process', () => ({ execFileSync: (...args: unknown[]) => execFileSync(...args) }));

import { REG_ROOTS, removeExplorerVerb } from '../../src/main/shell-context-menu';

// remotea used to add "Open in remotea" to the Explorer right-click menu. It
// opened a terminal in a folder on this computer, which the app no longer
// does, so every start takes the entry away where an older build left it.

/** reg.exe as these tests see it: `registered` are the roots that hold the verb. */
function fakeRegistry(registered: readonly string[]): { deleted: string[] } {
  const deleted: string[] = [];
  execFileSync.mockImplementation((_exe: string, args: string[]) => {
    const key = args[1];
    if (args[0] === 'query') {
      if (!registered.some((root) => key === `HKCU\\Software\\Classes\\${root}\\shell\\remotea\\command`)) {
        throw new Error('ERROR: The system was unable to find the specified registry key or value.');
      }
      return '\r\nHKEY_CURRENT_USER\\...\\command\r\n    (Default)    REG_SZ    "C:\\Apps\\remotea.exe" "%V"\r\n';
    }
    if (args[0] === 'delete') deleted.push(key);
    return '';
  });
  return { deleted };
}

describe('the Explorer right-click entry at startup', () => {
  const platform = process.platform;
  beforeEach(() => {
    execFileSync.mockReset();
    Object.defineProperty(process, 'platform', { value: 'win32' });
  });
  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: platform });
  });

  it('is removed from every place an older build registered it', () => {
    const { deleted } = fakeRegistry(REG_ROOTS);
    removeExplorerVerb();
    expect(deleted).toEqual([
      'HKCU\\Software\\Classes\\Directory\\shell\\remotea',
      'HKCU\\Software\\Classes\\Directory\\Background\\shell\\remotea',
      'HKCU\\Software\\Classes\\Drive\\shell\\remotea',
    ]);
  });

  it('is removed only where it is registered', () => {
    const { deleted } = fakeRegistry(['Drive']);
    removeExplorerVerb();
    expect(deleted).toEqual(['HKCU\\Software\\Classes\\Drive\\shell\\remotea']);
  });

  it('changes nothing in the registry when it is not registered', () => {
    const { deleted } = fakeRegistry([]);
    removeExplorerVerb();
    expect(deleted).toEqual([]);
    expect(execFileSync.mock.calls.every(([, args]) => (args as string[])[0] === 'query')).toBe(true);
  });

  it('runs no registry command off Windows', () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    fakeRegistry(REG_ROOTS);
    removeExplorerVerb();
    expect(execFileSync).not.toHaveBeenCalled();
  });
});
