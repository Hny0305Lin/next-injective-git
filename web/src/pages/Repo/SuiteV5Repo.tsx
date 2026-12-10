import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { BookOpen, ExternalLink, FileCode2, GitBranch, GitCommit, LockKeyhole, Tag } from "lucide-react";
import { Markdown } from "@/components/Markdown";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { loadConfig, networkProfile } from "../../lib/profile";
import { readSuiteV5Repository, type SuiteV5Repository } from "../../lib/suite-v5";
import { toInjectiveAddress } from "../../lib/address";
import { formatError } from "../../lib/errors";
import { SuiteV5Checkout, type VerifiedReleaseArchive } from "./SuiteV5Checkout";
import { SuiteV5Code } from "./SuiteV5Code";
import { cypherosReleaseNotes } from "./cypheros-release-notes";
import type { CheckoutProfile } from "../../../../contracts/evm-v5-cypheros/web/experiments/suite-v5/release-checkout.mjs";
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
  signature: `0x${string}`;
  binding: ReleaseRepositoryBinding;
}

const siteOrigin = "https://www.igit.xyz";
const releaseApiOrigin = siteOrigin;
const releaseApiBase = "/api/suite-v5";
const expectedPrice = "100000000000000000";
const paymentSystemTitle = "Injective CypherOS Payment System";
const legacyDemoTitle = /^Suite v5 demo\b/i;
const legacyDemoDescription = /^A testnet release containing the single selected test file\.?$/i;
const tabs = [
  { id: "code", label: "Code", icon: FileCode2 },
  { id: "commits", label: "Commits", icon: GitCommit },
  { id: "refs", label: "Refs", icon: GitBranch },
  { id: "release", label: "Release", icon: Tag },
] as const;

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

function SuiteV5GitView({ tab, repository, archive, hasRelease, paid }: {
  tab: Exclude<(typeof tabs)[number]["id"], "release">;
  repository: SuiteV5Repository;
  archive: VerifiedReleaseArchive | null;
  hasRelease: boolean;
  paid: boolean;
}) {
  if (!archive) {
    const subject = tab === "code" ? "Release files" : tab === "commits" ? "Release commit" : "Repository refs";
    return (
      <section className="suite-v5-repo-panel" aria-label={subject}>
        <div className="suite-v5-panel-bar"><strong>{subject}</strong></div>
        <div className="suite-v5-locked">
          <LockKeyhole size={20} aria-hidden />
          <h2>{hasRelease ? "Release locked" : "No verified Release available"}</h2>
          {hasRelease && <p>{paid ? "Sign with your wallet to reopen this Release." : "One purchase unlocks the files, source commit and default branch."}</p>}
        </div>
      </section>
    );
  }

  if (tab === "code") return <SuiteV5Code archive={archive} />;

  const commits = tab === "commits";
  return (
    <section className="suite-v5-repo-panel" aria-label={commits ? "Release commit" : "Repository refs"}>
      <div className="suite-v5-panel-bar"><strong>{commits ? "Release commit" : "Default branch"}</strong></div>
      <Table aria-label={commits ? "Release commit" : "Default branch"}>
        <TableHeader><TableRow>
          <TableHead>{commits ? "Source" : "Ref"}</TableHead>
          <TableHead>Commit SHA</TableHead>
          {!commits && <TableHead>Revision</TableHead>}
        </TableRow></TableHeader>
        <TableBody><TableRow>
          <TableCell>{commits ? "Fixed Release" : <code>{`refs/heads/${repository.defaultBranch}`}</code>}</TableCell>
          <TableCell>{commits ? <code>{archive.sourceCommit}</code> : <code>{repository.commit}</code>}</TableCell>
          {!commits && <TableCell>{repository.revision}</TableCell>}
        </TableRow></TableBody>
      </Table>
      <p className="suite-v5-panel-note">
        {commits ? "This archive includes a single source snapshot." : "The default branch is verified on-chain and may advance independently of the fixed Release."}
      </p>
    </section>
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
        if (!listed || serviceProfile.version !== 5 || serviceProfile.chainId !== 1439 ||
            serviceProfile.directory.toLowerCase() !== directory.toLowerCase() ||
            serviceProfile.origin !== releaseApiOrigin || serviceProfile.apiBase !== releaseApiBase ||
            serviceProfile.webOrigin !== siteOrigin ||
            !serviceProfile.cypherosTestnet || !/^https:\/\/[a-f0-9]{32}\.r2\.cloudflarestorage\.com$/.test(serviceProfile.objectOrigin) ||
            listed.kind !== "fixed-release" || listed.amount !== expectedPrice ||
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

  if (loading) return <div className="suite-v5-page" role="status">Verifying Suite v5 repository…</div>;
  if (error || !repository) {
    return <section className="suite-v5-page suite-v5-error" role="alert">{error || "Repository could not be verified."}</section>;
  }

  const catalog = release?.catalog;
  const title = typeof catalog?.title === "string" ? catalog.title.trim() : "";
  const description = typeof catalog?.description === "string" ? catalog.description : "";
  const siteNotes = catalog?.resource === cypherosReleaseNotes.resource ? cypherosReleaseNotes.markdown : "";
  const notes = description.trim() && !legacyDemoDescription.test(description.trim()) ? description : siteNotes;
  const repoOwner = toInjectiveAddress(repository.owner);

  const renderPage = (actions: ReactNode, archive: VerifiedReleaseArchive | null, paid: boolean) => {
    return (
      <>
        {release && (
          <div className="suite-v5-repo-toolbar">
            <span className="suite-v5-access-label">
              <Tag size={15} aria-hidden />
              {archive ? "Verified Release" : "Fixed Release · 0.1 WINJ"}
            </span>
            <div className="suite-v5-purchase-action">{actions}</div>
          </div>
        )}
        {tab !== "release" ? <SuiteV5GitView tab={tab} repository={repository} archive={archive} hasRelease={Boolean(release)} paid={paid} /> : (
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
          <span className="suite-v5-repo-badge"><LockKeyhole size={12} aria-hidden /> Suite v5</span>
        </div>
        <a className="suite-v5-explorer" href={`${profile.evmExplorer}/address/${repository.directory}`} target="_blank" rel="noreferrer">
          <ExternalLink size={14} /> Directory
        </a>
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
          profile={release.profile} release={catalog} evmExplorer={profile.evmExplorer} renderPage={renderPage} />
      ) : renderPage(null, null, false)}
    </div>
  );
}
