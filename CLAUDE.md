# Repository Guidance

Next Injective Git stores control-plane state in a non-upgradeable Injective EVM
Suite and stores packfiles through version-dispatched data planes: Suite v3
uses the legacy IPFS/Kubo adapter, and Suite v4 uses BYOS object storage
(Amazon S3 / Cloudflare R2 only). A verified `SuiteDirectory` is the sole
contract trust root for each Suite operation. Never add a direct module
address, compatibility backend, legacy fallback, proxy, diamond, or
`delegatecall` path.

See [project status (English)](https://docs.igit.xyz/docs/project-status),
[项目状态（中文）](https://docs.igit.xyz/zh/docs/project-status), and the
[backlog](https://docs.igit.xyz/docs/backlog) for delivery and acceptance
status. The incremental pack design is recorded in
[ADR 0005](https://docs.igit.xyz/docs/adr/incremental-packs-via-manifest-schema-2).

## Why EVM V2

CosmWasm V1 Push ran natively on Linux, but the supported Windows workflow
required a WSL2 compatibility environment for the Linux CLI, `injectived`, and
Kubo. EVM V2 is specifically the second-generation control plane built on
Injective EVM so ordinary Windows operation can use the native Windows CLI,
encrypted EVM keystore, JSON-RPC, and native storage tooling. WSL2 and
`injectived` are not prerequisites for the EVM V2 product path.

The EVM V2 product-generation name is distinct from the on-chain Suite protocol
version. Suite v3 (IPFS) and Suite v4 (BYOS successor) coexist; clients select
the reader/writer path from the on-chain `suiteVersion()`. Completion requires
clean native Windows and Linux acceptance; source code or CI configuration
alone is not evidence. See
[ADR 0001](https://docs.igit.xyz/docs/adr/evm-v2-runtime-and-migration-scope).

Storage is split by suite version and must stay split: v3 is the frozen
IPFS/Kubo legacy path, and v4 is the delivered BYOS successor whose cloud
providers are limited to Amazon S3 and Cloudflare R2 (see
[ADR 0002](https://docs.igit.xyz/docs/adr/pluggable-pack-storage) and
[ADR 0004](https://docs.igit.xyz/docs/adr/mainnet-storage-neutral-successor-and-byos-scope)).
MinIO, other clouds, arbitrary S3-compatible endpoints, and self-hosted object
stores are out of scope for v4 production configuration. Do not retrofit bucket
storage onto v3 or IPFS onto v4.

## Source Boundaries

- `contracts/evm-v3-ipfs`: nine Solidity contracts, fixed `solc 0.8.24`, checked ABI
  and deployment artifacts (Suite v3, IPFS `packUris`).
- `contracts/evm-v4-byos`: Suite v4 (BYOS) — commitment-shaped
  `RepositoryCore` (manifest digest/size/bootstrap locator + revision CAS) and
  a `suiteVersion = 4` Directory; all other modules are byte-identical to v3.
- `cli`: Go CLI, Git remote helper (v3 IPFS / v4 BYOS dispatch), EVM
  transactor, deployment tooling, and deterministic offline migration tooling.
- `web`: React/Vite and viem. Wallet sends must specify legacy type, estimated
  gas, and gas price at least `160000000 wei`, then verify receipt status.
- `archive/cosmwasm-v1`: isolated read-only historical source and evidence
  tooling. Never import it into ordinary runtime, CI, or release paths.

### SuiteDirectory profiles

- The CLI uses one configured `SuiteDirectory` per profile. Its built-in
  release profiles leave the address empty under the CLI release profile
  check. See [CLI config](cli/internal/config/config.go).
- The Web testnet profile lists Suite v4 BYOS and Suite v3 IPFS. Discovery and
  browsing can query multiple enabled directories. Each repository operation
  uses its own verified directory, and repository creation uses the primary
  enabled directory. See [Web profiles](web/src/lib/profile.ts) and
  [repository operations](web/src/lib/registry.ts).
- Changes to either client's built-in addresses require approved deployment
  and cutover evidence and the corresponding release profile check. The
  [Web release profile check](web/scripts/release-profile-check.mjs) enforces
  the allowlist for named testnet directories. Keep test, example, and
  unreviewed addresses out of built-in profiles.

## GitHub Workflow

When asked to commit or push changes to GitHub, use the current branch by
default. Create a new branch only when the user explicitly requests one.

## Git Commit Messages

Every commit message must follow the Conventional Commits (Angular) convention.
Use `type: English description` as the first line, for example
`feat: add repository migration command`. Use a lowercase type such as `build`,
`chore`, `ci`, `docs`, `feat`, `fix`, `perf`, `refactor`, `revert`, `style`,
or `test`, followed by a concise English description. Commit messages may have
long bodies when needed. Write the entire commit message in English, including
the first line, body, and footers. Keep the first line in the required format
and separate the body and any footers from it with a blank line.

## Documentation System

The [next-injective-git-docs repository](https://github.com/Hny0305Lin/next-injective-git-docs)
holds the project documentation in `docs/` and the bilingual Docusaurus 3
site (Node >= 24) in `docs-site/`. Keep the main repository free of a top-level
`docs/` directory. English is the single source of truth. Preserve existing
page paths when updating guides, reference pages, and status summaries.
Keep ADRs, plans, and evidence immutable as described under Safety Properties.
Simplified Chinese is served through Docusaurus i18n under `/zh/` and must
stay aligned with the English status wording.

- Check `git status --short` in both repositories. Edit the English source in
  the docs repository's `docs/` and run `npm --prefix docs-site run build`
  from that repository to verify both languages. For publication, review the
  diff and stage only changes for the current task. Pushing to
  `next-injective-git-docs` `main` triggers its CI and Vercel deployment.
- Register new pages in the docs repository's `docs-site/sidebars.js` and run
  `npm --prefix docs-site run gen:zh-stubs`. Check `docs/glossary.md` before
  translating and extend it for missing terms. Update the Chinese translation
  for each changed English page. Untranslated pages must have an explicit
  "Translation in progress" stub.
- Terminology boundaries: Suite v3 = legacy IPFS/Kubo; Suite v4 = BYOS
  successor (production configuration: Amazon S3 and Cloudflare R2 only).
  The six mainland-China S3-compatible providers tracked in
  `docs/roadmap-byos-providers.md` are **roadmap candidates only**: no page
  (any language) may describe them as supported/integrated, and their
  endpoints must not appear in configuration examples, CLI flags, or
  production guidance until implementation and approval evidence lands.
- Brand assets: docs repo `docs-site/static/img/` (copy of the read-only
  original `D:\inj\igit-image.png`). Site images stay local in `static/`; the
  only remote-image exception is contributor avatars from
  `avatars.githubusercontent.com`.
- Contributors: `docs-site/src/generated/contributors.json` (docs repo) is
  generated only by `npm run fetch:contributors` (build-time GitHub API
  against this repository). Set `GITHUB_TOKEN` in the environment if needed
  and keep it out of Git. Never hand-edit the cache or fetch at browser
  runtime. On failure, use the committed cache if available and hide the
  homepage section if no cache exists.
- CI gate: the docs repo's `.github/workflows/docs.yml` builds the site on
  changes to `docs-site/**`, `docs/**`, and itself. Do not
  modify this repo's `ci.yml`/`release.yml` or Required Checks scripts for
  documentation work. Documentation content checks run in the site build.
- Deployment: user-operated Vercel (imports `next-injective-git-docs`) +
  Cloudflare DNS per the docs repo's `docs-site/DEPLOYMENT.md`. Agents
  produce static build output, commits, and guidance only - no Vercel/
  Cloudflare account operations, no deployment credentials.
  `archive/cosmwasm-v1` never enters site navigation, build dependencies,
  or runtime paths.

## Local Windows Executables

After changing source code outside `web/`, run the following from the
repository root in PowerShell with Go 1.22 or later before handing off the
change. Web-only and documentation-only changes skip this build.

```powershell
.\cli.ps1
```

The script builds the Go commands under `cli/cmd/` for Windows amd64 and
places all executables in `out/windows-amd64/bin/`. Each successful build
replaces the generated `bin/` directory. Verify the output and report the
result at handoff. Keep the root `out/` tree out of Git and clear obsolete
local executable artifacts.

Use the applicable source checks below for contract and script changes as
well. The tagged release build uses its own packaging workflow.

## Required Checks

```sh
(cd cli && go vet ./... && go test ./...)
(cd web && npm ci && npm run test:api && npm run typecheck && npm run build)
npm ci --prefix contracts/evm-v3-ipfs
npm run check --prefix contracts/evm-v3-ipfs
npm ci --prefix contracts/evm-v4-byos
npm run check --prefix contracts/evm-v4-byos
bash scripts/evm-v2-check.sh --required
bash scripts/suite-readiness.sh --required
bash scripts/migration-cutover-readiness-test.sh
```

The two `npm run check` commands check the locked Solidity compiler, ABIs,
and artifacts for their respective suites. The Foundry gate in
`scripts/evm-v2-check.sh` targets Suite v3. CI also runs Go race tests, native
Windows tests, source/profile guards, and release asset verification. A
missing compiler or Foundry executable must fail required gates.

## Safety Properties

- The client verifies chain ID, suite version (3 or 4), active state, every
  module code hash, and every module binding before reads or writes.
- One `EVMTransactor` owns nonce lookup, gas estimation, legacy signing,
  broadcast, and bounded receipt polling. An uncertain receipt returns the tx
  hash and invalidates cached nonce state.
- Push pins the pack durably before updating the ref: v3 pins via Kubo, v4
  uploads to the user's S3/R2 bucket and verifies a full read-back before the
  CAS ref update. A failed transaction must retain retryable content. A force
  push publishes a self-contained pack; on v4, force never waives revision CAS.
- Moderation hooks are mandatory for Core ref mutation and Economic sponsor
  mutation. Recovery is the only ownership-recovery capability.
- Snapshot imports are ordered, bounded, payload-hashed, rolling-committed, and
  finalized once. Directory activation occurs only after all modules verify.
- Username migration requires all historical deposits refunded and escrow
  balance zero. Pending temporal operations are re-created after cutover.
- Deployment, plans, manifests, journals, receipts, fixed-block state, and
  approval are immutable evidence. Never overwrite or manufacture them.

## Coding Conventions

User-visible CLI messages are bilingual through `i18n`. Read-only commands use
contract-only validation and must not require a key. Git-compatible unknown
commands may be forwarded to Git; inspect command dispatch before adding names.

Use checked-in ABIs through go-ethereum or viem. Do not hand-code selectors or
word decoders. Preserve the v3 IPFS gateway behavior and the v4 BYOS path
exactly as dispatched by suite version. V4 BYOS supports only Amazon S3 and
Cloudflare R2; do not add or claim MinIO, other clouds, or generic
S3-compatible/self-hosted endpoints from roadmap documentation alone.

Deployment is restricted to rotated encrypted testnet keys. Production needs a
separate multisig/timelock governance design. Never deploy or broadcast merely
to satisfy a test or documentation task.
