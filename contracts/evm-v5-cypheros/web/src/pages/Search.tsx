import { suiteRepositoryPath } from "../lib/repository-path";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { Activity, Archive as ArchiveIcon, BookOpen, ChevronDown, ExternalLink, Gauge, GitFork, HardDrive, LayoutDashboard, LoaderCircle, Map as MapIcon, Settings as SettingsIcon, User } from "lucide-react";
import {
  repoIndexLocatorKey,
  repoIndexShared,
  resolveEntryTarget,
  searchRepoEntries,
  type RepoIndexEntry,
  type RepoIndexStatus,
} from "../lib/repo-index";
import { ContractTypeBadge } from "../components/ContractTypeBadge";
import { resolveRepo } from "../lib/registry";
import { matchPageSuggestion, type PageSuggestion } from "../lib/search";
import { parseSearchScope, type SearchScope } from "../lib/search-prefix";
import { recordSearchHistory } from "../lib/search-history";
import {
  formatCosmWasmV1Error,
  listCosmWasmV1Repos,
  prepareCosmWasmV1Snapshot,
  resolveCosmWasmV1Owner,
} from "../lib/cosmwasm-v1";
import { addressUsername, listRepos, loadConfig, resolveOwner, timeAgo, type RepoInfo } from "../lib/chain";
import { truncateAddress } from "../lib/utils";
import "./Search.css";

/** One repository row contributed by a resolved owner query. */
interface OwnerRepoRow {
  owner: string;
  name: string;
  status: number;
  suiteVersion: number;
  suiteDirectory: string;
}

interface OwnerMatch {
  address: string;
  alias: string | null;
  repos: OwnerRepoRow[];
}

type ArchiveState =
  | { phase: "idle" }
  | { phase: "loading" }
  | { phase: "done"; repos: RepoInfo[]; owner: string | null }
  | { phase: "error"; message: string };

/** Rendered state cached per query so returning from a repository page is instant. */
interface SearchSnapshot {
  ownerMatch: OwnerMatch | null;
  exact: Pick<RepoInfo, "owner" | "name" | "suite_version" | "suite_directory"> | null;
  archive: ArchiveState;
  archiveOpen: boolean;
  savedAt: number;
}

const SEARCH_SNAPSHOT_TRUST_MS = 10 * 60_000;
const SEARCH_SNAPSHOT_LIMIT = 20;
const searchSnapshots = new Map<string, SearchSnapshot>();

function statusName(status: number): "active" | "frozen" | "delisted" {
  return status === 1 ? "frozen" : status === 2 ? "delisted" : "active";
}

function moderationToStatus(moderation: string): number {
  return moderation === "frozen" ? 1 : moderation === "delisted" ? 2 : 0;
}

const SUGGESTION_ICONS: Record<string, typeof LayoutDashboard> = {
  Dashboard: LayoutDashboard,
  Monitor: Gauge,
  MapMonitor: MapIcon,
  Activity: Activity,
  "Discover repositories": GitFork,
  IPFS: HardDrive,
  "Suite v1 archive": ArchiveIcon,
  Settings: SettingsIcon,
  Docs: BookOpen,
};

/**
 * Filter index entries for a qualifier-scoped query (`user:` / `repo:`
 * prefixes). Unlike the plain ranked search, scoped queries keep the
 * qualifier semantics: user scopes match the owner (plus optional name
 * keywords), repo scopes match repository names — owner/name supported.
 */
function scopedRepoEntries(entries: readonly RepoIndexEntry[], scope: SearchScope, limit: number): RepoIndexEntry[] {
  const value = scope.value.trim().toLowerCase();
  const keywords = scope.keywords.trim().toLowerCase();
  const visible = entries.filter((entry) => entry.status !== 2);
  let matched: RepoIndexEntry[];
  if (scope.kind === "user") {
    const byOwner = visible.filter((entry) => entry.owner.toLowerCase().includes(value));
    matched = keywords
      ? byOwner.filter((entry) => entry.name.toLowerCase().includes(keywords))
      : byOwner;
  } else {
    const slash = value.indexOf("/");
    if (slash > 0) {
      const owner = value.slice(0, slash);
      const name = value.slice(slash + 1);
      matched = visible.filter(
        (entry) => entry.owner.toLowerCase().includes(owner) && entry.name.toLowerCase().includes(name),
      );
    } else {
      const tokens = [value, ...keywords.split(/\s+/).filter(Boolean)];
      matched = visible.filter((entry) => tokens.every((token) => entry.name.toLowerCase().includes(token)));
    }
  }
  return matched
    .sort((left, right) => right.createdBlock - left.createdBlock || left.name.localeCompare(right.name))
    .slice(0, limit);
}

/**
 * GitHub-style repository search page: /search?q=<term>&type=repositories.
 * Results come from the client-side index (chain head events, history walk,
 * absorbed owner listings, and the public explorer fallback) plus the
 * repositories of a resolved owner/username; opening a result always
 * re-resolves it on-chain. V1 archive matches expand inline below.
 */
export default function SearchPage() {
  const [params] = useSearchParams();
  const nav = useNavigate();
  const query = (params.get("q") ?? "").trim();
  // Qualifier prefixes (`user:` / `repo:`) scope the whole page; plain
  // queries keep their exact previous behavior.
  const scope = parseSearchScope(query);
  // Text used for the owner/username and exact owner/name probes; null when
  // a repo-scoped query without a slash must not probe owners at all.
  const probeText = scope
    ? scope.kind === "user"
      ? scope.value
      : scope.value.includes("/")
        ? scope.value
        : null
    : query;
  // Text the V1 archive section resolves against.
  const archiveText = scope
    ? scope.kind === "user"
      ? scope.keywords
        ? `${scope.value}/${scope.keywords}`
        : scope.value
      : scope.value.includes("/")
        ? scope.value
        : `${scope.value}${scope.keywords ? ` ${scope.keywords}` : ""}`.trim()
    : query;
  const cfg = useMemo(() => loadConfig(), []);
  const [status, setStatus] = useState<RepoIndexStatus | null>(null);
  const snapshotKey = `${repoIndexShared(cfg).key}:${query}`;
  const boot = query ? searchSnapshots.get(snapshotKey) : undefined;
  const bootFresh = boot !== undefined && Date.now() - boot.savedAt < SEARCH_SNAPSHOT_TRUST_MS;
  const [ownerMatch, setOwnerMatch] = useState<OwnerMatch | null>(bootFresh ? boot.ownerMatch : null);
  const [exact, setExact] = useState<Pick<RepoInfo, "owner" | "name" | "suite_version" | "suite_directory"> | null>(bootFresh ? boot.exact : null);
  const [probing, setProbing] = useState(false);
  const [opening, setOpening] = useState<string | null>(null);
  const [archiveOpen, setArchiveOpen] = useState(bootFresh ? boot.archiveOpen : false);
  const [archive, setArchive] = useState<ArchiveState>(bootFresh ? boot.archive : { phase: "idle" });

  const firstRun = useRef(true);

  useEffect(() => {
    const indexer = repoIndexShared(cfg);
    setStatus(indexer.getStatus());
    const unsubscribe = indexer.subscribe(setStatus);
    indexer.ensureStarted();
    void indexer.ensureExplorerIndexed().catch(() => undefined);
    return unsubscribe;
  }, [cfg]);

  useEffect(() => {
    // Returning from a repository page restores the cached snapshot instantly
    // and revalidates in the background; a changed query restores or clears.
    if (firstRun.current) {
      firstRun.current = false;
    } else {
      const cached = searchSnapshots.get(snapshotKey);
      const fresh = cached !== undefined && Date.now() - cached.savedAt < SEARCH_SNAPSHOT_TRUST_MS;
      setOwnerMatch(fresh ? cached.ownerMatch : null);
      setExact(fresh ? cached.exact : null);
      setArchiveOpen(fresh ? cached.archiveOpen : false);
      setArchive(fresh ? cached.archive : { phase: "idle" });
    }
    if (!query) return;
    // A repo-scoped query without a slash matches repository names only:
    // skip the owner/username and exact-repository probes entirely.
    if (probeText === null) return;
    let cancelled = false;
    const slash = probeText.indexOf("/");
    setProbing(true);
    void (async () => {
      try {
        if (slash > 0 && slash < probeText.length - 1) {
          const ownerPart = probeText.slice(0, slash);
          const namePart = probeText.slice(slash + 1);
          try {
            const resolved = await resolveRepo(cfg, ownerPart, namePart);
            if (!cancelled) setExact(resolved.info);
          } catch {
            // Not an exact repository; fall through to keyword results.
          }
          return;
        }
        if (slash >= 0) return;
        const address = await resolveOwner(cfg, probeText);
        const alias = probeText.toLowerCase().startsWith("inj1")
          ? await addressUsername(cfg, address).catch(() => null)
          : probeText;
        const repos = await listRepos(cfg, address);
        if (cancelled) return;
        // A resolved owner enriches the index with their repositories.
        repoIndexShared(cfg).absorbOwnerRepos(repos);
        if (!cancelled) {
          setOwnerMatch({
            address,
            alias,
            repos: repos.map((repo) => ({
              owner: repo.owner,
              name: repo.name,
              status: moderationToStatus(repo.moderation_status),
              suiteVersion: repo.suite_version != null ? Number(repo.suite_version) : 4,
              suiteDirectory: repo.suite_directory ?? cfg.suiteDirectory,
            })),
          });
        }
      } catch {
        // Not an address or registered username.
      } finally {
        if (!cancelled) setProbing(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [query, cfg, probeText, snapshotKey]);

  // The V1 archive section expands in place: results load below the EVM
  // results without ever navigating to the archive pages.
  useEffect(() => {
    if (!archiveOpen || !archiveText) return;
    let cancelled = false;
    setArchive((previous) => (previous.phase === "idle" ? { phase: "loading" } : previous));
    void (async () => {
      try {
        await prepareCosmWasmV1Snapshot();
        const slash = archiveText.indexOf("/");
        const ownerPart = slash > 0 ? archiveText.slice(0, slash) : archiveText;
        const namePart = slash > 0 ? archiveText.slice(slash + 1) : "";
        let owner: string;
        try {
          owner = await resolveCosmWasmV1Owner(ownerPart);
        } catch {
          if (!cancelled) setArchive({ phase: "done", repos: [], owner: null });
          return;
        }
        const repos = await listCosmWasmV1Repos(owner);
        if (cancelled) return;
        const needle = namePart.trim().toLowerCase();
        const filtered = needle
          ? repos.filter((repo) => repo.name.toLowerCase().includes(needle))
          : repos;
        if (!cancelled) setArchive({ phase: "done", repos: filtered, owner });
      } catch (cause) {
        if (!cancelled) setArchive({ phase: "error", message: formatCosmWasmV1Error(cause, "owner") });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [archiveOpen, archiveText]);

  // An explicit qualifier prefix means the user already chose a direction;
  // app-page suggestions stay out of the way for scoped queries.
  const pageSuggestion = useMemo<PageSuggestion | null>(
    () => (scope ? null : matchPageSuggestion(query)),
    [query, scope],
  );

  const results = useMemo(() => {
    if (!query) return [];
    const hits = scope
      ? scopedRepoEntries(repoIndexShared(cfg).entries, scope, 50)
      : searchRepoEntries(repoIndexShared(cfg).entries, query, 50);
    const seen = new Set(hits.map(repoIndexLocatorKey));
    const ownerRows: RepoIndexEntry[] = [];
    for (const repo of ownerMatch?.repos ?? []) {
      if (scope) {
        // Owner listings only enrich user-scoped queries; repo scopes match
        // repository names and never resolve an owner on their own.
        if (scope.kind !== "user") continue;
        if (!repo.owner.toLowerCase().includes(scope.value.trim().toLowerCase())) continue;
        const keywords = scope.keywords.trim().toLowerCase();
        if (keywords && !repo.name.toLowerCase().includes(keywords)) continue;
      }
      const key = repoIndexLocatorKey(repo);
      if (seen.has(key)) continue;
      seen.add(key);
      ownerRows.push({
        repoId: null,
        suiteDirectory: repo.suiteDirectory,
        suiteVersion: repo.suiteVersion,
        owner: repo.owner,
        name: repo.name,
        status: repo.status,
        blockNumber: -1,
        logIndex: -1,
        createdBlock: 0,
      });
    }
    return [...hits, ...ownerRows];
  }, [query, cfg, status, ownerMatch, scope]);

  // Loading is shown as a rotating border on the results area instead of a
  // loose spinner widget.
  const resultsLoading = probing || (status?.building ?? false) || opening !== null;

  useEffect(() => {
    if (!query || probing) return;
    if (archiveOpen && archive.phase === "loading") return;
    if (searchSnapshots.size >= SEARCH_SNAPSHOT_LIMIT) {
      const oldest = searchSnapshots.keys().next().value;
      if (oldest !== undefined) searchSnapshots.delete(oldest);
    }
    searchSnapshots.set(snapshotKey, { ownerMatch, exact, archive, archiveOpen, savedAt: Date.now() });
  }, [query, snapshotKey, ownerMatch, exact, archive, archiveOpen, probing]);

  const open = async (entry: RepoIndexEntry) => {
    setOpening(entry.repoId ? `${entry.suiteDirectory}:${entry.repoId}` : repoIndexLocatorKey(entry));
    const { owner, name } = await resolveEntryTarget(cfg, entry);
    // Opened repositories feed the global search box's Repos section.
    recordSearchHistory("repos", `${owner}/${name}`);
    setOpening(null);
    nav(suiteRepositoryPath(owner, name, entry.suiteVersion, entry.suiteDirectory));
  };

  return (
    <div className="search-page">
      <div className="search-page-head">
        <h1>Search</h1>
        <span className="muted">
          repositories matching <code>{query || "(empty)"}</code>
        </span>
        {scope && (
          <span className="muted small">
            scoped to {scope.kind === "user" ? "owner" : "repositories"} <code>{scope.value}</code>
            {scope.keywords && <> · keywords <code>{scope.keywords}</code></>}
          </span>
        )}
        {resultsLoading && (
          <span className="search-page-loading" role="status" aria-live="polite">
            <LoaderCircle size={12} className="animate-spin" aria-hidden="true" />
            Searching...
          </span>
        )}
      </div>

      {pageSuggestion && (() => {
        const SuggestIcon = SUGGESTION_ICONS[pageSuggestion.label] ?? LayoutDashboard;
        if (pageSuggestion.href) {
          return (
            <a
              className="card search-exact-card search-docs-card"
              href={pageSuggestion.href}
              target="_blank"
              rel="noreferrer"
            >
              <SuggestIcon size={15} aria-hidden="true" />
              <span>
                Looking for <b>{pageSuggestion.label}</b>? <span className="muted small">{pageSuggestion.href}</span>
              </span>
              <ExternalLink size={13} aria-hidden="true" />
            </a>
          );
        }
        const to = pageSuggestion.to;
        if (!to) return null;
        return (
          <button
            type="button"
            className="card search-exact-card"
            onClick={() => nav(to)}
          >
            <SuggestIcon size={15} aria-hidden="true" />
            <span>
              Did you mean <b>{pageSuggestion.label}</b>?
            </span>
          </button>
        );
      })()}

      {exact && (
        <button
          type="button"
          className="card search-exact-card"
          onClick={() => nav(suiteRepositoryPath(exact.owner, exact.name, exact.suite_version, exact.suite_directory))}
        >
          <GitFork size={15} aria-hidden="true" />
          <span>
            Jump to <b>{truncateAddress(exact.owner, 12)}/{exact.name}</b>
          </span>
        </button>
      )}

      {ownerMatch && (
        <Link
          className="card search-owner-card"
          to={`/${encodeURIComponent(ownerMatch.address)}`}
          onClick={() => {
            // Visited owners feed the global search box's Owners section.
            recordSearchHistory("owners", `user:${ownerMatch.alias ?? ownerMatch.address}`);
          }}
        >
          <User size={15} aria-hidden="true" />
          <span>
            <b>{ownerMatch.alias ?? truncateAddress(ownerMatch.address, 14)}</b>
            {" - "}
            {ownerMatch.repos.length} {ownerMatch.repos.length === 1 ? "repository" : "repositories"}
          </span>
        </Link>
      )}

      <div
        className="search-results"
        role="list"
      >
        {results.map((entry) => {
          const key = entry.repoId ? `${entry.suiteDirectory}:${entry.repoId}` : repoIndexLocatorKey(entry);
          return (
            <button
              key={key}
              type="button"
              className="search-result card"
              role="listitem"
              onClick={() => void open(entry)}
              disabled={opening === key}
            >
              <span className="search-result-title">
                <b>{entry.name}</b>
                <ContractTypeBadge kind="evm-v2" suiteVersion={BigInt(entry.suiteVersion)} />
                <span className={`badge ${statusName(entry.status)}`}>{statusName(entry.status)}</span>
              </span>
              <span className="search-result-meta muted small">
                {truncateAddress(entry.owner, 16)}
                {entry.repoId ? " - chain event" : " - owner listing"}
              </span>
            </button>
          );
        })}
      </div>

      {results.length > 0 && (
        <div className="search-archive">
          <button
            type="button"
            className="search-archive-toggle"
            onClick={() => setArchiveOpen((open) => !open)}
            aria-expanded={archiveOpen}
          >
            <span className="search-archive-toggle-label">View other Suite v1 archive results</span>
            <ChevronDown
              size={14}
              className={`search-archive-chev${archiveOpen ? " open" : ""}`}
              aria-hidden="true"
            />
          </button>
          {archiveOpen && (
            <div
              className="search-archive-body" role="list"
            >
              {archive.phase === "loading" && (
                <div className="search-archive-note muted small" role="status">
                  <LoaderCircle size={12} className="animate-spin" aria-hidden="true" />
                  Loading Suite v1 archive results...
                </div>
              )}
              {archive.phase === "error" && (
                <div className="search-archive-note muted small">{archive.message}</div>
              )}
              {archive.phase === "done" && archive.owner === null && (
                <div className="search-archive-note muted small">
                  This query does not resolve to a Suite v1 archive owner.
                </div>
              )}
              {archive.phase === "done" && archive.owner !== null && archive.repos.length === 0 && (
                <div className="search-archive-note muted small">
                  No Suite v1 archive repositories match this query.
                </div>
              )}
              {archive.phase === "done" && archive.repos.map((repo) => (
                <button
                  key={`${repo.owner}/${repo.name}`}
                  type="button"
                  className="search-result card"
                  onClick={() => nav(
                    `/archive/cosmwasm-v1/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`,
                  )}
                >
                  <span className="search-result-title">
                    <b>{repo.name}</b>
                    <ContractTypeBadge kind="cosmwasm-v1" />
                    <span className={`badge ${repo.moderation_status}`}>{repo.moderation_status}</span>
                  </span>
                  <span className="search-result-meta muted small">
                    {truncateAddress(repo.owner, 16)} - updated {timeAgo(repo.updated_at)}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {query && results.length === 0 && !status?.building && !probing && (
        <div className="search-empty">
          <p>No repositories found for "{query}".</p>
          <p className="muted small">
            The index grows as you browse owners, connect a wallet, or when the explorer source is reachable.
          </p>
        </div>
      )}
    </div>
  );
}
