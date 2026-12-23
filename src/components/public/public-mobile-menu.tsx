"use client";

import { ChevronRight, Mail, MessageSquare, Phone, X } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from "react";

import { channelLabel } from "@/modules/public-offer/presentation";

import styles from "./public.module.css";

type Props = { brandName: string; catalogHref: string; contactHref: string; contact: { kind: string; value: string; href: string }[] };

const icons: Record<string, typeof Phone> = { PHONE: Phone, WHATSAPP: MessageSquare, EMAIL: Mail };
const path = (href: string) => `${href.split("?")[0].replace(/\/+$/, "")}/`;

function MenuLink({ href, pathname, className, onClick, children }: { href: string; pathname: string | null; className: string; onClick?: () => void; children: ReactNode }) {
  const shared = { className, onClick, "aria-current": pathname && path(pathname) === path(href) ? "page" as const : undefined };
  return href === "/" ? <Link href="/" prefetch={false} {...shared}>{children}</Link> : <a href={href} {...shared}>{children}</a>;
}

/**
 * DS-NAV-004 / OVR-01: the menu of a company page on a phone, light and full screen (D-67). A native modal dialog, as in the
 * contact sheet: showModal() traps focus and makes the page inert, Escape closes it. The dialog and its button exist only
 * after hydration; without script a plain `details` list keeps the navigation working. From 768 px the header has its
 * own links, so an open menu closes when the window grows.
 */
export function PublicMobileMenu({ brandName, catalogHref, contactHref, contact }: Props) {
  // false while rendering on the server and during hydration, true afterwards.
  const ready = useSyncExternalStore(() => () => undefined, () => true, () => false);
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const items = [{ href: "/", label: "Strona główna" }, { href: catalogHref, label: "Pojazdy" }, { href: contactHref, label: "Kontakt" },
    { href: "/polityka-prywatnosci/", label: "Polityka prywatności" }];
  const close = () => dialogRef.current?.close();

  useEffect(() => {
    if (!open) return;
    const root = document.documentElement;
    const overflow = root.style.overflow;
    root.style.overflow = "hidden";
    const wide = typeof window.matchMedia === "function" ? window.matchMedia("(min-width: 768px)") : null;
    const onWide = () => { if (wide?.matches) dialogRef.current?.close(); };
    wide?.addEventListener?.("change", onWide);
    return () => { root.style.overflow = overflow; wide?.removeEventListener?.("change", onWide); };
  }, [open]);

  if (!ready) {
    return (
      <details className={styles.menu}>
        <summary className={styles.menuButton}>Menu</summary>
        <nav aria-label="Menu" className={styles.menuPanel}>
          {items.map(({ href, label }) => <MenuLink key={label} href={href} pathname={pathname} className={styles.menuLink}>{label}</MenuLink>)}
        </nav>
      </details>
    );
  }
  return (
    <>
      <button ref={buttonRef} type="button" className={styles.menuButton} aria-haspopup="dialog" aria-expanded={open}
        onClick={() => { dialogRef.current?.showModal(); closeRef.current?.focus(); setOpen(true); }}>Menu</button>
      {/* Safari does not focus a clicked button, so focus is returned explicitly. */}
      <dialog ref={dialogRef} className={styles.drawer} aria-label="Menu główne" onClose={() => {
        setOpen(false);
        // From 768 px the button is hidden with the menu: the focus goes to the company name in the header instead.
        const button = buttonRef.current;
        button?.focus();
        if (button && document.activeElement !== button) button.closest("header")?.querySelector<HTMLElement>("a")?.focus();
      }}>
        <div className={styles.drawerInner}>
          <div className={styles.drawerHead}>
            <Link href="/" prefetch={false} className={styles.drawerBrand} aria-label={`${brandName} — strona główna`} onClick={close}>{brandName}</Link>
            <button ref={closeRef} type="button" className={styles.drawerClose} onClick={close}>Zamknij<X aria-hidden="true" size={20} /></button>
          </div>
          <nav aria-label="Menu" className={styles.drawerNav}>
            {items.map(({ href, label }) => <MenuLink key={label} href={href} pathname={pathname} className={styles.drawerLink} onClick={close}>{label}<ChevronRight aria-hidden="true" size={20} /></MenuLink>)}
          </nav>
          {contact.length > 0 ? (
            <section className={styles.drawerContact} aria-label="Szybki kontakt">
              <h2 className={styles.drawerTitle}>Szybki kontakt</h2>
              <ul className={styles.drawerChannels}>
                {contact.map((channel) => {
                  const Icon = icons[channel.kind] ?? Phone;
                  return <li key={channel.kind}><a href={channel.href} className={styles.drawerChannel}><Icon aria-hidden="true" size={20} />
                    <span>{channelLabel(channel.kind, channel.value)}</span></a></li>;
                })}
              </ul>
            </section>
          ) : null}
          <a href={contactHref} className={`${styles.linkButton} ${styles.linkButtonPrimary} ${styles.fill} ${styles.drawerCta}`} onClick={close}>Skontaktuj się</a>
        </div>
      </dialog>
    </>
  );
}
