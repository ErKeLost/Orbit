/**
 * One z-index scale for everything that floats over the app chrome. Panels and
 * buttons inside a surface stay below 50; anything that escapes its pane —
 * menus, dialogs, toasts — picks a layer from here so the order is decided in
 * one place instead of by whichever stray `z-50` was written last.
 */
export const LAYER = {
  /**
   * Status pills docked over the work area (the「新版本就绪」update banner).
   * Above panes and their chrome, below menus and dialogs so it never covers one.
   */
  floating: 70,
  /** Anchored menus, dropdowns, and pickers. */
  popover: 80,
  /** A flyout hung off an open popover. */
  submenu: 81,
  /** Modal dialogs and the command palette. */
  dialog: 90,
  /** Menus opened from controls inside a modal dialog. */
  dialogPopover: 91,
  /** Toasts, which outrank whatever they interrupt. */
  toast: 100,
  /**
   * The window buttons Windows lacks a native title bar for (`WindowControls`):
   * minimize / maximize / close sit above every page layer, like the system's own.
   */
  caption: 1000,
} as const;
