import { describe, it, expect } from 'vitest';
import {
  REG_ROOTS,
  verbKeyFor,
  commandFor,
  iconFor,
} from '../../src/main/shell-context-menu';

// The registry writes themselves are execFileSync('reg.exe') and are not worth
// mocking; what IS worth pinning is what silently produces a context-menu
// entry that does nothing when it is wrong — the command string.

describe('registry shape', () => {
  it('covers folder, folder-background and drive', () => {
    expect(REG_ROOTS).toContain('Directory');
    expect(REG_ROOTS).toContain('Directory\\Background');
    expect(REG_ROOTS).toContain('Drive');
  });

  it('registers under HKCU so no elevation is needed', () => {
    for (const root of REG_ROOTS) {
      expect(verbKeyFor(root)).toMatch(/^HKCU\\Software\\Classes\\/);
    }
  });
});

describe('command string', () => {
  const EXE = 'C:\\Users\\a\\OneDrive - Pulsa\\Bureau\\remotea\\remotea.exe';

  it('quotes an exe path containing spaces', () => {
    expect(commandFor(EXE)).toBe(`"${EXE}" "%V"`);
  });

  // %1 is EMPTY for Directory\Background — the right-click-empty-space gesture,
  // which is the whole point of the feature. %V resolves for all three roots.
  it('passes %V, not %1', () => {
    expect(commandFor(EXE)).toContain('"%V"');
    expect(commandFor(EXE)).not.toContain('%1');
  });

  it('points the icon at the exe resources', () => {
    expect(iconFor(EXE)).toBe(`"${EXE}",0`);
  });
});
