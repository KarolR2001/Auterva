"use client";

import * as DialogPrimitive from "@radix-ui/react-dialog";
import {
  createContext,
  type RefObject,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";

import { Button } from "../ui/button";
import { currentOpener } from "../ui/dialog";
import styles from "./panel.module.css";

type UnsavedChangesDialogProps = {
  open: boolean;
  contextLabel?: string;
  /** The entry stays stored on this device: "Odrzuć zmiany" would mislead, so the exit is labelled as leaving only. */
  keepsEntry?: boolean;
  /** Leaving (sign-out) deletes the locally stored entry: the standard labels stay and the text says so. */
  removesEntry?: boolean;
  onStay: () => void;
  onDiscard: () => void | Promise<void>;
  onSaveAndLeave?: () => void | Promise<void>;
  /** Where focus goes when the opener is gone (e.g. a menu that closed before the dialog opened): the menu trigger. */
  returnFocusRef?: RefObject<HTMLElement | null>;
};

export const UnsavedChangesSuspensionContext = createContext(false);

export function UnsavedChangesDialog({
  open,
  contextLabel,
  keepsEntry = false,
  removesEntry = false,
  onStay,
  onDiscard,
  onSaveAndLeave,
  returnFocusRef,
}: UnsavedChangesDialogProps) {
  const suspended = useContext(UnsavedChangesSuspensionContext);
  const descriptionId = useId();
  const actions = useRef<HTMLDivElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const [pending, setPending] = useState<"discard" | "save" | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (suspended && open) onStay();
  }, [suspended, open, onStay]);

  async function run(action: "discard" | "save") {
    if (pending) return;
    setError(null);
    setPending(action);
    try {
      await (action === "save" ? onSaveAndLeave?.() : onDiscard());
    } catch {
      setError(
        action === "save"
          ? "Nie udało się zapisać zmian. Spróbuj ponownie."
          : "Nie udało się opuścić formularza. Spróbuj ponownie.",
      );
    } finally {
      setPending(null);
    }
  }

  return (
    <DialogPrimitive.Root
      open={open && !suspended}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !pending) onStay();
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className={styles.unsavedOverlay} />
        <DialogPrimitive.Content
          role="alertdialog"
          aria-modal="true"
          aria-describedby={descriptionId}
          aria-busy={pending ? "true" : undefined}
          className={styles.unsavedDialog}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            setError(null);
            // <body> is not an opener: it means the opener (a closed menu) is already gone.
            const opener = currentOpener();
            previousFocus.current = opener === document.body ? null : opener;
            actions.current?.querySelector("button")?.focus();
          }}
          onCloseAutoFocus={(event) => {
            if (suspended) {
              event.preventDefault();
              return;
            }
            // After a failed save the form has already moved the focus to its message or field.
            if (document.activeElement && document.activeElement !== document.body) {
              event.preventDefault();
              return;
            }
            const candidates = [previousFocus.current, returnFocusRef?.current ?? null];
            const target = candidates.find(
              (element) => element?.isConnected && element !== document.body,
            );
            if (target) {
              event.preventDefault();
              target.focus();
            }
          }}
          onEscapeKeyDown={(event) => {
            if (pending) event.preventDefault();
          }}
          onInteractOutside={(event) => event.preventDefault()}
        >
          <DialogPrimitive.Title className={styles.unsavedTitle}>
            Niezapisane zmiany
          </DialogPrimitive.Title>
          <DialogPrimitive.Description
            id={descriptionId}
            className={styles.unsavedDescription}
          >
            {keepsEntry ? (
              <>
                {contextLabel ?? "Wpis czeka na wysłanie"}. Zostaje na tym
                urządzeniu, więc możesz wyjść bez wysyłania i wrócić do niej
                później albo zostać tutaj.
              </>
            ) : (
              <>
                {removesEntry &&
                  "Po wylogowaniu niewysłany wpis zostanie usunięty z tego urządzenia. "}
                Masz niezapisane zmiany{contextLabel ? ` w: ${contextLabel}` : ""}.
                {" "}
                {onSaveAndLeave
                  ? "Możesz zostać, odrzucić zmiany albo zapisać je przed wyjściem."
                  : "Możesz zostać albo odrzucić zmiany i wyjść."}
              </>
            )}
          </DialogPrimitive.Description>
          {error && (
            <p role="alert" className={styles.unsavedError}>
              {error}
            </p>
          )}
          <div ref={actions} className={styles.unsavedActions}>
            <Button
              variant="secondary"
              disabled={Boolean(pending)}
              onClick={onStay}
            >
              Zostań
            </Button>
            <Button
              variant={keepsEntry ? "secondary" : "destructive"}
              disabled={Boolean(pending)}
              loading={pending === "discard"}
              loadingLabel={keepsEntry ? "Wychodzenie" : "Odrzucanie zmian"}
              onClick={() => void run("discard")}
            >
              {keepsEntry ? "Wyjdź bez wysyłania" : "Odrzuć zmiany"}
            </Button>
            {onSaveAndLeave && (
              <Button
                disabled={Boolean(pending)}
                loading={pending === "save"}
                loadingLabel="Zapisywanie zmian"
                onClick={() => void run("save")}
              >
                Zapisz i wyjdź
              </Button>
            )}
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
