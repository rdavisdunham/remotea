import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  buildAgyHooks,
  ensureAgyPlugin,
  getAgyPluginDir,
  removeAgyPlugin,
} from '../../src/main/agy-context';

const SCRIPT = path.join(__dirname, '../../resources/agy-plugin/remotea-agy-hook.cjs');
const require = createRequire(import.meta.url);
const { frameFor, inRemoteaPane } = require(SCRIPT) as {
  frameFor: (raw: string, event: string) => { event: string; sessionId: string; prompt?: string } | null;
  inRemoteaPane: (env: NodeJS.ProcessEnv) => boolean;
};
const ID = '46b139cc-e5cf-4c37-887b-188e6274d14a';

let home: string;
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'remotea-agy-')); });
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

const agyInstalled = () => fs.mkdirSync(path.join(home, '.gemini', 'antigravity-cli'), { recursive: true });
const pluginFile = (name: string) => path.join(getAgyPluginDir(home), name);

describe('agy plugin install', () => {
  it('writes nothing where agy has never run (#132)', () => {
    ensureAgyPlugin(home, SCRIPT);
    expect(fs.existsSync(path.join(home, '.gemini'))).toBe(false);
  });

  it('installs a manifest, its hooks and the hook script', () => {
    agyInstalled();
    ensureAgyPlugin(home, SCRIPT);
    expect(JSON.parse(fs.readFileSync(pluginFile('plugin.json'), 'utf-8'))).toEqual({ name: 'remotea' });
    expect(fs.readFileSync(pluginFile('remotea-agy-hook.cjs'), 'utf-8')).toBe(fs.readFileSync(SCRIPT, 'utf-8'));
    const hooks = JSON.parse(fs.readFileSync(pluginFile('hooks.json'), 'utf-8'));
    expect(Object.keys(hooks['remotea-session']).sort()).toEqual(['PreInvocation', 'SessionStart', 'Stop']);
  });

  // agy 1.4 hands a quoted argument to node with its quotes on, and runs a hook
  // from its hooks.json's folder: a bare relative command is the form that works.
  it('registers commands with no path and no quotes', () => {
    const hooks = JSON.parse(buildAgyHooks())['remotea-session'];
    for (const [event, handlers] of Object.entries<any[]>(hooks)) {
      expect(handlers).toEqual([{ type: 'command', command: `node remotea-agy-hook.cjs ${event}`, timeout: 5 }]);
    }
  });

  it('leaves a plugin the user called remotea alone, and never removes it', () => {
    agyInstalled();
    fs.mkdirSync(getAgyPluginDir(home), { recursive: true });
    fs.writeFileSync(pluginFile('plugin.json'), '{"name":"mine"}');
    ensureAgyPlugin(home, SCRIPT);
    removeAgyPlugin(home);
    expect(fs.readFileSync(pluginFile('plugin.json'), 'utf-8')).toBe('{"name":"mine"}');
    expect(fs.existsSync(pluginFile('remotea-agy-hook.cjs'))).toBe(false);
  });

  it('removes exactly what it installed', () => {
    agyInstalled();
    ensureAgyPlugin(home, SCRIPT);
    removeAgyPlugin(home);
    expect(fs.existsSync(getAgyPluginDir(home))).toBe(false);
    expect(fs.existsSync(path.join(home, '.gemini', 'antigravity-cli'))).toBe(true);
  });
});

describe('agy hook script', () => {
  const payload = (extra: object) => JSON.stringify({ conversationId: ID, rootConversationId: ID, ...extra });

  it('reports a new conversation as a session start', () => {
    expect(frameFor(payload({}), 'SessionStart')).toEqual({ event: 'SessionStart', sessionId: ID });
  });

  it('reports the first model call of a turn as the prompt being sent, and no later call', () => {
    expect(frameFor(payload({ invocationNum: 0, lastUserInput: 'fix the build' }), 'PreInvocation'))
      .toEqual({ event: 'UserPromptSubmit', sessionId: ID, prompt: 'fix the build' });
    expect(frameFor(payload({ invocationNum: 2, lastUserInput: 'fix the build' }), 'PreInvocation')).toBeNull();
  });

  it('cuts a long prompt at 16,000 characters', () => {
    const frame = frameFor(payload({ invocationNum: 0, lastUserInput: 'x'.repeat(20_000) }), 'PreInvocation');
    expect(frame?.prompt).toHaveLength(16_000);
  });

  it('reports the end of a turn, unless agy is about to continue it', () => {
    expect(frameFor(payload({ continuationActive: false, fullyIdle: true }), 'Stop')).toEqual({ event: 'Stop', sessionId: ID });
    expect(frameFor(payload({ continuationActive: true }), 'Stop')).toBeNull();
  });

  it('says nothing for a subagent conversation', () => {
    const root = 'b6d26816-d70e-4097-98b4-c0e411f2a045';
    expect(frameFor(JSON.stringify({ conversationId: ID, rootConversationId: root, invocationNum: 0 }), 'PreInvocation')).toBeNull();
    expect(frameFor(JSON.stringify({ conversationId: ID, rootConversationId: root }), 'Stop')).toBeNull();
  });

  it('refuses anything that is not a conversation id', () => {
    expect(frameFor(JSON.stringify({ conversationId: `${ID} & calc` }), 'SessionStart')).toBeNull();
    expect(frameFor('not json', 'SessionStart')).toBeNull();
    expect(frameFor('null', 'SessionStart')).toBeNull();
  });

  it('only acts in a pane of this remotea (#282)', () => {
    expect(inRemoteaPane({ REMOTEA: '1', REMOTEA_SURFACE_ID: 'surf-1' })).toBe(true);
    expect(inRemoteaPane({ REMOTEA_SURFACE_ID: 'surf-1' })).toBe(false);
    expect(inRemoteaPane({ REMOTEA: '1' })).toBe(false);
  });

  /** Run the script the way agy does, against a stand-in for remotea's pipe. */
  async function runHook(event: string, payload: object, env: NodeJS.ProcessEnv, reply = true) {
    const frames: any[] = [];
    const pipe = process.platform === 'win32'
      ? `\\\\.\\pipe\\remotea-agy-test-${process.pid}-${Date.now()}`
      : path.join(home, 'pipe.sock');
    const server = net.createServer((socket) => {
      socket.on('data', (chunk) => {
        frames.push(JSON.parse(chunk.toString().trim()));
        if (!reply) { socket.end(); return; }
        socket.write(JSON.stringify({ id: 1, result: { accepted: true } }) + '\n');
      });
    });
    await new Promise<void>((resolve) => server.listen(pipe, resolve));
    try {
      const child = spawn(process.execPath, [SCRIPT, event], {
        env: { PATH: process.env.PATH, REMOTEA_PIPE: pipe, ...env },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      child.stdout.on('data', (c) => { stdout += c; });
      child.stdin.end(JSON.stringify(payload));
      const code = await new Promise<number | null>((resolve) => child.on('exit', resolve));
      return { code, stdout, frames };
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  it('reports the turn over the pipe as a hook event and answers agy with {}', async () => {
    const before = Date.now();
    const { code, stdout, frames } = await runHook('PreInvocation',
      { conversationId: ID, rootConversationId: ID, invocationNum: 0, lastUserInput: 'fix the build', cwd: '/work/repo' },
      { REMOTEA: '1', REMOTEA_SURFACE_ID: 'surf-agy', REMOTEA_PIPE_TOKEN: 'tok' });
    expect(code).toBe(0);
    expect(stdout).toBe('{}');
    expect(frames).toHaveLength(1);
    const { at, ...params } = frames[0].params;
    expect(frames[0]).toMatchObject({ method: 'hook.event', id: 1, token: 'tok' });
    expect(params).toEqual({ surfaceId: 'surf-agy', event: 'UserPromptSubmit', provider: 'agy', sessionId: ID, cwd: '/work/repo', prompt: 'fix the build' });
    expect(at).toBeGreaterThanOrEqual(before);
  });

  it('reports the end of the turn over the pipe', async () => {
    const { stdout, frames } = await runHook('Stop', { conversationId: ID, rootConversationId: ID, continuationActive: false },
      { REMOTEA: '1', REMOTEA_SURFACE_ID: 'surf-agy' });
    expect(stdout).toBe('{}');
    expect(frames.map((f) => [f.method, f.params.event, f.params.provider, f.params.sessionId])).toEqual([['hook.event', 'Stop', 'agy', ID]]);
  });

  it('answers {} at once when the pipe closes without a reply, not after the 1.5 s deadline', async () => {
    const started = Date.now();
    const { code, stdout, frames } = await runHook('Stop', { conversationId: ID, rootConversationId: ID, continuationActive: false },
      { REMOTEA: '1', REMOTEA_SURFACE_ID: 'surf-agy' }, false);
    expect(code).toBe(0);
    expect(stdout).toBe('{}');
    expect(frames.map((f) => f.params.event)).toEqual(['Stop']);
    expect(Date.now() - started).toBeLessThan(1400);
  });

  it('answers {} and sends nothing for a later model call of the same turn', async () => {
    const { code, stdout, frames } = await runHook('PreInvocation', { conversationId: ID, invocationNum: 1 },
      { REMOTEA: '1', REMOTEA_SURFACE_ID: 'surf-agy' });
    expect(code).toBe(0);
    expect(stdout).toBe('{}');
    expect(frames).toEqual([]);
  });

  it('still answers {} outside remotea, without touching any pipe', async () => {
    const { code, stdout, frames } = await runHook('SessionStart', { conversationId: ID }, {});
    expect(code).toBe(0);
    expect(stdout).toBe('{}');
    expect(frames).toEqual([]);
  });
});
