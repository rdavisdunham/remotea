import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';

/**
 * Issues #427 and #428: the bash integration reported nothing from Git Bash or
 * WSL. Nothing loaded it in Git Bash, its native transport appended to a temp
 * file no part of remotea reads, Git Bash's cwd came out as `/c/...` (POSIX to
 * remotea, so never restored), WSL's bash could not source the CRLF copy the
 * release shipped, and WSLENV's /u kept the pipe and token away from the
 * Windows helpers a WSL pane starts.
 */

const ROOT = path.join(__dirname, '..', '..');
const SH = path.join(ROOT, 'src', 'shell-integration', 'remotea-bash-integration.sh');
const GIT_BASH = path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'bin', 'bash.exe');
const hasGitBash = process.platform === 'win32' && fs.existsSync(GIT_BASH);

describe('shell scripts ship with LF (#428)', () => {
  it('.gitattributes checks every .sh out LF whatever core.autocrlf says', () => {
    // The attribute, not the bytes on disk: a checkout made before the
    // attribute existed keeps its CRLF copy until it is checked out again, but
    // the release runner always checks out fresh.
    const rules = fs.readFileSync(path.join(ROOT, '.gitattributes'), 'utf8')
      .split(/\r?\n/)
      .filter((l) => l.trim() && !l.startsWith('#'));
    expect(rules).toContain('*.sh text eol=lf');
    // No later line may take the integration back to CRLF.
    expect(rules.filter((l) => /remotea-bash-integration|\.sh\b/.test(l) && /eol=crlf/.test(l))).toEqual([]);
  });
});

describe('the native transport', () => {
  it('no longer writes to the temp file nothing reads', () => {
    const code = fs.readFileSync(SH, 'utf8').split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
    expect(code).not.toContain('AppData/Local/Temp');
    expect(code).toContain('raw-v1 "$msg"');
  });
});

/** What the integration resolves as its transport, sourced under a faked platform. */
function resolvedTransport(setup: string[]): string {
  const sq = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
  const script = [
    ...setup,
    'unset REMOTEA_SURFACE_ID REMOTEA_REMOTE',
    `source ${sq(SH.replace(/\\/g, '/'))}`,
    'trap - DEBUG',
    'printf "%s|%s|%s" "$_remotea_windows" "$_remotea_cli_node" "$_remotea_cli_script"',
  ].join('\n');
  return execFileSync(GIT_BASH, ['-c', script], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

describe.skipIf(!hasGitBash)('transport resolution', () => {
  const node = process.execPath;

  it('Git Bash runs REMOTEA_CLI with REMOTEA_NODE', () => {
    const out = resolvedTransport([`export REMOTEA_NODE='${node}' REMOTEA_CLI='C:\\remotea\\remotea.js'`]);
    expect(out).toBe(`1|${node}|C:\\remotea\\remotea.js`);
  });

  it('WSL runs the Windows-spelled CLI with REMOTEA_WSL_NODE', () => {
    const out = resolvedTransport([
      'OSTYPE=linux-gnu',
      `export WSL_DISTRO_NAME=Ubuntu REMOTEA_WSL_NODE='${node}' REMOTEA_CLI=/mnt/c/remotea/remotea.js`,
      // %s, not the format string: printf would read the `\\r` of `\\remotea` as a carriage return.
      'wslpath() { [ "$1" = -w ] && printf "%s\\n" "C:\\\\remotea\\\\remotea.js"; }',
    ]);
    expect(out).toBe(`|${node}|C:\\remotea\\remotea.js`);
  });

  it('WSL without a Windows runtime stays silent rather than guessing', () => {
    const out = resolvedTransport([
      'OSTYPE=linux-gnu',
      'export WSL_DISTRO_NAME=Ubuntu REMOTEA_CLI=/mnt/c/remotea/remotea.js',
      'unset REMOTEA_WSL_NODE',
    ]);
    expect(out).toBe('||');
  });
});
