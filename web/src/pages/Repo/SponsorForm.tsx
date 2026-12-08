import { useId, useState, type FormEvent } from "react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useWallet } from "../../lib/WalletContext";
import {
  formatError,
  MIN_SPONSOR_INJ,
  sponsorWithEconomicModule,
  type AppConfig,
} from "../../lib/chain";
import type { Hex } from "viem";

export default function SponsorForm({
  cfg,
  addr,
  repoId,
}: {
  cfg: AppConfig;
  addr: string;
  repoId: Hex | null;
}) {
  const { connected, provider, openWalletModal, refreshBalance } = useWallet();
  const [token, setToken] = useState("INJ");
  const [amount, setAmount] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [txhash, setTxhash] = useState("");
  const [err, setErr] = useState("");

  const privacyNoticeId = useId();
  const statusId = useId();
  const isUsdc = token === "USDC";
  const isOwnRepo = connected?.address === addr;

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!connected || busy || isUsdc) return;
    setBusy(true);
    setErr("");
    setTxhash("");
    try {
      if (!connected.writable) throw new Error("Switch the wallet to Injective EVM testnet before writing.");
      if (!repoId) throw new Error("EVM repository has no stable repository ID");
      if (!provider) throw new Error(`${connected.label} not available`);
      const hash = await sponsorWithEconomicModule(provider, cfg, repoId, amount, message);
      setTxhash(hash);
      setMessage("");
      await refreshBalance();
    } catch (error) {
      console.error("[sponsor] failed:", error);
      setErr(formatError(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card sponsor-form">
      <div className="sponsor-form-title">Sponsor this repository</div>

      <form className="sponsor-fields" onSubmit={submit}>
        <div className="sponsor-payment">
          <Select
            value={token}
            disabled={busy}
            onValueChange={(nextToken) => {
              setToken(nextToken);
              setAmount("");
              setErr("");
            }}
          >
            <SelectTrigger
              aria-label="Sponsorship token"
              aria-describedby={isUsdc ? `${privacyNoticeId} ${statusId}` : privacyNoticeId}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="INJ">INJ</SelectItem>
              <SelectItem value="USDC">USDC</SelectItem>
            </SelectContent>
          </Select>
          <input
            className="field amount"
            type="text"
            inputMode="decimal"
            value={amount}
            placeholder={isUsdc ? "0.000001" : MIN_SPONSOR_INJ}
            onChange={(event) => setAmount(event.target.value)}
            aria-label={`Sponsorship amount in ${token}`}
            disabled={busy || isUsdc}
            required
          />
        </div>
        <input
          className="field sponsor-message"
          value={message}
          onChange={(event) => setMessage(event.target.value)}
          placeholder="message for the sponsor wall (optional)"
          maxLength={256}
          aria-label="sponsor message"
          disabled={busy || isUsdc}
        />
        {connected ? (
          <button type="submit" disabled={busy || isUsdc || !connected.writable}>
            {busy ? "signing…" : `Sponsor via ${connected.label}`}
          </button>
        ) : (
          <button type="button" onClick={openWalletModal} disabled={isUsdc}>Connect Wallet</button>
        )}
      </form>
      <p className="muted sponsor-status" id={privacyNoticeId}>
        USDC is only supported for private sponsorships.
      </p>
      {isUsdc ? (
        <p className="muted sponsor-status" id={statusId} role="status">
          USDC sponsorship is unavailable for this repository’s Suite. Select INJ to sponsor.
        </p>
      ) : connected && !connected.writable && (
        <p className="muted sponsor-status">Switch to Injective EVM testnet to write.</p>
      )}

      {isOwnRepo && (
        <p className="muted" style={{ marginTop: 8 }}>
          Note: this repo is owned by the connected wallet — you'd mostly be paying yourself
          (minus the platform fee).
        </p>
      )}
      {err && <div className="error" style={{ marginTop: 10 }} role="alert">{err}</div>}
      {txhash && (
        <div className="sponsor-ok" aria-live="polite">
          Sponsored! tx <code>{txhash.slice(0, 12)}…</code> — the split settled on-chain. Reload
          to see it on the wall.
        </div>
      )}
    </div>
  );
}
