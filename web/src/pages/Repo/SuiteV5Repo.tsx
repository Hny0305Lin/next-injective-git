import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { BookOpen, FileCode2, GitBranch, GitCommit, LockKeyhole, Tag } from "lucide-react";
import { formatUnits } from "viem";
import { Markdown } from "@/components/Markdown";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { loadConfig, networkProfile, type AppConfig } from "../../lib/profile";
import { readSuiteV5Refs, readSuiteV5Repository, suiteV5DefaultRef, type SuiteV5Repository } from "../../lib/suite-v5";
import { toInjectiveAddress } from "../../lib/address";
import { formatError } from "../../lib/errors";
import { SuiteV5Checkout, type VerifiedReleaseArchive } from "./SuiteV5Checkout";
import { SuiteV5Code } from "./SuiteV5Code";
import { SuiteV5SampleReceiptButton } from "./SuiteV5Receipt";
import { cypherosReleaseNotes } from "./cypheros-release-notes";
import type { CheckoutProfile } from "../../../../contracts/evm-v5-cypheros/web/experiments/suite-v5/release-checkout.mjs";
// @ts-expect-error This existing JavaScript module does not publish a TypeScript declaration.
import { paymentAsset, validAtomicAmount } from "../../../../contracts/evm-v5-cypheros/web/experiments/suite-v5/cypheros.mjs";
import { fixedReleaseMessage, releaseRepositoryBinding, type ReleaseRepositoryBinding } from "../../../../contracts/evm-v5-cypheros/web/experiments/suite-v5/release-publication.mjs";
import "./suite-v5.css";

interface FixedReleaseCatalog {
  kind: "fixed-release";
  resource: string;
  digest: string;
  title: string;
  description?: string;
  filename: string;
  amount: string;
  currency: string;
  assetDecimals: number;
  network: string;
  pool: string;
  asset: string;
  poolDecimals: number;
  signature: `0x${string}`;
  binding: ReleaseRepositoryBinding;
}

const siteOrigin = "https://www.igit.xyz";
const releaseApiOrigin = siteOrigin;
const releaseApiBase = "/api/suite-v5";
const paymentSystemTitle = "Injective CypherOS Payment System";
const legacyDemoTitle = /^Suite v5 demo\b/i;
const legacyDemoDescription = /^A testnet release containing the single selected test file\.?$/i;
const tabs = [
  { id: "code", label: "Code", icon: FileCode2 },
  { id: "commits", label: "Commits", icon: GitCommit },
  { id: "refs", label: "Refs", icon: GitBranch },
  { id: "release", label: "Release", icon: Tag },
] as const;
type RepoTab = (typeof tabs)[number]["id"];

function validReleaseOrigin(value: string): boolean {
  try {
    const origin = new URL(value);
    return origin.protocol === "https:" && origin.origin === value && !origin.username && !origin.password &&
      !origin.search && !origin.hash;
  } catch {
    return false;
  }
}

function matchesBinding(binding: ReleaseRepositoryBinding, repository: SuiteV5Repository): boolean {
  return binding.directory === repository.directory.toLowerCase() &&
    binding.repositoryId === repository.repositoryId.toLowerCase() &&
    binding.repositoryOwner === repository.owner.toLowerCase() &&
    binding.repositoryName === repository.name;
}

function SuiteV5GitView({ tab, cfg, explorer, repository, archive }: {
  tab: RepoTab;
  cfg: AppConfig;
  explorer: string;
  repository: SuiteV5Repository;
  archive: VerifiedReleaseArchive;
}) {
  const [history, setHistory] = useState<Awaited<ReturnType<typeof readSuiteV5Refs>> | "unavailable">();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setHistory(undefined);
    void readSuiteV5Refs(cfg, explorer, repository, controller.signal).then((verified) => {
      if (!controller.signal.aborted) setHistory(verified);
    }, () => {
      if (!controller.signal.aborted) setHistory("unavailable");
    });
    return () => controller.abort();
  }, [cfg, explorer, repository, attempt]);

  const verified = history === "unavailable" ? undefined : history;
  const refs = verified?.refs ?? suiteV5DefaultRef(repository);
  const updates = verified?.updates ?? [];
  const commits = tab === "commits";
  const subject = commits ? "Published commits" : "Repository refs";
  const historyStatus = history === "unavailable" ? (
    <div className="flex flex-wrap items-center gap-2" role="status">
      <span>Additional refs and published commits are unavailable.</span>
      <Button variant="outline" size="sm" onClick={() => setAttempt(attempt + 1)}>Retry</Button>
    </div>
  ) : !history ? <p role="status">Verifying ref updates…</p> : null;

  return (
    <>
      <div hidden={tab !== "code"}>
        <SuiteV5Code archive={archive} refs={refs} defaultBranch={repository.defaultBranch} />
        {historyStatus && <div className="suite-v5-ref-status">{historyStatus}</div>}
      </div>
      {(commits || tab === "refs") && (
        <section className="suite-v5-repo-panel" aria-label={subject}>
          <div className="suite-v5-panel-bar"><strong>{subject}</strong></div>
          <Table aria-label={subject} className="table-fixed">
            <TableHeader><TableRow>
              <TableHead className="w-1/3">{commits ? "Ref or source" : "Ref"}</TableHead>
              <TableHead>Commit SHA</TableHead>
              <TableHead className="w-[6rem] text-right sm:w-[8rem]">{commits ? "Block" : "Revision"}</TableHead>
            </TableRow></TableHeader>
            <TableBody>
              {commits ? (
                <>
                  <TableRow>
                    <TableCell>Fixed Release</TableCell>
                    <TableCell><code>{archive.sourceCommit}</code></TableCell>
                    <TableCell className="text-right">—</TableCell>
                  </TableRow>
                  {updates.map((update) => (
                    <TableRow key={`${update.name}:${update.revision}`}>
                      <TableCell><code>{update.name}</code><small className="block text-muted-foreground">Revision {update.revision.toString()}</small></TableCell>
                      <TableCell><code>{update.commit}</code></TableCell>
                      <TableCell className="text-right"><a href={`${explorer}/tx/${update.transaction}`} target="_blank" rel="noreferrer">{update.blockNumber.toString()}</a></TableCell>
                    </TableRow>
                  ))}
                </>
              ) : refs.map((ref) => (
                <TableRow key={ref.name}>
                  <TableCell><code>{ref.name}</code></TableCell>
                  <TableCell><code>{ref.commit}</code></TableCell>
                  <TableCell className="text-right">{ref.revision.toString()}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {historyStatus && <div className="suite-v5-panel-note">{historyStatus}</div>}
          <p className="suite-v5-panel-note">
            {commits ? "Commits published through ref updates and the signed Release. Git parent history is outside the archive." : "Current refs verified at the repository block."}
          </p>
        </section>
      )}
    </>
  );
}

export default function SuiteV5Repo({ owner, repo }: { owner: string; repo: string }) {
  const [searchParams] = useSearchParams();
  const tab = tabs.find(({ id }) => id === searchParams.get("tab"))?.id ?? "code";
  const cfg = useMemo(() => loadConfig(), []);
  const profile = networkProfile(cfg);
  const directories = profile.previewSuiteDirectories;
  const directoryInput = searchParams.get("directory");
  const defaultDirectory = directories?.length === 1 ? directories[0].address : undefined;
  const directory = directoryInput === null ? defaultDirectory : directories?.find(
    ({ address }) => address.toLowerCase() === directoryInput.toLowerCase(),
  )?.address;
  const [repository, setRepository] = useState<SuiteV5Repository | null>(null);
  const [release, setRelease] = useState<{ catalog: FixedReleaseCatalog; profile: CheckoutProfile } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError("");
    setRepository(null);
    setRelease(null);

    void (async () => {
      try {
        if (!directory || cfg.evmChainId !== 1439) throw new Error("This Suite v5 Directory is not enabled for Injective Testnet.");
        const resolved = await readSuiteV5Repository(cfg, directory, owner, repo);
        if (cancelled) return;
        setRepository(resolved);
        if (!resolved.commit || !validReleaseOrigin(releaseApiOrigin)) return;

        const [profileResponse, catalogResponse] = await Promise.all([
          fetch(new URL(`${releaseApiBase}/profile`, releaseApiOrigin), { cache: "no-store", credentials: "omit", redirect: "error" }),
          fetch(new URL(`${releaseApiBase}/catalog`, releaseApiOrigin), { cache: "no-store", credentials: "omit", redirect: "error" }),
        ]);
        if (!profileResponse.ok || !catalogResponse.ok) throw new Error("The Release service is unavailable.");
        const [serviceProfile, catalog] = await Promise.all([
          profileResponse.json() as Promise<CheckoutProfile>,
          catalogResponse.json() as Promise<{ release?: FixedReleaseCatalog }>,
        ]);
        const listed = catalog.release;
        if (listed?.kind === "fixed-release") {
          if (!validAtomicAmount(listed.amount)) throw new Error("The Release price is invalid.");
          paymentAsset(listed);
        }
        if (!listed || serviceProfile.version !== 5 || serviceProfile.chainId !== 1439 ||
            serviceProfile.directory.toLowerCase() !== directory.toLowerCase() ||
            serviceProfile.origin !== releaseApiOrigin || serviceProfile.apiBase !== releaseApiBase ||
            serviceProfile.webOrigin !== siteOrigin ||
            !serviceProfile.cypherosTestnet || !/^https:\/\/[a-f0-9]{32}\.r2\.cloudflarestorage\.com$/.test(serviceProfile.objectOrigin) ||
            listed.kind !== "fixed-release" ||
            !/^[a-f0-9]{64}$/.test(listed.digest) || !/^[A-Za-z0-9._-]{1,100}$/.test(listed.filename) ||
            !/^0x[0-9a-f]{40}$/.test(serviceProfile.publisher) || !/^[a-f0-9]{32}$/.test(listed.resource) ||
            !matchesBinding(releaseRepositoryBinding(serviceProfile, listed.binding), resolved)) {
          throw new Error("The Release is not bound to this Suite v5 repository.");
        }
        const { verifyMessage } = await import("viem");
        const validSignature = await verifyMessage({
          address: serviceProfile.publisher,
          signature: listed.signature,
          message: fixedReleaseMessage(serviceProfile, listed.resource, listed.digest, listed.binding),
        });
        if (!validSignature) throw new Error("The Release signature is invalid.");
        if (!cancelled) setRelease({ catalog: listed, profile: serviceProfile });
      } catch (reason) {
        if (!cancelled) setError(formatError(reason));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => { cancelled = true; };
  }, [cfg, directory, owner, repo]);

  if (loading) return <div className="spinner" aria-live="polite">querying chain…</div>;
  if (error || !repository) {
    return <section className="suite-v5-page suite-v5-error" role="alert">{error || "Repository could not be verified."}</section>;
  }

  const catalog = release?.catalog;
  const price = catalog ? `${formatUnits(BigInt(catalog.amount), catalog.assetDecimals)} ${catalog.currency}` : "";
  const title = typeof catalog?.title === "string" ? catalog.title.trim() : "";
  const description = typeof catalog?.description === "string" ? catalog.description : "";
  const siteNotes = catalog?.resource === cypherosReleaseNotes.resource ? cypherosReleaseNotes.markdown : "";
  const notes = description.trim() && !legacyDemoDescription.test(description.trim()) ? description : siteNotes;
  const repoOwner = toInjectiveAddress(repository.owner);
  const isDemo = repoOwner === "inj1fg4lgnxm4phpc4hd2nedgm59h5nf9hyxkplmd0" && repository.name === "demo-suitev5";

  const renderPage = (actions: ReactNode, archive: VerifiedReleaseArchive | null, paid: boolean) => {
    return (
      <>
        {release && (
          <div className="suite-v5-repo-toolbar">
            {!archive && (
              <span className="suite-v5-access-label">
                <Tag size={15} aria-hidden />
                Fixed Release · {price}
              </span>
            )}
            <div className="suite-v5-purchase-action">
              {isDemo && !paid && <SuiteV5SampleReceiptButton amount={release.catalog.amount} currency={release.catalog.currency}
                assetDecimals={release.catalog.assetDecimals} explorer={profile.evmExplorer} />}
              {actions}
            </div>
          </div>
        )}
        {archive && <SuiteV5GitView tab={tab} cfg={cfg} explorer={profile.evmExplorer} repository={repository} archive={archive} />}
        {!archive && tab !== "release" && (
          <section className="suite-v5-repo-panel">
            <div className="suite-v5-panel-bar"><strong>{tab === "code" ? "Release files" : tab === "commits" ? "Published commits" : "Repository refs"}</strong></div>
            <div className="suite-v5-locked">
              <LockKeyhole size={20} aria-hidden />
              <h2>{release ? "Release locked" : "No verified Release available"}</h2>
              {release && <p>{paid ? "Sign with your wallet to reopen this Release." : "One purchase unlocks Code, Commits and Refs."}</p>}
            </div>
          </section>
        )}
        {tab === "release" && (
          <section className="suite-v5-repo-panel" aria-labelledby="suite-v5-release-title">
            <div className="suite-v5-release-summary">
              <h2 id="suite-v5-release-title">{catalog ? (title && !legacyDemoTitle.test(title) ? title : paymentSystemTitle) : "No verified Release available"}</h2>
            </div>
            {notes && (
              <section className="suite-v5-release-notes" aria-labelledby="suite-v5-release-notes-title">
                <h3 id="suite-v5-release-notes-title">Release notes</h3>
                <Markdown text={notes} codeBlocks />
              </section>
            )}
            {archive && catalog && (
              <div className="suite-v5-panel-bar suite-v5-release-asset">
                <code>{catalog.filename}</code>
                <span>{archive.files.length} {archive.files.length === 1 ? "file" : "files"}</span>
              </div>
            )}
          </section>
        )}
      </>
    );
  };

  return (
    <div className="suite-v5-page">
      <header className="repo-head suite-v5-repo-head">
        <div className="repo-head-top">
          <BookOpen className="repo-icon" size={20} aria-hidden />
          <h1>
            <Link to={`/${repoOwner}`} title={repoOwner} aria-label={repoOwner}>{repoOwner.slice(0, 12)}…</Link>
            <span aria-hidden> / </span><strong>{repository.name}</strong>
          </h1>
          <span className="badge suite-version suite-version-v5">Suite v5</span>
        </div>
      </header>
      <nav className="tabs suite-v5-tabs" aria-label="Repository navigation">
        {tabs.map(({ id, label, icon: Icon }) => {
          const next = new URLSearchParams(searchParams);
          if (id === "code") next.delete("tab");
          else next.set("tab", id);
          return <Link key={id} to={{ search: next.toString() }} preventScrollReset className={tab === id ? "on" : undefined}
            aria-current={tab === id ? "page" : undefined}><Icon size={15} aria-hidden />{label}</Link>;
        })}
      </nav>
      {repository.frozen && <p className="suite-v5-notice" role="status">The repository is frozen. Existing Releases remain available.</p>}
      {release && catalog ? (
        <SuiteV5Checkout key={JSON.stringify([release.profile.directory, catalog.resource, catalog.digest])}
          profile={release.profile} release={catalog} evmExplorer={profile.evmExplorer} evmRpc={cfg.evmRpc} renderPage={renderPage} />
      ) : renderPage(null, null, false)}
    </div>
  );
}
