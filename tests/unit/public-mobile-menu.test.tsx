// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { PublicPage } from "../../src/components/public/public-chrome";

// DS-NAV-004 / OVR-01: the phone menu of a company page.
const location = vi.hoisted(() => ({ pathname: "/pojazdy/" }));
vi.mock("next/navigation", () => ({ usePathname: () => location.pathname }));

const contact = [{ kind: "PHONE", value: "+48 600 100 200", href: "tel:+48600100200" }, { kind: "EMAIL", value: "kontakt@alfa.example", href: "mailto:kontakt@alfa.example" }];
const page = (channels = contact) => (
  <PublicPage brand={{ name: "Alfa Campers", logo: null }} contact={channels} range={{ from: "2026-10-20", to: "2026-10-22" }}><h1>Treść</h1></PublicPage>
);
let onWide: () => void = () => undefined;
let wide = false;

beforeEach(() => {
  location.pathname = "/pojazdy/";
  wide = false;
  window.matchMedia = vi.fn(() => ({ get matches() { return wide; }, addEventListener: (_: string, listener: () => void) => { onWide = listener; }, removeEventListener: vi.fn() })) as unknown as typeof window.matchMedia;
  HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute("open", ""); });
  HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) { if (!this.open) return; this.removeAttribute("open"); this.dispatchEvent(new Event("close")); });
});
afterEach(cleanup);

async function openMenu() {
  const user = userEvent.setup();
  const trigger = screen.getByRole("button", { name: "Menu" });
  await user.click(trigger);
  return { user, trigger, menu: screen.getByRole("dialog", { name: "Menu główne" }) };
}

test("the menu opens on „Zamknij” with today's links, the kept term, the current page and the configured channels", async () => {
  render(page());
  const { trigger, menu } = await openMenu();
  expect(HTMLDialogElement.prototype.showModal).toHaveBeenCalledTimes(1);
  expect(document.activeElement).toBe(within(menu).getByRole("button", { name: "Zamknij" }));
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(document.documentElement.style.overflow).toBe("hidden");
  const links = within(within(menu).getByRole("navigation", { name: "Menu" })).getAllByRole("link");
  expect(links.map((link) => [link.textContent, link.getAttribute("href"), link.getAttribute("aria-current")])).toEqual([
    ["Strona główna", "/", null], ["Pojazdy", "/pojazdy/?from=2026-10-20&to=2026-10-22", "page"],
    ["Kontakt", "/kontakt/?from=2026-10-20&to=2026-10-22", null], ["Polityka prywatności", "/polityka-prywatnosci/", null]]);
  const quick = within(within(menu).getByRole("region", { name: "Szybki kontakt" })).getAllByRole("link");
  expect(quick.map((link) => [link.textContent, link.getAttribute("href")])).toEqual([
    ["Zadzwoń: +48 600 100 200", "tel:+48600100200"], ["kontakt@alfa.example", "mailto:kontakt@alfa.example"]]);
  expect(within(menu).getByRole("link", { name: "Skontaktuj się" }).getAttribute("href")).toBe("/kontakt/?from=2026-10-20&to=2026-10-22");
});

test("closing returns focus to „Menu” and unlocks the page; a wider window closes the menu too", async () => {
  render(page());
  const { user, trigger, menu } = await openMenu();
  await user.click(within(menu).getByRole("button", { name: "Zamknij" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(trigger);
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(document.documentElement.style.overflow).toBe("");
  await user.click(trigger);
  wide = true;
  onWide();
  expect(screen.queryByRole("dialog")).toBeNull();
});

test("a vehicle page has no current menu item, and a company without channels no contact shortcuts", async () => {
  location.pathname = "/pojazdy/kamper/";
  render(page([]));
  const { menu } = await openMenu();
  expect(menu.querySelector("[aria-current]")).toBeNull();
  expect(within(menu).queryByText("Szybki kontakt")).toBeNull();
  expect(within(menu).getByRole("link", { name: "Skontaktuj się" })).toBeTruthy();
});

test("without script the page keeps a plain disclosure with the same links", () => {
  const html = new DOMParser().parseFromString(renderToStaticMarkup(page()), "text/html");
  expect(html.querySelector("dialog")).toBeNull();
  const links = [...html.querySelectorAll("header details nav a")];
  expect(links.map((link) => link.textContent)).toEqual(["Strona główna", "Pojazdy", "Kontakt", "Polityka prywatności"]);
  expect(links[1].getAttribute("href")).toBe("/pojazdy/?from=2026-10-20&to=2026-10-22");
});
