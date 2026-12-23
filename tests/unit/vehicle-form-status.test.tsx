// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { VehicleStatus } from "../../src/components/admin/fleet-api";
import { VehicleForm } from "../../src/components/admin/vehicle-form";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

const json = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } }));
const mount = async (status: VehicleStatus) => {
  vi.stubGlobal("fetch", vi.fn((url: string) => String(url).includes("categor") ? json({ items: [] }) : json({
    id: "v1", name: "Bus Alfa", slug: "bus-alfa", status, category: null, categoryId: null, sortOrder: 0, version: 1, updatedAt: "2026-11-09T10:00:00Z",
    price: null, priceUnit: null, cover: null, brand: null, model: null, variant: null, year: null, seats: null, doors: null, transmission: null, drive: null,
    fuel: null, color: null, luggage: null, shortDescription: null, description: null, featured: false, availableFrom: null, availableTo: null,
    features: [], images: [], activeToday: true, availableToday: true })));
  render(<VehicleForm title="Edytuj pojazd" vehicleId="v1" />);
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
});
