import {
  createPublicClient,
  encodeAbiParameters,
  getAddress,
  http,
  keccak256,
  parseAbi,
  parseAbiItem,
  toBytes,
  toEventSelector,
  type Address,
  type Hex,
} from "viem";
import { toEvmAddress } from "./address";
import type { AppConfig } from "./profile";
import { explorerLogsUrl } from "./repo-index";

const directoryAbi = parseAbi([
  "function suiteVersion() view returns (uint64)",
  "function state() view returns (uint8)",
  "function configuredChainId() view returns (uint256)",
  "function core() view returns (address)",
  "function coreCodeHash() view returns (bytes32)",
]);

const coreAbi = parseAbi([
  "function moduleId() view returns (bytes32)",
  "function suiteDirectory() view returns (address)",
  "function repositories(bytes32) view returns (address owner,string name,string defaultBranch,bool frozen)",
  "function refs(bytes32,bytes32) view returns (bytes20 commit,bytes32 manifestDigest,uint64 manifestSize,uint64 revision)",
]);

const repositoryCoreModuleId = keccak256(toBytes("igit.module.repository-core"));
const refUpdated = parseAbiItem(
  "event RefUpdated(bytes32 indexed repository, string refName, (bytes20 commit, bytes32 manifestDigest, uint64 manifestSize, uint64 revision) refState, address indexed updater)",
);
const logPageLimit = 1_000;

export interface SuiteV5Ref {
  name: string;
  commit: string;
  revision: bigint;
}

export interface SuiteV5RefUpdate extends SuiteV5Ref {
  blockNumber: bigint;
  transaction: Hex;
}

export interface SuiteV5Repository {
  directory: Address;
  core: Address;
  repositoryId: Hex;
  owner: Address;
  name: string;
  defaultBranch: string;
  frozen: boolean;
  commit: string | null;
  manifestDigest: Hex | null;
  manifestSize: number;
  revision: bigint;
  blockNumber: bigint;
}

export async function readSuiteV5Repository(
  cfg: AppConfig,
  directoryInput: string,
  ownerInput: string,
  name: string,
): Promise<SuiteV5Repository> {
  const directory = getAddress(directoryInput);
  const owner = toEvmAddress(ownerInput);
  const client = createPublicClient({ transport: http(cfg.evmRpc) });
  const [chainId, blockNumber] = await Promise.all([client.getChainId(), client.getBlockNumber()]);
  if (chainId !== cfg.evmChainId) throw new Error(`RPC chain ${chainId} does not match profile ${cfg.evmChainId}`);

  const [version, state, configuredChainId, coreValue, expectedCoreHash] = await Promise.all([
    client.readContract({ address: directory, abi: directoryAbi, functionName: "suiteVersion", blockNumber }),
    client.readContract({ address: directory, abi: directoryAbi, functionName: "state", blockNumber }),
    client.readContract({ address: directory, abi: directoryAbi, functionName: "configuredChainId", blockNumber }),
    client.readContract({ address: directory, abi: directoryAbi, functionName: "core", blockNumber }),
    client.readContract({ address: directory, abi: directoryAbi, functionName: "coreCodeHash", blockNumber }),
  ]);
  if (version !== 5n || state !== 1 || configuredChainId !== BigInt(cfg.evmChainId)) {
    throw new Error("Suite v5 Directory is inactive or bound to a different chain");
  }

  const core = getAddress(coreValue);
  const [code, boundDirectory, moduleId] = await Promise.all([
    client.getCode({ address: core, blockNumber }),
    client.readContract({ address: core, abi: coreAbi, functionName: "suiteDirectory", blockNumber }),
    client.readContract({ address: core, abi: coreAbi, functionName: "moduleId", blockNumber }),
  ]);
  if (!code || code === "0x" || keccak256(code) !== expectedCoreHash ||
      getAddress(boundDirectory) !== directory || moduleId !== repositoryCoreModuleId) {
    throw new Error("Suite v5 RepositoryCore code hash or Directory binding failed");
  }

  const repositoryId = keccak256(encodeAbiParameters(
    [{ type: "address" }, { type: "string" }],
    [owner, name],
  ));
  const [repositoryOwner, repositoryName, defaultBranch, frozen] = await client.readContract({
    address: core,
    abi: coreAbi,
    functionName: "repositories",
    args: [repositoryId],
    blockNumber,
  });
  if (repositoryOwner === "0x0000000000000000000000000000000000000000" ||
      getAddress(repositoryOwner) !== owner || repositoryName !== name) {
    throw new Error("Suite v5 repository was not found for this owner and name");
  }

  const refId = keccak256(toBytes(`refs/heads/${defaultBranch}`));
  const [commitValue, manifestDigest, manifestSize, revision] = await client.readContract({
    address: core,
    abi: coreAbi,
    functionName: "refs",
    args: [repositoryId, refId],
    blockNumber,
  });
  const commit = commitValue === "0x0000000000000000000000000000000000000000"
    ? null
    : commitValue.slice(2).toLowerCase();

  return {
    directory,
    core,
    repositoryId,
    owner,
    name: repositoryName,
    defaultBranch,
    frozen,
    commit,
    manifestDigest: commit ? manifestDigest : null,
    manifestSize: Number(manifestSize),
    revision,
    blockNumber,
  };
}

export function suiteV5DefaultRef(repository: SuiteV5Repository): SuiteV5Ref[] {
  return repository.commit ? [{
    name: `refs/heads/${repository.defaultBranch}`,
    commit: repository.commit,
    revision: repository.revision,
  }] : [];
}

export async function readSuiteV5Refs(
  cfg: AppConfig,
  explorer: string,
  repository: SuiteV5Repository,
  signal: AbortSignal,
): Promise<{ refs: SuiteV5Ref[]; updates: SuiteV5RefUpdate[] }> {
  const index = new URL(explorerLogsUrl(explorer, repository.core, toEventSelector(refUpdated)));
  index.searchParams.set("topic1", repository.repositoryId);
  index.searchParams.set("topic0_1_opr", "and");
  const blocks = new Set<bigint>();

  // The explorer locates historical blocks. Only logs fetched from the verified core are displayed.
  async function findBlocks(from: bigint, to: bigint): Promise<void> {
    index.searchParams.set("fromBlock", from.toString());
    index.searchParams.set("toBlock", to.toString());
    const response = await fetch(index, { signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]) });
    if (!response.ok) throw new Error("Ref index unavailable.");
    const body = await response.json() as { status: string; message: string; result: { blockNumber: string }[] };
    if (body.status === "0" && /no (records|logs)/i.test(body.message)) return;
    if (body.status !== "1" || !Array.isArray(body.result)) throw new Error("Ref index unavailable.");
    if (body.result.length >= logPageLimit && from < to) {
      const middle = (from + to) / 2n;
      await findBlocks(from, middle);
      await findBlocks(middle + 1n, to);
      return;
    }
    for (const { blockNumber } of body.result) {
      const block = BigInt(blockNumber);
      if (block < from || block > to) throw new Error("Invalid ref index block.");
      blocks.add(block);
    }
  }

  await findBlocks(0n, repository.blockNumber);
  const client = createPublicClient({ transport: http(cfg.evmRpc) });
  const orderedBlocks = [...blocks].sort((a, b) => a < b ? -1 : 1);
  const current = new Map<string, SuiteV5Ref>();
  const updates: SuiteV5RefUpdate[] = [];
  for (let start = 0; start < orderedBlocks.length; start += 6) {
    signal.throwIfAborted();
    const batches = await Promise.all(orderedBlocks.slice(start, start + 6).map((blockNumber) =>
      client.getLogs({
        address: repository.core, event: refUpdated, strict: true,
        args: { repository: repository.repositoryId, updater: repository.owner },
        fromBlock: blockNumber, toBlock: blockNumber,
      }),
    ));
    for (const logs of batches) {
      for (const { args, blockNumber, transactionHash } of logs.sort((a, b) => a.logIndex - b.logIndex)) {
        const { refName: name, refState } = args;
        const { revision } = refState;
        if (revision !== (current.get(name)?.revision ?? 0n) + 1n) throw new Error("Ref history incomplete.");
        const ref = { name, commit: refState.commit.slice(2), revision };
        current.set(name, ref);
        updates.push({ ...ref, blockNumber, transaction: transactionHash });
      }
    }
  }
  const [defaultRef] = suiteV5DefaultRef(repository);
  if (defaultRef && current.get(defaultRef.name)?.revision !== defaultRef.revision) throw new Error("Ref history incomplete.");
  const refs = [...current.values()].sort((left, right) => left.name.localeCompare(right.name));
  for (let start = 0; start < refs.length; start += 6) {
    signal.throwIfAborted();
    await Promise.all(refs.slice(start, start + 6).map(async (ref) => {
      const [commit, , , revision] = await client.readContract({
        address: repository.core, abi: coreAbi, functionName: "refs", blockNumber: repository.blockNumber,
        args: [repository.repositoryId, keccak256(toBytes(ref.name))],
      });
      if (ref.commit !== commit.slice(2) || ref.revision !== revision) throw new Error("Ref history incomplete.");
    }));
  }
  return { refs, updates: updates.reverse() };
}
