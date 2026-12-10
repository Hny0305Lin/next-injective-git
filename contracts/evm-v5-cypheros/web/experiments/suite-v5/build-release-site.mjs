import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { proofFiles } from './release-proof-artifacts.mjs';
import { stableReleaseOrigin } from './paid-profile.mjs';

const [destination, artifactDir, apiOrigin] = process.argv.slice(2);
if (!destination || !artifactDir) {
  throw new Error('Usage: node build-release-site.mjs <existing Release page directory> <CypherOS proof artifacts> [stable API origin]');
}
const out = resolve(destination);
const currentPage = await readFile(join(out, 'index.html'), 'utf8');
const bootstrap = currentPage.match(/<script id="suite-v5-bootstrap" type="application\/json">([^<]+)<\/script>/)?.[1];
if (!bootstrap) throw new Error('Existing public Release profile is required');
const { profile, release, releaseRef = release } = JSON.parse(bootstrap);
if (profile.version !== 5 || profile.chainId !== 1439 || (release && release.kind !== 'fixed-release') ||
    !/^[a-f0-9]{32}$/.test(releaseRef?.resource ?? '') || !/^[a-f0-9]{64}$/.test(releaseRef?.digest ?? '')) {
  throw new Error('Expected an existing Suite v5 fixed Release on Injective testnet');
}
profile.origin = stableReleaseOrigin(apiOrigin ?? profile.origin);
if (profile.origin === profile.webOrigin) throw new Error('Fixed Release API and Pages require separate origins');
const artifacts = await Promise.all(Object.values(proofFiles).flat().map(async ([name, length, sha256]) => {
  const bytes = await readFile(join(artifactDir, name));
  if (bytes.length !== length || createHash('sha256').update(bytes).digest('hex') !== sha256) {
    throw new Error('Invalid CypherOS proof artifact ' + name);
  }
  return { name, bytes };
}));
const bundle = await build({
  absWorkingDir: import.meta.dirname, entryPoints: { main: 'release-page.mjs' }, outdir: out,
  bundle: true, splitting: true, minify: true, platform: 'browser', format: 'esm',
  outExtension: { '.js': '.mjs' }, chunkNames: 'chunks/[name]-[hash]', legalComments: 'linked', write: false,
});
await mkdir(join(out, 'chunks'), { recursive: true });
for (const output of bundle.outputFiles) {
  const contents = output.path.endsWith('.LEGAL.txt') ? output.text.replace(/[\t ]+$/gm, '') : output.contents;
  await writeFile(output.path, contents);
}
await mkdir(join(out, 'proof'), { recursive: true });
for (const { name, bytes } of artifacts) {
  await writeFile(join(out, 'proof', name), bytes);
}
const html = await readFile(join(import.meta.dirname, 'fixed-release-page.html'), 'utf8');
const publicBootstrap = JSON.stringify({ profile, releaseRef: { resource: releaseRef.resource, digest: releaseRef.digest } })
  .replaceAll('<', '\\u003c');
await writeFile(join(out, 'index.html'), html.replace('type="application/json"></script>',
  () => 'type="application/json">' + publicBootstrap + '</script>'));
