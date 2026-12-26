import type { SurfaceId, WorkspaceId } from '../../shared/types';

export const FOCUS_SURFACE_EVENT = 'remotea:focus-surface';

/** Ask App to focus a surface (workspace, pane and tab). */
export function requestFocusSurface(workspaceId: WorkspaceId, surfaceId: SurfaceId): void {
  document.dispatchEvent(new CustomEvent(FOCUS_SURFACE_EVENT, { detail: { workspaceId, surfaceId } }));
}
