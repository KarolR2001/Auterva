import { useCallback, useEffect, useState } from "react";

/**
 * Moves the focus to an element that has just been rendered, and the page with it. Safari gives the focus to an element
 * without a layout yet, but does not scroll to it (#517), so the layout is read first.
 */
export function focusInView(element: HTMLElement | null | undefined) {
  element?.getBoundingClientRect();
  element?.focus();
}

/**
 * Returns a function that gives the focus to its target after the render that shows it. Call it next to the state changes
 * of that render: the request is a state too, so React applies them together. An animation frame can come before the
 * render: the target is then missing, or still on the old, longer page (#517).
 */
export function useFocusAfterRender() {
  const [wanted, setWanted] = useState<{ target: () => HTMLElement | null | undefined } | null>(null);
  useEffect(() => { if (wanted) focusInView(wanted.target()); }, [wanted]);
  return useCallback((target: () => HTMLElement | null | undefined) => setWanted({ target }), []);
}
