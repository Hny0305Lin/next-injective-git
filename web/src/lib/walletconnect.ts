import type EthereumProvider from "@walletconnect/ethereum-provider";
import type { Eip1193 } from "./transport";
import { loadConfig } from "./profile";

export const WALLETCONNECT_ID = "walletconnect";
export const WALLETCONNECT_LABEL = "WalletConnect";
const PROJECT_ID_PLACEHOLDER = "replace-with-your-own-project-id";
const LEGACY_STORAGE_PREFIX_KEY = "igit-walletconnect-storage";
const LEGACY_PROVIDER_KEY = "igit-wallet-provider";
const WALLETCONNECT_DATABASE = "WALLET_CONNECT_V2_INDEXED_DB";
type ProviderEntry = { prefix: string; provider: Promise<EthereumProvider> };
const entries = new Map<string, ProviderEntry>();
let activeCancel: (() => void) | null = null;
let pairing: Promise<EthereumProvider> | null = null;
let disconnecting: Promise<void> | null = null;

class MemoryWalletConnectStorage {
  private readonly values = new Map<string, unknown>();

  async getKeys(): Promise<string[]> {
    return [...this.values.keys()];
  }

  async getEntries<T = unknown>(): Promise<[string, T][]> {
    return [...this.values.entries()] as [string, T][];
  }

  async getItem<T = unknown>(key: string): Promise<T | undefined> {
    return this.values.get(key) as T | undefined;
  }

  async setItem<T = unknown>(key: string, value: T): Promise<void> {
    this.values.set(key, value);
  }

  async removeItem(key: string): Promise<void> {
    this.values.delete(key);
  }
}

export class WalletConnectPairingCancelledError extends Error {
  constructor() {
    super("WalletConnect pairing canceled");
    this.name = "WalletConnectPairingCancelledError";
  }
}

export function walletConnectConfigured(): boolean {
  const value = import.meta.env?.VITE_WALLETCONNECT_PROJECT_ID?.trim();
  return Boolean(value && value.toLowerCase() !== PROJECT_ID_PLACEHOLDER);
}

export async function cleanupLegacyWalletConnectStorage(): Promise<void> {
  let legacyPrefix: string | null = null;
  try {
    legacyPrefix = localStorage.getItem(LEGACY_STORAGE_PREFIX_KEY);
  } catch {
    // The persistent SDK session can still be cleared by deleting its database.
  }

  if (legacyPrefix && walletConnectConfigured()) {
    try {
      const cfg = loadConfig();
      const projectId = import.meta.env.VITE_WALLETCONNECT_PROJECT_ID?.trim();
      const { default: Provider } = await import("@walletconnect/ethereum-provider");
      const provider = await Provider.init({
        projectId: projectId!,
        chains: [cfg.evmChainId],
        rpcMap: { [cfg.evmChainId]: cfg.evmRpc },
        showQrModal: false,
        customStoragePrefix: legacyPrefix,
        metadata: {
          name: "igit",
          description: "Git hosting on Injective",
          url: window.location.origin,
          icons: [],
        },
      });
      if (provider.session) await provider.disconnect();
      await provider.signer.client.core.relayer.transportClose();
    } catch {
      // Remove persisted SDK state below even when an old relay session is unavailable.
    }
  }

  try {
    localStorage.removeItem(LEGACY_STORAGE_PREFIX_KEY);
    localStorage.removeItem(LEGACY_PROVIDER_KEY);
    const sdkKeys = Object.keys(localStorage).filter((key) => /^wc@|^wc_|walletconnect|wallet_connect/i.test(key));
    for (const key of sdkKeys) localStorage.removeItem(key);
  } catch {
    // Storage may be disabled by the browser.
  }

  try {
    await new Promise<void>((resolve, reject) => {
      const deletion = indexedDB.deleteDatabase(WALLETCONNECT_DATABASE);
      deletion.onsuccess = () => resolve();
      deletion.onerror = () => reject(deletion.error);
    });
  } catch {
    // A later page load retries if an older tab still holds the SDK database open.
  }
}

function getProvider(prefix: string): ProviderEntry {
  const existing = entries.get(prefix);
  if (existing) return existing;
  const cfg = loadConfig();
  const storage = new MemoryWalletConnectStorage();
  const next: ProviderEntry = {
    prefix,
    provider: import("@walletconnect/ethereum-provider").then(({ default: Provider }) => {
      const projectId = import.meta.env.VITE_WALLETCONNECT_PROJECT_ID?.trim();
      if (!projectId || !walletConnectConfigured()) throw new Error("WalletConnect is not configured for this site");
      return Provider.init({
        projectId,
        chains: [cfg.evmChainId],
        rpcMap: { [cfg.evmChainId]: cfg.evmRpc },
        showQrModal: false,
        customStoragePrefix: prefix,
        storage,
        metadata: {
          name: "igit",
          description: "Git hosting on Injective",
          url: window.location.origin,
          icons: [],
        },
      });
    }).catch((error) => {
      if (entries.get(prefix) === next) entries.delete(prefix);
      throw error;
    }),
  };
  entries.set(prefix, next);
  return next;
}

function expirePending(provider: EthereumProvider) {
  // Pairing expiry alone leaves SignClient's approval waiting for proposal expiry.
  const { proposal, core } = provider.signer.client;
  for (const pending of proposal.getAll()) core.expirer.set(pending.id, 0);
  return provider.signer.cleanupPendingPairings({ deletePairings: true }).catch(() => undefined);
}

export function walletConnectCanSign(provider: Eip1193, chainId: number, address?: string): boolean {
  const { session } = provider as EthereumProvider;
  if (!session || session.expiry <= Date.now() / 1000) return false;
  const chain = `eip155:${chainId}:`;
  return Object.values(session.namespaces).some(({ accounts, methods }) =>
    methods.includes("personal_sign") && accounts.some((account) =>
      address ? account.toLowerCase() === chain + address.toLowerCase() : account.startsWith(chain)));
}

export function onWalletConnectSignatureSent(
  provider: Eip1193, chainId: number, messageHex: string, address: string, onSent: () => void,
): () => void {
  const { signer, session } = provider as EthereumProvider;
  const client = signer.client;
  const listener = (event: { topic: string; chainId: string; request: { method: string; params?: unknown[] } }) => {
    if (event.topic === session?.topic && event.chainId === `eip155:${chainId}` &&
        event.request.method === "personal_sign" && event.request.params?.[0] === messageHex &&
        String(event.request.params?.[1]).toLowerCase() === address.toLowerCase()) onSent();
  };
  client.on("session_request_sent", listener);
  return () => client.off("session_request_sent", listener);
}

function retireProvider(current: ProviderEntry) {
  if (entries.get(current.prefix) === current) entries.delete(current.prefix);
}

export function connectWalletConnect(onUri: (uri: string) => void, prefix: string): Promise<EthereumProvider> {
  if (pairing) return pairing;
  let current: ProviderEntry | undefined;
  let provider: EthereumProvider | undefined;
  let connecting = false;
  let cancelled = false;
  let rejectCancellation!: (error: Error) => void;
  const cancellation = new Promise<never>((_, reject) => { rejectCancellation = reject; });
  const displayUri = (uri: string) => {
    if (cancelled) {
      if (provider) void expirePending(provider);
      return;
    }
    onUri(uri);
  };
  const cancel = () => {
    cancelled = true;
    activeCancel = null;
    pairing = null;
    onUri("");
    rejectCancellation(new WalletConnectPairingCancelledError());
    if (connecting && provider) {
      // A settling approval can still mutate its EthereumProvider. Retire that
      // instance and storage namespace before allowing the next proposal.
      if (current) retireProvider(current);
      void expirePending(provider);
    }
  };
  activeCancel = cancel;

  const operation = (async () => {
    if (disconnecting) await disconnecting;
    if (cancelled) throw new WalletConnectPairingCancelledError();
    current = getProvider(prefix);
    provider = await current.provider;
    if (cancelled) throw new WalletConnectPairingCancelledError();
    const chainId = loadConfig().evmChainId;
    if (provider.session && !walletConnectCanSign(provider, chainId)) {
      throw new Error("This WalletConnect session is no longer valid. Scan a new code to reconnect safely.");
    }
    if (!provider.session) {
      connecting = true;
      provider.on("display_uri", displayUri);
      try {
        await provider.connect();
      } catch (error) {
        await expirePending(provider);
        throw error;
      } finally {
        provider.off("display_uri", displayUri);
        if (cancelled) {
          // Disconnect only the retired provider, including an approval that
          // reached the relay just before cancellation.
          if (provider.session) await provider.disconnect().catch(() => undefined);
          await provider.signer.client.core.relayer.transportClose().catch(() => undefined);
        }
        connecting = false;
      }
    }
    if (cancelled) throw new WalletConnectPairingCancelledError();
    if (!walletConnectCanSign(provider, chainId)) {
      void disconnectWalletConnect(provider);
      throw new Error("WalletConnect did not authorize signing on the configured chain");
    }
    return provider;
  })();
  const result = Promise.race([operation, cancellation]).finally(() => {
    if (activeCancel !== cancel) return;
    activeCancel = null;
    pairing = null;
    onUri("");
  });
  pairing = result;
  return result;
}

export async function restoreWalletConnect(prefix: string): Promise<EthereumProvider | null> {
  if (!walletConnectConfigured() || activeCancel) return null;
  if (disconnecting) await disconnecting;
  const current = getProvider(prefix);
  const provider = await current.provider;
  if (activeCancel || entries.get(prefix) !== current) return null;
  if (provider.session && !walletConnectCanSign(provider, loadConfig().evmChainId)) return null;
  return provider.session && provider.accounts.length > 0 ? provider : null;
}

export function cancelWalletConnectPairing(): void {
  activeCancel?.();
}

export async function disconnectWalletConnect(provider: Eip1193): Promise<void> {
  const candidate = provider as EthereumProvider;
  let current: ProviderEntry | undefined;
  for (const item of entries.values()) {
    if (await item.provider === candidate) {
      current = item;
      break;
    }
  }
  const previous = disconnecting;
  const settled = (async () => {
    if (previous) await previous;
    if (current && await current.provider === candidate && entries.get(current.prefix) === current) retireProvider(current);
    try {
      if (candidate.session) await candidate.disconnect();
    } finally {
      await candidate.signer.client.core.relayer.transportClose();
    }
  })().catch(() => undefined);
  disconnecting = settled;
  try {
    await settled;
  } finally {
    if (disconnecting === settled) disconnecting = null;
  }
}

export async function disconnectWalletConnectByPrefix(prefix: string): Promise<void> {
  if (!walletConnectConfigured()) return;
  try {
    const current = getProvider(prefix);
    const provider = await current.provider;
    await disconnectWalletConnect(provider);
  } catch {
    const current = entries.get(prefix);
    if (current) retireProvider(current);
  }
}
