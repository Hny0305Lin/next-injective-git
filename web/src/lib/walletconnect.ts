import type EthereumProvider from "@walletconnect/ethereum-provider";
import type { Eip1193 } from "./transport";
import { loadConfig } from "./profile";

export const WALLETCONNECT_ID = "walletconnect";
export const WALLETCONNECT_LABEL = "WalletConnect";
const PROJECT_ID_PLACEHOLDER = "replace-with-your-own-project-id";
const sessionPrefixKey = "igit-walletconnect-storage";

type ProviderEntry = { prefix: string; provider: Promise<EthereumProvider> };
let entry: ProviderEntry | null = null;
let activeCancel: (() => void) | null = null;
let pairing: Promise<EthereumProvider> | null = null;
let disconnecting: Promise<void> | null = null;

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

function storedPrefix(): string | null {
  try { return localStorage.getItem(sessionPrefixKey); } catch { return null; }
}

function rememberPrefix(prefix: string) {
  try { localStorage.setItem(sessionPrefixKey, prefix); } catch { /* The session can still be used in this tab. */ }
}

function getProvider(prefix: string): ProviderEntry {
  if (entry) return entry;
  const cfg = loadConfig();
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
        metadata: {
          name: "igit",
          description: "Git hosting on Injective",
          url: window.location.origin,
          icons: [],
        },
      });
    }).catch((error) => {
      if (entry === next) entry = null;
      throw error;
    }),
  };
  entry = next;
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
  if (entry === current) entry = null;
  if (current.prefix === storedPrefix()) {
    try { localStorage.removeItem(sessionPrefixKey); } catch { /* Storage may be blocked. */ }
  }
}

export function connectWalletConnect(onUri: (uri: string) => void): Promise<EthereumProvider> {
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
    current = getProvider(storedPrefix() ?? crypto.randomUUID());
    provider = await current.provider;
    if (cancelled) throw new WalletConnectPairingCancelledError();
    const chainId = loadConfig().evmChainId;
    if (provider.session && !walletConnectCanSign(provider, chainId)) {
      await disconnectWalletConnect(provider);
      if (cancelled) throw new WalletConnectPairingCancelledError();
      current = getProvider(crypto.randomUUID());
      provider = await current.provider;
      if (cancelled) throw new WalletConnectPairingCancelledError();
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
    rememberPrefix(current.prefix);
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

export async function restoreWalletConnect(): Promise<EthereumProvider | null> {
  if (!walletConnectConfigured() || activeCancel) return null;
  if (disconnecting) await disconnecting;
  // The empty prefix restores a session saved by versions before prefix tracking.
  const current = getProvider(storedPrefix() ?? "");
  const provider = await current.provider;
  if (activeCancel || entry !== current) return null;
  if (provider.session && !walletConnectCanSign(provider, loadConfig().evmChainId)) {
    void disconnectWalletConnect(provider);
    return null;
  }
  return provider.session && provider.accounts.length > 0 ? provider : null;
}

export function cancelWalletConnectPairing(): void {
  activeCancel?.();
}

export async function disconnectWalletConnect(provider: Eip1193): Promise<void> {
  const candidate = provider as EthereumProvider;
  const current = entry;
  const previous = disconnecting;
  const settled = (async () => {
    if (previous) await previous;
    if (current && await current.provider === candidate && entry === current) retireProvider(current);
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
