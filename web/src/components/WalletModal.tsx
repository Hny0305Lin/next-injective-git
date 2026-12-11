import { useEffect, useState } from "react";
import { Icon as IconifyIcon } from "@iconify/react/offline";
import { CircleAlert, ExternalLink, LoaderCircle, QrCode } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { isWalletInstalled, subscribeWalletProviders, SUPPORTED_WALLETS } from "../lib/wallet";
import { useWallet } from "../lib/WalletContext";
import { displayMaskedAddress } from "../lib/user-profile-wallets";
import "../lib/wallet-icons";
import { Alert, AlertDescription } from "./ui/alert";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./ui/dialog";
import "./WalletModal.css";

// A compact injected EVM wallet picker for Suite transactions.
export function WalletOptions({ onConnected: onClose, required = false }: { onConnected: () => void; required?: boolean }) {
  const {
    connect,
    connectWalletConnect,
    reconnectWalletRecord,
    connecting,
    error,
    notice,
    walletRecords,
    walletConnectConfigured,
    walletConnectPairing,
    walletConnectUri,
    cancelWalletConnect,
  } = useWallet();
  const [installed, setInstalled] = useState<Record<string, boolean>>({});
  const [scanComplete, setScanComplete] = useState(false);
  const [showWalletConnect, setShowWalletConnect] = useState(false);

  const [connectionId, setConnectionId] = useState("");
  const [connectionSucceeded, setConnectionSucceeded] = useState(false);

  const close = () => {
    // Cancellation is a no-op when no pairing is active and avoids a stale
    // render allowing a just-started pairing to outlive the dialog.
    cancelWalletConnect();
    setShowWalletConnect(false);
    onClose();
  };

  const openWalletConnect = () => {
    setConnectionId(crypto.randomUUID());
    setShowWalletConnect(true);
    void connectWalletConnect().then((ok) => {
      if (ok) setConnectionSucceeded(true);
    });
  };

  // extensions inject asynchronously; re-scan briefly after mount
  useEffect(() => {
    const scan = () => {
      const map: Record<string, boolean> = {};
      for (const w of SUPPORTED_WALLETS) map[w.id] = isWalletInstalled(w.id);
      setInstalled(map);
    };
    const unsubscribe = subscribeWalletProviders(scan);
    scan();
    const t = setInterval(scan, 400);
    const complete = setTimeout(() => setScanComplete(true), 700);
    const stop = setTimeout(() => clearInterval(t), 3000);
    return () => {
      unsubscribe();
      clearInterval(t);
      clearTimeout(complete);
      clearTimeout(stop);
    };
  }, []);

  useEffect(() => () => cancelWalletConnect(), [cancelWalletConnect]);

  useEffect(() => {
    if (required && walletConnectPairing) setShowWalletConnect(true);
  }, [required, walletConnectPairing]);

  useEffect(() => {
    if (connectionSucceeded && !notice) close();
  }, [close, connectionSucceeded, notice]);

  return (
    <div>
        {showWalletConnect ? (
          <div className="walletconnect-panel">
            <div className="walletconnect-copy">
              <span className="walletconnect-kicker">EVM mobile wallet</span>
              <b>Scan with a supported EVM wallet</b>
              <span className="muted">Use a WalletConnect wallet that supports Injective EVM testnet (chain 1439).</span>
            </div>
            <div className="walletconnect-qr" aria-live="polite">
              {walletConnectUri ? (
                <QRCodeSVG value={walletConnectUri} size={216} level="M" marginSize={4} title="WalletConnect pairing QR code" />
              ) : walletConnectPairing ? (
                <div className="walletconnect-loading"><LoaderCircle size={28} className="spin" /><span>Waiting for a secure pairing code…</span></div>
              ) : (
                <div className="walletconnect-loading"><CircleAlert size={28} /><span>Pairing is unavailable. Try again.</span></div>
              )}
            </div>
            <div className="walletconnect-compatibility" role="note">
              <CircleAlert size={15} />
              <span>Keplr Mobile does not currently list chain 1439 for EVM WalletConnect, so this QR cannot connect in Keplr.</span>
            </div>
            <Button variant="outline" onClick={() => { cancelWalletConnect(); setShowWalletConnect(false); }}>{walletConnectPairing ? "Cancel pairing" : "Back to wallets"}</Button>
            {error && connectionId && <Alert variant="destructive"><AlertDescription>{error} · Request ID {connectionId}</AlertDescription></Alert>}
            {notice && <Alert role="status"><AlertDescription>{notice}</AlertDescription></Alert>}
          </div>
        ) : (
          <>
            <div className="modal-sub muted">
              {required ? "Choose a saved wallet to reauthorize this page, or connect another wallet." : "Connect an EVM wallet on Igit to interact with the network."}
            </div>
            {required && walletRecords.length > 0 && (
              <div className="wallet-reconnect-list" aria-label="Saved wallet records">
                {walletRecords.map((record) => (
                  <Button key={record.id} variant="outline" disabled={connecting}
                    onClick={async () => {
                      setConnectionId(crypto.randomUUID());
                      if (await reconnectWalletRecord(record.id)) setConnectionSucceeded(true);
                    }}>
                    {record.sourceLabel} · {displayMaskedAddress(record)}
                    {walletRecords.filter((candidate) => candidate.sourceId === record.sourceId
                      && candidate.addressPrefix === record.addressPrefix
                      && candidate.addressSuffix === record.addressSuffix).length > 1
                      && ` · Record ${record.id.slice(-4)}`}
                    {connecting && <LoaderCircle size={14} className="spin" />}
                  </Button>
                ))}
              </div>
            )}
            <div className="walletconnect-entry">
              <Button
                variant="outline"
                className="walletconnect-trigger"
                onClick={openWalletConnect}
                disabled={!walletConnectConfigured || connecting}
                title={walletConnectConfigured ? "Connect an EVM mobile wallet that supports chain 1439" : "Set VITE_WALLETCONNECT_PROJECT_ID to enable WalletConnect"}
              >
                <QrCode size={17} />
                <IconifyIcon className="walletconnect-trigger-brand" icon="thesvg-color:walletconnect" width={20} height={20} aria-hidden="true" />
                <span>Scan with WalletConnect</span>
              </Button>
              {!walletConnectConfigured && <span className="walletconnect-config muted">WalletConnect is not configured for this site.</span>}
            </div>
            {scanComplete && !Object.values(installed).some(Boolean) && (
              <div className="wallet-empty" role="status">
                <CircleAlert size={16} />
                <span>No supported EVM wallet was detected in this browser. Open iGit in Chrome or Brave where your wallet extension is installed and enabled.</span>
              </div>
            )}
            <div className="wallet-list">
              {SUPPORTED_WALLETS.map((w) => {
                const ok = installed[w.id];
                return (
                  <div className="wallet-row" key={w.id}>
                    <span className="wallet-ic" aria-hidden="true">
                      {w.icon.includes(":") ? <IconifyIcon icon={w.icon} width={24} height={24} /> : w.icon}
                    </span>
                    <span className="wallet-name">
                      {w.label}
                      <span className="wallet-kind muted">EVM</span>
                    </span>
                    {ok ? (
                      <Button
                        aria-label={`Connect ${w.label}`}
                        disabled={connecting}
                        onClick={async () => {
                          setConnectionId(crypto.randomUUID());
                          if (await connect(w.id)) setConnectionSucceeded(true);
                        }}
                      >
                        {connecting ? "…" : "Connect"}
                      </Button>
                    ) : (
                      <a className="wallet-install" href={w.installUrl} target="_blank" rel="noreferrer">
                        Install <ExternalLink size={13} />
                      </a>
                    )}
                  </div>
                );
              })}
            </div>
            {error && connectionId && <Alert variant="destructive"><AlertDescription>{error} · Request ID {connectionId}</AlertDescription></Alert>}
            {notice && <Alert role="status"><AlertDescription>{notice}</AlertDescription></Alert>}
          </>
        )}
    </div>
  );
}

export function WalletModal({ onClose, required = false }: { onClose: () => void; required?: boolean }) {
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !required) onClose(); }}>
      <DialogContent className="wallet-modal sm:max-w-md">
        <DialogTitle>{required ? "Wallet authorization required" : "Connect a wallet"}</DialogTitle>
        <DialogDescription className={required ? "wallet-required-description" : "sr-only"}>
          {required
            ? "Writing is paused on this page. Reauthorize a wallet to resume."
            : "Select an EVM wallet or pair a mobile wallet with WalletConnect."}
        </DialogDescription>
        <WalletOptions onConnected={onClose} required={required} />
      </DialogContent>
    </Dialog>
  );
}
