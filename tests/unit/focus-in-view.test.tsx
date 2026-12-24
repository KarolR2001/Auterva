// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";

import { useFocusAfterRender, watchFocus } from "../../src/components/ui/focus-in-view";

/** An operation with its button in a form, a link next to it and an answer given by the test. */
let answer: () => void;
function Operation() {
  const [state, setState] = useState<"idle" | "busy" | "done">("idle");
  const focus = useFocusAfterRender();
  const start = () => {
    const stayed = watchFocus();
    setState("busy");
    answer = () => { setState("done"); focus(() => document.getElementById("result"), stayed); };
  };
  return (
    <main tabIndex={-1}>
      <p>Puste miejsce</p>
      <form onSubmit={(event) => { event.preventDefault(); start(); }}>
        <input aria-label="Pole" />
        <input aria-label="Drugie pole" />
        <button type="submit" disabled={state === "busy"}>Zapisz</button>
      </form>
      <a href="#inne">Inny link</a>
      {state !== "done" && <a href="#znika">Znikający link</a>}
      {state === "done" && <div id="result" tabIndex={-1} role="status">Wynik</div>}
    </main>
  );
}

afterEach(cleanup);

describe("fokus po odpowiedzi serwera (#533)", () => {
  const save = () => screen.getByRole("button", { name: "Zapisz" });
  const field = (name: string) => screen.getByRole("textbox", { name });
  const link = (name: string) => screen.getByRole("link", { name });
  type User = ReturnType<typeof userEvent.setup>;

  it.each<[string, (user: User) => Promise<void>]>([
    ["czeka na przycisku", async (user) => user.click(save())],
    ["czeka w polu, z którego zapisał Enterem", async (user) => user.type(field("Pole"), "a{Enter}")],
    ["przeszedł do innego pola tego formularza", async (user) => { await user.type(field("Pole"), "a{Enter}"); await user.tab(); expect(field("Drugie pole")).toHaveFocus(); }],
    ["nacisnął puste miejsce strony", async (user) => { await user.click(save()); await user.click(screen.getByText("Puste miejsce")); }],
    ["był na linku, który zniknął z odpowiedzią", async (user) => { await user.click(save()); await user.click(link("Znikający link")); }],
    // As a window that closes and gives the focus back to its opener.
    ["nie ruszył się, a fokus przeniósł skrypt", async (user) => { await user.click(save()); link("Inny link").focus(); }],
  ])("wynik dostaje fokus, gdy użytkownik %s", async (_name, steps) => {
    render(<Operation />);
    await steps(userEvent.setup());
    act(() => answer());
    expect(screen.getByRole("status")).toHaveFocus();
  });

  it.each<[string, (user: User) => Promise<void>]>([
    ["klawiaturą", async (user) => { await user.tab(); await user.tab(); }],
    ["myszą", async (user) => user.click(link("Inny link"))],
  ])("użytkownik, który przeszedł %s do innego linku, zachowuje fokus", async (_name, leave) => {
    const user = userEvent.setup();
    render(<Operation />);
    await user.type(field("Pole"), "a{Enter}");
    await leave(user);
    expect(link("Inny link")).toHaveFocus();
    act(() => answer());
    expect(screen.getByRole("status")).toBeInTheDocument();
    expect(link("Inny link")).toHaveFocus();
  });
});
