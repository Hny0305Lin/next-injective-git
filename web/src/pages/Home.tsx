import {
  CircleDot,
  GitBranch,
  Plus,
  Search,
} from "lucide-react";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { suiteRepositoryPath } from "../lib/repository-path";
import { formatError } from "../lib/errors";
import { isSuiteDirectoryConfigured, type AppConfig } from "../lib/profile";
import type { RepoInfo } from "../lib/registry";
import { timeAgo } from "../lib/utils";
import { useWallet } from "../lib/WalletContext";
import { ContractTypeBadge } from "../components/ContractTypeBadge";
import { PublicDirectoryHero } from "../components/PublicDirectoryHero";

export default function Home({ cfg }: { cfg: AppConfig }) {
  const { address, connected, openWalletModal } = useWallet();
  const [repos, setRepos] = useState<RepoInfo[] | null>(null);
  const [repoFilter, setRepoFilter] = useState("");
  const [err, setErr] = useState("");
  const suiteConfigured = isSuiteDirectoryConfigured(cfg.suiteDirectory);

  useEffect(() => {
    setErr("");
    if (!address || !suiteConfigured) {
      setRepos([]);
      return;
    }
    let cancelled = false;
    setRepos(null);
    (async () => {
      try {
        const [{ resolveOwner }, { listRepos }] = await Promise.all([
          import("../lib/modules"),
          import("../lib/registry"),
        ]);
        if (cancelled) return;
        const owner = await resolveOwner(cfg, address);
        if (cancelled) return;
        const nextRepos = await listRepos(cfg, owner);
        if (!cancelled) setRepos(nextRepos);
      } catch (error) {
        if (cancelled) return;
        console.error("[repositories] load failed:", error);
        setErr(formatError(error));
      }
    })();
    return () => { cancelled = true; };
  }, [address, cfg, suiteConfigured]);

  const normalizedFilter = repoFilter.trim().toLowerCase();
  const filtered = normalizedFilter
    ? (repos ?? []).filter((repo) =>
        repo.name.toLowerCase().includes(normalizedFilter) ||
        (repo.description ?? "").toLowerCase().includes(normalizedFilter),
      )
    : repos ?? [];

  return (
    <div className="dashboard-page">
      <PublicDirectoryHero variant="dashboard" />
      <div className="page-heading">
        <div>
          <h2>{address ? "Your repositories" : "Dashboard"}</h2>
          <p>Browse repositories and resolve IPFS objects.</p>
        </div>
        {connected?.writable ? (
          <Link className="page-heading-action" to="/new"><Plus size={14} /> New repository</Link>
        ) : (
          <button className="page-heading-action" type="button" onClick={openWalletModal} title={address ? "Connect to Injective EVM testnet to create a repository" : "Connect a wallet to create a repository"}><Plus size={14} /> New repository</button>
        )}
      </div>

      <div className="overview-strip" aria-label="Workspace overview">
        <div className="overview-item">
          <span><GitBranch size={15} /> Repositories</span>
          <strong>{repos?.length ?? (address ? "-" : 0)}</strong>
        </div>
        <div className="overview-item">
          <span><CircleDot size={15} /> Network</span>
          <strong className={`status-value${suiteConfigured ? "" : " warning"}`}>
            <i /> {suiteConfigured ? "Injective" : "Setup needed"}
          </strong>
        </div>
      </div>

      <Link to="/discover" className="discover-entry-card card">
        <span className="discover-entry-icon"><GitBranch size={17} aria-hidden="true" /></span>
        <span><strong>Explore repositories</strong><small>Browse public EVM Suite repositories without connecting a wallet.</small></span>
        <span aria-hidden="true">→</span>
      </Link>

      {err && <div className="error" role="alert">{err}</div>}

      <section className="dashboard-main" aria-labelledby="repositories-title">
        <div className="section-heading">
          <div>
            <h2 id="repositories-title">{address ? "Repositories" : "Workspace"}</h2>
            <p>{address ? `${filtered.length} visible repositories` : "Connect a wallet to load your workspace."}</p>
          </div>
        </div>

        {address && (
          <div className="dash-search">
            <Search size={15} aria-hidden="true" />
            <input
              className="field"
              value={repoFilter}
              onChange={(event) => setRepoFilter(event.target.value)}
              placeholder="Find a repository..."
              aria-label="Find a repository"
            />
          </div>
        )}

        {address && !repos && !err && (
          <div className="surface-panel empty-state">
            <div className="spinner" aria-live="polite">Loading repositories...</div>
          </div>
        )}

        {!address && (
          <div className="surface-panel empty-state">
            <GitBranch size={22} />
            <h3>Connect your workspace</h3>
            <p>Connect a wallet to see your repositories, or inspect public activity on the chain.</p>
          </div>
        )}

        {repos && repos.length === 0 && address && !suiteConfigured && (
          <div className="surface-panel empty-state">
            <GitBranch size={22} />
            <h3>Repository data is not configured</h3>
            <p>Connect remains available, but repository reads require a verified EVM Suite.</p>
            <Link to="/settings" className="btn">Configure Suite</Link>
          </div>
        )}

        {repos && repos.length === 0 && address && suiteConfigured && (
          <div className="surface-panel empty-state">
            <GitBranch size={22} />
            <h3>No repositories yet</h3>
            <p>Create a repository here, then use the CLI to push its first Git content.</p>
            <Link className="btn" to="/new">Create repository</Link>
          </div>
        )}

        {filtered.length > 0 && (
          <div className="surface-panel repo-list">
            {filtered.map((repo) => (
              <div className="repo-list-item" key={`${repo.suite_directory}:${repo.name}`}>
                <div className="repo-list-icon"><GitBranch size={15} /></div>
                <div className="repo-list-content">
                  <h3>
                    <Link to={suiteRepositoryPath(repo.owner, repo.name, repo.suite_version, repo.suite_directory)}>{repo.name}</Link>
                    <ContractTypeBadge kind="evm-v2" suiteVersion={repo.suite_version} />
                    <span className={`badge ${repo.moderation_status}`}>{repo.moderation_status}</span>
                    {repo.forked_from && <span className="badge">fork</span>}
                  </h3>
                  <div className="meta muted">
                    {repo.description || <i>No description</i>}
                    <span>Default <code>{repo.default_branch}</code></span>
                    <span>Updated {timeAgo(repo.updated_at)}</span>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
