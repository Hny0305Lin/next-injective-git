export type NetworkProfileId = "injective-testnet";

interface OfficialSuite {
  name: string;
  address: string;
}

export interface NetworkProfile {
  id: NetworkProfileId;
  label: string;
  evmChainId: number;
  evmRpc: string;
  suiteDirectories: readonly OfficialSuite[];
  /** Deployed directories displayed in Settings before Web repository support. */
  previewSuiteDirectories?: readonly OfficialSuite[];
  ipfsGateway: string;
  evmExplorer: string;
}

export interface AppConfig {
  profile: NetworkProfileId;
  evmChainId: number;
  evmRpc: string;
  suiteDirectory: string;
  /** Other enabled directories included in discovery and browsing. */
  additionalSuiteDirectories?: readonly string[];
  ipfsGateway: string;
  /** Verified suite protocol version (3n IPFS, 4n BYOS). Set after verifySuite. */
  evmSuiteVersion?: bigint;
}

// Release evidence gates additions. The first directory is the default for
// new repositories. An empty list leaves the profile unconfigured.
export const NETWORK_PROFILES: Record<NetworkProfileId, NetworkProfile> = {
  "injective-testnet": {
    id: "injective-testnet",
    label: "Injective Testnet",
    evmChainId: 1439,
    evmRpc: "https://k8s.testnet.json-rpc.injective.network/",
    suiteDirectories: [
      { name: "Suite v4 · BYOS", address: "0xf987396475d0a4c96b722e993a95d8720a6292ad" },
      { name: "Suite v3 · IPFS", address: "0xf8844F90887731FFd607E1f59e39a3918F6eAb35" },
    ],
    previewSuiteDirectories: [
      { name: "Suite v5 · CypherOS", address: "0x227B8A511660244a63a896026644397C081eD26f" },
    ],
    ipfsGateway: "https://igit-hk.haohanyh.ovh",
    evmExplorer: "https://testnet.blockscout.injective.network",
  },
};

export const DEFAULT_PROFILE: NetworkProfileId = "injective-testnet";
export const CONFIG_CHANGED_EVENT = "igit-config-changed";

export function isSuiteDirectoryConfigured(value: string): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(value) && !/^0x0{40}$/.test(value);
}

export function configuredSuiteDirectories(cfg: AppConfig): readonly string[] {
  if (!isSuiteDirectoryConfigured(cfg.suiteDirectory)) return [];
  return [cfg.suiteDirectory, ...(cfg.additionalSuiteDirectories ?? [])];
}

export function configForSuite(cfg: AppConfig, suiteDirectory: string): AppConfig {
  return { ...cfg, suiteDirectory, additionalSuiteDirectories: undefined, evmSuiteVersion: undefined };
}

export function canCustomizeSuites(
  hostname = typeof window === "undefined" ? "" : window.location.hostname,
): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.+$/, "");
  return host !== "" && host !== "igit.xyz" && !host.endsWith(".igit.xyz");
}

export function configForProfile(profile: NetworkProfileId = DEFAULT_PROFILE): AppConfig {
  const selected = NETWORK_PROFILES[profile] ?? NETWORK_PROFILES[DEFAULT_PROFILE];
  const [primary, ...additional] = selected.suiteDirectories;
  return {
    profile: selected.id,
    evmChainId: selected.evmChainId,
    evmRpc: selected.evmRpc,
    suiteDirectory: primary?.address ?? "",
    additionalSuiteDirectories: additional.map(({ address }) => address),
    ipfsGateway: selected.ipfsGateway,
  };
}

export interface CustomSuite {
  id: number;
  name: string;
  address: string;
  enabled: boolean;
}

export interface SuitePreferences {
  disabledOfficialSuites: string[];
  customSuites: CustomSuite[];
}

const LEGACY_KEY = "igit-web-config";
export const MAX_SUITE_NAME_LENGTH = 16;
const suiteNameSegmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : undefined;

export function limitSuiteName(value: string): string {
  if (!suiteNameSegmenter) return [...value].slice(0, MAX_SUITE_NAME_LENGTH).join("");
  let count = 0;
  for (const { index } of suiteNameSegmenter.segment(value)) {
    if (count === MAX_SUITE_NAME_LENGTH) return value.slice(0, index);
    count += 1;
  }
  return value;
}

export function customSuiteDisplayName(id: number, name: string): string {
  return limitSuiteName(name.trim()).trimEnd() || `User ${id}`;
}

export function defaultSuitePreferences(): SuitePreferences {
  return { disabledOfficialSuites: [], customSuites: [] };
}

export function normalizeSuitePreferences(profile: NetworkProfileId, preferences: SuitePreferences): SuitePreferences {
  const official = NETWORK_PROFILES[profile].suiteDirectories;
  const addresses = new Set(official.map(({ address }) => address.toLowerCase()));
  const ids = new Set<number>();
  const disabled = new Set(preferences.disabledOfficialSuites.map((address) => address.toLowerCase()));
  const disabledOfficialSuites = official.filter(({ address }) => disabled.has(address.toLowerCase())).map(({ address }) => address);
  const customSuites = preferences.customSuites.map(({ id, name, address, enabled }) => {
    if (!Number.isSafeInteger(id) || id < 1 || ids.has(id) || typeof enabled !== "boolean") throw new Error("Invalid custom Suite entry.");
    ids.add(id);
    const label = customSuiteDisplayName(id, name);
    const normalized = address.trim().toLowerCase();
    if (!isSuiteDirectoryConfigured(normalized)) throw new Error(`${label}: enter one nonzero 0x-prefixed EVM address.`);
    if (addresses.has(normalized)) throw new Error(`${label}: this SuiteDirectory address is already listed.`);
    addresses.add(normalized);
    return { id, name: label, address: normalized, enabled };
  });
  return { disabledOfficialSuites, customSuites };
}

function preferenceCookie(profile: NetworkProfileId): string {
  return `igit-suite-${profile}`;
}

function readSuiteCookie(profile: NetworkProfileId): string | undefined {
  const prefix = `${preferenceCookie(profile)}=`;
  return document.cookie.split(";").map((part) => part.trim()).find((part) => part.startsWith(prefix))?.slice(prefix.length);
}

function legacySuitePreferences(profile: NetworkProfileId): SuitePreferences {
  const defaults = defaultSuitePreferences();
  const saved = JSON.parse(localStorage.getItem(LEGACY_KEY) ?? "null");
  if (saved?.profile !== profile || typeof saved.suiteDirectory !== "string") return defaults;
  const addresses = [...new Set<string>(saved.suiteDirectory.split(",").map((part: string) => part.trim().toLowerCase()).filter(Boolean))];
  if (!addresses.every(isSuiteDirectoryConfigured)) return defaults;
  const official = NETWORK_PROFILES[profile].suiteDirectories;
  const customSuites = addresses.filter((address) => !official.some((suite) => suite.address.toLowerCase() === address))
    .map((address, index) => ({ id: index + 1, name: `User ${index + 1}`, address, enabled: true }));
  if (!customSuites.length) return defaults;
  const disabledOfficialSuites = official.filter(({ address }) => !addresses.includes(address.toLowerCase())).map(({ address }) => address);
  return { disabledOfficialSuites, customSuites };
}

export function loadSuitePreferences(profile: NetworkProfileId): SuitePreferences {
  if (!canCustomizeSuites()) return defaultSuitePreferences();
  try {
    const cookie = readSuiteCookie(profile);
    if (cookie === undefined) return legacySuitePreferences(profile);
    const saved = JSON.parse(decodeURIComponent(cookie));
    if (Array.isArray(saved?.customSuites)) {
      if (Array.isArray(saved.disabledOfficialSuites)) return normalizeSuitePreferences(profile, saved);
      if (typeof saved.enabled === "boolean" && typeof saved.selection === "string") {
        const { enabled, selection } = saved;
        return normalizeSuitePreferences(profile, {
          disabledOfficialSuites: enabled
            ? NETWORK_PROFILES[profile].suiteDirectories.filter(({ address }) => address.toLowerCase() !== selection.toLowerCase()).map(({ address }) => address)
            : [],
          customSuites: (saved.customSuites as Omit<CustomSuite, "enabled">[]).map((suite) => ({
            ...suite, enabled: enabled && String(suite.id) === selection,
          })),
        });
      }
    }
  } catch {
    // Unavailable storage or invalid settings leave the official profile active.
  }
  return defaultSuitePreferences();
}

export function loadConfig(): AppConfig {
  const cfg = configForProfile();
  const preferences = loadSuitePreferences(cfg.profile);
  const [primary, ...additional] = [
    ...configuredSuiteDirectories(cfg).filter((address) => !preferences.disabledOfficialSuites.includes(address)),
    ...preferences.customSuites.filter(({ enabled }) => enabled).map(({ address }) => address),
  ];
  return { ...cfg, suiteDirectory: primary ?? "", additionalSuiteDirectories: additional };
}

export function saveSuitePreferences(profile: NetworkProfileId, preferences: SuitePreferences): void {
  if (!canCustomizeSuites()) throw new Error("Suite settings are locked on this deployment.");
  const normalized = normalizeSuitePreferences(profile, preferences);
  const value = encodeURIComponent(JSON.stringify(normalized));
  const cookie = `${preferenceCookie(profile)}=${value}`;
  if (cookie.length > 3800) throw new Error("Suite settings exceed the browser cookie limit. Shorten names or remove entries.");
  const secure = window.location.protocol === "https:" ? "; Secure" : "";
  document.cookie = `${cookie}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`;
  if (readSuiteCookie(profile) !== value) throw new Error("The browser could not save the Suite settings cookie.");
  window.dispatchEvent(new Event(CONFIG_CHANGED_EVENT));
}

export function networkProfile(cfg: AppConfig): NetworkProfile {
  return NETWORK_PROFILES[cfg.profile] ?? NETWORK_PROFILES[DEFAULT_PROFILE];
}
