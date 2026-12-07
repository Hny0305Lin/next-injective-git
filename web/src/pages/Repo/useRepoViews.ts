// Shared URL parsing and ref utilities extracted from Repo.tsx

import { useEffect, useState } from "react";
import type { AppConfig, RefInfo } from "../../lib/chain";
import type { RepoStore } from "../../lib/gitstore";

export function shortRef(refName: string): string {
  if (refName.startsWith("refs/heads/")) return refName.slice("refs/heads/".length);
  if (refName.startsWith("refs/")) return refName.slice("refs/".length);
  return refName;
}

/** Return the repository segment from either an EVM or archive route base. */
export function repoNameFromBase(base: string): string {
  const segment = base.split("/").filter(Boolean).at(-1) ?? "";
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function isCosmWasmV1ArchivePath(pathname: string): boolean {
  return pathname === "/archive/cosmwasm-v1" || pathname.startsWith("/archive/cosmwasm-v1/");
}

export function findRef(refs: RefInfo[], short: string): RefInfo | undefined {
  return (
    (short.startsWith("refs/") ? refs.find((r) => r.ref_name === short) : undefined) ??
    refs.find((r) => r.ref_name === `refs/heads/${short}`) ??
    refs.find((r) => r.ref_name === `refs/${short}`) ??
    refs.find((r) => r.ref_name === short)
  );
}

export function repoRefPath(refs: RefInfo[], refName: string) {
  const short = shortRef(refName);
  return findRef(refs, short)?.ref_name === refName ? short : refName;
}

export interface View {
  kind: "tree" | "blob" | "commits" | "commit" | "refs" | "sponsors";
  ref: string;
  path: string;
}

/**
 * decodeURIComponent that tolerates a literal '%' in the segment.
 *
 * Older tree/blob links could include a literal percent sign in filenames.
 */
function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function parseView(splat: string, fallbackRef: string): View {
  const parts = splat.split("/").filter(Boolean);
  const kind = parts[0] ?? "";
  switch (kind) {
    case "tree":
    case "blob":
      return {
        kind,
        ref: safeDecode(parts[1] ?? fallbackRef),
        path: parts.slice(2).map(safeDecode).join("/"),
      };
    case "commits":
      return { kind, ref: safeDecode(parts[1] ?? fallbackRef), path: "" };
    case "commit":
      return { kind, ref: parts[1] ?? "", path: "" };
    case "refs":
    case "sponsors":
      return { kind, ref: fallbackRef, path: "" };
    default:
      return { kind: "tree", ref: fallbackRef, path: "" };
  }
}

export function repoBrowseLink(base: string, search: string, ref: string, kind: "tree" | "blob", path = "") {
  const segments = [kind, ref, ...path.split("/").filter(Boolean)];
  return base + "/" + segments.map(encodeURIComponent).join("/") + search;
}

export function useLoadedRef(cfg: AppConfig, store: RepoStore, current: RefInfo) {
  const [load, setLoad] = useState<{
    cfg: AppConfig;
    store: RepoStore;
    ref: RefInfo;
    ready: boolean;
    status: string;
    err: string;
  }>();

  useEffect(() => {
    let active = true;
    const publish = (ready: boolean, status = "", err = "") => {
      if (active) setLoad({ cfg, store, ref: current, ready, status, err });
    };
    store
      .loadRefVerifiedDispatch(cfg, current, (status) => publish(false, status))
      .then(() => publish(true))
      .catch((error: unknown) => publish(false, "", String(error)));
    return () => { active = false; };
  }, [current, cfg, store]);

  if (load?.ref === current && load.cfg === cfg && load.store === store) return load;
  return { ready: false, status: "", err: "" };
}
