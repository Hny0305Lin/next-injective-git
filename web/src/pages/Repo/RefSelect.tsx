import { GitBranch, Tag } from "lucide-react";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { RefInfo } from "@/lib/chain";
import { cn } from "@/lib/utils";
import { repoRefPath, shortRef } from "./useRepoViews";

export function RefSelect({ refs, value, onChange, className }: {
  refs: RefInfo[];
  value: string;
  onChange: (ref: string) => void;
  className?: string;
}) {
  const branches = refs.filter((ref) => !ref.ref_name.startsWith("refs/tags/"));
  const tags = refs.filter((ref) => ref.ref_name.startsWith("refs/tags/"));
  const groups = [[branches, "Branches", GitBranch], [tags, "Tags", Tag]] as const;

  return (
    <Select value={value} onValueChange={(ref) => onChange(repoRefPath(refs, ref))}>
      <SelectTrigger aria-label="Branch or tag" className={cn("w-48 max-w-full text-left", className)}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {groups.map(([group, label, Icon]) => (
          group.length > 0 && (
            <SelectGroup key={label} className="p-1">
              <SelectLabel>{label}</SelectLabel>
              {group.map(({ ref_name }) => {
                const name = label === "Tags" ? ref_name.slice("refs/tags/".length) : shortRef(ref_name);
                return (
                  <SelectItem key={ref_name} value={ref_name} textValue={name}>
                    <span className="flex min-w-0 items-center gap-2" title={name}>
                      <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                      <span className="truncate">{name}</span>
                    </span>
                  </SelectItem>
                );
              })}
            </SelectGroup>
          )
        ))}
      </SelectContent>
    </Select>
  );
}
