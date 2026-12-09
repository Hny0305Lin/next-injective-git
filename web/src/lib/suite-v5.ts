import {
  createPublicClient,
  encodeAbiParameters,
  getAddress,
  http,
  keccak256,
  parseAbi,
  toBytes,
  type Address,
  type Hex,
} from "viem";
import { toEvmAddress } from "./address";
import type { AppConfig } from "./profile";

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

export interface SuiteV5Repository {
  directory: Address;
  repositoryId: Hex;
  owner: Address;
  name: string;
  defaultBranch: string;
  frozen: boolean;
  commit: string | null;
  manifestDigest: Hex | null;
  manifestSize: number;
  revision: number;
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
    repositoryId,
    owner,
    name: repositoryName,
    defaultBranch,
    frozen,
    commit,
    manifestDigest: commit ? manifestDigest : null,
    manifestSize: Number(manifestSize),
    revision: Number(revision),
    blockNumber,
  };
}

export function suiteV5ReleaseMessage(
  profile: { chainId: number; directory: string },
  resource: string,
  manifest: { sha256: string; size: number },
  binding: unknown,
): string {
  return [
    "igit Suite v5 publication (local experiment)",
    String(profile.chainId),
    profile.directory,
    resource,
    manifest.sha256,
    String(manifest.size),
    JSON.stringify(binding),
  ].join("\n");
}
