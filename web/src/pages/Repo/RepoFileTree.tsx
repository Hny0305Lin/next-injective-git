import { useEffect, useState } from "react";
import { ChevronRight, File, Folder, FolderOpen } from "lucide-react";
import { Link } from "react-router-dom";
import { buttonVariants } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Skeleton } from "@/components/ui/skeleton";
import type { TreeItem } from "@/lib/gitstore";
import { cn } from "@/lib/utils";

export type FileLink = (kind: "tree" | "blob", path: string) => string;
export type ListDirectory = (path: string) => Promise<TreeItem[]>;

type FileSelection =
  | { fileLink: FileLink; onSelect?: never }
  | { fileLink?: never; onSelect: (kind: "tree" | "blob", path: string) => void };

type FileTreeProps = FileSelection & {
  listDirectory: ListDirectory;
  selectedPath: string;
  selectedKind: "tree" | "blob";
};

const rowStyle = "flex min-w-0 items-center gap-2 rounded-md text-sm has-[[aria-current]]:bg-accent";
const linkStyle = "flex min-w-0 flex-1 items-center gap-2 rounded-md py-1.5 text-foreground hover:text-foreground hover:no-underline focus-visible:outline-ring";

function TreeEntry({ kind, path, name, icon: Icon, ...props }: FileSelection & {
  kind: "tree" | "blob";
  path: string;
  name: string;
  icon: typeof File;
  selected: boolean;
}) {
  const children = <><Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden /><span className="truncate">{name}</span></>;
  const current = props.selected ? "page" : undefined;
  return props.fileLink ? (
    <Link to={props.fileLink(kind, path)} className={linkStyle} aria-current={current} title={name}>{children}</Link>
  ) : (
    <button type="button" onClick={() => props.onSelect(kind, path)} className={cn(linkStyle, "text-left")} aria-current={current} title={name}>{children}</button>
  );
}

export function useDirectory(listDirectory: ListDirectory, path: string) {
  const [entries, setEntries] = useState<TreeItem[]>();
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    listDirectory(path).then(
      (items) => { if (active) setEntries(items); },
      (err: unknown) => { if (active) setError(String(err)); },
    );
    return () => { active = false; };
  }, [listDirectory, path]);

  return { entries, error };
}

export function RepoFileTree(props: FileTreeProps) {
  return <DirectoryNodes directory="" {...props} />;
}

function DirectoryNodes({ directory, ...props }: FileTreeProps & { directory: string }) {
  const { entries, error } = useDirectory(props.listDirectory, directory);
  if (error) return <p role="status" className="px-2 py-1 text-xs break-words text-destructive">Could not open directory</p>;
  if (!entries) return <Skeleton role="status" aria-label="Loading directory" className="mx-2 my-1 h-5" />;
  if (!entries.length) return <p className="px-2 py-1 text-xs text-muted-foreground">Empty folder</p>;

  return (
    <ul className="flex flex-col gap-0.5">
      {entries.map((entry) => {
        const path = directory ? `${directory}/${entry.name}` : entry.name;
        return (
          <li key={path} className="min-w-0">
            {entry.type === "tree" ? <FolderNode name={entry.name} path={path} {...props} /> : (
              <div className={cn(rowStyle, "pl-8 hover:bg-muted")}>
                <TreeEntry {...props} kind="blob" path={path} name={entry.name} icon={File}
                  selected={props.selectedKind === "blob" && props.selectedPath === path} />
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function FolderNode({ name, path, ...props }: FileTreeProps & { name: string; path: string }) {
  const { selectedPath, selectedKind } = props;
  const [override, setOverride] = useState<{ selectedPath: string; open: boolean }>();
  const selected = selectedKind === "tree" && selectedPath === path;
  const containsSelection = selected || selectedPath.startsWith(path + "/");
  const open = containsSelection && override?.selectedPath !== selectedPath ? true : override?.open ?? false;
  const FolderIcon = open ? FolderOpen : Folder;

  return (
    <Collapsible open={open} onOpenChange={(open) => setOverride({ selectedPath, open })}>
      <div className={cn(rowStyle, "gap-1 hover:bg-muted")}>
        <CollapsibleTrigger
          aria-label={`${open ? "Collapse" : "Expand"} ${name}`}
          className={buttonVariants({ variant: "ghost", size: "icon-sm", className: "shrink-0 text-muted-foreground" })}
        >
          <ChevronRight className={cn("size-3.5 transition-transform motion-reduce:transition-none", open && "rotate-90")} />
        </CollapsibleTrigger>
        <TreeEntry {...props} kind="tree" path={path} name={name} icon={FolderIcon} selected={selected} />
      </div>
      <CollapsibleContent>
        {open && (
          <div className="ms-3.5 border-s border-border pl-1">
            <DirectoryNodes directory={path} {...props} />
          </div>
        )}
      </CollapsibleContent>
    </Collapsible>
  );
}
