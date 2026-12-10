import { useEffect, useMemo, useState } from "react";
import { ArrowLeft, ChevronDown, File, Folder, FolderTree, GitBranch, Tag } from "lucide-react";
import { Button, buttonVariants } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { TreeItem } from "@/lib/gitstore";
import type { SuiteV5Ref } from "@/lib/suite-v5";
import type { VerifiedArchiveFile } from "../../../../contracts/evm-v5-cypheros/web/experiments/suite-v5/release-checkout.mjs";
import type { VerifiedReleaseArchive } from "./SuiteV5Checkout";
import { RepoFileTree } from "./RepoFileTree";
import { shortRef } from "./useRepoViews";

const maxPreviewBytes = 256 * 1024;

function ArchiveFilePreview({ archive, file }: { archive: Blob; file: VerifiedArchiveFile }) {
  const [preview, setPreview] = useState<{ text: string } | "unavailable" | null>(null);
  useEffect(() => {
    if (file.size > maxPreviewBytes) return;
    let active = true;
    void archive.slice(file.offset, file.offset + file.size).arrayBuffer().then((bytes) => {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      if (active) setPreview(text.includes("\0") ? "unavailable" : { text });
    }).catch(() => {
      if (active) setPreview("unavailable");
    });
    return () => { active = false; };
  }, [archive, file]);

  if (file.size > maxPreviewBytes || preview === "unavailable") {
    return <p className="suite-v5-file-message">Preview unavailable. Open Payment Details to download the archive.</p>;
  }
  if (!preview) return <p className="suite-v5-file-message" role="status">Loading file…</p>;
  if (!preview.text) return <p className="suite-v5-file-message">This file is empty.</p>;
  return <pre className="suite-v5-file-preview" aria-label="File contents" tabIndex={0}>{preview.text}</pre>;
}

function archiveDirectory(files: VerifiedArchiveFile[], path: string): TreeItem[] {
  const prefix = path ? path + "/" : "";
  const entries = new Map<string, TreeItem>();
  for (const file of files) {
    if (!file.path.startsWith(prefix)) continue;
    const relative = file.path.slice(prefix.length);
    const slash = relative.indexOf("/");
    const name = slash < 0 ? relative : relative.slice(0, slash);
    entries.set(name, slash < 0
      ? { name, oid: file.gitBlobOid, type: "blob", mode: "" }
      : { name, oid: "", type: "tree", mode: "" });
  }
  return [...entries.values()].sort((a, b) => Number(b.type === "tree") - Number(a.type === "tree") || a.name.localeCompare(b.name));
}

export function SuiteV5Code({ archive, refs, defaultBranch }: {
  archive: VerifiedReleaseArchive;
  refs: SuiteV5Ref[];
  defaultBranch: string;
}) {
  const [selectedRef, setSelectedRef] = useState("");
  const [selection, setSelection] = useState<{ kind: "tree" | "blob"; path: string }>({ kind: "tree", path: "" });
  const { path, kind } = selection;
  const ref = selectedRef ? refs.find(item => item.name === selectedRef) : refs.find(item =>
    item.name === `refs/heads/${defaultBranch}` && item.commit === archive.sourceCommit,
  );
  const refValue = ref?.name ?? "release";
  const missingSnapshot = ref && ref.commit !== archive.sourceCommit;
  const { listDirectory, files } = useMemo(() => ({
    listDirectory: async (directory: string) => archiveDirectory(archive.files, directory),
    files: new Map(archive.files.map(file => [file.path, file])),
  }), [archive]);
  const file = kind === "blob" ? files.get(path) : undefined;
  const rows = file ? [] : archiveDirectory(archive.files, path);
  const parent = path.slice(0, Math.max(path.lastIndexOf("/"), 0));
  const selectPath = (kind: "tree" | "blob", path: string) => setSelection({ kind, path });

  function changeRef(value: string) {
    setSelectedRef(value);
    selectPath("tree", "");
  }

  return (
    <section aria-label="Repository browser" className="repo-browser repo-browser-grid">
      <aside aria-label="File navigation" className="repo-browser-sidebar space-y-2">
        <Select value={refValue} onValueChange={changeRef}>
          <SelectTrigger aria-label="Branch or tag" className="w-full">
            <span className="flex min-w-0 items-center gap-2">
              {refValue.startsWith("refs/heads/") ? <GitBranch size={16} aria-hidden /> : <Tag size={16} aria-hidden />}
              <span className="truncate">{refValue === "release" ? "Fixed Release" : shortRef(refValue)}</span>
            </span>
          </SelectTrigger>
          <SelectContent>
            {(["refs/heads/", "refs/tags/"] as const).map(prefix => {
              const group = refs.filter(item => item.name.startsWith(prefix));
              return group.length > 0 && (
                <SelectGroup key={prefix}>
                  <SelectLabel>{prefix === "refs/heads/" ? "Branches" : "Tags"}</SelectLabel>
                  {group.map(item => <SelectItem key={item.name} value={item.name}>{item.name.slice(prefix.length)}</SelectItem>)}
                </SelectGroup>
              );
            })}
            <SelectGroup>
              <SelectLabel>Release</SelectLabel>
              <SelectItem value="release">Fixed Release · {archive.sourceCommit.slice(0, 8)}</SelectItem>
            </SelectGroup>
          </SelectContent>
        </Select>
        {!missingSnapshot && (
          <Collapsible defaultOpen className="suite-v5-repo-panel">
            <CollapsibleTrigger className={buttonVariants({
              variant: "ghost", className: "group/files h-10 w-full justify-between rounded-none px-3",
            })}>
              <span className="flex items-center gap-2"><FolderTree size={16} className="text-muted-foreground" aria-hidden />Files</span>
              <ChevronDown size={16} className="-rotate-90 text-muted-foreground group-aria-expanded/files:rotate-0" aria-hidden />
            </CollapsibleTrigger>
            <CollapsibleContent>
              <div className="repo-tree-scroll border-t border-border p-1.5">
                <RepoFileTree listDirectory={listDirectory} selectedPath={path} selectedKind={kind} onSelect={selectPath} />
              </div>
            </CollapsibleContent>
          </Collapsible>
        )}
      </aside>
      <section className="suite-v5-repo-panel" aria-label="Code preview">
        <div className="suite-v5-panel-bar">
          {path && <button type="button" className="suite-v5-file-link" aria-label="Parent folder" onClick={() => selectPath("tree", parent)}>
            <ArrowLeft size={16} aria-hidden />
          </button>}
          {path ? <code>{path}</code> : <strong>{missingSnapshot ? shortRef(refValue) : "Release files"}</strong>}
          {!missingSnapshot && <code className="ml-auto shrink-0 text-muted-foreground" title={archive.sourceCommit}>{archive.sourceCommit.slice(0, 8)}</code>}
        </div>
        {missingSnapshot ? (
          <div className="suite-v5-file-message space-y-2">
            <p>Ref commit <code className="break-all">{ref.commit}</code></p>
            <p>The purchased snapshot is available at the fixed Release commit.</p>
            <Button variant="outline" onClick={() => changeRef("release")}>View Release files</Button>
          </div>
        ) : file ? <ArchiveFilePreview key={file.path} archive={archive.blob} file={file} /> : (
          <Table aria-label="Release files">
            <TableHeader><TableRow><TableHead>Name</TableHead><TableHead className="text-right">Size</TableHead></TableRow></TableHeader>
            <TableBody>
              {rows.map(({ name, type }) => {
                const target = path ? path + "/" + name : name;
                const entry = files.get(target);
                const Icon = type === "tree" ? Folder : File;
                return (
                  <TableRow key={name}>
                    <TableCell className="min-w-0 whitespace-normal">
                      <button type="button" className="suite-v5-file-link" onClick={() => selectPath(type === "tree" ? "tree" : "blob", target)}>
                        <Icon size={16} aria-hidden /><span>{name}</span>
                      </button>
                    </TableCell>
                    <TableCell className="text-right text-muted-foreground">{entry ? entry.size.toLocaleString() + " B" : "—"}</TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
      </section>
    </section>
  );
}
