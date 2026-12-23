// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { addDays, Dashboard, warsawToday } from "../../src/components/admin/dashboard";
import type { FleetItem } from "../../src/components/admin/fleet-api";
import { VehicleList } from "../../src/components/admin/vehicle-list";

const json = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } }));
const item = (id: string, status: FleetItem["status"], availableToday: boolean): FleetItem => ({ id, name: id, slug: id, status, category: null,
  sortOrder: 0, version: 1, updatedAt: "2026-11-09T10:00:00Z", price: null, cover: null, activeToday: true, availableToday });

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("odznaki statusu na pulpicie i liście pojazdów", () => {
  it("pulpit: „Niedostępny dziś” tylko przy trwającej blokadzie, przyszła ma „Niedostępny”", async () => {
    const today = warsawToday();
    const block = (id: string, from: string, to: string) => ({ id, from, to, type: "MAINTENANCE", typeLabel: "Serwis", version: 1 });
    vi.stubGlobal("fetch", vi.fn((url: string) => url.includes("/availability/fleet/")
      ? json({ items: [
        { vehicleId: "a", name: "Auto trwa", status: "PUBLISHED", blocks: [block("1", addDays(today, -1), today)] },
        { vehicleId: "b", name: "Auto jutro", status: "PUBLISHED", blocks: [block("2", addDays(today, 1), addDays(today, 2))] }] })
      : url.includes("/service-period/") ? Promise.resolve(new Response("{}", { status: 500 }))
        : json({ total: 2, page: 1, pageSize: 20, items: [item("a", "PUBLISHED", false), item("b", "PUBLISHED", true)] })));
    render(<Dashboard title="Pulpit" />);
    const row = async (name: string) => within((await screen.findByRole("link", { name })).closest("li")!);
    expect((await row("Auto trwa")).getByText("Niedostępny dziś")).toBeInTheDocument();
    expect((await row("Auto jutro")).getByText("Niedostępny")).toBeInTheDocument();
    expect((await row("Auto jutro")).queryByText(/dziś/)).toBeNull();
  });

  it("lista: publikacja i dostępność dziś to tekst z ikoną, bez znaków w treści", async () => {
    vi.stubGlobal("fetch", vi.fn(() => json({ total: 4, page: 1, pageSize: 20,
      items: [item("wolny", "PUBLISHED", true), item("zajety", "PUBLISHED", false), item("szkic", "DRAFT", false), item("ukryty", "UNPUBLISHED", false)] })));
    render(<VehicleList title="Pojazdy" />);
    const badges = async (name: string) => [...(await screen.findByRole("heading", { level: 3, name })).closest("tr")!.querySelectorAll("td span")]
      .filter((node) => node.querySelector(":scope > svg"));
    expect((await badges("wolny")).map((node) => node.textContent)).toEqual(["Opublikowany", "Dostępny dziś"]);
    expect((await badges("zajety")).map((node) => node.textContent)).toEqual(["Opublikowany", "Niedostępny dziś"]);
    expect((await badges("szkic")).map((node) => node.textContent)).toEqual(["Szkic"]);
    expect((await badges("ukryty")).map((node) => node.textContent)).toEqual(["Ukryty"]);
  });
});
