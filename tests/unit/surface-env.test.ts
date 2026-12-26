import { describe, it, expect } from 'vitest';
import { resolveSurfaceEnv, expandEnvRefs } from '../../src/main/surface-env';

describe('surface env at spawn', () => {
  it('resolves ${env:NAME} from remotea\'s environment and only that syntax', () => {
    expect(expandEnvRefs('a ${env:HOME_X} $HOME_X %HOME_X%', { HOME_X: 'h' })).toBe('a h $HOME_X %HOME_X%');
    expect(expandEnvRefs('${env:UNSET_ONE}', {})).toBe('');
  });

  it('drops invalid keys and every REMOTEA_* identity key', () => {
    expect(resolveSurfaceEnv({ PORT: '4000', REMOTEA_SURFACE_ID: 'x', remotea_pipe: 'y', 'BAD KEY': 'z', NUM: 3 as unknown as string }, {}))
      .toEqual({ PORT: '4000' });
  });
});
