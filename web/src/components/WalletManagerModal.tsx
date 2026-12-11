import { useState, type CSSProperties } from "react";
import { Heart, LoaderCircle, QrCode, Trash2, WalletCards } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { recentAuthorizationCount, walletAvatarSeed, displayMaskedAddress } from "../lib/user-profile-wallets";
import { useWallet } from "../lib/WalletContext";
import { WALLETCONNECT_ID } from "../lib/walletconnect";
import { Alert, AlertDescription } from "./ui/alert";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./ui/dialog";

export function WalletManagerModal({ onClose }: { onClose: () => void }) {
  const {
    walletRecords,
    connected,
    connecting,
    error,
    notice,
    walletConnectPairing,
    walletConnectUri,
    cancelWalletConnect,
    reconnectWalletRecord,
    removeWalletRecord,
    cancelWalletFavorite,
  } = useWallet();
  const [pendingRecord, setPendingRecord] = useState("");

  const reconnect = async (recordId: string) => {
    setPendingRecord(recordId);
    try {
      await reconnectWalletRecord(recordId);
    } finally {
      setPendingRecord("");
    }
  };

  const remove = async (recordId: string) => {
    setPendingRecord(recordId);
    try {
      await removeWalletRecord(recordId);
    } finally {
      setPendingRecord("");
    }
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="wallet-manager-modal sm:max-w-xl">
        <DialogTitle>Wallets in this browser</DialogTitle>
        <DialogDescription>Reconnect a wallet, scan a new WalletConnect session, or remove its iGit recovery record.</DialogDescription>
        <div className="wallet-manager-list">
          {walletRecords.length === 0 ? (
            <div className="wallet-manager-empty"><WalletCards size={22} /><span>No wallet records yet.</span></div>
          ) : [...walletRecords].sort((left, right) => right.lastAuthorizedAt - left.lastAuthorizedAt).map((record) => {
            const seed = walletAvatarSeed(record);
            const isConnected = connected?.id === record.sourceId
              && connected.address.startsWith(record.addressPrefix)
              && connected.address.endsWith(record.addressSuffix);
            const busy = connecting || pendingRecord === record.id;
            return (
              <article className="wallet-manager-row" key={record.id}>
                <div className="wallet-manager-avatar" style={{ "--wallet-avatar-hue": seed % 360 } as CSSProperties} aria-hidden="true">
                  <span>{record.sourceLabel.slice(0, 1).toUpperCase()}</span>
                </div>
                <div className="wallet-manager-detail">
                  <div className="wallet-manager-heading">
                    <strong>{record.sourceLabel}</strong>
                {walletRecords.filter((candidate) => candidate.sourceId === record.sourceId
                      && candidate.addressPrefix === record.addressPrefix && candidate.addressSuffix === record.addressSuffix).length > 1 && (
                      <span className="wallet-manager-record-index">Record {record.id.slice(-4)}</span>
                    )}
                    {record.favorite && <span className="wallet-manager-favorite"><Heart size={12} fill="currentColor" /> Frequent</span>}
                    {isConnected && <span className="wallet-manager-current">Active here</span>}
                  </div>
                  <code className="wallet-manager-address">{displayMaskedAddress(record)}</code>
                  <span className="wallet-manager-count">{recentAuthorizationCount(record)} authorizations in the last 30 days</span>
                </div>
                <div className="wallet-manager-actions">
                  <Button variant="outline" size="sm" disabled={busy} onClick={() => void reconnect(record.id)}>
                    {busy ? <LoaderCircle size={14} className="spin" /> : record.sourceId === WALLETCONNECT_ID ? <QrCode size={14} /> : <WalletCards size={14} />}
                    {record.sourceId === WALLETCONNECT_ID ? "Rescan" : "Reauthorize"}
                  </Button>
                  {record.favorite && (
                    <Button variant="ghost" size="sm" disabled={busy} onClick={() => cancelWalletFavorite(record.id)}>
                      <Heart size={14} /> Cancel favorite
                    </Button>
                  )}
                  <Button variant="ghost" size="sm" disabled={busy} onClick={() => void remove(record.id)} aria-label={`Remove ${record.sourceLabel} wallet record`}>
                    <Trash2 size={14} /> Remove
                  </Button>
                </div>
              </article>
            );
          })}
        </div>
        {walletConnectPairing && (
          <div className="wallet-manager-qr" aria-live="polite">
            {walletConnectUri
              ? <QRCodeSVG value={walletConnectUri} size={196} level="M" marginSize={4} title="WalletConnect pairing QR code" />
              : <span><LoaderCircle size={16} className="spin" /> Waiting for a secure pairing code…</span>}
            <Button variant="outline" size="sm" onClick={cancelWalletConnect}>Cancel pairing</Button>
          </div>
        )}
        {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
        {notice && <Alert role="status"><AlertDescription>{notice}</AlertDescription></Alert>}
      </DialogContent>
    </Dialog>
  );
}
