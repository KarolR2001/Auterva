import { useCallback, useEffect, useRef } from "react";

/**
 * Moves the focus to an element that has just been rendered, and the page with it. Safari gives the focus to an element
 * without a layout yet, but does not scroll to it (#517), so the layout is read first.
 */
export function focusInView(element: HTMLElement | null | undefined) {
  element?.getBoundingClientRect();
  element?.focus();
}

/**
 * Returns a function that gives the focus to its target after the next render. Call it together with a state change. An
 * animation frame can come before the render: the target is then missing, or still on the old, longer page (#517).
 */
export function useFocusAfterRender() {
  const wanted = useRef<(() => HTMLElement | null | undefined) | null>(null);
  useEffect(() => {
    const target = wanted.current;
    wanted.current = null;
    if (target) focusInView(target());
  });
  return useCallback((target: () => HTMLElement | null | undefined) => { wanted.current = target; }, []);
}
