import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { build } from "esbuild";

const webRoot = resolve(import.meta.dirname, "..");
const entry = resolve(webRoot, "server/suite-v5-service-entry.mjs");
const output = resolve(webRoot, "server/suite-v5-service.mjs");
const publicRoot = resolve(webRoot, "public");
const releaseRoot = resolve(publicRoot, "suite-v5-release");
const releaseSource = resolve(webRoot, "../contracts/evm-v5-cypheros/web/experiments/suite-v5");
if (!releaseRoot.startsWith(publicRoot + sep)) throw new Error("Suite v5 Release output escaped the Web public directory");
await mkdir(dirname(output), { recursive: true });
const result = await build({
  absWorkingDir: webRoot,
  entryPoints: [entry],
  outfile: output,
  bundle: true,
  external: ["esbuild"],
  platform: "node",
  format: "esm",
  target: "node24",
  minify: false,
  legalComments: "none",
  logLevel: "info",
  write: false,
});
if (result.errors.length) throw new Error("Suite v5 service bundle failed");
await writeFile(output, result.outputFiles[0].contents);

await rm(releaseRoot, { recursive: true, force: true });
await mkdir(releaseRoot, { recursive: true });
const releaseBundle = await build({
  absWorkingDir: releaseSource,
  entryPoints: { main: "release-page.mjs" },
  outdir: releaseRoot,
  bundle: true,
  splitting: true,
  platform: "browser",
  format: "esm",
  target: "es2022",
  minify: true,
  outExtension: { ".js": ".mjs" },
  chunkNames: "chunks/[name]-[hash]",
  legalComments: "linked",
  write: false,
});
if (releaseBundle.errors.length) throw new Error("Suite v5 Release page bundle failed");
for (const file of releaseBundle.outputFiles) {
  await mkdir(dirname(file.path), { recursive: true });
  const contents = file.path.endsWith(".LEGAL.txt") ? file.text.replace(/[\t ]+$/gm, "") : file.contents;
  await writeFile(file.path, contents);
}
const releaseHTML = await readFile(join(releaseSource, "fixed-release-page.html"), "utf8");
await writeFile(join(releaseRoot, "index.html"), releaseHTML);
process.stdout.write("Suite v5 service and same-origin Release page bundled.\n");
