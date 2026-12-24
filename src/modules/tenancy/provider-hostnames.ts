import { normalizeHostname } from "./host-registry";

export type ProviderHostConfig = {
  adminBaseDomain: string;
  publicBaseDomain: string;
  adminHostPrefix?: string;
  publicHostPrefix?: string;
};

function providerBase(value: string) {
  const hostname = normalizeHostname(value);
  return hostname?.includes(".") ? hostname : null;
}

// At most 23 characters: with the longest company slug (40) the label is exactly the DNS limit of 63.
// No double hyphen: `xn--` would turn every company host into a punycode label.
const validPrefix = (value: string) => value === "" || (/^[a-z][a-z0-9-]{0,21}-$/.test(value) && !value.includes("--"));

export function readProviderHostConfig(env: Record<string, string | undefined> = process.env) {
  return {
    adminBaseDomain: env.AUTERVA_ADMIN_BASE_DOMAIN ?? "",
    publicBaseDomain: env.AUTERVA_PUBLIC_BASE_DOMAIN ?? "",
    adminHostPrefix: env.AUTERVA_ADMIN_HOST_PREFIX ?? "",
    publicHostPrefix: env.AUTERVA_PUBLIC_HOST_PREFIX ?? "",
  };
}

/** The one pattern of company addresses: form preview, HostMapping, invitation link and activation script. */
export function providerHostname(slug: string, domain: string | null, prefix = "") {
  const base = domain && providerBase(domain);
  if (!base || !slug || slug.includes(".") || !validPrefix(prefix)) return null;
  return normalizeHostname(`${prefix}${slug}.${base}`);
}

/** Panel and offer addresses may never overlap: two different bases, or one base with prefixes that exclude each other. */
export function validProviderHostConfig(config: ProviderHostConfig) {
  const adminBase = providerBase(config.adminBaseDomain);
  const publicBase = providerBase(config.publicBaseDomain);
  const { adminHostPrefix = "", publicHostPrefix = "" } = config;
  return Boolean(adminBase && publicBase && validPrefix(adminHostPrefix) && validPrefix(publicHostPrefix)
    && (adminBase !== publicBase
      || (!adminHostPrefix.startsWith(publicHostPrefix) && !publicHostPrefix.startsWith(adminHostPrefix))));
}
