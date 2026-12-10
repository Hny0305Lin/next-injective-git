import { useEffect, useState } from "react";
import { ArrowLeft, File, Folder } from "lucide-react";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { VerifiedArchiveFile } from "../../../../contracts/evm-v5-cypheros/web/experiments/suite-v5/release-checkout.mjs";
import type { VerifiedReleaseArchive } from "./SuiteV5Checkout";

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

export function SuiteV5Code({ archive }: { archive: VerifiedReleaseArchive }) {
  const [selection, setSelection] = useState<{ path: string; file?: VerifiedArchiveFile }>({ path: "" });
  const { path, file } = selection;
  const directory = file ? path.slice(0, Math.max(path.lastIndexOf("/"), 0)) : path;
  const prefix = directory ? directory + "/" : "";
  const entries = new Map<string, VerifiedArchiveFile | undefined>();
  for (const item of archive.files) {
    if (!item.path.startsWith(prefix)) continue;
    const rest = item.path.slice(prefix.length);
    const separator = rest.indexOf("/");
    if (separator === -1) entries.set(rest, item);
    else entries.set(rest.slice(0, separator + 1), undefined);
  }
  const rows = [...entries].sort(([name, item], [otherName, otherItem]) =>
    Number(Boolean(item)) - Number(Boolean(otherItem)) || name.localeCompare(otherName));

  return (
    <section className="suite-v5-repo-panel">
      <div className="suite-v5-panel-bar">
        {path && (
          <button type="button" className="suite-v5-file-link" aria-label={file ? "Back to folder" : "Parent folder"}
            onClick={() => setSelection({ path: file ? directory : directory.slice(0, Math.max(directory.lastIndexOf("/"), 0)) })}>
            <ArrowLeft size={16} aria-hidden />
          </button>
        )}
        {path ? <code>{path}</code> : <strong>Release files</strong>}
      </div>
      {file ? <ArchiveFilePreview key={file.path} archive={archive.blob} file={file} /> : (
        <Table aria-label="Release files">
          <TableHeader>
            <TableRow><TableHead>Name</TableHead><TableHead className="text-right">Size</TableHead></TableRow>
          </TableHeader>
          <TableBody>
            {rows.map(([name, entry]) => {
              const Icon = entry ? File : Folder;
              const label = entry ? name : name.slice(0, -1);
              return (
                <TableRow key={name}>
                  <TableCell className="min-w-0 whitespace-normal">
                    <button type="button" className="suite-v5-file-link"
                      onClick={() => setSelection({ path: prefix + label, file: entry })}>
                      <Icon size={16} aria-hidden /><span>{label}</span>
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
  );
}
