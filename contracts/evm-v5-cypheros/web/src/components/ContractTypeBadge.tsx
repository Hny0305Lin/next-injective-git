import { Archive, Boxes, Database } from "lucide-react";
import { V1_ARCHIVE, V3_IPFS, V4_BYOS, usesByosStorage, versionLabel } from "../lib/suite-compat";

export type RepositoryContractKind = "evm-v2" | "cosmwasm-v1";

export function ContractTypeBadge({
  kind,
  suiteVersion,
}: {
  kind: RepositoryContractKind;
  /** Verified suite protocol version; v4+ repositories resolve their packs from BYOS buckets. */
  suiteVersion?: bigint;
}) {
  const legacy = kind === "cosmwasm-v1";
  const byos = !legacy && suiteVersion !== undefined && usesByosStorage(suiteVersion);
  if (byos) {
    return (
      <span
        className="contract-type-badge contract-evm-v4"
        title={versionLabel(V4_BYOS)}
      >
        <Database size={11} aria-hidden="true" />
        Suite v4
      </span>
    );
  }
  const Icon = legacy ? Archive : Boxes;
  const label = legacy ? versionLabel(V1_ARCHIVE) : "Suite v3";
  return (
    <span
      className={`contract-type-badge ${legacy ? "contract-cosmwasm" : "contract-evm"}`}
      title={legacy ? "Read-only Suite v1 archive contract" : versionLabel(V3_IPFS)}
    >
      <Icon size={11} aria-hidden="true" />
      {label}
    </span>
  );
}
