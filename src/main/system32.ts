/**
 * Absolute paths to Windows-owned tools that must not be shadowed by a
 * user-writable PATH entry.
 */
import * as path from 'path';

function systemRoot(): string {
  return process.env.SystemRoot || process.env.windir || 'C:\\Windows';
}

/** `system32('tar.exe')` -> the in-box tool, by absolute path. */
export function system32(...parts: string[]): string {
  return path.join(systemRoot(), 'System32', ...parts);
}

/** Windows PowerShell 5.1, present on every supported Windows release. */
export function powershellPath(): string {
  return system32('WindowsPowerShell', 'v1.0', 'powershell.exe');
}
