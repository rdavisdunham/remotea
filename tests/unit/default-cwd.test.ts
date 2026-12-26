// Default terminal starting path (issue #205).
//
// Two halves, tested here together because neither is useful alone: the pref
// only reaches a PTY through `resolveSpawnCwd`, and `resolveSpawnCwd` only sees
// a user-TYPED path because of the pref. Everything else that feeds it a cwd
// (session.json, `--cwd`, a split inheriting its parent) hands it a path some
// machine produced, already absolute.

import { describe, it, expect } from 'vitest';
import { DEFAULT_WORKSPACE_PREFS } from '../../src/renderer/store/settings-slice';

const HOME = 'C:\\Users\\tester';

describe('workspacePrefs.defaultCwd', () => {
  // Empty means "wherever remotea itself was launched from" — the behaviour every
  // install had before this pref existed. Shipping any other default would move
  // every existing user's panes on upgrade.
  it('defaults to empty, i.e. unchanged behaviour', () => {
    expect(DEFAULT_WORKSPACE_PREFS.defaultCwd).toBe('');
  });
});
