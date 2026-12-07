import { Fragment, useEffect, useMemo, useState } from "react";
import { AlertTriangle, ArrowUpLeft, ChevronDown, ChevronRight, File, Folder, FolderTree, GitCommit, HardDrive, LibraryBig } from "lucide-react";
import { Link, useNavigate } from "react-router-dom";
import { CodeBlock } from "@/components/CodeBlock";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Breadcrumb, BreadcrumbItem, BreadcrumbLink, BreadcrumbList, BreadcrumbPage, BreadcrumbSeparator } from "@/components/ui/breadcrumb";
import { buttonVariants } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Skeleton } from "@/components/ui/skeleton";
import type { AppConfig, RefInfo } from "@/lib/chain";
import { decodeText, type CommitMeta, type RepoStore, type TreeItem } from "@/lib/gitstore";
import { cn } from "@/lib/utils";
import { RefSelect } from "./RefSelect";
import { RepoFileTree, useDirectory, type FileLink, type ListDirectory } from "./RepoFileTree";
import { repoBrowseLink, repoNameFromBase, repoRefPath, useLoadedRef } from "./useRepoViews";

interface BrowserProps {
  cfg: AppConfig;
  store: RepoStore;
  refs: RefInfo[];
  current: RefInfo;
  kind: "tree" | "blob";
  path: string;
  base: string;
  search: string;
}

export default function RepoBrowser({ cfg, store, refs, current, kind, path, base, search }: BrowserProps) {
  const navigate = useNavigate();
  const { ready, status, err } = useLoadedRef(cfg, store, current);
  const refPath = repoRefPath(refs, current.ref_name);
  const link: FileLink = (kind, path) => repoBrowseLink(base, search, refPath, kind, path);
  const segments = path ? path.split("/") : [];
  const repository = repoNameFromBase(base);

  return (
    <section aria-label="Repository browser" className="repo-browser min-w-0 space-y-3">
      <div className="repo-browser-header">
        <RefSelect
          refs={refs}
          value={current.ref_name}
          onChange={(ref) => navigate(repoBrowseLink(base, search, ref, "tree"))}
          className="w-full"
        />
        <Breadcrumb aria-label="Repository path">
          <BreadcrumbList>
            <BreadcrumbItem>
              {segments.length ? (
                <BreadcrumbLink to={link("tree", "")}>
                  <LibraryBig className="size-4 shrink-0" aria-hidden />
                  <span className="break-all">{repository}</span>
                </BreadcrumbLink>
              ) : <BreadcrumbPage>{repository}</BreadcrumbPage>}
            </BreadcrumbItem>
            {segments.map((segment, index) => (
              <Fragment key={index}>
                <BreadcrumbSeparator />
                <BreadcrumbItem>
                  {index === segments.length - 1 ? <BreadcrumbPage>{segment}</BreadcrumbPage> : (
                    <BreadcrumbLink to={link("tree", segments.slice(0, index + 1).join("/"))} className="break-all">{segment}</BreadcrumbLink>
                  )}
                </BreadcrumbItem>
              </Fragment>
            ))}
          </BreadcrumbList>
        </Breadcrumb>
      </div>
      {err ? <BrowserError label="Could not load this ref" error={err} /> : ready ? (
        <BrowserContents
          key={current.ref_name + ":" + current.commit_sha}
          store={store}
          sha={current.commit_sha}
          kind={kind}
          path={path}
          link={link}
          commitLink={`${base}/commit/${current.commit_sha}${search}`}
        />
      ) : <BrowserLoading label={status || "Loading repository files…"} />}
    </section>
  );
}

function BrowserContents({ store, sha, kind, path, link, commitLink }: {
  store: RepoStore;
  sha: string;
  kind: "tree" | "blob";
  path: string;
  link: FileLink;
  commitLink: string;
}) {
  const listDirectory = useMemo<ListDirectory>(() => {
    const requests = new Map<string, Promise<TreeItem[]>>();
    return (directory) => {
      const cached = requests.get(directory);
      if (cached) return cached;
      const request = store.listTree(sha, directory)
        .then((items) => items.sort((a, b) => Number(b.type === "tree") - Number(a.type === "tree") || a.name.localeCompare(b.name)))
        .catch((error: unknown) => {
          requests.delete(directory);
          throw error;
        });
      requests.set(directory, request);
      return request;
    };
  }, [sha, store]);

  const [head, setHead] = useState<CommitMeta>();
  useEffect(() => {
    let active = true;
    store.commitMeta(sha).then(
      (commit) => { if (active) setHead(commit); },
      () => {},
    );
    return () => { active = false; };
  }, [sha, store]);

  return (
    <div className="repo-browser-grid">
      <aside aria-label="File navigation" className="repo-browser-sidebar">
        <Collapsible defaultOpen className="overflow-hidden rounded-lg border border-border bg-card">
          <CollapsibleTrigger
            className={cn(buttonVariants({ variant: "ghost" }), "group/files h-10 w-full justify-between rounded-none px-3 text-foreground")}
          >
            <span className="flex items-center gap-2">
              <FolderTree className="size-4 text-muted-foreground" aria-hidden />
              Files
            </span>
            <ChevronDown className="size-4 -rotate-90 text-muted-foreground transition-transform group-aria-expanded/files:rotate-0" aria-hidden />
          </CollapsibleTrigger>
          <CollapsibleContent>
            <div className="repo-tree-scroll border-t border-border p-1.5">
              <RepoFileTree listDirectory={listDirectory} fileLink={link} selectedPath={path} selectedKind={kind} />
            </div>
          </CollapsibleContent>
        </Collapsible>
      </aside>
      <div className="min-w-0">
        {kind === "tree" ? (
          <DirectoryPreview key={path} listDirectory={listDirectory} store={store} sha={sha} path={path} link={link} head={head} commitLink={commitLink} />
        ) : <FilePreview key={path} store={store} sha={sha} path={path} />}
      </div>
    </div>
  );
}

function DirectoryPreview({ listDirectory, store, sha, path, link, head, commitLink }: {
  listDirectory: ListDirectory;
  store: RepoStore;
  sha: string;
  path: string;
  link: FileLink;
  head?: CommitMeta;
  commitLink: string;
}) {
  const { entries, error } = useDirectory(listDirectory, path);
  if (error) return <BrowserError label="Could not open directory" error={error} />;
  if (!entries) return <BrowserLoading label="Loading directory…" />;
  const readme = entries.find((entry) => entry.type === "blob" && /^readme(?:\.(?:md|markdown|txt))?$/i.test(entry.name));

  return (
    <div className="space-y-4">
      <div className="overflow-hidden rounded-lg border border-border bg-card">
        {head && (
          <Link to={commitLink} className="repo-directory-commit flex min-w-0 items-center gap-2 border-b border-border bg-muted/45 px-3 py-2.5 text-sm hover:bg-muted hover:no-underline">
            <GitCommit className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <span className="min-w-0 flex-1 truncate font-medium">{head.message.split("\n")[0] || "Latest commit"}</span>
            {head.timestamp > 0 && (
              <time
                dateTime={new Date(head.timestamp * 1000).toISOString()}
                className="hidden shrink-0 text-xs text-muted-foreground md:inline"
              >
                {new Date(head.timestamp * 1000).toLocaleDateString()}
              </time>
            )}
            <code className="shrink-0 rounded-md border border-border bg-card px-1.5 py-0.5 text-xs text-muted-foreground">{head.oid.slice(0, 8)}</code>
          </Link>
        )}
        <ul aria-label="Directory contents" className="divide-y divide-border">
          {path && (
            <li>
              <Link to={link("tree", path.slice(0, Math.max(0, path.lastIndexOf("/"))))} className="repo-directory-row" aria-label="Parent directory">
                <ArrowUpLeft className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                <span>..</span>
              </Link>
            </li>
          )}
          {entries.map((entry) => {
            const folder = entry.type === "tree";
            const Icon = folder ? Folder : File;
            return (
              <li key={entry.name}>
                <Link to={link(folder ? "tree" : "blob", joinPath(path, entry.name))} className="repo-directory-row" title={entry.name}>
                  <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                  {folder && <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />}
                </Link>
              </li>
            );
          })}
        </ul>
        {entries.length === 0 && <p className="px-3 py-4 text-sm text-muted-foreground">Empty folder</p>}
      </div>
      {readme && <FilePreview store={store} sha={sha} path={joinPath(path, readme.name)} />}
    </div>
  );
}

function joinPath(parent: string, name: string) {
  return parent ? `${parent}/${name}` : name;
}

function FilePreview({ store, sha, path }: { store: RepoStore; sha: string; path: string }) {
  const [file, setFile] = useState<{ text: string | null; size: number }>();
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    store.readFile(sha, path).then(
      (bytes) => { if (active) setFile({ text: decodeText(bytes), size: bytes.byteLength }); },
      (err: unknown) => { if (active) setError(String(err)); },
    );
    return () => { active = false; };
  }, [path, sha, store]);

  if (error) return <BrowserError label="Could not open file" error={error} />;
  if (!file) return <BrowserLoading label="Loading file…" />;
  const fileName = path.split("/").at(-1) ?? "";
  if (file.text !== null) return <CodeBlock code={file.text} fileName={fileName} size={file.size} />;

  return (
    <Alert className="border-border p-4" role="status">
      <HardDrive />
      <AlertTitle>{fileName}</AlertTitle>
      <AlertDescription>Binary file · {file.size.toLocaleString()} bytes</AlertDescription>
    </Alert>
  );
}

function BrowserLoading({ label }: { label: string }) {
  return (
    <div role="status" className="space-y-3 rounded-lg border border-border bg-card p-4">
      <p className="text-sm text-muted-foreground">{label}</p>
      <Skeleton className="h-4 w-3/4" />
      <Skeleton className="h-4 w-1/2" />
    </div>
  );
}

function BrowserError({ label, error }: { label: string; error: string }) {
  return (
    <Alert variant="destructive" className="border-destructive/35">
      <AlertTriangle />
      <AlertTitle>{label}</AlertTitle>
      <AlertDescription className="min-w-0 break-words">{error}</AlertDescription>
    </Alert>
  );
}
