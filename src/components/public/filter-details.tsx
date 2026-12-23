"use client";

import { useEffect, useRef, type KeyboardEvent, type ReactNode, type SyntheticEvent } from "react";

import styles from "./public.module.css";

/**
 * One panel of the catalog toolbar (PUB-02). All panels start collapsed so the results come first; a native `details`
 * toggles without client code, and the shared `name` lets the browser keep only one panel open. With client code,
 * Escape closes the panel and returns focus to its summary, a panel with a rejected field opens on submit (the browser
 * cannot focus a field in a closed panel and would block the form in silence) and moves focus to that field, and
 * `openOnHash` opens it for an in-page link such as „Zmień termin” (#catalog-filters).
 */
export function FilterDetails({ children, className, openOnHash }: { children: ReactNode; className?: string; openOnHash?: string }) {
  const ref = useRef<HTMLDetailsElement | null>(null);
  useEffect(() => {
    if (!openOnHash) return;
    const openPanel = () => { if (ref.current && window.location.hash === openOnHash) ref.current.open = true; };
    openPanel();
    window.addEventListener("hashchange", openPanel);
    return () => window.removeEventListener("hashchange", openPanel);
  }, [openOnHash]);
  // Only for browsers without `details[name]` (before Chrome 120, Safari 17.2, Firefox 130). `toggle` can come after the
  // next frame is painted, so on its own it lets two panels show at once (#493).
  const onToggle = (event: SyntheticEvent<HTMLDetailsElement>) => {
    const own = event.currentTarget;
    if (!own.open) return;
    own.parentElement?.querySelectorAll<HTMLDetailsElement>(":scope > details[open]").forEach((other) => { if (other !== own) other.open = false; });
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDetailsElement>) => {
    if (event.key !== "Escape" || !event.currentTarget.open) return;
    event.currentTarget.open = false;
    event.currentTarget.querySelector("summary")?.focus();
  };
  // WebKit looks for a field to focus right after this event, before the panel that just opened is laid out, and finds
  // none; focus() lays it out first (#488). In an open panel the browser focuses the field itself.
  const onInvalid = (event: SyntheticEvent<HTMLDetailsElement>) => {
    if (event.currentTarget.open) return;
    event.currentTarget.open = true;
    (event.target as HTMLElement).focus();
  };
  return (
    <details ref={ref} name="catalog-toolbar" className={[styles.filterDetails, className].filter(Boolean).join(" ")} onToggle={onToggle}
      onKeyDown={onKeyDown} onInvalidCapture={onInvalid}>
      {children}
    </details>
  );
}
