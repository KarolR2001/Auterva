import { describe, expect, it } from "vitest";
import { providerHostname, readProviderHostConfig, validProviderHostConfig } from "../../src/modules/tenancy/provider-hostnames";

describe("adresy firm w domenach operatora", () => {
  const flat = { adminBaseDomain: "auterva.example", publicBaseDomain: "auterva.example",
    adminHostPrefix: "panel-", publicHostPrefix: "oferta-" };
  const nested = { adminBaseDomain: "sites.auterva.example", publicBaseDomain: "auterva.example" };

  it("schemat z dwiema bazami działa bez prefiksów, jak dotąd", () => {
    expect(validProviderHostConfig(nested)).toBe(true);
    expect(providerHostname("firma", nested.adminBaseDomain)).toBe("firma.sites.auterva.example");
    expect(providerHostname("firma", nested.publicBaseDomain, "")).toBe("firma.auterva.example");
    expect(readProviderHostConfig({ AUTERVA_ADMIN_BASE_DOMAIN: "sites.auterva.example", AUTERVA_PUBLIC_BASE_DOMAIN: "auterva.example" }))
      .toEqual({ ...nested, adminHostPrefix: "", publicHostPrefix: "" });
  });

  it("jedna strefa z prefiksami daje panel i ofertę na pierwszym poziomie", () => {
    expect(validProviderHostConfig(flat)).toBe(true);
    expect(providerHostname("firma", flat.adminBaseDomain, flat.adminHostPrefix)).toBe("panel-firma.auterva.example");
    expect(providerHostname("firma", flat.publicBaseDomain, flat.publicHostPrefix)).toBe("oferta-firma.auterva.example");
  });

  it("odmawia zakresów, które mogą się pokryć", () => {
    for (const change of [{ publicHostPrefix: "panel-" }, { publicHostPrefix: "panel-firma-" }, { publicHostPrefix: "" },
      { adminHostPrefix: "" }, { adminHostPrefix: "", publicHostPrefix: "" }]) {
      expect(validProviderHostConfig({ ...flat, ...change })).toBe(false);
    }
  });

  it("odmawia prefiksów i baz, z których nie powstanie poprawna nazwa DNS", () => {
    for (const adminHostPrefix of ["panel", "-", "1-", "Panel-", "pa.nel-", "xn--", "a--", " panel-", "*-"]) {
      expect(validProviderHostConfig({ ...flat, adminHostPrefix })).toBe(false);
      expect(providerHostname("firma", flat.adminBaseDomain, adminHostPrefix)).toBeNull();
    }
    for (const adminBaseDomain of ["", "localhost", "auterva..example", "https://auterva.example"]) {
      expect(validProviderHostConfig({ ...flat, adminBaseDomain })).toBe(false);
    }
    expect(providerHostname("firma.sub", flat.adminBaseDomain, flat.adminHostPrefix)).toBeNull();
    expect(providerHostname("", flat.adminBaseDomain, flat.adminHostPrefix)).toBeNull();
    expect(providerHostname("firma", null, flat.adminHostPrefix)).toBeNull();
  });

  it("najdłuższy slug mieści się w etykiecie 63 znaków z najdłuższym dozwolonym prefiksem", () => {
    const slug = "a".repeat(40);
    const longest = `${"p".repeat(22)}-`;
    expect(providerHostname(slug, flat.adminBaseDomain, longest)!.split(".")[0]).toHaveLength(63);
    expect(providerHostname(slug, flat.adminBaseDomain, `p${longest}`)).toBeNull();
    expect(validProviderHostConfig({ ...flat, adminHostPrefix: `p${longest}` })).toBe(false);
  });
});
