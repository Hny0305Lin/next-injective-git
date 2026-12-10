# Next Injective Git (`igit`)

<p align="center">
  <img src="web/public/igit-image.png" width="128" height="128" alt="Next Injective Git (igit) logo" />
</p>

Next Injective Git stores Git packfiles through version-dispatched data planes.
Suite v3 uses the legacy IPFS/Kubo adapter, and Suite v4 uses BYOS object
storage limited to Amazon S3 and Cloudflare R2. Suite v5 · CypherOS is a
separate, experimental line for private Git and payment flows. It is still in
internal testing and is not yet stable for production use. We will continue to
improve it as implementation and acceptance work progresses.

The v3 and v4 suites store repository identity, refs, permissions, recovery,
moderation, sponsorship, usernames, badges, and release checksums in
non-upgradeable Injective EVM contracts.

The ordinary CLI, Git remote helper, and Web app have one chain trust root: a
`SuiteDirectory` address. Clients verify the EVM chain ID, suite version (3 or
4), `Active` state, module runtime code hashes, and module-to-directory
bindings before use, then dispatch to the IPFS path (v3) or the verified
manifest/BYOS path (v4). There is no proxy, diamond, `delegatecall`, legacy
write fallback, or mixed backend mode.

> The CLI's built-in release profile ships with an empty `SuiteDirectory`.
> The Web testnet profile lists the active Suite v4 BYOS and Suite v3 IPFS
> directories. See the [suite version compatibility matrix](https://docs.igit.xyz/docs/suite-version-compatibility).

**Suite v5 · CypherOS is still an internal experiment, not a stable release.**
The [standalone v5 snapshot](contracts/evm-v5-cypheros/README.md), last updated
2026-12-07, records local acceptance of Mode 1 private Git flows and testnet
CypherOS payments for a fixed Release and private sponsorship. Other private
profile, subscription, and collaboration flows remain prototypes. Public v5
Directory deployment, private storage against real S3/R2, and release
acceptance are still open. We expect Suite v5 to improve as these areas are
implemented, tested, and refined.

**Suite v4 BYOS is delivered within testnet scope.** The successor is active
on Injective testnet. CLI/Web version dispatch, real Cloudflare R2 Git flows,
Web browsing, and incremental packs via manifest schema 2 work without Kubo,
WSL2 or `injectived`. See [ADR 0005](https://docs.igit.xyz/docs/adr/incremental-packs-via-manifest-schema-2).
Open items include the real AWS S3 canary, real force-push/concurrency races, Blockscout
verification, Foundry gates (R04), successor publication evidence, security
review, and mainnet governance approval. See
[Project Status](https://docs.igit.xyz/docs/project-status) for a quick overview or
[Delivery Roadmap](https://docs.igit.xyz/docs/delivery-roadmap) for detailed sequencing.
Architecture decisions and acceptance evidence remain authoritative in their
dedicated documents.

## Why EVM V2

The V1 control plane used CosmWasm. Its Push workflow ran natively on Linux,
while the supported Windows path required WSL2 to host the Linux CLI,
`injectived`, and Kubo. This successor is called **EVM V2** because moving the
control plane to Injective EVM is the mechanism used to remove that
Windows-only compatibility environment. The target path uses native Windows or
native Linux tooling; ordinary EVM V2 users do not install WSL2 or
`injectived`.

This remains an acceptance target, not a completed deployment claim. A clean
Windows machine must complete `init`, `push`, `clone`, `fetch`, `pull`, and ref
deletion without WSL2, and clean Linux must do the same without `injectived`.
See [the runtime and migration ADR](https://docs.igit.xyz/docs/adr/evm-v2-runtime-and-migration-scope).

Kubo/IPFS is the Suite v3 storage adapter, not the long-term product core.
Suite v4 (BYOS) delivers pack storage on user-owned Amazon S3 and Cloudflare R2
buckets only, so an object-storage profile operates without a local Kubo
daemon; MinIO, other clouds, and generic S3-compatible endpoints are out of
scope. See [the storage ADR](https://docs.igit.xyz/docs/adr/pluggable-pack-storage) and
[ADR 0004](https://docs.igit.xyz/docs/adr/mainnet-storage-neutral-successor-and-byos-scope).

## Components

| Path | Purpose |
|---|---|
| `contracts/evm-v3-ipfs/` | Immutable Solidity Suite v3 (IPFS), checked ABIs/artifacts, and Foundry tests |
| `contracts/evm-v4-byos/` | Immutable Solidity Suite v4 (BYOS), commitment refs + revision CAS, checked ABIs/artifacts |
| `contracts/evm-v5-cypheros/` | Isolated Suite v5 · CypherOS experiment, with private Git, payment, and collaboration prototypes. Still in internal testing and not stable for production use |
| `cli/` | `igit`, `git-remote-igit` (v3 IPFS / v4 BYOS dispatch), deployment and offline migration tools |
| `web/` | React/Vite browser UI using viem for Suite reads and legacy EVM transactions |
| `scripts/` | Source, release, migration evidence, IPFS replication, and operations gates |
| `archive/cosmwasm-v1/` | Isolated read-only V1 source, protocol material, and evidence tools |

The Suite consists of `SuiteDirectory`, `BootstrapCoordinator`,
`RepositoryCore`, `RecoveryModule`, `ModerationModule`, `EconomicModule`,
`UsernameModule`, `BadgeModule`, and `ReleaseModule`. See
[architecture](https://docs.igit.xyz/docs/architecture) for their boundaries.

## User Setup

Suite v3 (IPFS profile) requires Git and native Kubo for push; clone and fetch
use configured HTTPS IPFS gateways without a local daemon. Suite v4 (BYOS
profile) requires no Kubo at all: register a storage profile with
`igit storage add <storage-config.json>` pointing at your own AWS S3 or
Cloudflare R2 bucket (see the [BYOS spec](https://docs.igit.xyz/docs/storage-byos)). Neither
profile requires WSL2 or `injectived`.

```sh
cd cli
go build -o igit ./cmd/igit
go build -o git-remote-igit ./cmd/git-remote-igit

./igit setup push
./igit key import dev
./igit config set key_name dev
./igit config set evm_suite_directory_address 0x...
./igit suite verify
```

`igit key import` reads the private key without terminal echo and writes an
scrypt-encrypted local keystore. Never use the previously published testnet
private key. A Directory address may be configured only from approved cutover
evidence.

After a profile has been activated and verified:

```sh
igit init my-repo "hello chain"
igit push inj main
igit clone igit://alice/my-repo
```

The remote helper supports normal Git push, clone, fetch, pull, and ref delete.
Historical locators resolve through immutable aliases to the canonical repo ID.
Progress output is tiered: `-q` (or `IGIT_QUIET=1`) keeps warnings only, the
default prints one milestone line per phase, and `-v` (or `IGIT_VERBOSE=1`)
shows every step. `igit clone` takes git flags after the repository
(`igit clone <owner>/<repo> -q`); the environment overrides work in any
position (`IGIT_QUIET=1 igit clone <owner>/<repo>`).

## Development

```sh
# Go
(cd cli && go vet ./... && go test ./...)

# Web
(cd web && npm ci && npm run test:api && npm run typecheck && npm run build)

# Solidity, fixed solc 0.8.24
npm ci --prefix contracts/evm-v3-ipfs
bash scripts/evm-v2-check.sh --required

# Full immutable-Suite source gate
bash scripts/suite-readiness.sh --required
```

Foundry is pinned by CI. All Injective EVM writes use estimated gas, explicit
legacy transaction type, and a gas price of at least `160000000 wei`.

## Deployment And Migration

Deployment is an explicit operator workflow and is restricted to rotated,
encrypted testnet keys. It writes `deployment.json` with no-clobber semantics:

```sh
(cd cli && go run ./cmd/igit-deploy-suite --check \
  --artifacts ../contracts/evm-v3-ipfs/artifacts)
```

The broadcast form additionally requires the reviewed source commit, snapshot
root, exact confirmation, output path, and encrypted key. It deploys but does
not import or activate.

`igit-suite-migrate build` creates a deterministic unsigned bootstrap plan and
calldata manifest from a complete hash-bound snapshot. `igit-suite-migrate
verify` verifies those files without RPC, keys, signing, or broadcast.

The default profile is changed only after this gate passes against real,
reviewed evidence:

```sh
bash scripts/migration-cutover-readiness.sh EVIDENCE_DIR EXPECTED_COMMIT
```

The gate checks evidence hashes, approval binding, deployment receipts,
compiler/source identity, nine runtime code hashes, final active Directory
state, seven module bindings, fixed-block state comparison, clean-environment
Git E2E, Web receipts, and security review. Fixture output is never deployment
evidence. See [release and cutover](https://docs.igit.xyz/docs/release).

## V1 Archive

The old chain remains unchanged as an archival fact source. It has no ordinary
CLI, remote-helper, CI, release, or write path. The Web exposes a separate
`/archive/cosmwasm-v1` read-only viewer for historical repository previews;
that route never signs or broadcasts CosmWasm messages and is not a fallback
for EVM Suite verification. Read and verify explicit fixed-height evidence
with:

```sh
igit archive query --lcd URL --contract inj1... --height N '{"config":{}}'
igit archive inventory --tx-search txs.json --block-evidence block.json \
  --chain-id injective-888 --contract inj1... --height N --output inventory.json
igit archive verify --snapshot snapshot.json --inventory inventory.json \
  --tx-search txs.json --block-evidence block.json
```

Archive maintenance instructions live only in
[`archive/cosmwasm-v1`](archive/cosmwasm-v1/README.md).

## License

Apache-2.0. See [LICENSE](LICENSE).
