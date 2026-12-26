// ─── Side-panel width arithmetic ─────────────────────────────────────────────
// The main row is: sidebar │ terminals │ explorer. Every member but the
// terminal column is flexShrink:0 and fixed-width, so the terminals are the
// only thing that can be squeezed — which is exactly why the side panel's width
// has to be clamped rather than trusted.
//
// This lives outside App.tsx so BOTH clamps use the same numbers: the drag
// clamp, and the render clamp for a width that was restored rather than
// dragged. Restore is the one path where the user never chose the bad width —
// a panel sized on a 3840px monitor comes back verbatim on a 1366px laptop.

/** Floor for the terminal column — the only flexible member of the row. */
export const TERMINAL_MIN_WIDTH = 400;

/** Width of a panel's drag handle, counted when the panel is open. */
export const PANEL_HANDLE_WIDTH = 4;

export const EXPLORER_MIN_WIDTH = 200;

/**
 * Horizontal space the side panel may not take: the terminal floor, and the
 * sidebar if it is visible.
 */
export function panelReservedWidth(opts: { sidebarWidth: number }): number {
  return TERMINAL_MIN_WIDTH + opts.sidebarWidth;
}

/**
 * Clamp a panel width into what the viewport can actually spare.
 *
 * The minimum wins over the maximum on purpose. On a viewport too narrow to
 * satisfy both, `viewportWidth - reserved` can go below the panel's own minimum
 * (even negative); returning that would collapse the panel to a sliver or
 * invert it. Holding the minimum instead overflows the row, which is visible
 * and recoverable.
 */
export function clampPanelWidth(
  width: number,
  opts: { reserved: number; min: number; viewportWidth: number },
): number {
  return Math.max(opts.min, Math.min(opts.viewportWidth - opts.reserved, width));
}
