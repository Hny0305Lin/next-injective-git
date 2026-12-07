import { ChevronRight } from "lucide-react";
import type { ComponentProps } from "react";
import { Link } from "react-router-dom";
import { cn } from "@/lib/utils";

export function Breadcrumb(props: ComponentProps<"nav">) {
  return <nav data-slot="breadcrumb" aria-label="Breadcrumb" {...props} />;
}

export function BreadcrumbList({ className, ...props }: ComponentProps<"ol">) {
  return <ol data-slot="breadcrumb-list" className={cn("flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted-foreground", className)} {...props} />;
}

export function BreadcrumbItem(props: ComponentProps<"li">) {
  return <li data-slot="breadcrumb-item" className="inline-flex min-w-0 items-center" {...props} />;
}

export function BreadcrumbLink({ className, ...props }: ComponentProps<typeof Link>) {
  return (
    <Link
      data-slot="breadcrumb-link"
      className={cn("inline-flex min-w-0 items-center gap-1.5 rounded-md px-1.5 py-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground hover:no-underline focus-visible:outline-ring", className)}
      {...props}
    />
  );
}

export function BreadcrumbPage(props: ComponentProps<"span">) {
  return <span data-slot="breadcrumb-page" aria-current="page" className="rounded-md bg-muted px-2 py-1 font-medium break-all text-foreground" {...props} />;
}

export function BreadcrumbSeparator() {
  return <li data-slot="breadcrumb-separator" role="presentation" aria-hidden="true"><ChevronRight className="size-3.5" /></li>;
}
