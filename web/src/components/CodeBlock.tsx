import { useEffect, useMemo, useState, type ReactNode } from "react";
import { BookOpen, Check, Copy, FileCode2, WrapText } from "lucide-react";
import hljs from "highlight.js/lib/common";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Markdown } from "./Markdown";
import { showToast } from "./Toast";

const EXT_LANG: Record<string, string> = {
  c: "c", cpp: "cpp", css: "css", go: "go", h: "c", html: "xml",
  java: "java", js: "javascript", json: "json", jsx: "javascript",
  markdown: "markdown", md: "markdown", py: "python", rs: "rust",
  sh: "bash", sql: "sql", toml: "ini", ts: "typescript", tsx: "typescript",
  xml: "xml", yaml: "yaml", yml: "yaml",
};

function sourceLines(source: string, fileName: string): ReactNode[][] {
  const language = EXT_LANG[fileName.split(".").at(-1)?.toLowerCase() ?? ""];
  if (!language || !hljs.getLanguage(language) || source.length > 200_000) {
    return source.split("\n").map((line) => [line]);
  }

  const template = document.createElement("template");
  template.innerHTML = hljs.highlight(source, { language }).value;
  const lines: ReactNode[][] = [[]];
  const visit = (parent: Node, classes: string) => {
    for (const child of parent.childNodes) {
      if (child instanceof HTMLElement) {
        visit(child, `${classes} ${child.className}`);
      } else if (child.nodeType === Node.TEXT_NODE) {
        (child.textContent ?? "").split("\n").forEach((part, index) => {
          if (index > 0) lines.push([]);
          if (!part) return;
          const line = lines[lines.length - 1];
          line.push(classes ? <span key={line.length} className={classes}>{part}</span> : part);
        });
      }
    }
  };
  visit(template.content, "");
  return lines;
}

function CodeBlockContent({ code, fileName, wrap }: { code: string; fileName: string; wrap: boolean }) {
  const lines = useMemo(() => {
    // Keep very large text files in a single text node.
    const source = code.replace(/\r\n/g, "\n").replace(/\n$/, "");
    if (source.split("\n", 10001).length > 10000) return null;
    return sourceLines(source, fileName);
  }, [code, fileName]);

  return (
    <pre
      data-slot="code-block-content"
      data-wrap={wrap || undefined}
      dir="ltr"
      tabIndex={0}
      aria-label={`Source of ${fileName}`}
      className="repo-code-content focus-visible:outline-ring"
    >
      <code data-slot="code-block-code">
        {lines ? lines.map((line, index) => (
          <span data-slot="code-block-line" key={index} className="repo-code-line">
            <span aria-hidden="true" className="repo-code-line-number">{index + 1}</span>
            <span className="repo-code-line-text">{line.length > 0 ? line : "\n"}</span>
          </span>
        )) : code}
      </code>
    </pre>
  );
}

function CopyCode({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timeout = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timeout);
  }, [copied]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
    } catch {
      showToast("Could not copy the file");
    }
  };

  return (
    <>
      <Button type="button" variant="ghost" size="icon-sm" aria-label={copied ? "Copied" : "Copy source"} title="Copy source" onClick={copy}>
        {copied ? <Check /> : <Copy />}
      </Button>
      <span className="sr-only" role="status">{copied ? "Source copied" : ""}</span>
    </>
  );
}

export function CodeBlock({ code, fileName, size }: { code: string; fileName: string; size?: number }) {
  const markdown = /\.(?:md|markdown)$/i.test(fileName);
  const [mode, setMode] = useState(markdown ? "preview" : "source");
  const [wrap, setWrap] = useState(false);
  const FileIcon = markdown ? BookOpen : FileCode2;
  const source = <CodeBlockContent code={code} fileName={fileName} wrap={wrap} />;

  return (
    <Tabs value={mode} onValueChange={setMode} data-slot="code-block" className="min-w-0 flex-col gap-0 overflow-hidden rounded-lg border border-border bg-card">
      <div data-slot="code-block-header" className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-border bg-muted/45 px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <FileIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <span data-slot="code-block-title" className="truncate text-sm font-medium" title={fileName}>{fileName}</span>
          {size !== undefined && <span className="shrink-0 text-xs text-muted-foreground">{size.toLocaleString()} B</span>}
        </div>
        <div data-slot="code-block-actions" className="ml-auto flex shrink-0 items-center gap-1">
          {markdown && (
            <TabsList aria-label="Markdown view" className="mr-1">
              <TabsTrigger value="preview">Preview</TabsTrigger>
              <TabsTrigger value="source">Source</TabsTrigger>
            </TabsList>
          )}
          {mode === "source" && (
            <Button type="button" variant="ghost" size="icon-sm" aria-label="Wrap lines" title="Wrap lines" aria-pressed={wrap} className="aria-pressed:bg-accent" onClick={() => setWrap(!wrap)}>
              <WrapText />
            </Button>
          )}
          <CopyCode code={code} />
        </div>
      </div>
      {markdown ? (
        <>
          <TabsContent value="preview"><Markdown text={code} /></TabsContent>
          <TabsContent value="source">{source}</TabsContent>
        </>
      ) : source}
    </Tabs>
  );
}
