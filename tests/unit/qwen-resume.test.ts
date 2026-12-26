import { describe, it, expect, beforeEach } from 'vitest';
import {
  isValidQwenSessionId,
  stampQwenSessionIds,
} from '../../src/main/qwen-resume';
import { withClaudeResume, resetResumedSurfaces } from '../../src/renderer/hooks/claude-resume-command';
import { mergeResume, launchedAgent } from '../../src/renderer/hooks/agent-launcher';

const ID = '0f8e6b0c-3c1a-4a5e-9b7d-2a1c3e4f5a6b';
const leaf = (surfaces: any[]) => ({ type: 'leaf', paneId: 'pane-1', surfaces });

describe('qwen resume, main side', () => {
  it('accepts only the strict UUID Qwen accepts', () => {
    expect(isValidQwenSessionId(ID)).toBe(true);
    expect(isValidQwenSessionId(ID.toUpperCase())).toBe(true);
    expect(isValidQwenSessionId(`${ID}-agent-explore`)).toBe(false);
    expect(isValidQwenSessionId('abc123DEF-456_789')).toBe(false); // a Claude-shaped id
    expect(isValidQwenSessionId(`${ID}; rm -rf /`)).toBe(false);
  });

  it('stamps, keeps on silence, and clears on release', () => {
    const tree = leaf([{ id: 's1', type: 'terminal' }, { id: 'b1', type: 'markdown' }]);
    const stamped = stampQwenSessionIds(tree, () => ID) as any;
    expect(stamped.surfaces[0].qwenSessionId).toBe(ID);
    expect(stamped.surfaces[1].qwenSessionId).toBeUndefined();
    expect(stampQwenSessionIds(stamped, () => undefined)).toBe(stamped);
    expect((stampQwenSessionIds(stamped, () => null) as any).surfaces[0].qwenSessionId).toBeUndefined();
  });
});

describe('qwen resume, renderer side', () => {
  beforeEach(() => resetResumedSurfaces());

  it('types qwen --resume once, only when enabled', () => {
    const base = { base: undefined, surfaceId: 's1', claudeSessionId: undefined, enabled: true, qwenSessionId: ID };
    expect(withClaudeResume({ ...base, qwenEnabled: false })).toBeUndefined();
    expect(withClaudeResume({ ...base, qwenEnabled: true })).toEqual([`qwen --resume ${ID}`]);
    expect(withClaudeResume({ ...base, qwenEnabled: true })).toBeUndefined();
  });

  it('never resumes a tab that also carries another agent\'s handle', () => {
    expect(withClaudeResume({
      base: undefined, surfaceId: 's2', claudeSessionId: 'abc123DEF-456', enabled: true, qwenSessionId: ID, qwenEnabled: true,
    })).toBeUndefined();
  });

  it('refuses an edited session.json value', () => {
    expect(withClaudeResume({
      base: undefined, surfaceId: 's3', claudeSessionId: undefined, enabled: true, qwenSessionId: `${ID} && calc`, qwenEnabled: true,
    })).toBeUndefined();
  });

  it('merges into a qwen launcher, and stays out of another agent\'s', () => {
    expect(launchedAgent('npx -y qwen')).toBe('qwen');
    expect(launchedAgent('qwen-code --yolo')).toBe('qwen');
    expect(mergeResume(['qwen --yolo'], 'qwen', ID)).toEqual([`qwen --yolo --resume ${ID}`]);
    expect(mergeResume(['claude'], 'qwen', ID)).toBeNull();
    expect(mergeResume(['nvm use 20'], 'qwen', ID)).toEqual(['nvm use 20', `qwen --resume ${ID}`]);
  });
});
