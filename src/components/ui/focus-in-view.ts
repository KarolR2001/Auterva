import { useCallback, useEffect, useState } from "react";

import { currentOpener } from "./dialog";

type Target = () => HTMLElement | null | undefined;

/**
 * Moves the focus to an element that has just been rendered, and the page with it. Safari gives the focus to an element
 * without a layout yet, but does not scroll to it (#517), so the layout is read first.
 */
export function focusInView(element: HTMLElement | null | undefined) {
  element?.getBoundingClientRect();
  element?.focus();
}

// Tab and presses: only these take the user to another control. A window that closes also moves the focus, but by itself.
let moves = 0;
if (typeof document !== "undefined") {
  document.addEventListener("keydown", (event) => { if (event.key === "Tab") moves += 1; }, true);
  document.addEventListener("pointerdown", () => { moves += 1; }, true);
}

/**
 * Call it when an operation starts. The returned function tells, once the answer is here, whether the result may take the
 * focus (#533): the user has stayed at the button, in the form or in the window of the operation, or the focus was lost
 * with an element that is gone or disabled. A user who has gone elsewhere keeps the focus; the message announces itself.
 */
export function watchFocus(): () => boolean {
  const start = moves;
  const origin = currentOpener();
  const form = origin instanceof HTMLButtonElement && origin.form ? origin.form : origin?.closest("form, [role$='dialog']");
  // A press on an empty place gives the focus to the area around the button, not to another control.
  const around = new Set<Element>();
  for (let element: Element | null = origin; element; element = element.parentElement) around.add(element);
  return () => {
    const active = document.activeElement;
    return moves === start || !active || active === document.body || active.matches(":disabled") || around.has(active) || Boolean(form?.contains(active));
  };
}

/**
 * Returns a function that gives the focus to its target after the render that shows it. Call it next to the state changes
 * of that render: the request is a state too, so React applies them together. An animation frame can come before the
 * render: the target is then missing, or still on the old, longer page (#517). After an answer of the server pass also the
 * function from `watchFocus`, called when the operation started.
 */
export function useFocusAfterRender() {
  const [wanted, setWanted] = useState<{ target: Target; stayed?: () => boolean } | null>(null);
  useEffect(() => { if (wanted && (wanted.stayed?.() ?? true)) focusInView(wanted.target()); }, [wanted]);
  return useCallback((target: Target, stayed?: () => boolean) => setWanted({ target, stayed }), []);
}
