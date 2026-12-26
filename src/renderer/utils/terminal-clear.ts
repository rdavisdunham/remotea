import type { Terminal } from '@xterm/xterm';
import { rebaseForClear } from './prompt-log';

/**
 * Clear terminal buffer (#434): drop the scrollback and the screen, keep the
 * cursor's row, and leave the prompt log agreeing with what is left.
 *
 * Two things have to move together, in this order:
 *
 *   1. The prompt log, while the buffer still has the coordinates it describes.
 *      A prompt the shell is still waiting on is re-based, not forgotten, or the
 *      command typed right after the clear never reaches the log.
 *   2. xterm itself.
 *
 * On the alternate screen it does nothing: that screen has no scrollback, and
 * the full-screen program drawing on it owns every row (the same reasoning as
 * Reset terminal state, #357). Returns whether it cleared.
 */
export function clearTerminalBuffer(
  terminal: Terminal,
  surfaceId: string,
): boolean {
  if (terminal.buffer.active.type !== 'normal') return false;
  rebaseForClear(terminal, surfaceId);
  terminal.clear();
  return true;
}
