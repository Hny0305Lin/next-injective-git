import { readFile, writeFile } from "node:fs/promises";
import { renderToString } from "react-dom/server";
import { StaticRouter } from "react-router-dom/server.js";
import App from "../src/App";
import { WalletProvider } from "../src/lib/WalletContext";

const output = new URL("../dist/index.html", import.meta.url);
const html = await readFile(output, "utf8");
const root = '<div id="root"></div>';
if (!html.includes(root)) throw new Error("Missing application root in the Vite build");

// Keep the shared styles in the document so the prerender can paint without
// another request. Vite still loads each lazy route's own stylesheet.
const stylesheet = html.match(/<link rel="stylesheet" crossorigin href="(\/assets\/[^"]+\.css)">/);
if (!stylesheet) throw new Error("Missing application stylesheet in the Vite build");
const css = await readFile(new URL(stylesheet[1].slice(1), output), "utf8");

const home = renderToString(
  <StaticRouter location="/">
    <WalletProvider>
      <App />
    </WalletProvider>
  </StaticRouter>,
);
const styledHtml = html.replace(stylesheet[0], () => `<style>${css}</style>`);
await writeFile(output, styledHtml.replace(root, () => `<div id="root" data-prerendered>${home}</div>`));
