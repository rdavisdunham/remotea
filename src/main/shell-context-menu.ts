/**
 * shell-context-menu.ts — the Explorer right-click verbs remotea once registered.
 *
 * Older builds could add "Open in remotea" to the Windows Explorer context
 * menu, under HKCU\Software\Classes. It opened a terminal in a folder on this
 * computer. Terminals open on remote hosts only now, so the app no longer
 * registers the verb: it removes it at startup where an older build left it,
 * and the move command removes the verb an install under the old name left.
 *
 * Three roots, because Explorer treats them as different objects:
 *   Directory             right-click ON a folder
 *   Directory\Background  right-click the empty space INSIDE a folder
 *   Drive                 right-click a drive root (C:\)
 *
 * Registry access goes through reg.exe rather than a native module: remotea
 * ships as a portable zip, and a node-gyp dependency for a few keys would
 * break that packaging.
 */
import { execFileSync } from 'child_process';
import * as path from 'path';

/** The verb's key name under each root. */
const VERB = 'remotea';

/** The three Explorer object types that each held a copy of the verb. */
export const REG_ROOTS = [
  'Directory',
  'Directory\\Background',
  'Drive',
] as const;

function regExe(): string {
  return path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
}

function reg(args: string[]): void {
  execFileSync(regExe(), args, {
    windowsHide: true,
    stdio: 'ignore',
  });
}

/**
 * The command a verb named `verb` runs under `root`, or null when it is not
 * registered there. The move uses it with the old verb name, to check whose
 * executable it points at before removing it.
 */
export function registeredVerbCommand(verb: string, root: string): string | null {
  if (process.platform !== 'win32') return null;
  try {
    const out = execFileSync(regExe(), ['query', `HKCU\\Software\\Classes\\${root}\\shell\\${verb}\\command`, '/ve'], {
      windowsHide: true,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const m = /REG_(?:EXPAND_)?SZ\s+(.*)$/m.exec(out);
    return m ? m[1].trim() : '';
  } catch {
    return null;
  }
}

/** Remove a verb named `verb` from one root. */
export function deleteVerb(verb: string, root: string): void {
  if (process.platform !== 'win32') return;
  reg(['delete', `HKCU\\Software\\Classes\\${root}\\shell\\${verb}`, '/f']);
}

/** Remove "Open in remotea" from every root an older build registered it under. */
export function removeExplorerVerb(): void {
  if (process.platform !== 'win32') return;
  for (const root of REG_ROOTS) {
    if (registeredVerbCommand(VERB, root) !== null) deleteVerb(VERB, root);
  }
}
