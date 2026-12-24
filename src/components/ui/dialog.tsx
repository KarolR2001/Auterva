"use client";

import * as DialogPrimitive from "@radix-ui/react-dialog";
import { useId, useRef, type ReactNode, type RefObject } from "react";

import { Button } from "./button";
import styles from "./ui.module.css";

type DialogAction = {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  /** The action is running: clicks are ignored, but unlike `disabled` the button keeps the focus inside the dialog. */
  pending?: boolean;
};

type DialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  type?: "confirm" | "info" | "destructive" | "form";
  /** Anchors the dialog to the bottom edge at every width (filters on compact layouts). */
  sheet?: boolean;
  title: string;
  description?: string;
  children?: ReactNode;
  primaryAction: DialogAction;
  secondaryAction?: DialogAction;
  /** Optional control shown in the header next to the title (e.g. a secondary link); the caller hides it where it does not fit. */
  headerAction?: ReactNode;
  /** Gets the focus on close when the control that opened the dialog is gone or disabled. */
  fallbackFocus?: RefObject<HTMLElement | null>;
};

// Safari does not focus a button pressed with the mouse or a finger, so document.activeElement is not the opener there
// (#497). Remember the pressed control until the focus moves on; one that took the focus needs no remembering. Clicks
// made by the keyboard (detail 0) are left out: Enter in a field also clicks the submit button of its form.
let pressed: HTMLElement | null = null;
if (typeof document !== "undefined") {
  document.addEventListener("click", (event) => {
    const control = event.detail > 0 && event.target instanceof Element ? event.target.closest<HTMLElement>("button, a[href]") : null;
    pressed = control === document.activeElement ? null : control;
  }, true);
  document.addEventListener("focusin", () => { pressed = null; }, true);
}

/** The control that opens a window: the pressed one, or the one with the focus. Read it before the window takes the focus. */
export function currentOpener(): HTMLElement | null {
  return pressed ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
}

export function Dialog({
  open,
  onOpenChange,
  type = "confirm",
  sheet = false,
  title,
  description,
  children,
  primaryAction,
  secondaryAction,
  headerAction,
  fallbackFocus,
}: DialogProps) {
  const previousFocus = useRef<HTMLElement | null>(null);
  const actionsRef = useRef<HTMLDivElement | null>(null);
  const descriptionId = useId();
  const cancelAction =
    secondaryAction ??
    (type === "destructive"
      ? { label: "Anuluj", onClick: () => onOpenChange(false) }
      : undefined);
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className={styles.dialogOverlay} />
        <DialogPrimitive.Content
          className={sheet ? `${styles.dialogContent} ${styles.dialogSheet}` : styles.dialogContent}
          aria-modal="true"
          aria-describedby={description ? descriptionId : undefined}
          onOpenAutoFocus={(event) => {
            previousFocus.current = currentOpener();
            if (type === "destructive") {
              const cancelButton = actionsRef.current?.querySelector("button");
              if (cancelButton) {
                event.preventDefault();
                cancelButton.focus();
              }
            }
          }}
          onCloseAutoFocus={(event) => {
            const opener = previousFocus.current;
            const lost = !opener?.isConnected || opener.matches(":disabled");
            const target = (lost && fallbackFocus?.current) || opener;
            // The page has already moved the focus, e.g. to a field the server refused (#525).
            const moved = document.activeElement && document.activeElement !== document.body;
            if (moved || target) event.preventDefault();
            if (!moved) target?.focus();
          }}
        >
          {headerAction ? (
            <div className={styles.dialogHeader}>
              <DialogPrimitive.Title className={styles.dialogTitle}>
                {title}
              </DialogPrimitive.Title>
              <div className={styles.dialogHeaderAction}>{headerAction}</div>
            </div>
          ) : (
            <DialogPrimitive.Title className={styles.dialogTitle}>
              {title}
            </DialogPrimitive.Title>
          )}
          {description && (
            <DialogPrimitive.Description
              id={descriptionId}
              className={styles.dialogDescription}
            >
              {description}
            </DialogPrimitive.Description>
          )}
          {children && <div className={styles.dialogBody}>{children}</div>}
          <div ref={actionsRef} className={styles.dialogActions}>
            {cancelAction && (
              <Button variant="secondary" onClick={cancelAction.onClick}>
                {cancelAction.label}
              </Button>
            )}
            <Button
              variant={type === "destructive" ? "destructive" : "primary"}
              onClick={primaryAction.pending ? undefined : primaryAction.onClick}
              disabled={primaryAction.disabled}
              aria-disabled={primaryAction.pending || undefined}
            >
              {primaryAction.label}
            </Button>
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
