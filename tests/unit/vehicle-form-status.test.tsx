// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { VehicleStatus } from "../../src/components/admin/fleet-api";
import { VehicleForm } from "../../src/components/admin/vehicle-form";
import { createGuardRegistry, UnsavedChangesGuardContext } from "../../src/components/panel/unsaved-changes-guard";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

const json = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } }));
const mount = async (status: VehicleStatus, registry = createGuardRegistry()) => {
  vi.stubGlobal("fetch", vi.fn((url: string) => String(url).includes("categor") ? json({ items: [] }) : json({
    id: "v1", name: "Bus Alfa", slug: "bus-alfa", status, category: null, categoryId: null, sortOrder: 0, version: 1, updatedAt: "2026-11-09T10:00:00Z",
    price: null, priceUnit: null, cover: null, brand: null, model: null, variant: null, year: null, seats: null, doors: null, transmission: null, drive: null,
    fuel: null, color: null, luggage: null, shortDescription: null, description: null, featured: false, availableFrom: null, availableTo: null,
    features: [], images: [], activeToday: true, availableToday: true })));
  render(<UnsavedChangesGuardContext.Provider value={registry}><VehicleForm title="Edytuj pojazd" vehicleId="v1" /></UnsavedChangesGuardContext.Provider>);
  return screen.findByRole("textbox", { name: /Nazwa pojazdu/ });
};

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("formularz pojazdu: status, podpowiedź adresu i stan zmian", () => {
  it.each<[VehicleStatus, string, string]>([
    ["DRAFT", "Szkic", "lucide-file-text"], ["PUBLISHED", "Opublikowany", "lucide-circle-check"], ["UNPUBLISHED", "Ukryty", "lucide-eye-off"],
  ])("status %s ma tę samą odznakę co lista i kalendarz", async (status, label, icon) => {
    await mount(status);
    expect(screen.getByText(label).querySelector(`svg.${icon}`)).toBeInTheDocument();
  });

  it("szkic nie zapowiada przekierowania, bo serwer go wtedy nie tworzy", async () => {
    await mount("DRAFT");
    expect(screen.queryByText("Zmiana utworzy przekierowanie ze starego adresu.")).toBeNull();
    cleanup();
    await mount("UNPUBLISHED");
    expect(screen.getByText("Zmiana utworzy przekierowanie ze starego adresu.")).toBeInTheDocument();
  });

  it("po zmianie pola pokazuje „Niezapisane zmiany” także na telefonie", async () => {
    const name = await mount("DRAFT");
    expect(screen.getByText("Zapisano")).not.toHaveAttribute("data-pending");
    await userEvent.setup().type(name, " 2");
    expect(screen.getByText("Niezapisane zmiany")).toHaveAttribute("data-pending", "true");
  });

  it("po zapisie cena ma zapis z oferty i formularz nie widzi zmian (#553)", async () => {
    await mount("DRAFT");
    const read = vi.mocked(fetch);
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => init?.method
      ? json({ id: "v1", status: "DRAFT", version: 2, slug: "bus-alfa", sortOrder: 0, price: "450.5", updatedAt: "2026-11-09T11:00:00Z" }) : read(url)));
    const user = userEvent.setup();
    await user.click(document.getElementById("section-price-toggle")!);
    const price = document.getElementById("vf-price")!;
    await user.type(price, "450,5");
    await user.click(screen.getAllByRole("button", { name: "Zapisz szkic" })[0]);
    expect(await screen.findByText("Zapisano zmiany.")).toBeInTheDocument();
    expect(price).toHaveValue("450,50");
    expect(screen.queryByText("Niezapisane zmiany")).toBeNull();
  });

  it("błąd roku podaje nazwę pola raz, a licznik błędów jest oddzielony od nazwy sekcji (#553)", async () => {
    await mount("DRAFT");
    const user = userEvent.setup();
    await user.type(screen.getByRole("textbox", { name: /^Rok/ }), "12");
    await user.click(screen.getAllByRole("button", { name: "Zapisz szkic" })[0]);
    expect((await screen.findByRole("button", { name: "Rok" })).parentElement).toHaveTextContent(/^Rok: Podaj liczbę całkowitą od 1886 do 2100\.$/);
    expect(document.getElementById("section-basic-toggle")).toHaveTextContent(/^Dane podstawowe · 1 do poprawy$/);
  });

  it("nieudane wczytanie formularza nie mówi o niezapisanej zmianie (#553)", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new TypeError("offline"))));
    render(<UnsavedChangesGuardContext.Provider value={createGuardRegistry()}><VehicleForm title="Edytuj pojazd" vehicleId="v1" /></UnsavedChangesGuardContext.Provider>);
    expect(await screen.findByText("Nie udało się wczytać formularza.")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Brak połączenia z serwerem. Sprawdź internet i spróbuj ponownie.");
    expect(screen.getByRole("alert")).not.toHaveTextContent("nie została zapisana");
  });

  it("szkic z utraconej odpowiedzi zmieniony przez kogoś innego nie jest nadpisywany, użytkownik dostaje link (#537)", async () => {
    await mount("DRAFT"); cleanup();
    const read = vi.mocked(fetch);
    const writes: string[] = [];
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (!init?.method) return read(url);
      writes.push(init.method);
      return Promise.resolve(new Response(JSON.stringify({ code: "FLEET_DRAFT_EXISTS", vehicleId: "v1" }), { status: 409 }));
    }));
    render(<UnsavedChangesGuardContext.Provider value={createGuardRegistry()}><VehicleForm title="Nowy pojazd" /></UnsavedChangesGuardContext.Provider>);
    await userEvent.type(await screen.findByRole("textbox", { name: /Marka/ }), "Moja marka");
    await userEvent.click(screen.getByRole("button", { name: "Zapisz szkic" }));
    expect(await screen.findByRole("link", { name: "Bus Alfa" })).toHaveAttribute("href", "/admin/pojazdy/v1/");
    // #544: the reason, not only the link.
    expect(screen.getByText("Ten szkic zmieniła inna osoba, dlatego Twoich wpisów nie zapisano; zostają w formularzu.")).toBeInTheDocument();
    expect(screen.queryByText("Znaleziono szkic, który mógł powstać przed chwilą.")).toBeNull();
    expect(screen.getByRole("textbox", { name: /Marka/ })).toHaveValue("Moja marka");
    expect(writes).toEqual(["POST"]);
  });

  it("po zgubionej odpowiedzi na własny zapis szkicu nowsza wersja nie jest nazywana cudzą zmianą (#544)", async () => {
    await mount("DRAFT"); cleanup();
    const read = vi.mocked(fetch);
    let version = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") return new Response(JSON.stringify({ code: "FLEET_DRAFT_EXISTS", vehicleId: "v1" }), { status: 409 });
      if (init?.method) { version = 1; throw new TypeError("lost"); }
      const response = await read(url);
      return String(url).includes("categor") ? response : new Response(JSON.stringify({ ...(await response.json()), version }), { status: 200 });
    }));
    render(<UnsavedChangesGuardContext.Provider value={createGuardRegistry()}><VehicleForm title="Nowy pojazd" /></UnsavedChangesGuardContext.Provider>);
    await userEvent.type(await screen.findByRole("textbox", { name: /Marka/ }), "Moja marka");
    await userEvent.click(screen.getByRole("button", { name: "Zapisz szkic" }));
    expect(await screen.findByText("Nie wiemy, czy zmiana została zapisana.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Zapisz szkic" }));
    expect(await screen.findByText("Znaleziono szkic, który mógł powstać przed chwilą.")).toBeInTheDocument();
    expect(screen.queryByText(/zmieniła inna osoba/)).toBeNull();
  });

  it("zapis w toku i potrzebne potwierdzenie adresu nie są dla powłoki udanym zapisem (#529)", async () => {
    const registry = createGuardRegistry();
    const user = userEvent.setup();
    await mount("PUBLISHED", registry);
    await user.type(screen.getByRole("textbox", { name: /Nazwa w adresie/ }), "-2");
    await act(() => expect(registry.save()).rejects.toThrow("VEHICLE_SAVE_FAILED"));
    await user.click(screen.getByRole("button", { name: "Anuluj" }));
    await user.clear(screen.getByRole("textbox", { name: /Nazwa w adresie/ }));
    await user.type(screen.getByRole("textbox", { name: /Nazwa w adresie/ }), "bus-alfa");
    await user.type(screen.getByRole("textbox", { name: /Nazwa pojazdu/ }), " 2");
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
    await act(async () => { void registry.save(); await expect(registry.save()).rejects.toThrow("VEHICLE_SAVE_FAILED"); });
    expect(fetch).toHaveBeenCalledOnce();
  });
});
