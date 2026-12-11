import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  ACTIVE_WALLET_COOKIE,
  USER_PROFILE_COOKIE,
  UserProfileCookieCapacityError,
  addWalletAuthorization,
  cancelWalletFavorite,
  cleanupExpiredWalletRecords,
  defaultUserProfile,
  displayMaskedAddress,
  loadSharedActiveWalletId,
  loadUserProfile,
  recentAuthorizationCount,
  saveSharedActiveWalletId,
  saveUserProfile,
  updateWalletFavoriteStatus,
  walletAvatarSeed,
} from "../src/lib/user-profile-wallets.ts";
import {
  assertWalletAuthorized,
  registerWalletAuthorization,
} from "../src/lib/wallet-authorization.ts";
import { checkoutOrderForStorage, checkoutStorageScope } from "../src/lib/suite-v5-checkout-storage.ts";

const OWNER_A = "0x1111111111111111111111111111111111111111";
const OWNER_B = "0x2222222222222222222222222222222222222222";
const INJ_A = "inj1aaaaaaa0000000000000000000000000000bbbb";
const NOW = Date.UTC(2026, 11, 11);

function mockBrowser(t) {
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  const previousChannel = globalThis.BroadcastChannel;
  const cookies = new Map();
  const window = Object.assign(new EventTarget(), {
    location: { protocol: "https:", hostname: "wallet.test" },
  });
  globalThis.window = window;
  globalThis.document = {
    get cookie() { return [...cookies].map(([name, value]) => `${name}=${value}`).join("; "); },
    set cookie(input) {
      const [pair, ...attributes] = input.split(";");
      const separator = pair.indexOf("=");
      const name = pair.slice(0, separator);
      const value = pair.slice(separator + 1);
      if (attributes.some((attribute) => attribute.trim().toLowerCase() === "max-age=0")) cookies.delete(name);
      else cookies.set(name, value);
    },
  };
  globalThis.BroadcastChannel = undefined;
  t.after(() => {
    globalThis.window = previousWindow;
    globalThis.document = previousDocument;
    globalThis.BroadcastChannel = previousChannel;
  });
  return cookies;
}

function makeRecord(id, overrides = {}) {
  return {
    id,
    sourceId: "metamask",
    sourceLabel: "MetaMask",
    addressPrefix: "inj1aaa",
    addressSuffix: "bbbb",
    authorizationTimes: [NOW],
    lastAuthorizedAt: NOW,
    walletConnectPrefixes: [],
    favorite: false,
    ...overrides,
  };
}

test("User profile defaults to shared-wallet mode and stores only masked addresses in cookies", (t) => {
  mockBrowser(t);
  assert.deepEqual(loadUserProfile(), defaultUserProfile());

  const result = addWalletAuthorization(defaultUserProfile(), {
    sourceId: "metamask",
    sourceLabel: "MetaMask",
    injectiveAddress: INJ_A,
  }, NOW, undefined, () => "record-a");
  saveUserProfile(result.profile);
  saveSharedActiveWalletId(result.recordId);

  const cookie = document.cookie;
  assert.ok(cookie.includes(`${USER_PROFILE_COOKIE}=`));
  assert.ok(cookie.includes(`${ACTIVE_WALLET_COOKIE}=`));
  assert.equal(cookie.includes(INJ_A), false);
  assert.equal(cookie.includes(OWNER_A), false);
  assert.deepEqual(Object.keys(loadUserProfile().wallets[0]).sort(), [
    "addressPrefix", "addressSuffix", "authorizationTimes", "favorite", "id", "lastAuthorizedAt",
    "sourceId", "sourceLabel", "walletConnectPrefixes",
  ]);
  assert.equal(displayMaskedAddress(loadUserProfile().wallets[0]), "inj1aaa…bbbb");
  assert.equal(walletAvatarSeed(loadUserProfile().wallets[0]), walletAvatarSeed(loadUserProfile().wallets[0]));
  assert.equal(loadSharedActiveWalletId(), "record-a");
});

test("cookie-capacity failure preserves existing wallet records and never falls back to browser storage", async (t) => {
  mockBrowser(t);
  const original = saveUserProfile({ allowMultipleWallets: false, wallets: [makeRecord("kept")] });
  const before = document.cookie;
  const oversized = {
    allowMultipleWallets: true,
    wallets: Array.from({ length: 24 }, (_, index) => makeRecord(`record-${index}`, {
      authorizationTimes: Array.from({ length: 45 }, (_, entry) => NOW - entry * 1000),
      walletConnectPrefixes: Array.from({ length: 3 }, (_, entry) => `session-${index}-${entry}`),
    })),
  };

  assert.throws(() => saveUserProfile(oversized), UserProfileCookieCapacityError);
  assert.equal(document.cookie, before);
  assert.deepEqual(loadUserProfile(), original);
  const source = await readFile(new URL("../src/lib/user-profile-wallets.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /localStorage|sessionStorage|indexedDB/);
});

test("authorization counts roll over at thirty days and favorites stay unique and deterministic", () => {
  let profile = defaultUserProfile();
  for (let index = 0; index < 10; index += 1) {
    profile = addWalletAuthorization(profile, {
      sourceId: "metamask", sourceLabel: "MetaMask", injectiveAddress: INJ_A,
    }, NOW - (9 - index) * 24 * 60 * 60 * 1000, undefined, () => "wallet-a").profile;
  }
  assert.equal(recentAuthorizationCount(profile.wallets[0], NOW), 10);
  assert.equal(recentAuthorizationCount(profile.wallets[0], NOW + 23 * 24 * 60 * 60 * 1000), 8);

  const second = makeRecord("wallet-b", {
    sourceId: "rabby", sourceLabel: "Rabby", authorizationTimes: Array(10).fill(NOW),
    lastAuthorizedAt: NOW + 1, favorite: false,
  });
  profile.wallets[0] = { ...profile.wallets[0], favorite: true };
  profile.wallets.push(second);
  let next = updateWalletFavoriteStatus(profile, new Map([["wallet-a", true], ["wallet-b", true]]), NOW);
  assert.equal(next.wallets.find((record) => record.favorite).id, "wallet-a");
  next = updateWalletFavoriteStatus(next, new Map([["wallet-a", false], ["wallet-b", true]]), NOW);
  assert.equal(next.wallets.filter((record) => record.favorite).length, 1);
  assert.equal(next.wallets.find((record) => record.favorite).id, "wallet-b");
});

test("canceling favorite is respected until the next active authorization", () => {
  const active = makeRecord("wallet-a", {
    authorizationTimes: Array(10).fill(NOW),
    favorite: true,
  });
  const canceled = cancelWalletFavorite({ allowMultipleWallets: true, wallets: [active] }, "wallet-a", NOW);
  assert.equal(canceled.profile.wallets[0].favorite, false);

  const unchanged = updateWalletFavoriteStatus(canceled.profile, new Map([["wallet-a", true]]), NOW);
  assert.equal(unchanged.wallets[0].favorite, false);

  const reauthorized = addWalletAuthorization(canceled.profile, {
    sourceId: "metamask", sourceLabel: "MetaMask", injectiveAddress: INJ_A,
  }, NOW + 1).profile;
  const promoted = updateWalletFavoriteStatus(reauthorized, new Map([["wallet-a", true]]), NOW + 1);
  assert.equal(promoted.wallets[0].favorite, true);
});

test("ambiguous redacted identities create a separate record without merging login counts", () => {
  const original = makeRecord("first", { authorizationTimes: [NOW - 1000, NOW - 500] });
  const duplicate = makeRecord("second", { authorizationTimes: [NOW - 250] });
  const profile = { allowMultipleWallets: true, wallets: [original, duplicate] };
  const result = addWalletAuthorization(profile, {
    sourceId: "metamask", sourceLabel: "MetaMask", injectiveAddress: INJ_A,
  }, NOW, undefined, () => "third");

  assert.equal(result.ambiguousMatch, true);
  assert.equal(result.recordId, "third");
  assert.deepEqual(result.profile.wallets.slice(0, 2).map((record) => record.authorizationTimes.length), [2, 1]);
  assert.deepEqual(result.profile.wallets[2].authorizationTimes, [NOW]);
});

test("expired non-favorite WalletConnect records are removed while favorites remain until canceled", () => {
  const expiredAt = NOW - 30 * 24 * 60 * 60 * 1000;
  const profile = {
    allowMultipleWallets: false,
    wallets: [
      makeRecord("expired", { lastAuthorizedAt: expiredAt, authorizationTimes: [expiredAt], walletConnectPrefixes: ["wc-old"] }),
      makeRecord("favorite", { lastAuthorizedAt: expiredAt, authorizationTimes: [expiredAt], favorite: true }),
    ],
  };
  const result = cleanupExpiredWalletRecords(profile, NOW);
  assert.deepEqual(result.expired.map((record) => record.id), ["expired"]);
  assert.deepEqual(result.expired[0].walletConnectPrefixes, ["wc-old"]);
  assert.deepEqual(result.profile.wallets.map((record) => record.id), ["favorite"]);
  const canceled = cancelWalletFavorite(result.profile, "favorite", NOW);
  assert.deepEqual(canceled.expired.map((record) => record.id), ["favorite"]);
  assert.deepEqual(canceled.profile.wallets, []);
});

test("single-wallet tabs block a previous identity and multi-wallet tabs invalidate an account change", async (t) => {
  mockBrowser(t);
  const recordA = makeRecord("record-a", { addressPrefix: "inj1aaa", addressSuffix: "bbbb" });
  const recordB = makeRecord("record-b", { sourceId: "rabby", sourceLabel: "Rabby", addressPrefix: "inj1bbb", addressSuffix: "cccc" });
  saveUserProfile({ allowMultipleWallets: false, wallets: [recordA, recordB] });
  saveSharedActiveWalletId("record-a");
  let currentAccount = OWNER_A;
  const provider = { request: async ({ method }) => method === "eth_accounts" ? [currentAccount] : null };
  registerWalletAuthorization(provider, "record-a", OWNER_A, true);
  assert.equal(await assertWalletAuthorized(provider, OWNER_A), OWNER_A);

  saveSharedActiveWalletId("record-b");
  await assert.rejects(assertWalletAuthorized(provider, OWNER_A), /different wallet/);

  saveUserProfile({ allowMultipleWallets: true, wallets: [recordA, recordB] });
  currentAccount = OWNER_B;
  registerWalletAuthorization(provider, "record-a", OWNER_A, true);
  await assert.rejects(assertWalletAuthorized(provider, OWNER_A), /account changed/);
  registerWalletAuthorization(provider, "record-a", OWNER_B, true);
  assert.equal(await assertWalletAuthorized(provider, OWNER_B), OWNER_B);
});

test("Settings puts User profile before Network profile and uses the shared Switch control", async () => {
  const source = await readFile(new URL("../src/pages/Settings.tsx", import.meta.url), "utf8");
  assert.ok(source.indexOf("User profile") < source.indexOf("Network profile"));
  assert.match(source, /Allow multiple wallets in this browser/);
  assert.match(source, /<Switch[\s\S]*?checked=\{allowMultipleWallets\}/);
  const walletContext = await readFile(new URL("../src/lib/WalletContext.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(walletContext, /localStorage|sessionStorage|indexedDB/);
  const walletModal = await readFile(new URL("../src/components/WalletModal.tsx", import.meta.url), "utf8");
  assert.match(walletModal, /Record \$\{record\.id\.slice\(-4\)\}/);
});

test("WalletConnect keeps SDK session data in per-pairing memory and Checkout checks the authorized signer", async () => {
  const walletConnect = await readFile(new URL("../src/lib/walletconnect.ts", import.meta.url), "utf8");
  assert.match(walletConnect, /class MemoryWalletConnectStorage/);
  assert.match(walletConnect, /customStoragePrefix: prefix/);
  assert.match(walletConnect, /storage,/);
  assert.match(walletConnect, /cleanupLegacyWalletConnectStorage/);
  assert.match(walletConnect, /deleteDatabase\(WALLETCONNECT_DATABASE\)/);
  assert.doesNotMatch(walletConnect, /localStorage\.setItem|sessionStorage\.setItem|indexedDB\.open/);

  const checkout = await readFile(new URL("../src/pages/Repo/SuiteV5Checkout.tsx", import.meta.url), "utf8");
  assert.match(checkout, /await assertWalletAuthorized\(provider, account\)/);
  assert.match(checkout, /assertWalletAuthorizationCurrent\(provider, account\)/);
  assert.match(checkout, /acquireWalletTransactionLock\(\)/);
  const transport = await readFile(new URL("../src/lib/transport.ts", import.meta.url), "utf8");
  assert.match(transport, /withWalletTransactionLock\(async \(\) =>/);
  assert.match(transport, /await assertWalletAuthorized\(provider, account\)/);
});

test("Checkout storage hashes wallet scope and omits the full buyer address", () => {
  const rawScope = JSON.stringify([OWNER_A.toLowerCase(), 1439, "0x1234", "release", "digest"]);
  const storedScope = checkoutStorageScope(rawScope);
  assert.match(storedScope, /^0x[0-9a-f]{64}$/);
  assert.equal(storedScope.includes(OWNER_A.slice(2)), false);

  const storedOrder = checkoutOrderForStorage({ id: "order-a", buyer: OWNER_A, grantId: "grant-a" });
  assert.deepEqual(storedOrder, { id: "order-a", grantId: "grant-a" });
});
