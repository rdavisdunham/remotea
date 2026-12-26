/**
 * #398: `remotea list-workspaces` answered `{"manifests": []}` when another
 * handler took the `workspace.list` name before the bridge saw it. The name
 * belongs to the bridge's workspace listing.
 */
import { describe, it, expect, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null },
  dialog: {},
}));

import { handleBridgeV2 } from '../../src/main/v2-bridge';

describe('workspace list routing (#398)', () => {
  it('workspace.list is the bridge\'s workspace listing', async () => {
    const respond = vi.fn();
    expect(handleBridgeV2('workspace.list', {}, respond, vi.fn())).toBe(true);
    await vi.waitFor(() => expect(respond).toHaveBeenCalledWith({ workspaces: [] }));
  });

  it('the CLI sends list-workspaces to the bridge\'s workspace listing', () => {
    const cli = fs.readFileSync(path.join(__dirname, '../../src/cli/remotea.ts'), 'utf-8');
    expect(cli).toMatch(/'list-workspaces': async \(\) => print\(await sendV2\('workspace\.list'\)\)/);
  });
});
