import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { CONFIG_CHANGED_EVENT, configuredSuiteDirectories, configForSuite, loadConfig } from "./profile";
import { clearQueryCache } from "./repo-query-cache";
import type { Eip1193 } from "./transport";
import { formatWalletError, providerErrorCode } from "./errors";
import {
  resolveEvmProvider,
  prepareEvmProvider,
  subscribeWalletProviders,
  SUPPORTED_WALLETS,
  type ResolvedEvmProvider,
} from "./wallet";
import {
  WALLETCONNECT_ID,
  WALLETCONNECT_LABEL,
  WalletConnectPairingCancelledError,
  cancelWalletConnectPairing,
  connectWalletConnect as startWalletConnect,
  disconnectWalletConnect,
  disconnectWalletConnectByPrefix,
  restoreWalletConnect,
  walletConnectConfigured,
} from "./walletconnect";
import {
  addWalletAuthorization,
  cancelWalletFavorite as cancelFavoriteRecord,
  cleanupExpiredWalletRecords,
  loadSharedActiveWalletId,
  loadUserProfile,
  maskWalletAddress,
  notifyUserProfileChanged,
  recentAuthorizationCount,
  saveSharedActiveWalletId,
  subscribeUserProfile,
  updateUserProfile,
  updateWalletFavoriteStatus,
  WALLET_RECORD_MAX_AGE_MS,
  type UserProfile,
  type WalletRecord,
} from "./user-profile-wallets";
import {
  acquireWalletTransactionLock,
  assertWalletAuthorized,
  assertWalletAuthorizationCurrent,
  clearWalletAuthorization,
  invalidateWalletAuthorization,
  registerWalletAuthorization,
  WALLET_AUTHORIZATION_INVALIDATED_EVENT,
} from "./wallet-authorization";

export interface Connected {
  kind: "evm";
  id: string;
  label: string;
  address: string;
  ethAddress: string;
  chainId: number | null;
  writable: boolean;
}

interface WalletState {
  connected: Connected | null;
  /** The provider selected for the current in-memory session. */
  provider: Eip1193 | null;
  address: string;
  balance: string;
  connecting: boolean;
  error: string;
  notice: string;
  connect: (walletId: string, selectedRecordId?: string) => Promise<boolean>;
  connectWalletConnect: (selectedRecordId?: string) => Promise<boolean>;
  reconnectWalletRecord: (recordId: string) => Promise<boolean>;
  walletConnectUri: string;
  walletConnectPairing: boolean;
  walletConnectConfigured: boolean;
  cancelWalletConnect: () => void;
  disconnect: () => void;
  refreshBalance: () => Promise<void>;
  walletModalOpen: boolean;
  walletAuthorizationRequired: boolean;
  openWalletModal: () => void;
  closeWalletModal: () => void;
  allowMultipleWallets: boolean;
  setAllowMultipleWallets: (enabled: boolean) => Promise<void>;
  walletRecords: WalletRecord[];
  openWalletManager: () => void;
  closeWalletManager: () => void;
  walletManagerOpen: boolean;
  removeWalletRecord: (recordId: string) => Promise<void>;
  cancelWalletFavorite: (recordId: string) => Promise<void>;
}

interface WalletConnectResolution {
  walletId: typeof WALLETCONNECT_ID;
  provider: Eip1193;
  identity: { source: "walletconnect" };
  storagePrefix: string;
}

type SessionResolution = ResolvedEvmProvider | WalletConnectResolution;

interface WalletSession {
  resolution: SessionResolution;
  connected: Connected;
  recordId: string;
  authorizedAt: number;
  managed: boolean;
  authorizationInvalidated: boolean;
  blockReason: string;
}

const Ctx = createContext<WalletState | null>(null);

function validEthAddress(value: unknown): value is string {
  return typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value);
}

function firstAccount(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.find(validEthAddress);
}

function chainNumber(value: bigint | null): number | null {
  if (value == null || value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(value);
}

function formatWalletConnectError(cause: unknown): string {
  const code = providerErrorCode(cause);
  if (code !== undefined) return formatWalletError(cause);
  const message = formatWalletError(cause).toLowerCase();
  if (message.includes("wrong evm chain") || message.includes("switch the wallet")) {
    return "Switch the wallet to Injective EVM testnet and try again.";
  }
  return "WalletConnect pairing failed. The wallet may not support Injective EVM testnet (chain 1439).";
}

export function listenWalletEvent(
  provider: Eip1193,
  event: string,
  listener: (...args: unknown[]) => void,
): () => void {
  if (provider.on) {
    provider.on(event, listener);
    return () => {
      provider.off?.(event, listener);
      provider.removeListener?.(event, listener);
      provider.removeEventListener?.(event, listener);
    };
  }
  if (provider.addEventListener) {
    provider.addEventListener(event, listener);
    return () => provider.removeEventListener?.(event, listener);
  }
  return () => undefined;
}

function recordMatches(record: WalletRecord, walletId: string, address: string): boolean {
  const masked = maskWalletAddress(address);
  return record.sourceId === walletId
    && record.addressPrefix === masked.addressPrefix
    && record.addressSuffix === masked.addressSuffix;
}

async function ownedSuiteRepositoryStatus(injectiveAddress: string): Promise<boolean | undefined> {
  const cfg = loadConfig();
  const directories = configuredSuiteDirectories(cfg);
  if (directories.length === 0) return undefined;
  const results = await Promise.allSettled(directories.map((directory) =>
    import("./registry").then(({ listRepos }) => listRepos(configForSuite(cfg, directory), injectiveAddress, true))));
  if (results.some((result) => result.status === "fulfilled"
    && result.value.some((repo) => repo.suite_version === 3n || repo.suite_version === 4n))) return true;
  return results.every((result) => result.status === "fulfilled") ? false : undefined;
}

export function WalletProvider({ children }: { children: React.ReactNode }) {
  const [connected, setConnected] = useState<Connected | null>(null);
  const [balance, setBalance] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [walletModalOpen, setWalletModalOpen] = useState(false);
  const [walletAuthorizationRequired, setWalletAuthorizationRequired] = useState(false);
  const [walletManagerOpen, setWalletManagerOpen] = useState(false);
  const [walletProfile, setWalletProfile] = useState<UserProfile>(loadUserProfile);
  const [walletConnectUri, setWalletConnectUri] = useState("");
  const [walletConnectPairing, setWalletConnectPairing] = useState(false);
  const sessionRef = useRef<WalletSession | null>(null);
  const connectingRef = useRef(false);
  const walletConnectAttemptRef = useRef<symbol | null>(null);
  const profileFingerprintRef = useRef(JSON.stringify(walletProfile));
  const walletAddressesRef = useRef(new Map<string, string>());
  const favoriteRefreshRef = useRef(false);

  const clearSession = useCallback((clearAuthorization = true) => {
    const current = sessionRef.current;
    if (clearAuthorization && current) clearWalletAuthorization(current.resolution.provider);
    sessionRef.current = null;
    setConnected(null);
    setBalance("");
    clearQueryCache();
  }, []);

  const refreshBalance = useCallback(async () => {
    const current = sessionRef.current?.connected;
    if (!current) return;
    try {
      const { injBalanceOf } = await import("./modules");
      setBalance(await injBalanceOf(loadConfig(), current.ethAddress));
    } catch {
      // Preserve the last confirmed balance while the RPC is unavailable.
    }
  }, []);

  const refreshFavoriteWallet = useCallback(async () => {
    if (favoriteRefreshRef.current) return;
    favoriteRefreshRef.current = true;
    try {
      const profile = loadUserProfile();
      const eligibleRecords = profile.wallets.filter((record) => recentAuthorizationCount(record) >= 10);
      const statuses = await Promise.all(eligibleRecords.map(async (record) => {
        const address = walletAddressesRef.current.get(record.id);
        if (!address) return [record.id, undefined] as const;
        return [record.id, await ownedSuiteRepositoryStatus(address)] as const;
      }));
      const knownEligibility = new Map<string, boolean>();
      for (const [recordId, status] of statuses) {
        if (status !== undefined) knownEligibility.set(recordId, status);
      }
      const { profile: saved } = await updateUserProfile((current) => ({
        profile: updateWalletFavoriteStatus(current, knownEligibility),
        value: undefined,
      }));
      profileFingerprintRef.current = JSON.stringify(saved);
      setWalletProfile(saved);
    } catch {
      // Unknown chain or index data must not promote a wallet.
    } finally {
      favoriteRefreshRef.current = false;
    }
  }, []);

  const cancelWalletConnect = useCallback(() => {
    if (!walletConnectAttemptRef.current) return;
    walletConnectAttemptRef.current = null;
    cancelWalletConnectPairing();
    connectingRef.current = false;
    setConnecting(false);
    setWalletConnectPairing(false);
    setWalletConnectUri("");
  }, []);

  const finishAuthorization = useCallback(async (
    resolution: SessionResolution,
    walletId: string,
    label: string,
    ethAddress: string,
    selectedRecordId: string | undefined,
    walletConnectPrefix: string | undefined,
  ): Promise<boolean> => {
    const cfg = loadConfig();
    const { ensureWalletChain, walletChainId } = await import("./transport");
    await ensureWalletChain(resolution.provider, cfg);
    const activeChain = await walletChainId(resolution.provider);
    if (activeChain !== BigInt(cfg.evmChainId)) throw new Error(`wallet is connected to the wrong EVM chain: ${activeChain.toString()}`);
    const { toInjectiveAddress } = await import("./address");
    const injectiveAddress = toInjectiveAddress(ethAddress);
    let recordId: string = crypto.randomUUID();
    const authorizedAt = Date.now();
    let ambiguousMatch = false;
    let managed = false;
    let profile = loadUserProfile();
    let unrecordedMessage = "";
    try {
      const result = await updateUserProfile((current) => {
        const updated = addWalletAuthorization(current, {
          sourceId: walletId,
          sourceLabel: label,
          injectiveAddress,
          walletConnectPrefix,
        }, authorizedAt, selectedRecordId);
        recordId = updated.recordId;
        ambiguousMatch = updated.ambiguousMatch;
        return { profile: updated.profile, value: updated };
      }, { notify: false });
      profile = result.profile;
      recordId = result.value.recordId;
      ambiguousMatch = result.value.ambiguousMatch;
      managed = profile.wallets.some((record) => record.id === recordId);
      profileFingerprintRef.current = JSON.stringify(profile);
      setWalletProfile(profile);
      if (profile.allowMultipleWallets) notifyUserProfileChanged();
    } catch (cause) {
      if (cause instanceof Error) unrecordedMessage = cause.message;
      else unrecordedMessage = "The wallet connected successfully, but its authorization could not be saved to the wallet manager.";
    }

    if (!profile.allowMultipleWallets) {
      try {
        saveSharedActiveWalletId(recordId);
      } catch (cause) {
        invalidateWalletAuthorization(resolution.provider);
        setWalletAuthorizationRequired(true);
        setWalletModalOpen(true);
        throw cause;
      }
    }

    const next: Connected = {
      kind: "evm",
      id: walletId,
      label,
      address: injectiveAddress,
      ethAddress,
      chainId: chainNumber(activeChain),
      writable: true,
    };
    const session: WalletSession = {
      resolution,
      connected: next,
      recordId,
      authorizedAt,
      managed,
      authorizationInvalidated: false,
      blockReason: "",
    };
    sessionRef.current = session;
    walletAddressesRef.current.set(recordId, ethAddress);
    registerWalletAuthorization(resolution.provider, recordId, ethAddress, managed);
    setConnected(next);
    setWalletAuthorizationRequired(false);
    setWalletModalOpen(false);
    setError("");
    clearQueryCache();
    if (ambiguousMatch) {
      setNotice("This wallet matches multiple saved records. A separate record was created, and earlier login counts were kept separate.");
    } else if (unrecordedMessage) {
      setNotice(unrecordedMessage);
    } else {
      setNotice("");
    }
    void refreshFavoriteWallet();
    return true;
  }, [refreshFavoriteWallet]);

  const connect = useCallback(async (walletId: string, selectedRecordId?: string) => {
    if (connectingRef.current) return false;
    connectingRef.current = true;
    setConnecting(true);
    setError("");
    setNotice("");
    clearQueryCache();
    let releaseWriteLock: (() => void) | undefined;
    const initialProfile = loadUserProfile();
    if (!initialProfile.allowMultipleWallets) {
      try {
        releaseWriteLock = await acquireWalletTransactionLock();
        const current = sessionRef.current;
        saveSharedActiveWalletId(null);
        if (current) setConnected({ ...current.connected, writable: false });
        setWalletAuthorizationRequired(Boolean(current));
      } catch (cause) {
        releaseWriteLock?.();
        setError(formatWalletError(cause));
        connectingRef.current = false;
        setConnecting(false);
        return false;
      }
    }
    try {
      const definition = SUPPORTED_WALLETS.find((wallet) => wallet.id === walletId);
      if (!definition) throw new Error(`unsupported wallet ${walletId}`);
      const resolution = resolveEvmProvider(walletId);
      if (!resolution) throw new Error(`${definition.label} not detected; install or enable it`);
      const provider = resolution.provider;
      const cfg = loadConfig();
      await prepareEvmProvider(resolution);
      const accounts = await provider.request({ method: "eth_requestAccounts" });
      const ethAddress = firstAccount(accounts);
      if (!ethAddress) throw new Error("EVM wallet returned no valid account");
      const { ensureWalletChain } = await import("./transport");
      await ensureWalletChain(provider, cfg);
      const stillSelected = resolveEvmProvider(walletId, { pinned: resolution });
      if (!stillSelected) throw new Error("The selected wallet provider changed; choose the wallet again");
      releaseWriteLock ??= await acquireWalletTransactionLock();
      return await finishAuthorization(resolution, walletId, definition.label, ethAddress, selectedRecordId, undefined);
    } catch (cause) {
      if (cause instanceof Error) setError(formatWalletError(cause));
      return false;
    } finally {
      releaseWriteLock?.();
      connectingRef.current = false;
      setConnecting(false);
    }
  }, [finishAuthorization]);

  const connectWalletConnect = useCallback(async (selectedRecordId?: string) => {
    if (connectingRef.current) return false;
    connectingRef.current = true;
    const attempt = Symbol();
    walletConnectAttemptRef.current = attempt;
    const isCurrent = () => walletConnectAttemptRef.current === attempt;
    setConnecting(true);
    setWalletConnectPairing(true);
    setWalletConnectUri("");
    setError("");
    setNotice("");
    clearQueryCache();
    let releaseWriteLock: (() => void) | undefined;
    const profile = loadUserProfile();
    if (!profile.allowMultipleWallets) {
      try {
        releaseWriteLock = await acquireWalletTransactionLock();
        if (!isCurrent()) {
          releaseWriteLock();
          return false;
        }
        const current = sessionRef.current;
        saveSharedActiveWalletId(null);
        if (current) setConnected({ ...current.connected, writable: false });
        setWalletAuthorizationRequired(Boolean(current));
      } catch (cause) {
        releaseWriteLock?.();
        setError(formatWalletError(cause));
        walletConnectAttemptRef.current = null;
        connectingRef.current = false;
        setConnecting(false);
        setWalletConnectPairing(false);
        return false;
      }
    }
    const prefix = crypto.randomUUID();
    let pairedProvider: Eip1193 | undefined;
    let authorized = false;
    try {
      if (!isCurrent()) return false;
      const provider = await startWalletConnect((uri) => { if (isCurrent()) setWalletConnectUri(uri); }, prefix);
      pairedProvider = provider;
      if (!isCurrent()) return false;
      const ethAddress = firstAccount(provider.accounts)
        ?? firstAccount(await provider.request({ method: "eth_accounts" }));
      if (!isCurrent()) return false;
      if (!ethAddress) throw new Error("WalletConnect returned no valid account");
      const cfg = loadConfig();
      const { ensureWalletChain, walletChainId } = await import("./transport");
      await ensureWalletChain(provider, cfg);
      if (!isCurrent()) return false;
      const activeChain = await walletChainId(provider);
      if (activeChain !== BigInt(cfg.evmChainId)) {
        throw new Error(`wallet is connected to the wrong EVM chain: ${activeChain.toString()}`);
      }
      releaseWriteLock ??= await acquireWalletTransactionLock();
      const resolution: WalletConnectResolution = {
        walletId: WALLETCONNECT_ID,
        provider,
        identity: { source: "walletconnect" },
        storagePrefix: prefix,
      };
      const result = await finishAuthorization(resolution, WALLETCONNECT_ID, WALLETCONNECT_LABEL,
        ethAddress, selectedRecordId, prefix);
      authorized = result;
      return isCurrent() && result;
    } catch (cause) {
      if (isCurrent()) setError(cause instanceof WalletConnectPairingCancelledError ? "" : formatWalletConnectError(cause));
      return false;
    } finally {
      if (pairedProvider && !authorized) await disconnectWalletConnect(pairedProvider);
      releaseWriteLock?.();
      if (isCurrent()) {
        walletConnectAttemptRef.current = null;
        setWalletConnectPairing(false);
        setWalletConnectUri("");
        connectingRef.current = false;
        setConnecting(false);
      }
    }
  }, [finishAuthorization]);

  const reconnectWalletRecord = useCallback(async (recordId: string) => {
    const record = loadUserProfile().wallets.find((item) => item.id === recordId);
    if (!record) {
      setError("This wallet record is no longer available. Refresh the wallet list and try again.");
      return false;
    }
    if (walletAuthorizationRequired || (!loadUserProfile().allowMultipleWallets && sessionRef.current)) {
      setWalletManagerOpen(false);
    }
    return record.sourceId === WALLETCONNECT_ID
      ? connectWalletConnect(recordId)
      : connect(record.sourceId, recordId);
  }, [connect, connectWalletConnect, walletAuthorizationRequired]);

  const cancelWalletFavorite = useCallback(async (recordId: string) => {
    try {
      const result = await updateUserProfile((current) => {
        const update = cancelFavoriteRecord(current, recordId);
        return { profile: update.profile, value: update.expired };
      });
      const saved = result.profile;
      profileFingerprintRef.current = JSON.stringify(saved);
      setWalletProfile(saved);
      for (const record of result.value) {
        walletAddressesRef.current.delete(record.id);
        for (const prefix of record.walletConnectPrefixes) void disconnectWalletConnectByPrefix(prefix);
      }
      setNotice("");
    } catch (cause) {
      setError(formatWalletError(cause));
    }
  }, []);

  const removeWalletRecord = useCallback(async (recordId: string) => {
    try {
      let removed: WalletRecord | undefined;
      const { profile } = await updateUserProfile((current) => {
        removed = current.wallets.find((record) => record.id === recordId);
        return {
          profile: removed ? { ...current, wallets: current.wallets.filter((record) => record.id !== recordId) } : current,
          value: removed,
        };
      }, { notify: false });
      if (!removed) return;
      if (loadSharedActiveWalletId() === recordId) saveSharedActiveWalletId(null, { notify: false });
      notifyUserProfileChanged();
      profileFingerprintRef.current = JSON.stringify(profile);
      setWalletProfile(profile);
      walletAddressesRef.current.delete(recordId);
      for (const prefix of removed.walletConnectPrefixes) await disconnectWalletConnectByPrefix(prefix);
      const current = sessionRef.current;
      if (current?.recordId === recordId) {
        if (current.resolution.walletId === WALLETCONNECT_ID) {
          await disconnectWalletConnect(current.resolution.provider);
        }
        clearSession();
        setWalletManagerOpen(false);
        setWalletAuthorizationRequired(true);
        setWalletModalOpen(true);
        setError("This wallet was removed. Connect a wallet to continue.");
      }
      void refreshFavoriteWallet();
    } catch (cause) {
      setError(formatWalletError(cause));
    }
  }, [clearSession, refreshFavoriteWallet]);

  const setAllowMultipleWallets = useCallback(async (enabled: boolean) => {
    let releaseWriteLock: (() => void) | undefined;
    try {
      if (!enabled) {
        const candidate = sessionRef.current;
        releaseWriteLock = await acquireWalletTransactionLock();
        saveSharedActiveWalletId(null);
        const { profile: next } = await updateUserProfile((profile) => ({
          profile: { ...profile, allowMultipleWallets: false },
          value: undefined,
        }));
        profileFingerprintRef.current = JSON.stringify(next);
        setWalletProfile(next);
        const current = sessionRef.current;
        if (candidate && current === candidate && !candidate.authorizationInvalidated) {
          try {
            const accounts = await candidate.resolution.provider.request({ method: "eth_accounts" });
            const account = firstAccount(accounts);
            if (!account || account.toLowerCase() !== candidate.connected.ethAddress.toLowerCase()) {
              throw new Error("The wallet account changed. Reauthorize this page before writing.");
            }
            registerWalletAuthorization(candidate.resolution.provider, candidate.recordId,
              candidate.connected.ethAddress, candidate.managed);
            saveSharedActiveWalletId(candidate.recordId);
          } catch (cause) {
            candidate.authorizationInvalidated = true;
            candidate.blockReason = formatWalletError(cause);
            invalidateWalletAuthorization(candidate.resolution.provider);
            setConnected({ ...candidate.connected, writable: false });
            setWalletAuthorizationRequired(true);
            setWalletModalOpen(true);
            setError(candidate.blockReason);
          }
        }
      } else {
        const { profile: next } = await updateUserProfile((profile) => ({
          profile: { ...profile, allowMultipleWallets: true },
          value: undefined,
        }));
        profileFingerprintRef.current = JSON.stringify(next);
        setWalletProfile(next);
      }
    } finally {
      releaseWriteLock?.();
    }
  }, []);

  const disconnect = useCallback(() => {
    cancelWalletConnect();
    const current = sessionRef.current;
    if (current?.resolution.walletId === WALLETCONNECT_ID) {
      void disconnectWalletConnect(current.resolution.provider);
    }
    if (!loadUserProfile().allowMultipleWallets) saveSharedActiveWalletId(null);
    clearSession();
    setWalletAuthorizationRequired(false);
    setWalletModalOpen(false);
    setError("");
  }, [cancelWalletConnect, clearSession]);

  const openWalletModal = useCallback(() => setWalletModalOpen(true), []);
  const closeWalletModal = useCallback(() => {
    if (walletAuthorizationRequired) return;
    setWalletModalOpen(false);
  }, [walletAuthorizationRequired]);

  const attemptSilentRestore = useCallback(async () => {
    const profile = loadUserProfile();
    const activeId = loadSharedActiveWalletId();
    if (profile.allowMultipleWallets || !activeId || connectingRef.current) return;
    const record = profile.wallets.find((item) => item.id === activeId);
    if (!record) {
      setWalletAuthorizationRequired(true);
      setWalletModalOpen(true);
      setError("The active wallet record is unavailable. Reauthorize a wallet to continue.");
      return;
    }
    const matches = profile.wallets.filter((item) => item.sourceId === record.sourceId
      && item.addressPrefix === record.addressPrefix && item.addressSuffix === record.addressSuffix);
    if (matches.length !== 1) {
      setWalletAuthorizationRequired(true);
      setWalletModalOpen(true);
      setError("Multiple saved wallet records share this masked address. Select a record and reauthorize it.");
      return;
    }

    try {
      let resolution: SessionResolution;
      let ethAddress: string | undefined;
      if (record.sourceId === WALLETCONNECT_ID) {
        const prefix = record.walletConnectPrefixes.at(-1);
        if (!prefix) throw new Error("WalletConnect must be scanned again to restore this wallet.");
        const provider = await restoreWalletConnect(prefix);
        if (!provider) throw new Error("WalletConnect must be scanned again to restore this wallet.");
        resolution = { walletId: WALLETCONNECT_ID, provider, identity: { source: "walletconnect" }, storagePrefix: prefix };
        ethAddress = firstAccount(provider.accounts) ?? firstAccount(await provider.request({ method: "eth_accounts" }));
      } else {
        const definition = SUPPORTED_WALLETS.find((wallet) => wallet.id === record.sourceId);
        const found = definition && resolveEvmProvider(record.sourceId, { requireUnique: true });
        if (!found) return;
        resolution = found;
        ethAddress = firstAccount(await found.provider.request({ method: "eth_accounts" }));
      }
      if (!ethAddress) throw new Error("The wallet is locked or no longer exposes an account. Reauthorize it to continue.");
      const { toInjectiveAddress } = await import("./address");
      const injectiveAddress = toInjectiveAddress(ethAddress);
      if (!recordMatches(record, record.sourceId, injectiveAddress)) {
        throw new Error("The wallet account changed. Reauthorize this wallet before writing.");
      }
      const { walletChainId } = await import("./transport");
      let activeChain: bigint | null = null;
      try { activeChain = await walletChainId(resolution.provider); } catch { /* remain read-only until the provider responds */ }
      const next: Connected = {
        kind: "evm",
        id: record.sourceId,
        label: record.sourceLabel,
        address: injectiveAddress,
        ethAddress,
        chainId: chainNumber(activeChain),
        writable: activeChain === BigInt(loadConfig().evmChainId),
      };
      const session: WalletSession = {
        resolution,
        connected: next,
        recordId: record.id,
        authorizedAt: record.lastAuthorizedAt,
        managed: true,
        authorizationInvalidated: false,
        blockReason: "",
      };
      sessionRef.current = session;
      walletAddressesRef.current.set(record.id, ethAddress);
      registerWalletAuthorization(resolution.provider, record.id, ethAddress, true);
      setConnected(next);
      setWalletAuthorizationRequired(false);
      if (!next.writable) setError("Switch the wallet to Injective EVM testnet before writing.");
      else setError("");
      clearQueryCache();
    } catch (cause) {
      setWalletAuthorizationRequired(true);
      setWalletModalOpen(true);
      setError(formatWalletError(cause));
    }
  }, []);

  useEffect(() => {
    void attemptSilentRestore();
    const unsubscribe = subscribeWalletProviders(() => { void attemptSilentRestore(); });
    return unsubscribe;
  }, [attemptSilentRestore]);

  useEffect(() => {
    const syncSharedProfile = () => {
      const nextProfile = loadUserProfile();
      const fingerprint = JSON.stringify(nextProfile);
      if (fingerprint !== profileFingerprintRef.current) {
        profileFingerprintRef.current = fingerprint;
        setWalletProfile(nextProfile);
      }
      const current = sessionRef.current;
      if (!current) return;
      if (current.managed && !nextProfile.wallets.some((record) => record.id === current.recordId)) {
        current.authorizationInvalidated = true;
        current.blockReason = "This wallet was removed. Reauthorize a wallet to continue.";
        invalidateWalletAuthorization(current.resolution.provider);
        if (current.resolution.walletId === WALLETCONNECT_ID) {
          void disconnectWalletConnect(current.resolution.provider);
        }
        setConnected(null);
        sessionRef.current = null;
        setWalletManagerOpen(false);
        setWalletAuthorizationRequired(true);
        setWalletModalOpen(true);
        setError(current.blockReason);
        return;
      }
      if (current.authorizationInvalidated) return;
      const activeMismatch = !nextProfile.allowMultipleWallets && loadSharedActiveWalletId() !== current.recordId;
      if (activeMismatch) {
        setConnected((existing) => existing ? { ...existing, writable: false } : existing);
        setWalletManagerOpen(false);
        setWalletAuthorizationRequired(true);
        setWalletModalOpen(true);
        setError("Another tab selected a different wallet. Reauthorize this page or switch to the active wallet.");
        return;
      }
      registerWalletAuthorization(current.resolution.provider, current.recordId, current.connected.ethAddress, current.managed);
      const writable = current.connected.chainId === loadConfig().evmChainId;
      current.connected = { ...current.connected, writable };
      setConnected(current.connected);
      setWalletAuthorizationRequired(false);
      if (!walletConnectPairing) setWalletModalOpen(false);
      setError(writable ? "" : "Switch the wallet to Injective EVM testnet before writing.");
    };
    const unsubscribe = subscribeUserProfile(syncSharedProfile);
    return unsubscribe;
  }, [walletConnectPairing]);

  useEffect(() => {
    void refreshBalance();
  }, [connected, refreshBalance]);

  useEffect(() => {
    const session = sessionRef.current;
    if (!session || !connected) return;
    const provider = session.resolution.provider;
    const sameSession = () => sessionRef.current?.resolution.provider === provider
      && sessionRef.current.resolution.walletId === session.resolution.walletId;
    const invalidateForAccountChange = (message: string) => {
      if (!sameSession()) return;
      session.authorizationInvalidated = true;
      session.blockReason = message;
      invalidateWalletAuthorization(provider);
      sessionRef.current = session;
      setConnected({ ...session.connected, writable: false });
      setWalletManagerOpen(false);
      setWalletAuthorizationRequired(true);
      setWalletModalOpen(true);
      setError(message);
      clearQueryCache();
    };
    const onAccountsChanged = (value: unknown) => {
      if (!sameSession()) return;
      const account = firstAccount(value);
      if (!account || account.toLowerCase() !== session.connected.ethAddress.toLowerCase()) {
        invalidateForAccountChange("The wallet account changed. Reauthorize this page before writing.");
      }
    };
    const onChainChanged = () => {
      if (!sameSession()) return;
      void (async () => {
        let activeChain: bigint | null = null;
        try {
          const { walletChainId } = await import("./transport");
          activeChain = await walletChainId(provider);
        } catch { /* remain read-only until the provider responds */ }
        if (!sameSession()) return;
        const current = sessionRef.current;
        if (!current) return;
        current.connected = {
          ...current.connected,
          chainId: chainNumber(activeChain),
          writable: activeChain === BigInt(loadConfig().evmChainId) && !current.authorizationInvalidated,
        };
        setConnected(current.connected);
        clearQueryCache();
        setError(current.connected.writable ? "" : "Switch the wallet to Injective EVM testnet before writing.");
      })();
    };
    const onDisconnect = () => invalidateForAccountChange("The wallet disconnected. Reauthorize this page before writing.");
    const cleanups = [
      listenWalletEvent(provider, "accountsChanged", onAccountsChanged),
      listenWalletEvent(provider, "chainChanged", onChainChanged),
      listenWalletEvent(provider, "disconnect", onDisconnect),
    ];
    return () => cleanups.forEach((cleanup) => cleanup());
  }, [connected]);

  useEffect(() => {
    const onPageHide = (event: PageTransitionEvent) => {
      if (event.persisted) return;
      const current = sessionRef.current;
      if (current?.resolution.walletId !== WALLETCONNECT_ID) return;
      current.authorizationInvalidated = true;
      current.blockReason = "This WalletConnect session ended with the page. Rescan to authorize it again.";
      invalidateWalletAuthorization(current.resolution.provider);
      setConnected({ ...current.connected, writable: false });
      setWalletAuthorizationRequired(true);
      setWalletModalOpen(true);
      void disconnectWalletConnect(current.resolution.provider);
    };
    window.addEventListener("pagehide", onPageHide);
    return () => window.removeEventListener("pagehide", onPageHide);
  }, []);

  useEffect(() => {
    const onAuthorizationInvalidated = (event: Event) => {
      const detail = (event as CustomEvent<{ provider: Eip1193; message: string }>).detail;
      const current = sessionRef.current;
      if (!current || current.resolution.provider !== detail.provider) return;
      current.authorizationInvalidated = true;
      current.blockReason = detail.message;
      setConnected({ ...current.connected, writable: false });
      setWalletManagerOpen(false);
      setWalletAuthorizationRequired(true);
      setWalletModalOpen(true);
      setError(detail.message);
      clearQueryCache();
    };
    window.addEventListener(WALLET_AUTHORIZATION_INVALIDATED_EVENT, onAuthorizationInvalidated);
    return () => window.removeEventListener(WALLET_AUTHORIZATION_INVALIDATED_EVENT, onAuthorizationInvalidated);
  }, []);

  useEffect(() => {
    let timer = 0;
    let stopped = false;
    const evaluate = async () => {
      if (stopped) return;
      const runtimeSession = sessionRef.current;
      if (runtimeSession?.resolution.walletId === WALLETCONNECT_ID) {
        const record = loadUserProfile().wallets.find((item) => item.id === runtimeSession.recordId);
        const recordExpired = !record || (!record.favorite
          && Date.now() - runtimeSession.authorizedAt >= WALLET_RECORD_MAX_AGE_MS);
        if (recordExpired) {
          runtimeSession.authorizationInvalidated = true;
          runtimeSession.blockReason = "This WalletConnect authorization expired. Rescan to continue.";
          invalidateWalletAuthorization(runtimeSession.resolution.provider);
          await disconnectWalletConnect(runtimeSession.resolution.provider);
          if (sessionRef.current === runtimeSession) {
            clearSession();
            setWalletAuthorizationRequired(true);
            setWalletModalOpen(true);
            setError(runtimeSession.blockReason);
          }
        }
      }
      try {
        const result = await updateUserProfile((current) => {
          const cleaned = cleanupExpiredWalletRecords(current);
          return { profile: cleaned.profile, value: cleaned.expired };
        });
        if (result.value.length > 0) {
          profileFingerprintRef.current = JSON.stringify(result.profile);
          setWalletProfile(result.profile);
          for (const record of result.value) {
            walletAddressesRef.current.delete(record.id);
            for (const prefix of record.walletConnectPrefixes) void disconnectWalletConnectByPrefix(prefix);
          }
        }
      } catch {
        // Expiration is retried on focus or when the scheduled timer runs again.
      }
      if (stopped) return;
      const nextExpiry = loadUserProfile().wallets
        .filter((record) => !record.favorite && record.lastAuthorizedAt > 0)
        .reduce((soonest, record) => Math.min(soonest, record.lastAuthorizedAt + 30 * 24 * 60 * 60 * 1000), Infinity);
      const delay = Number.isFinite(nextExpiry) ? Math.max(1000, nextExpiry - Date.now()) : 60 * 60 * 1000;
      timer = window.setTimeout(evaluate, Math.min(delay, 60 * 60 * 1000));
    };
    const onVisibilityChange = () => {
      if (!document.hidden) void evaluate();
    };
    void evaluate();
    window.addEventListener("focus", onVisibilityChange);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      window.removeEventListener("focus", onVisibilityChange);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);

  useEffect(() => {
    const refresh = () => { void refreshFavoriteWallet(); };
    window.addEventListener(CONFIG_CHANGED_EVENT, refresh);
    const timer = window.setInterval(refresh, 60_000);
    return () => {
      window.removeEventListener(CONFIG_CHANGED_EVENT, refresh);
      window.clearInterval(timer);
    };
  }, [refreshFavoriteWallet]);

  const openWalletManager = useCallback(() => setWalletManagerOpen(true), []);
  const closeWalletManager = useCallback(() => setWalletManagerOpen(false), []);

  return (
    <Ctx.Provider value={{
      connected,
      provider: connected ? sessionRef.current?.resolution.provider ?? null : null,
      address: connected?.address ?? "",
      balance,
      connecting,
      error,
      notice,
      connect,
      connectWalletConnect,
      reconnectWalletRecord,
      walletConnectUri,
      walletConnectPairing,
      walletConnectConfigured: walletConnectConfigured(),
      cancelWalletConnect,
      disconnect,
      refreshBalance,
      walletModalOpen,
      walletAuthorizationRequired,
      openWalletModal,
      closeWalletModal,
      allowMultipleWallets: walletProfile.allowMultipleWallets,
      setAllowMultipleWallets,
      walletRecords: walletProfile.wallets,
      openWalletManager,
      closeWalletManager,
      walletManagerOpen,
      removeWalletRecord,
      cancelWalletFavorite,
    }}>
      {children}
    </Ctx.Provider>
  );
}

export function useWallet(): WalletState {
  const context = useContext(Ctx);
  if (!context) throw new Error("useWallet must be used inside WalletProvider");
  return context;
}

export { assertWalletAuthorized, assertWalletAuthorizationCurrent, acquireWalletTransactionLock };
