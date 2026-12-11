import type { Eip1193 } from "./transport";
import {
  loadSharedActiveWalletId,
  loadUserProfile,
  WALLET_RECORD_MAX_AGE_MS,
} from "./user-profile-wallets";

export const WALLET_AUTHORIZATION_INVALIDATED_EVENT = "igit-wallet-authorization-invalidated";

export class WalletAuthorizationError extends Error {
  constructor(message = "Wallet authorization changed. Reauthorize this wallet before writing.") {
    super(message);
    this.name = "WalletAuthorizationError";
  }
}

interface WalletAuthorization {
  recordId: string;
  address: string;
  managed: boolean;
  invalidated: boolean;
}

const authorizations = new WeakMap<object, WalletAuthorization>();
const TRANSACTION_LOCK_NAME = "igit-wallet-transaction-v1";
let serverTransactionTail = Promise.resolve();

export function registerWalletAuthorization(
  provider: Eip1193,
  recordId: string,
  address: string,
  managed: boolean,
): void {
  authorizations.set(provider as object, { recordId, address: address.toLowerCase(), managed, invalidated: false });
}

export function invalidateWalletAuthorization(provider: Eip1193): void {
  const authorization = authorizations.get(provider as object);
  if (authorization) authorization.invalidated = true;
}

function notifyAuthorizationInvalidated(provider: Eip1193, message: string): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(WALLET_AUTHORIZATION_INVALIDATED_EVENT, {
    detail: { provider, message },
  }));
}

export function clearWalletAuthorization(provider: Eip1193 | null): void {
  if (provider) authorizations.delete(provider as object);
}

function currentAuthorization(provider: Eip1193, expectedAddress?: string): WalletAuthorization {
  const authorization = authorizations.get(provider as object);
  if (!authorization || authorization.invalidated) throw new WalletAuthorizationError();
  const profile = loadUserProfile();
  if (authorization.managed) {
    const record = profile.wallets.find((item) => item.id === authorization.recordId);
    if (!record) {
      const message = "This wallet was removed from the browser wallet list. Reauthorize before writing.";
      authorization.invalidated = true;
      notifyAuthorizationInvalidated(provider, message);
      throw new WalletAuthorizationError(message);
    }
    if (!record.favorite && Date.now() - record.lastAuthorizedAt >= WALLET_RECORD_MAX_AGE_MS) {
      const message = "This wallet authorization expired. Reauthorize before writing.";
      authorization.invalidated = true;
      notifyAuthorizationInvalidated(provider, message);
      throw new WalletAuthorizationError(message);
    }
  }
  if (typeof window !== "undefined" && !profile.allowMultipleWallets
      && loadSharedActiveWalletId() !== authorization.recordId) {
    const message = "Another tab selected a different wallet. Switch to the active wallet before writing.";
    notifyAuthorizationInvalidated(provider, message);
    throw new WalletAuthorizationError(message);
  }
  if (expectedAddress && authorization.address !== expectedAddress.toLowerCase()) {
    const message = "The transaction signer does not match this page's authorized wallet.";
    authorization.invalidated = true;
    notifyAuthorizationInvalidated(provider, message);
    throw new WalletAuthorizationError(message);
  }
  return authorization;
}

export function assertWalletAuthorizationCurrent(provider: Eip1193, expectedAddress?: string): void {
  currentAuthorization(provider, expectedAddress);
}

export async function assertWalletAuthorized(provider: Eip1193, expectedAddress?: string): Promise<string> {
  const authorization = currentAuthorization(provider, expectedAddress);
  let accounts: unknown;
  try {
    accounts = await provider.request({ method: "eth_accounts" });
  } catch {
    const message = "The wallet account could not be verified. Reauthorize before writing.";
    invalidateWalletAuthorization(provider);
    notifyAuthorizationInvalidated(provider, message);
    throw new WalletAuthorizationError(message);
  }
  const signer = Array.isArray(accounts) ? accounts.find((value) => typeof value === "string") : undefined;
  if (typeof signer !== "string" || signer.toLowerCase() !== authorization.address) {
    const message = "The wallet account changed. Reauthorize this wallet before writing.";
    invalidateWalletAuthorization(provider);
    notifyAuthorizationInvalidated(provider, message);
    throw new WalletAuthorizationError(message);
  }
  currentAuthorization(provider, expectedAddress);
  return authorization.address;
}

export function isWalletAuthorizationCurrent(provider: Eip1193 | null, expectedAddress?: string): boolean {
  if (!provider) return false;
  try {
    currentAuthorization(provider, expectedAddress);
    return true;
  } catch {
    return false;
  }
}

export async function acquireWalletTransactionLock(): Promise<() => void> {
  const lockManager = (globalThis.navigator as Navigator & { locks?: LockManager } | undefined)?.locks;
  if (!lockManager) {
    if (typeof window === "undefined") {
      const previous = serverTransactionTail;
      let release!: () => void;
      serverTransactionTail = new Promise<void>((resolve) => { release = resolve; });
      await previous;
      return release;
    }
    throw new Error("This browser cannot coordinate wallet transactions across tabs. Update the browser before writing.");
  }

  let announceAcquired!: () => void;
  let announceRejected!: (error: unknown) => void;
  let releaseLock!: () => void;
  const acquired = new Promise<void>((resolve, reject) => {
    announceAcquired = resolve;
    announceRejected = reject;
  });
  const held = new Promise<void>((resolve) => { releaseLock = resolve; });
  void lockManager.request(TRANSACTION_LOCK_NAME, { mode: "exclusive" }, async () => {
    announceAcquired();
    await held;
  }).catch(announceRejected);
  await acquired;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseLock();
  };
}

export async function withWalletTransactionLock<T>(operation: () => Promise<T>): Promise<T> {
  const release = await acquireWalletTransactionLock();
  try {
    return await operation();
  } finally {
    release();
  }
}
