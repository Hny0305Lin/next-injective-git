import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { ExternalLink, LockKeyhole, PackageCheck } from "lucide-react";
import { Markdown } from "@/components/Markdown";
import { loadConfig, networkProfile } from "../../lib/profile";
import { readSuiteV5Repository, suiteV5ReleaseMessage, type SuiteV5Repository } from "../../lib/suite-v5";
import { toInjectiveAddress } from "../../lib/address";
import { formatError } from "../../lib/errors";
import { SuiteV5Checkout } from "./SuiteV5Checkout";
import { cypherosReleaseNotes } from "./cypheros-release-notes";
import type { CheckoutProfile } from "../../../../contracts/evm-v5-cypheros/web/experiments/suite-v5/release-checkout.mjs";
import "./suite-v5.css";

interface FixedReleaseBinding {
  schema: 1;
  chainId: number;
  directory: string;
  repositoryId: string;
  repositoryOwner: string;
  repositoryName: string;
  sourceCommit: string;
  files: Array<{ path: string; sha256: string; gitBlobOid: string }>;
}

interface FixedReleaseCatalog {
  kind: "fixed-release";
  resource: string;
  digest: string;
  title: string;
  description?: string;
  filename: string;
  amount: string;
  signature: `0x${string}`;
  manifest: { sha256: string; size: number };
  binding: FixedReleaseBinding;
}

const siteOrigin = "https://www.igit.xyz";
const releaseApiOrigin = siteOrigin;
const releaseApiBase = "/api/suite-v5";
const expectedPrice = "100000000000000000";
const paymentSystemTitle = "Injective CypherOS Payment System";
const legacyDemoTitle = /^Suite v5 demo\b/i;
const legacyDemoDescription = /^A testnet release containing the single selected test file\.?$/i;

function validReleaseOrigin(value: string): boolean {
  try {
    const origin = new URL(value);
    return origin.protocol === "https:" && origin.origin === value && !origin.username && !origin.password &&
      !origin.search && !origin.hash;
  } catch {
    return false;
  }
}

function matchesBinding(binding: FixedReleaseBinding, repository: SuiteV5Repository): boolean {
  return binding.schema === 1 && binding.chainId === 1439 &&
    binding.directory.toLowerCase() === repository.directory.toLowerCase() &&
    binding.repositoryId.toLowerCase() === repository.repositoryId.toLowerCase() &&
    binding.repositoryOwner.toLowerCase() === repository.owner.toLowerCase() &&
    binding.repositoryName === repository.name && /^[a-f0-9]{40}$/.test(binding.sourceCommit) &&
    Array.isArray(binding.files) && binding.files.length > 0 &&
    binding.files.every((file) => /^[a-f0-9]{64}$/.test(file.sha256) && /^[a-f0-9]{40}$/.test(file.gitBlobOid));
}

function validCommit(value: string | null): string {
  return value ? `${value.slice(0, 7)}…${value.slice(-7)}` : "No published commit";
}

export default function SuiteV5Repo({ owner, repo }: { owner: string; repo: string }) {
  const [searchParams] = useSearchParams();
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
            listed.kind !== "fixed-release" || listed.amount !== expectedPrice || listed.digest !== listed.manifest?.sha256 ||
            !Number.isSafeInteger(listed.manifest?.size) || listed.manifest.size < 1 ||
            !/^[a-f0-9]{64}$/.test(listed.digest) || !/^[A-Za-z0-9._-]{1,100}$/.test(listed.filename) ||
            !/^0x[0-9a-f]{40}$/.test(serviceProfile.publisher) || !/^[a-f0-9]{32}$/.test(listed.resource) ||
            !matchesBinding(listed.binding, resolved)) {
          throw new Error("The Release is not bound to this Suite v5 repository.");
        }
        const { verifyMessage } = await import("viem");
        const validSignature = await verifyMessage({
          address: serviceProfile.publisher,
          signature: listed.signature,
          message: suiteV5ReleaseMessage(serviceProfile, listed.resource, listed.manifest, listed.binding),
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
  return (
    <div className="suite-v5-page">
      <header className="suite-v5-repo-head">
        <div>
          <div className="suite-v5-eyebrow"><LockKeyhole size={14} /> Injective EVM · Suite v5 · chain 1439</div>
          <h1><span>{toInjectiveAddress(repository.owner)}</span> / {repository.name}</h1>
          <p className="suite-v5-description">This repository’s Git data is encrypted.</p>
        </div>
        <a className="suite-v5-explorer" href={`${profile.evmExplorer}/address/${repository.directory}`} target="_blank" rel="noreferrer">
          <ExternalLink size={14} /> Directory
        </a>
      </header>

      <section className="suite-v5-repo-meta" aria-label="Repository identity">
        <div><span>Repository ID</span><code>{repository.repositoryId}</code></div>
        <div><span>Default branch</span><code>{repository.defaultBranch}</code></div>
        <div><span>Current commit</span><code>{validCommit(repository.commit)}</code></div>
        <div><span>Ref revision</span><code>{repository.revision}</code></div>
      </section>

      {repository.frozen && <p className="suite-v5-notice" role="status">The repository is frozen. Existing Releases remain available.</p>}
      {!release && <section className="suite-v5-release-empty"><PackageCheck size={19} /><span>
        {validReleaseOrigin(releaseApiOrigin)
          ? "No verified Release is available for this repository."
          : "The Release API has not been configured for this deployment."}
      </span></section>}

      {release && catalog && (
        <section className="suite-v5-release-card" aria-labelledby="suite-v5-release-title">
          <div className="suite-v5-release-summary">
            <div>
              <div className="suite-v5-eyebrow"><PackageCheck size={14} aria-hidden /> Release</div>
              <h2 id="suite-v5-release-title">{title && !legacyDemoTitle.test(title) ? title : paymentSystemTitle}</h2>
            </div>
            <b className="suite-v5-price">0.1 WINJ</b>
          </div>
          <div className="suite-v5-purchase-action">
            <SuiteV5Checkout key={JSON.stringify([release.profile.directory, catalog.resource, catalog.digest])}
              profile={release.profile} release={catalog} evmExplorer={profile.evmExplorer} />
          </div>
          {notes && (
            <section className="suite-v5-release-notes" aria-labelledby="suite-v5-release-notes-title">
              <h3 id="suite-v5-release-notes-title">Release notes</h3>
              <Markdown text={notes} codeBlocks />
            </section>
          )}
        </section>
      )}

    </div>
  );
}
