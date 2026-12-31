import { createContext, useEffect, useState } from "react";

/**
 * True for a thread whose global shortcuts, listeners, and focus grabs stand down: one kept
 * mounted under Settings or Usage, shown as a side chat in its parent's panel, or in a split view
 * pane that is not focused. A thread pop-out is in the front of its own window, so it is not one:
 * its listeners go on that window.
 */
export const BackgroundThreadContext = createContext(false);

export interface SplitPaneInfo {
  /** Panes on screen; above one, each pane is too narrow for an inline right panel. */
  readonly count: number;
  /** The focused pane drives the route and owns the window's titlebar controls. */
  readonly focused: boolean;
  readonly first: boolean;
  readonly last: boolean;
  /** Focused by something other than the user's own click or keystroke here, so the caret moves in. */
  readonly takeFocus: boolean;
  /** A side chat: in the background for shortcuts, yet it takes the caret when it opens. */
  readonly aside: boolean;
  /** True while a side chat sheet covers the window's top-right titlebar controls. */
  readonly asideSheetOpen: boolean;
  /** Closes this pane; null when it is the only one. A side chat's close deletes its thread. */
  readonly onClose: (() => void) | null;
}

export const SplitPaneContext = createContext<SplitPaneInfo>({
  count: 1,
  focused: true,
  first: true,
  last: true,
  takeFocus: true,
  aside: false,
  asideSheetOpen: false,
  onClose: null,
});

/** True only for a thread kept mounted out of sight under Settings or Usage. */
export const HiddenThreadContext = createContext(false);

/**
 * `inert` under a modal, applied a frame after it paints: Chromium restyles the whole thread
 * when inertness flips, so flipping it with the modal delays Settings on longer threads.
 * The modal holds focus and pointer input for that frame; clearing stays immediate.
 */
export function useDeferredBackgroundInert(background: boolean): boolean {
  const [inert, setInert] = useState(false);
  // Reset in the closing commit, so the next open defers again instead of reusing this one.
  if (!background && inert) setInert(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- animation frames after the modal paints, so applying inert does not restyle the thread ahead of it
  useEffect(() => {
    if (!background) return;
    let secondFrameId = 0;
    const firstFrameId = window.requestAnimationFrame(() => {
      secondFrameId = window.requestAnimationFrame(() => setInert(true));
    });
    return () => {
      window.cancelAnimationFrame(firstFrameId);
      window.cancelAnimationFrame(secondFrameId);
    };
  }, [background]);

  return background && inert;
}
