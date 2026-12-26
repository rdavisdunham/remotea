/**
 * How the session server runs git, for `diff-provider.ts`: which executable,
 * in which environment, and which revisions may go into its argv.
 */
import * as fs from 'fs';
import * as path from 'path';

const REV_RE = /^[\w./@{}^~+-]+$/;

/**
 * A single revision a client may put in argv: a branch, a tag, a remote
 * branch, a hash, `HEAD~2`. Never an option (leading `-`), never a range
 * (`a..b` — every request already says which two ends it means), never an
 * object path (`HEAD:file`, refused by the character set).
 */
export function isSafeRev(rev: unknown): rev is string {
  return typeof rev === 'string'
    && rev.length > 0 && rev.length <= 250
    && !rev.startsWith('-')
    && !rev.includes('..')
    && REV_RE.test(rev);
}

/**
 * Candidate git executables, most specific first: every PATH directory (the
 * git the user runs), then Git for Windows' default install roots — an
 * Explorer-launched remotea inherits the registry PATH, which can lack the
 * per-user install entirely. Pure, so the order is testable without Git.
 */
export function gitCandidates(env: Record<string, string | undefined>, platform = process.platform): string[] {
  const win = platform === 'win32';
  const p = win ? path.win32 : path.posix;
  const exe = win ? 'git.exe' : 'git';
  const dirs = (env.PATH ?? env.Path ?? '').split(win ? ';' : ':').map((d) => d.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean);
  const out = dirs.filter((d) => p.isAbsolute(d)).map((d) => p.join(d, exe));
  if (win) {
    for (const base of [env.ProgramW6432, env.ProgramFiles, env['ProgramFiles(x86)']]) {
      if (base) out.push(p.join(base, 'Git', 'cmd', exe));
    }
    if (env.LOCALAPPDATA) out.push(p.join(env.LOCALAPPDATA, 'Programs', 'Git', 'cmd', exe));
  } else {
    out.push('/usr/bin/git', '/usr/local/bin/git', '/opt/homebrew/bin/git');
  }
  return out;
}

let gitExeMemo: string | null = null;

/**
 * An ABSOLUTE git, resolved once. A bare `git` would be looked up by the OS at
 * every spawn, so a writeable directory early on PATH — the current folder
 * included, on Windows — decides what runs. Re-validated on use so an
 * uninstall or a Git update that moves it re-resolves.
 */
function gitExecutable(): string {
  if (gitExeMemo && fs.existsSync(gitExeMemo)) return gitExeMemo;
  gitExeMemo = gitCandidates(process.env).find((c) => {
    try { return fs.statSync(c).isFile(); } catch { return false; }
  }) ?? null;
  if (!gitExeMemo) throw new Error('Git was not found on this machine');
  return gitExeMemo;
}

// Both slash spellings: git run inside WSL prints POSIX paths, and a UNC path
// can reach us as `\\wsl.localhost\<distro>\…` or `//wsl.localhost/<distro>/…`.
const WSL_UNC = /^[\\/]{2}(?:wsl\.localhost|wsl\$)[\\/]([A-Za-z0-9][\w.-]*)((?:[\\/].*)?)$/i;

/** The distro and POSIX path a WSL UNC folder names, or null for anything else. */
export function parseWslUnc(p: string): { distro: string; posix: string } | null {
  const m = WSL_UNC.exec(p);
  if (!m) return null;
  const posix = m[2].replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/(.)\/$/, '$1');
  return { distro: m[1], posix: posix === '' ? '/' : posix };
}

export interface GitCommand {
  file: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

/**
 * How to run `git <gitArgs>` for `cwd`.
 *
 * A folder on a WSL share (`\\wsl.localhost\<distro>\…`) is read by git inside
 * that distro: `wsl.exe -d <distro> --cd <path> --exec git …`. Linux git sees the
 * real executable bits and symlinks, owns the repository (no "dubious ownership"
 * refusal) and does no CRLF conversion, so nothing has to be configured or
 * trusted. Windows git over the share gets all of those wrong. `--exec` runs git
 * without a shell, so arguments are never re-parsed. `wsl.exe` is the absolute
 * System32 one for the same reason `gitExecutable` is absolute.
 *
 * Every other folder runs the absolute Windows git as before. `extraEnv` is
 * forwarded into WSL through `WSLENV`.
 */
export function gitCommand(
  cwd: string,
  gitArgs: string[],
  extraEnv: Record<string, string> = {},
  windowsGit: () => string = gitExecutable,
): GitCommand {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extraEnv };
  const wsl = parseWslUnc(cwd);
  if (!wsl) return { file: windowsGit(), args: gitArgs, cwd, env };

  const forwarded = (env.WSLENV ?? '').split(':').filter(Boolean);
  for (const name of Object.keys(extraEnv)) {
    if (!forwarded.some((f) => f.split('/')[0] === name)) forwarded.push(name);
  }
  if (forwarded.length) env.WSLENV = forwarded.join(':');
  const systemRoot = env.SystemRoot ?? env.windir ?? 'C:\\Windows';
  return {
    file: path.win32.join(systemRoot, 'System32', 'wsl.exe'),
    args: ['-d', wsl.distro, '--cd', wsl.posix, '--exec', 'git', ...gitArgs],
    cwd: systemRoot,
    env,
  };
}
