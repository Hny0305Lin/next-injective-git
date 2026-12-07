import { useEffect, useMemo, useState } from "react";
import { HardDrive } from "lucide-react";
import { Link } from "react-router-dom";
import { PublicDirectoryHero } from "../components/PublicDirectoryHero";
import { useWallet } from "../lib/WalletContext";
import { configForSuite, listRefs, listRepos, loadConfig, resolveOwner, resolveRepo, type RepoInfo } from "../lib/chain";
import type { CidInfo } from "../lib/gitstore";

const fmtBytes = (n: number) =>
  n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(2)} MB`;

interface RepoCid extends CidInfo {
  ref: string;
  uri: string;
}

async function limitedParallel<T, R>(
  items: T[],
  fn: (t: T) => Promise<R>,
  concurrency = 5,
): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += concurrency) {
    const batch = items.slice(i, i + concurrency);
    results.push(...(await Promise.all(batch.map(fn))));
  }
  return results;
}

// IPFS block explorer: inspect any CID, or audit every packfile CID a repo
// references on-chain (reachability + size + git object count). Doubles as the
// pinning health check — red rows are CIDs no reachable node is serving.
export default function IpfsExplorer() {
  const cfg = useMemo(() => loadConfig(), []);
  const { address } = useWallet();
  const [cid, setCid] = useState("");
  const [one, setOne] = useState<CidInfo | null>(null);
  const [oneBusy, setOneBusy] = useState(false);

  const [repoRef, setRepoRef] = useState("");
  const [repoCids, setRepoCids] = useState<RepoCid[] | null>(null);
  const [repoBusy, setRepoBusy] = useState(false);
  const [err, setErr] = useState("");
  const [myRepos, setMyRepos] = useState<RepoInfo[]>([]);

  // when a wallet is connected, list its repos for one-click auditing
  useEffect(() => {
    if (!address) {
      setMyRepos([]);
      return;
    }
    listRepos(cfg, address).then(setMyRepos).catch(() => setMyRepos([]));
  }, [address, cfg]);

  const inspectOne = async () => {
    if (!cid.trim()) return;
    setOneBusy(true);
    setOne(null);
    setErr("");
    try {
      const { inspectCid } = await import("../lib/gitstore");
      setOne(await inspectCid(cfg, cid.trim()));
    } catch (e) {
      setErr(String(e instanceof Error ? e.message : e));
    } finally {
      setOneBusy(false);
    }
  };

  const runAudit = async (rawOwner: string, repo: string, directory?: string) => {
    setRepoBusy(true);
    setRepoCids(null);
    setErr("");
    try {
      const owner = await resolveOwner(cfg, rawOwner);
      const { suiteDirectory } = await resolveRepo(cfg, owner, repo, { suiteDirectory: directory });
      const refs = await listRefs(suiteDirectory ? configForSuite(cfg, suiteDirectory) : cfg, owner, repo);
      const seen = new Set<string>();
      const jobs: { ref: string; uri: string }[] = [];
      for (const r of refs) {
        for (const uri of r.pack_uris) {
          if (seen.has(uri)) continue;
          seen.add(uri);
          jobs.push({ ref: r.ref_name, uri });
        }
      }
      if (jobs.length === 0) {
        setRepoCids([]);
        return;
      }
      const { inspectCid } = await import("../lib/gitstore");
      const results = await limitedParallel(
        jobs,
        async (j) => ({ ...(await inspectCid(cfg, j.uri)), ref: j.ref, uri: j.uri }),
        5,
      );
      setRepoCids(results);
    } catch (e) {
      setErr(String(e instanceof Error ? e.message : e));
    } finally {
      setRepoBusy(false);
    }
  };

  const inspectRepo = () => {
    const parts = repoRef.trim().replace(/^(igit|inj):\/\//, "").split("/");
    if (parts.length < 2) {
      setErr("enter as owner/repo (owner may be an inj1… address or username)");
      return;
    }
    void runAudit(parts[0], parts[1]);
  };

  const alive = repoCids?.filter((c) => c.ok).length ?? 0;

  return (
    <div className="explorer">
      <PublicDirectoryHero variant="ipfs" />
      <div className="explorer-head">
        <h2>IPFS Explorer</h2>
      </div>
      <p className="muted">
        Packfiles are stored on IPFS and referenced on-chain. Gateway:{" "}
        <code className="mono">{cfg.ipfsGateway}</code> ·{" "}
        <Link to="/settings" className="muted">change</Link>
      </p>
      {err && <div className="error">{err}</div>}

      {address && (
        <div className="my-repos">
          <h2 className="explorer-sub">Your repos ({myRepos.length})</h2>
          {myRepos.length === 0 ? (
            <div className="muted small">no repos under your address yet.</div>
          ) : (
            <div className="repo-chips">
              {myRepos.map((r) => (
                <button
                  key={`${r.suite_directory}:${r.name}`}
                  className="repo-chip"
                  disabled={repoBusy}
                  onClick={() => {
                    setRepoRef(`${address}/${r.name}`);
                    void runAudit(address, r.name, r.suite_directory);
                  }}
                >
                  <HardDrive size={14} style={{ verticalAlign: "-2px" }} /> {r.name}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      <h2 className="explorer-sub">Inspect a CID</h2>
      <form className="explorer-search" onSubmit={(e) => { e.preventDefault(); inspectOne(); }}>
        <input
          className="field mono"
          name="cid"
          aria-label="CID"
          value={cid}
          onChange={(e) => setCid(e.target.value)}
          placeholder="ipfs://bafy… or a bare CID"
        />
        <button type="submit" disabled={oneBusy}>{oneBusy ? "…" : "Inspect"}</button>
      </form>
      {one && <CidCard c={one} gateway={cfg.ipfsGateway} />}

      <h2 className="explorer-sub">Audit a repo’s packfiles</h2>
      <p className="muted small">
        Lists every CID a repo references and checks the gateway can serve it — this is the pinning health view.
      </p>
      <form className="explorer-search" onSubmit={(e) => { e.preventDefault(); inspectRepo(); }}>
        <input
          className="field mono"
          name="repository"
          aria-label="Repository owner and name"
          value={repoRef}
          onChange={(e) => setRepoRef(e.target.value)}
          placeholder="owner/repo  (e.g. inj1sh4v…/demo-showcase)"
        />
        <button type="submit" disabled={repoBusy}>{repoBusy ? "checking…" : "Audit"}</button>
      </form>

      {repoCids && (
        <>
          <div className="muted small" style={{ margin: "6px 0" }}>
            {alive}/{repoCids.length} CIDs reachable via this gateway
          </div>
          <table className="explorer-table">
            <thead><tr><th>status</th><th>ref</th><th>CID</th><th>size</th><th>objects</th></tr></thead>
            <tbody>
              {repoCids.map((c) => (
                <tr key={c.uri}>
                  <td>{c.ok ? <span className="ok-tag">alive</span> : <span className="fail-tag">unreachable</span>}</td>
                  <td className="mono small">{c.ref.replace("refs/heads/", "").replace("refs/tags/", "tag:")}</td>
                  <td className="mono small">{c.cid.slice(0, 14)}…</td>
                  <td className="small">{c.ok ? fmtBytes(c.size) : "—"}</td>
                  <td className="small">{c.objectCount ?? (c.isPack ? "?" : "—")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </div>
  );
}

function CidCard({ c, gateway }: { c: CidInfo; gateway: string }) {
  const gw = gateway.replace(/\/+$/, "");
  return (
    <div className="card tx-card">
      <div className="tx-card-top">
        <code className="mono">{c.cid}</code>
        <span className={c.ok ? "ok-tag" : "fail-tag"}>{c.ok ? "reachable" : "unreachable"}</span>
      </div>
      {c.ok ? (
        <div className="tx-badges">
          <span className="kv">size <b>{fmtBytes(c.size)}</b></span>
          <span className="kv">git packfile <b>{c.isPack ? "yes" : "no"}</b></span>
          {c.isPack && <span className="kv">objects <b>{c.objectCount}</b></span>}
          {c.isPack && <span className="kv">pack v<b>{c.version}</b></span>}
          <a className="muted small" href={`${gw}/ipfs/${c.cid}`} target="_blank" rel="noreferrer">open on gateway ↗</a>
        </div>
      ) : (
        <div className="muted small">{c.error ?? "no reachable node is serving this CID"} — it may need pinning.</div>
      )}
    </div>
  );
}
