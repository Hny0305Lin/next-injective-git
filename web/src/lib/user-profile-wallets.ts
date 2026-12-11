export const USER_PROFILE_CHANGED_EVENT = "igit-user-profile-changed";
export const USER_PROFILE_COOKIE = "igit-user-profile";
export const ACTIVE_WALLET_COOKIE = "igit-active-wallet";
export const WALLET_RECORD_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const WALLET_RECORD_AUTH_WINDOW_MS = WALLET_RECORD_MAX_AGE_MS;
export const USER_PROFILE_COOKIE_LIMIT = 3800;

export interface WalletRecord {
  id: string;
  sourceId: string;
  sourceLabel: string;
  addressPrefix: string;
  addressSuffix: string;
  authorizationTimes: number[];
  lastAuthorizedAt: number;
  walletConnectPrefixes: string[];
  favorite: boolean;
  favoriteOptOutAt?: number;
}

export interface UserProfile {
  allowMultipleWallets: boolean;
  wallets: WalletRecord[];
}

export interface WalletAuthorizationRecordInput {
  sourceId: string;
  sourceLabel: string;
  injectiveAddress: string;
  walletConnectPrefix?: string;
}

export interface WalletAuthorizationRecordResult {
  profile: UserProfile;
  recordId: string;
  ambiguousMatch: boolean;
}

export interface UserProfileUpdate<T> {
  profile: UserProfile;
  value: T;
}

export class UserProfileCookieCapacityError extends Error {
  constructor() {
    super("The browser cookie is full. This authorization could not be saved to the wallet manager, and existing wallet records were preserved.");
    this.name = "UserProfileCookieCapacityError";
  }
}

const ID_PATTERN = /^[a-zA-Z0-9_-]{1,80}$/;
const EMPTY_PROFILE: UserProfile = { allowMultipleWallets: false, wallets: [] };
let publisher: BroadcastChannel | null = null;

function randomId(): string {
  return crypto.randomUUID();
}

function cookieValue(name: string): string | undefined {
  if (typeof document === "undefined") return undefined;
  const prefix = `${name}=`;
  return document.cookie.split(";").map((part) => part.trim())
    .find((part) => part.startsWith(prefix))?.slice(prefix.length);
}

function cookieOptions(maxAge: number): string {
  const secure = typeof window !== "undefined" && window.location.protocol === "https:" ? "; Secure" : "";
  return `Path=/; Max-Age=${maxAge}; SameSite=Lax${secure}`;
}

function publishChange(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(USER_PROFILE_CHANGED_EVENT));
  if (typeof BroadcastChannel === "undefined") return;
  try {
    publisher ??= new BroadcastChannel("igit-user-profile-v1");
    publisher.postMessage({ type: "changed" });
  } catch {
    // The cookie poll in subscribers remains the cross-window fallback.
  }
}

export function notifyUserProfileChanged(): void {
  publishChange();
}

function validRecord(value: unknown): value is WalletRecord {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<WalletRecord>;
  return typeof record.id === "string" && ID_PATTERN.test(record.id)
    && typeof record.sourceId === "string" && record.sourceId.length > 0 && record.sourceId.length <= 80
    && typeof record.sourceLabel === "string" && record.sourceLabel.length > 0 && record.sourceLabel.length <= 80
    && typeof record.addressPrefix === "string" && record.addressPrefix.length > 0 && record.addressPrefix.length <= 16
    && typeof record.addressSuffix === "string" && record.addressSuffix.length > 0 && record.addressSuffix.length <= 8
    && Array.isArray(record.authorizationTimes) && record.authorizationTimes.every(Number.isSafeInteger)
    && Number.isSafeInteger(record.lastAuthorizedAt)
    && Array.isArray(record.walletConnectPrefixes) && record.walletConnectPrefixes.every((prefix) => typeof prefix === "string" && ID_PATTERN.test(prefix))
    && typeof record.favorite === "boolean"
    && (record.favoriteOptOutAt === undefined || Number.isSafeInteger(record.favoriteOptOutAt));
}

function normalizeProfile(value: unknown): UserProfile {
  if (!value || typeof value !== "object") return { ...EMPTY_PROFILE, wallets: [] };
  const profile = value as Partial<UserProfile>;
  const wallets = Array.isArray(profile.wallets) ? profile.wallets.filter(validRecord) : [];
  const seen = new Set<string>();
  const unique = wallets.filter((record) => {
    if (seen.has(record.id)) return false;
    seen.add(record.id);
    return true;
  });
  let favoriteSeen = false;
  const normalized = unique.map((record) => {
    const favorite = record.favorite && !favoriteSeen;
    if (favorite) favoriteSeen = true;
    return {
      id: record.id,
      sourceId: record.sourceId,
      sourceLabel: record.sourceLabel,
      addressPrefix: record.addressPrefix,
      addressSuffix: record.addressSuffix,
      authorizationTimes: [...record.authorizationTimes].sort((a, b) => a - b),
      lastAuthorizedAt: record.lastAuthorizedAt,
      walletConnectPrefixes: [...new Set(record.walletConnectPrefixes)],
      favorite,
      ...(record.favoriteOptOutAt === undefined ? {} : { favoriteOptOutAt: record.favoriteOptOutAt }),
    };
  });
  return { allowMultipleWallets: profile.allowMultipleWallets === true, wallets: normalized };
}

export function defaultUserProfile(): UserProfile {
  return { allowMultipleWallets: false, wallets: [] };
}

export function loadUserProfile(): UserProfile {
  const raw = cookieValue(USER_PROFILE_COOKIE);
  if (raw === undefined) return defaultUserProfile();
  try {
    return normalizeProfile(JSON.parse(decodeURIComponent(raw)));
  } catch {
    return defaultUserProfile();
  }
}

export function saveUserProfile(profile: UserProfile, options: { notify?: boolean } = {}): UserProfile {
  const normalized = normalizeProfile(profile);
  const value = encodeURIComponent(JSON.stringify(normalized));
  const cookie = `${USER_PROFILE_COOKIE}=${value}`;
  if (cookie.length > USER_PROFILE_COOKIE_LIMIT) throw new UserProfileCookieCapacityError();
  document.cookie = `${cookie}; ${cookieOptions(31536000)}`;
  if (cookieValue(USER_PROFILE_COOKIE) !== value) {
    throw new Error("The browser could not save wallet settings. Check that first-party cookies are enabled.");
  }
  if (options.notify !== false) publishChange();
  return normalized;
}

export async function updateUserProfile<T>(
  update: (current: UserProfile) => UserProfileUpdate<T>,
  options: { notify?: boolean } = {},
): Promise<UserProfileUpdate<T>> {
  const apply = (): UserProfileUpdate<T> => {
    const current = loadUserProfile();
    const proposed = update(current);
    const normalized = normalizeProfile(proposed.profile);
    if (JSON.stringify(normalized) === JSON.stringify(current)) return { profile: current, value: proposed.value };
    const saved = saveUserProfile(normalized, { notify: false });
    if (options.notify !== false) publishChange();
    return { profile: saved, value: proposed.value };
  };
  const lockManager = (globalThis.navigator as Navigator & { locks?: LockManager } | undefined)?.locks;
  if (lockManager) {
    return lockManager.request("igit-user-profile-write-v1", { mode: "exclusive" }, apply);
  }
  if (typeof window !== "undefined") {
    throw new Error("This browser cannot safely synchronize wallet records across tabs. Update the browser before changing wallet settings.");
  }
  return apply();
}

export function loadSharedActiveWalletId(): string | null {
  const raw = cookieValue(ACTIVE_WALLET_COOKIE);
  if (!raw) return null;
  try {
    const value = decodeURIComponent(raw);
    return ID_PATTERN.test(value) ? value : null;
  } catch {
    return null;
  }
}

export function saveSharedActiveWalletId(id: string | null, options: { notify?: boolean } = {}): void {
  if (id !== null && !ID_PATTERN.test(id)) throw new Error("Invalid active wallet identifier.");
  const secure = typeof window !== "undefined" && window.location.protocol === "https:" ? "; Secure" : "";
  if (id === null) {
    document.cookie = `${ACTIVE_WALLET_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax${secure}`;
    if (cookieValue(ACTIVE_WALLET_COOKIE) !== undefined) {
      throw new Error("The browser could not clear the shared active wallet state.");
    }
  } else {
    const value = encodeURIComponent(id);
    document.cookie = `${ACTIVE_WALLET_COOKIE}=${value}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`;
    if (cookieValue(ACTIVE_WALLET_COOKIE) !== value) {
      throw new Error("The browser could not save the shared active wallet state.");
    }
  }
  if (options.notify !== false) publishChange();
}

export function maskWalletAddress(address: string): { addressPrefix: string; addressSuffix: string } {
  const normalized = address.trim();
  return { addressPrefix: normalized.slice(0, 7), addressSuffix: normalized.slice(-4) };
}

export function displayMaskedAddress(record: Pick<WalletRecord, "addressPrefix" | "addressSuffix">): string {
  return `${record.addressPrefix}…${record.addressSuffix}`;
}

export function walletAvatarSeed(record: Pick<WalletRecord, "addressPrefix" | "addressSuffix">): number {
  const value = `${record.addressPrefix}:${record.addressSuffix}`;
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export function recentAuthorizationCount(record: WalletRecord, now = Date.now()): number {
  const start = now - WALLET_RECORD_AUTH_WINDOW_MS;
  return record.authorizationTimes.filter((time) => time >= start && time <= now).length;
}

function sameRedactedIdentity(record: WalletRecord, input: WalletAuthorizationRecordInput): boolean {
  const masked = maskWalletAddress(input.injectiveAddress);
  return record.sourceId === input.sourceId
    && record.addressPrefix === masked.addressPrefix
    && record.addressSuffix === masked.addressSuffix;
}

export function addWalletAuthorization(
  profile: UserProfile,
  input: WalletAuthorizationRecordInput,
  now = Date.now(),
  selectedRecordId?: string,
  createId: () => string = randomId,
): WalletAuthorizationRecordResult {
  const normalized = normalizeProfile(profile);
  const matches = normalized.wallets.filter((record) => sameRedactedIdentity(record, input));
  const selected = selectedRecordId
    ? matches.find((record) => record.id === selectedRecordId)
    : matches.length === 1 ? matches[0] : undefined;
  const ambiguousMatch = matches.length > 1 && !selected;
  const masked = maskWalletAddress(input.injectiveAddress);
  const existing = selected;
  const record: WalletRecord = existing ? {
    ...existing,
    sourceLabel: input.sourceLabel,
    authorizationTimes: [...existing.authorizationTimes.filter((time) => time >= now - WALLET_RECORD_AUTH_WINDOW_MS), now],
    lastAuthorizedAt: now,
    walletConnectPrefixes: input.walletConnectPrefix
      ? [...new Set([...existing.walletConnectPrefixes, input.walletConnectPrefix])]
      : existing.walletConnectPrefixes,
  } : {
    id: createId(),
    sourceId: input.sourceId,
    sourceLabel: input.sourceLabel,
    ...masked,
    authorizationTimes: [now],
    lastAuthorizedAt: now,
    walletConnectPrefixes: input.walletConnectPrefix ? [input.walletConnectPrefix] : [],
    favorite: false,
  };
  const wallets = existing
    ? normalized.wallets.map((candidate) => candidate.id === existing.id ? record : candidate)
    : [...normalized.wallets, record];
  return {
    profile: { ...normalized, wallets },
    recordId: record.id,
    ambiguousMatch,
  };
}

export function cleanupExpiredWalletRecords(profile: UserProfile, now = Date.now()): {
  profile: UserProfile;
  expired: WalletRecord[];
} {
  const normalized = normalizeProfile(profile);
  const expired = normalized.wallets.filter((record) => !record.favorite
    && record.lastAuthorizedAt > 0 && now - record.lastAuthorizedAt >= WALLET_RECORD_MAX_AGE_MS);
  const expiredIds = new Set(expired.map((record) => record.id));
  return { profile: { ...normalized, wallets: normalized.wallets.filter((record) => !expiredIds.has(record.id)) }, expired };
}

export function cancelWalletFavorite(profile: UserProfile, recordId: string, now = Date.now()): {
  profile: UserProfile;
  expired: WalletRecord[];
} {
  const normalized = normalizeProfile(profile);
  const wallets = normalized.wallets.map((record) => record.id === recordId
    ? { ...record, favorite: false, favoriteOptOutAt: now }
    : record);
  return cleanupExpiredWalletRecords({ ...normalized, wallets }, now);
}

export function updateWalletFavoriteStatus(
  profile: UserProfile,
  eligibility: ReadonlyMap<string, boolean>,
  now = Date.now(),
): UserProfile {
  const normalized = normalizeProfile(profile);
  const qualified = (record: WalletRecord) => recentAuthorizationCount(record, now) >= 10
    && (record.favoriteOptOutAt === undefined || record.lastAuthorizedAt > record.favoriteOptOutAt)
    && eligibility.get(record.id) === true;
  const current = normalized.wallets.find((record) => record.favorite);
  if (current && recentAuthorizationCount(current, now) >= 10 && eligibility.get(current.id) === undefined) {
    return normalized;
  }
  if (current && qualified(current)) return normalized;
  const next = normalized.wallets.filter(qualified)
    .sort((left, right) => right.lastAuthorizedAt - left.lastAuthorizedAt || left.id.localeCompare(right.id))[0];
  return {
    ...normalized,
    wallets: normalized.wallets.map((record) => ({ ...record, favorite: record.id === next?.id })),
  };
}

export function subscribeUserProfile(listener: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  const handleChange = () => listener();
  window.addEventListener(USER_PROFILE_CHANGED_EVENT, handleChange);
  window.addEventListener("focus", handleChange);
  let channel: BroadcastChannel | null = null;
  if (typeof BroadcastChannel !== "undefined") {
    try { channel = new BroadcastChannel("igit-user-profile-v1"); } catch { /* Cookie polling remains available. */ }
  }
  if (channel) channel.onmessage = handleChange;
  const poll = window.setInterval(handleChange, 1000);
  return () => {
    window.removeEventListener(USER_PROFILE_CHANGED_EVENT, handleChange);
    window.removeEventListener("focus", handleChange);
    channel?.close();
    window.clearInterval(poll);
  };
}
