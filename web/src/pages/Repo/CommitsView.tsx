import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { GitCommit } from "lucide-react";
import { useLoadedRef } from "./useRepoViews";
import { RefSelect } from "./RefSelect";
import type { AppConfig, RefInfo } from "../../lib/chain";
import type { RepoStore, CommitMeta } from "../../lib/gitstore";

export default function CommitsView({
  cfg,
  store,
  refs,
  current,
  base,
  search,
}: {
  cfg: AppConfig;
  store: RepoStore;
  refs: RefInfo[];
  current: RefInfo;
  base: string;
  search: string;
}) {
  const nav = useNavigate();
  const { ready, status, err } = useLoadedRef(cfg, store, current);
  const [commits, setCommits] = useState<CommitMeta[] | null>(null);

  useEffect(() => {
    if (!ready) return;
    setCommits(null);
    store.log(current.commit_sha).then(setCommits).catch(() => setCommits([]));
  }, [ready, current.commit_sha, store]);

  return (
    <div>
      <div className="toolbar">
        <RefSelect refs={refs} value={current.ref_name} onChange={(ref) => nav(`${base}/commits/${encodeURIComponent(ref)}${search}`)} />
      </div>
      {err && <div className="error" role="alert">{err}</div>}
      {!commits && !err && (
        <div className="spinner" aria-live="polite">{status || "reconstructing history…"}</div>
      )}
      {commits && commits.length === 0 && (
        <div className="muted" style={{ padding: "16px 0" }}>no commits yet.</div>
      )}
      {commits && commits.length > 0 && (
        <div className="filelist">
          <div className="row head-row">
            <span style={{ width: 16, flexShrink: 0 }} />
            <span style={{ flex: 1 }}>Message</span>
            <span className="muted-cell">Author</span>
            <span className="muted-cell">Date</span>
          </div>
          {commits.map((c) => {
            const msg = c.message.split("\n")[0];
            const truncated = msg.length > 72 ? msg.slice(0, 72) + "…" : msg;
            const dateStr = c.timestamp ? new Date(c.timestamp * 1000).toLocaleString() : "";
            return (
              <Link className="row" key={c.oid} to={`${base}/commit/${c.oid}${search}`}>
                <span className="icon"><GitCommit size={14} /></span>
                <span className="name ellipsis" style={{ flex: 1 }} title={msg}>{truncated}</span>
                <span className="muted-cell">{c.author}</span>
                <span className="muted-cell" style={{ maxWidth: 160 }}>{dateStr}</span>
              </Link>
            );
          })}
        </div>
      )}
    </div>
  );
}
