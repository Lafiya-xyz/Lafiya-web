/**
 * Issue #1103: keyboard model for admin data grids and review queues.
 *
 * Implements the WAI-ARIA grid pattern with a roving tabindex: exactly one
 * cell in the grid is tabbable at a time, arrow keys move the active cell,
 * Home/End jump to the row edges, PageUp/PageDown jump by a page of rows, and
 * Enter/Space activate the focused cell's action.
 *
 * Shortcuts are documented in `docs/accessibility/admin-grid-keyboard.md` and
 * can be turned off per user via `setGridShortcutsEnabled(false)` (persisted in
 * localStorage) or per grid via the `shortcutsEnabled` prop. When disabled the
 * grid degrades to plain Tab navigation over its interactive cells.
 *
 * No PHI is read, stored, or logged here.
 */

export const GRID_SHORTCUTS_STORAGE_KEY = "lafiya:admin-grid-shortcuts";

export interface GridPosition {
  row: number;
  col: number;
}

export interface GridDimensions {
  rows: number;
  cols: number;
}

/** Clamp a position into the grid bounds. */
export function clampPosition(
  pos: GridPosition,
  { rows, cols }: GridDimensions,
): GridPosition {
  const maxRow = Math.max(0, rows - 1);
  const maxCol = Math.max(0, cols - 1);
  return {
    row: Math.min(Math.max(0, pos.row), maxRow),
    col: Math.min(Math.max(0, pos.col), maxCol),
  };
}

/**
 * Compute the next active cell for a key press, or `null` when the key is not
 * a grid navigation key (the caller should let the event through).
 */
export function nextGridPosition(
  key: string,
  pos: GridPosition,
  dims: GridDimensions,
  pageSize = 10,
): GridPosition | null {
  const { rows, cols } = dims;
  if (rows <= 0 || cols <= 0) return null;

  switch (key) {
    case "ArrowRight":
      return clampPosition({ row: pos.row, col: pos.col + 1 }, dims);
    case "ArrowLeft":
      return clampPosition({ row: pos.row, col: pos.col - 1 }, dims);
    case "ArrowDown":
      return clampPosition({ row: pos.row + 1, col: pos.col }, dims);
    case "ArrowUp":
      return clampPosition({ row: pos.row - 1, col: pos.col }, dims);
    case "Home":
      return clampPosition({ row: pos.row, col: 0 }, dims);
    case "End":
      return clampPosition({ row: pos.row, col: cols - 1 }, dims);
    case "PageDown":
      return clampPosition({ row: pos.row + pageSize, col: pos.col }, dims);
    case "PageUp":
      return clampPosition({ row: pos.row - pageSize, col: pos.col }, dims);
    default:
      return null;
  }
}

/** True when the key activates the focused cell. */
export function isActivationKey(key: string): boolean {
  return key === "Enter" || key === " ";
}

/**
 * Roving tabindex: only the active cell is in the tab order.
 * Returns 0 for the active cell and -1 for every other cell.
 */
export function rovingTabIndex(
  cell: GridPosition,
  active: GridPosition,
): 0 | -1 {
  return cell.row === active.row && cell.col === active.col ? 0 : -1;
}

/**
 * Pick the cell that should receive focus after the active row is removed
 * (e.g. a review queue item is approved and disappears from the list).
 * Focus stays on the same row index when possible, otherwise falls back to the
 * previous row, and finally to the grid container itself (row -1) so focus is
 * never lost to `document.body`.
 */
export function focusAfterRemoval(
  active: GridPosition,
  remainingRows: number,
): GridPosition {
  if (remainingRows <= 0) return { row: -1, col: active.col };
  return { row: Math.min(active.row, remainingRows - 1), col: active.col };
}

/**
 * Resolve the cell that should receive focus after the grid re-renders.
 * Returns the clamped active cell, or `null` when the grid is empty and focus
 * must fall back to the grid container.
 */
export function resolveFocusTarget(
  active: GridPosition,
  dims: GridDimensions,
): GridPosition | null {
  if (dims.rows <= 0 || dims.cols <= 0) return null;
  return clampPosition(active, dims);
}

/** Read the persisted shortcut preference (defaults to enabled). */
export function gridShortcutsEnabled(): boolean {
  if (typeof window === "undefined") return true;
  try {
    return window.localStorage.getItem(GRID_SHORTCUTS_STORAGE_KEY) !== "off";
  } catch {
    return true;
  }
}

/** Persist the shortcut preference. */
export function setGridShortcutsEnabled(enabled: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      GRID_SHORTCUTS_STORAGE_KEY,
      enabled ? "on" : "off",
    );
  } catch {
    // Storage unavailable (private mode) — preference applies to this session only.
  }
}
