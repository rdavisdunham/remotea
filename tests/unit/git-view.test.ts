import { describe, it, expect } from 'vitest';
import { gitCandidates, gitCommand, parseWslUnc, isSafeRev } from '../../src/main/git-view';

describe('git-view: argument validation', () => {
  it('accepts the revisions a review names', () => {
    for (const rev of ['main', 'origin/main', 'feature/x-1', 'v1.2.3', 'HEAD~2', 'HEAD^', 'a1b2c3d', 'release@{1}']) {
      expect(isSafeRev(rev)).toBe(true);
    }
  });

  it('refuses anything that could read as an option, a range or an object path', () => {
    for (const rev of ['', '-n', '--output=x', 'a..b', 'main...dev', 'HEAD:secret.txt', 'a b', 'x;rm', 42, null]) {
      expect(isSafeRev(rev)).toBe(false);
    }
  });
});

describe('git-view: git executable resolution', () => {
  it('searches PATH first, then the Git for Windows install roots, all absolute', () => {
    const c = gitCandidates({
      PATH: 'C:\\Tools;relative\\dir;"C:\\Quoted Dir"',
      ProgramFiles: 'C:\\Program Files',
      LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local',
    }, 'win32');
    expect(c).toEqual([
      'C:\\Tools\\git.exe',
      'C:\\Quoted Dir\\git.exe',
      'C:\\Program Files\\Git\\cmd\\git.exe',
      'C:\\Users\\u\\AppData\\Local\\Programs\\Git\\cmd\\git.exe',
    ]);
  });
});

describe('git-view: git for folders on a WSL share', () => {
  const REPO = '\\\\wsl.localhost\\Ubuntu-24.04\\home\\me\\repo';
  const WIN_GIT = 'C:\\Program Files\\Git\\cmd\\git.exe';
  const winGit = () => WIN_GIT;

  it('parses both slash spellings and rejects lookalikes', () => {
    const want = { distro: 'Ubuntu-24.04', posix: '/home/me/repo' };
    expect(parseWslUnc(REPO)).toEqual(want);
    expect(parseWslUnc('//wsl.localhost/Ubuntu-24.04/home/me/repo/')).toEqual(want);
    expect(parseWslUnc('\\\\WSL$\\Ubuntu\\home\\me')).toEqual({ distro: 'Ubuntu', posix: '/home/me' });
    expect(parseWslUnc('\\\\wsl.localhost\\Ubuntu')).toEqual({ distro: 'Ubuntu', posix: '/' });
    for (const p of ['C:\\repo', '\\\\server\\share\\repo', '\\\\wsl.localhost\\', '\\\\wsl.localhostx\\d\\r', '/home/me', '']) {
      expect(parseWslUnc(p)).toBeNull();
    }
  });

  it('runs Windows git unchanged outside a WSL share', () => {
    const cmd = gitCommand('C:\\repo', ['status'], { GIT_OPTIONAL_LOCKS: '0' }, winGit);
    expect(cmd.file).toBe(WIN_GIT);
    expect(cmd.args).toEqual(['status']);
    expect(cmd.cwd).toBe('C:\\repo');
    expect(cmd.env.GIT_OPTIONAL_LOCKS).toBe('0');
    expect(cmd.env.WSLENV).toBe(process.env.WSLENV);
  });

  it('runs git inside the distro with no config flags and no shell', () => {
    const cmd = gitCommand(`${REPO}\\src`, ['status', '--porcelain'], {}, () => { throw new Error('must not look up Windows git'); });
    expect(cmd.file.toLowerCase()).toMatch(/system32[\\/]wsl\.exe$/);
    expect(cmd.args).toEqual(['-d', 'Ubuntu-24.04', '--cd', '/home/me/repo/src', '--exec', 'git', 'status', '--porcelain']);
    expect(cmd.args.join(' ')).not.toMatch(/safe\.directory|core\.filemode|core\.symlinks/);
    expect(cmd.cwd).not.toBe(REPO);
  });

  it('forwards extra variables through WSLENV without duplicating', () => {
    const saved = process.env.WSLENV;
    try {
      process.env.WSLENV = 'FOO/p:GIT_TERMINAL_PROMPT';
      const { env } = gitCommand(REPO, ['log'], { GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' });
      expect(env.WSLENV).toBe('FOO/p:GIT_TERMINAL_PROMPT:GIT_OPTIONAL_LOCKS');
    } finally {
      if (saved === undefined) delete process.env.WSLENV; else process.env.WSLENV = saved;
    }
  });
});
