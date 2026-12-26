/** A failed write or removal of an agent's set-up files. Carries no file contents, environment variables, tokens or error messages. */
export type IntegrationProvider = 'Claude Code' | 'OpenCode' | 'Kiro' | 'omp' | 'pi' | 'Grok' | 'Antigravity' | 'Qwen Code';

export interface IntegrationFailure {
  provider: IntegrationProvider;
  operation: 'write' | 'remove';
  code: string;
}
