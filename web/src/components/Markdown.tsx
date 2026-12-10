import { useMemo } from "react";
import { marked } from "marked";
import DOMPurify from "dompurify";
import parse, { Element, type HTMLReactParserOptions } from "html-react-parser";
import {
  CodeBlock, CodeBlockActions, CodeBlockContent, CodeBlockCopyButton, CodeBlockHeader, CodeBlockTitle,
} from "@/components/ui/code-block";

const codeBlockOptions: HTMLReactParserOptions = {
  replace(node) {
    if (!(node instanceof Element) || node.name !== "pre") return;
    const [code] = node.children;
    if (!(code instanceof Element) || code.name !== "code") return;
    const [text] = code.children;
    if (code.children.length !== 1 || text.type !== "text") return;

    const value = text.data.replace(/\n$/, "");
    const language = /(?:^|\s)language-(\S+)/.exec(code.attribs.class ?? "")?.[1];
    return (
      <CodeBlock>
        <CodeBlockHeader>
          <CodeBlockTitle>{language ?? "Code"}</CodeBlockTitle>
          <CodeBlockActions><CodeBlockCopyButton value={value} /></CodeBlockActions>
        </CodeBlockHeader>
        <CodeBlockContent>{value}</CodeBlockContent>
      </CodeBlock>
    );
  },
};

/** Renders markdown text, sanitized, GitHub-flavored enough for READMEs. */
export function Markdown({ text, codeBlocks = false }: { text: string; codeBlocks?: boolean }) {
  return useMemo(() => {
    const raw = marked.parse(text, { async: false, gfm: true, breaks: false }) as string;
    const html = codeBlocks ? DOMPurify.sanitize(raw, { USE_PROFILES: { html: true }, FORBID_TAGS: ["style"] })
      : DOMPurify.sanitize(raw);
    return codeBlocks
      ? <div className="markdown-body">{parse(html, codeBlockOptions)}</div>
      : <div className="markdown-body" dangerouslySetInnerHTML={{ __html: html }} />;
  }, [text, codeBlocks]);
}
