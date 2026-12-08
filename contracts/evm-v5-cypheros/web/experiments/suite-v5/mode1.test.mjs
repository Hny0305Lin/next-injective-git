import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { createPublicClient, createTestClient, createWalletClient, http, keccak256, parseEther, toHex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { authorize, openResource } from './reader.mjs';

const require = createRequire(import.meta.url);
const root = resolve(import.meta.dirname, '../../..');
const run = promisify(execFile);
const suffix = process.platform === 'win32' ? '.exe' : '';
const bins = process.env.IGIT_V5_BIN;
const anvil = process.env.IGIT_V5_ANVIL;

async function port() {
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function waitFor(action, child) {
  for (let n = 0; n < 100; n++) {
    if (child.exitCode !== null || child.signalCode) throw new Error('Local test service exited');
    try { return await action(); } catch { await delay(100); }
  }
  throw new Error('Local test service did not become ready');
}

async function stop(child) {
  if (child.exitCode !== null || child.signalCode) return;
  const stopped = new Promise(resolve => child.once('exit', resolve));
  child.kill();
  await stopped;
}

test('mode 1 on Anvil through native Git helper and Web', { timeout: 240_000, skip: !bins || !anvil }, async (t) => {
  const tmp = await mkdtemp(join(tmpdir(), 'igit-v5-mode1-'));
  const authorHome = join(tmp, 'author');
  const readerHome = join(tmp, 'reader');
  const serverHome = join(tmp, 'service');
  const objects = join(tmp, 'objects');
  const source = join(tmp, 'fiction');
  await Promise.all([authorHome, readerHome, serverHome, objects, source].map(path => mkdir(path)));
  const rpcPort = await port();
  const rpc = 'http://127.0.0.1:' + rpcPort;
  const origin = 'http://127.0.0.1:' + await port();
  const node = spawn(anvil, ['--silent', '--host', '127.0.0.1', '--port', String(rpcPort), '--chain-id', '31337'], { stdio: 'ignore' });
  let server, browser;
  t.after(async () => {
    await browser?.close();
    if (server) await stop(server);
    await stop(node);
    await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  const chain = { id: 31337, name: 'Anvil', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [rpc] } } };
  const client = createPublicClient({ chain, transport: http(rpc, { retryCount: 0 }) });
  await waitFor(() => client.getChainId(), node);

  const [authorKey, readerKey, visitorKey] = [generatePrivateKey(), generatePrivateKey(), generatePrivateKey()];
  const [author, reader, visitor] = [authorKey, readerKey, visitorKey].map(privateKeyToAccount);
  const testClient = createTestClient({ chain, mode: 'anvil', transport: http(rpc) });
  await testClient.setBalance({ address: author.address, value: parseEther('10') });
  const deployer = createWalletClient({ account: author, chain, transport: http(rpc) });
  const solc = require(join(root, 'contracts/evm-v4-byos/node_modules/solc'));
  const contract = await readFile(join(root, 'contracts/evm-v5-private/src/SuiteDirectory.sol'), 'utf8');
  const output = JSON.parse(solc.compile(JSON.stringify({ language: 'Solidity',
    sources: { 'SuiteDirectory.sol': { content: contract } },
    settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: 'paris', outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object'] } } },
  })));
  assert.deepEqual(output.errors?.filter(error => error.severity === 'error') ?? [], []);
  for (const [name, artifact] of Object.entries(output.contracts['SuiteDirectory.sol'])) {
    const checked = JSON.parse(await readFile(join(root, 'cli/internal/chain/privateabi', name + '.json'), 'utf8'));
    assert.deepEqual(artifact.abi, checked);
  }
  const artifact = output.contracts['SuiteDirectory.sol'].SuiteDirectory;
  const deploy = async () => {
    const hash = await deployer.deployContract({ abi: artifact.abi, bytecode: '0x' + artifact.evm.bytecode.object, args: [author.address] });
    const result = await client.waitForTransactionReceipt({ hash });
    assert.equal(result.status, 'success');
    return result.contractAddress.toLowerCase();
  };
  const directory = await deploy();
  const otherDirectory = await deploy();
  const coreAddress = await client.readContract({ address: directory, abi: artifact.abi, functionName: 'core' });
  const coreAbi = output.contracts['SuiteDirectory.sol'].RepositoryCore.abi;
  const profile = { version: 5, chainId: 31337, rpc, origin, directory };
  const configFile = home => join(home, 'suite-v5.json');
  const setConfig = (home, keys) => writeFile(configFile(home), JSON.stringify({ ...profile, ...keys }));
  const authorSettings = { keyName: 'fixture', objectDir: objects };
  const readerSettings = { keyName: 'fixture' };
  await setConfig(authorHome, authorSettings);
  await setConfig(readerHome, readerSettings);
  await setConfig(serverHome, { objectDir: objects });

  const password = randomBytes(18).toString('hex');
  const passwordFile = join(tmp, 'password');
  const commandEnv = home => ({ ...process.env, IGIT_HOME: home, IGIT_EVM_KEY_PASSWORD: password,
    PATH: resolve(bins) + delimiter + process.env.PATH });
  const executable = name => resolve(bins, name + suffix);
  async function importWallet(home, key) {
    const exportFile = join(home, 'wallet.txt');
    await writeFile(exportFile, '[fixture]\nprivate_key_hex=' + key, { mode: 0o600 });
    try {
      await run(executable('evm-key-import-demo'), ['--export', exportFile, '--wallet', 'fixture', '--keystore',
        join(home, 'keystore'), '--name', 'fixture', '--password-file', passwordFile], { windowsHide: true });
    } finally {
      await rm(exportFile);
    }
  }
  await writeFile(passwordFile, password, { mode: 0o600 });
  await Promise.all([importWallet(authorHome, authorKey), importWallet(readerHome, readerKey)]);
  await rm(passwordFile);
  const cli = async (home, ...args) => (await run(executable('igit'), ['v5', ...args],
    { env: commandEnv(home), cwd: source, windowsHide: true })).stdout.trim();
  const git = async (cwd, home, ...args) => (await run('git', args,
    { env: { ...commandEnv(home), GIT_TERMINAL_PROMPT: '0' }, cwd, windowsHide: true })).stdout.trim();
  const bundle = process.env.IGIT_V5_BROWSER_BUNDLE || join(tmp, 'mode1.mjs');
  if (!process.env.IGIT_V5_BROWSER_BUNDLE) {
    await build({ entryPoints: [join(import.meta.dirname, 'mode1.mjs')], bundle: true,
      platform: 'browser', format: 'esm', outfile: bundle, logLevel: 'silent' });
  }
  const launch = async () => {
    const child = spawn(executable('igit'), ['v5', 'serve', bundle],
      { env: { ...process.env, IGIT_HOME: serverHome }, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let errors = '';
    child.stderr.on('data', data => { errors += data.toString(); });
    try {
      await waitFor(async () => {
        const res = await fetch(origin + '/profile');
        if (!res.ok) throw new Error('Service not listening');
      }, child);
    } catch (e) { await stop(child); throw Error(errors || e.message); }
    return child;
  };
  server = await launch();
  await cli(authorHome, 'key');
  await cli(authorHome, 'register');
  const readerFile = await cli(readerHome, 'key');
  const readerIdentity = JSON.parse(await readFile(readerFile, 'utf8'));
  await cli(readerHome, 'register');

  await git(source, authorHome, 'init', '-q', '-b', 'main', '--object-format=sha1');
  const record = async text => {
    await writeFile(join(source, 'README.md'), text);
    await git(source, authorHome, 'add', 'README.md');
    await git(source, authorHome, '-c', 'user.name=Fictional Author', '-c', 'user.email=author@example.invalid',
      '-c', 'commit.gpgSign=false', 'commit', '-qm', 'Fictional revision');
    return git(source, authorHome, 'rev-parse', 'HEAD');
  };
  const first = await record('Fictional private content: first\n');
  const repo = await cli(authorHome, 'create', 'fiction', 'main');
  await setConfig(authorHome, { ...authorSettings, directory: otherDirectory });
  assert.equal(await cli(authorHome, 'create', 'fiction', 'main'), repo);
  await setConfig(authorHome, authorSettings);
  assert.equal(await cli(authorHome, 'publish', repo), first);
  const url = 'igit://' + directory + '/' + repo;
  const clone = join(tmp, 'reader-clone');
  await assert.rejects(git(tmp, readerHome, 'clone', url, clone), /access denied/i);
  await cli(authorHome, 'invite', repo, reader.address);
  assert.equal(await git(tmp, readerHome, 'ls-remote', url, 'HEAD'), first + '\tHEAD');
  await git(tmp, readerHome, 'clone', url, clone);
  assert.match(await readFile(join(clone, 'README.md'), 'utf8'), /private content: first/);
  await git(clone, readerHome, 'fetch', 'origin');
  await assert.rejects(git(clone, readerHome, 'push', 'origin', 'main'), /push|read.only/i);

  browser = await chromium.launch({ executablePath: process.env.IGIT_V5_CHROMIUM || undefined, headless: true });
  const page = await browser.newPage();
  const wallet = async (page, account, network = 31337) => {
    await page.exposeFunction('igitFixtureSign', async ([method, params]) => {
      if (method === 'eth_chainId') return toHex(network);
      if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [account.address];
      if (method === 'personal_sign') return account.signMessage({ message: { raw: params[0] } });
      throw new Error('Unexpected test wallet action');
    });
    await page.addInitScript(() => Object.defineProperty(window, 'ethereum', {
      value: { request: ({ method, params }) => window.igitFixtureSign([method, params]) },
    }));
  };
  await wallet(page, reader);
  async function webRead(expected) {
    await page.goto(origin + '/?repository=' + repo + '&directory=' + directory);
    await page.getByText('Directory ' + directory).waitFor();
    await page.locator('input[name=key]').setInputFiles(readerFile);
    await page.getByRole('button', { name: '用钱包签名读取' }).click();
    await page.getByRole('status').filter({ hasText: expected }).waitFor({ timeout: 12_000 });
  }
  await webRead('已验证并解密仓库');
  await page.getByRole('button', { name: 'README.md' }).click();
  await page.locator('#content').filter({ hasText: /private content: first/ }).waitFor();

  const publication = async () => (await fetch(origin + '/publication/' + repo)).json();
  const old = await publication();
  const chainRef = () => client.readContract({ address: coreAddress, abi: coreAbi, functionName: 'refs',
    args: [repo, keccak256(toHex('refs/heads/main'))] });
  const assertRef = async (commit, publication, revision) => {
    const [tip, digest, size, currentRevision] = await chainRef();
    assert.equal(tip, '0x' + commit);
    assert.equal(digest, '0x' + publication.manifest.sha256);
    assert.equal(size, BigInt(publication.manifest.size));
    assert.equal(currentRevision, revision);
    t.diagnostic('Anvil ref revision ' + revision + ' · Git ' + commit + ' · manifest ' + digest);
  };
  await assertRef(first, old, 1n);
  const readerAccess = entry => authorize(profile, reader, readerIdentity, entry.resource, 'read');
  const access = await readerAccess(old);
  const payloadPath = join(objects, new URL(access.payloadUrl).pathname.split('/').at(-1));
  const original = await readFile(payloadPath);
  const corrupted = Buffer.from(original);
  corrupted[15] ^= 1;
  await writeFile(payloadPath, corrupted);
  try {
    await assert.rejects(git(tmp, readerHome, 'clone', url, join(tmp, 'corrupted')), /integrity/);
    await webRead('完整性校验失败');
  } finally {
    await writeFile(payloadPath, original);
  }
  assert.equal((await fetch(access.payloadUrl.replace(/expires=\d+/, 'expires=1'))).status, 403);

  await setConfig(readerHome, { ...readerSettings, chainId: 31338 });
  await assert.rejects(git(tmp, readerHome, 'ls-remote', url), /chain ID mismatch/);
  await setConfig(readerHome, readerSettings);
  const alternate = 'igit://' + otherDirectory + '/' + repo;
  await assert.rejects(git(tmp, readerHome, 'ls-remote', alternate), /Directory differs/);
  await setConfig(readerHome, { ...readerSettings, directory: otherDirectory });
  assert.equal(await git(tmp, readerHome, 'ls-remote', alternate), '');
  await setConfig(readerHome, readerSettings);
  await page.goto(origin + '/?repository=' + repo + '&directory=' + otherDirectory);
  await page.getByRole('status').filter({ hasText: '独立配置无效' }).waitFor();
  const wrongNetwork = await browser.newPage();
  await wallet(wrongNetwork, reader, 31338);
  await wrongNetwork.goto(origin + '/?repository=' + repo + '&directory=' + directory);
  await wrongNetwork.getByText('Directory ' + directory).waitFor();
  await wrongNetwork.locator('input[name=key]').setInputFiles(readerFile);
  await wrongNetwork.getByRole('button', { name: '用钱包签名读取' }).click();
  await wrongNetwork.getByRole('status').filter({ hasText: '钱包网络与实验配置不符' }).waitFor();
  await wrongNetwork.close();
  const visitorPage = await browser.newPage();
  await wallet(visitorPage, visitor);
  await visitorPage.goto(origin + '/?repository=' + repo + '&directory=' + directory);
  await visitorPage.getByText('Directory ' + directory).waitFor();
  const keyDownload = visitorPage.waitForEvent('download');
  await visitorPage.getByRole('button', { name: '生成并登记读取密钥' }).click();
  const download = await keyDownload;
  const visitorKeyFile = join(tmp, 'visitor-key.json');
  await download.saveAs(visitorKeyFile);
  await visitorPage.getByRole('status').filter({ hasText: '钱包已登记' }).waitFor();
  await visitorPage.locator('input[name=key]').setInputFiles(visitorKeyFile);
  await visitorPage.getByRole('button', { name: '用钱包签名读取' }).click();
  await visitorPage.getByRole('status').filter({ hasText: '访问被拒绝' }).waitFor();
  await visitorPage.close();
  const visitorIdentity = JSON.parse(await readFile(visitorKeyFile, 'utf8'));
  await assert.rejects(authorize(profile, visitor, visitorIdentity, old.resource, 'read'), /access denied/i);
  await assert.rejects(authorize(profile, reader, visitorIdentity, old.resource, 'read'), /access denied/i);
  await assert.rejects(cli(readerHome, 'invite', repo, visitor.address), /access denied/i);
  const second = await record('Fictional private content: second\n');
  const failing = join(tmp, 'missing-store');
  await setConfig(authorHome, { ...authorSettings, objectDir: failing });
  await assert.rejects(cli(authorHome, 'publish', repo), /write Suite v5 ciphertext/i);
  await setConfig(authorHome, authorSettings);

  // Block only the atomic authorization-state write, after both uploads.
  const state = join(serverHome, 'suite-v5-service.json');
  const savedState = state + '.backup';
  await rename(state, savedState);
  await mkdir(state);
  const objectsBefore = (await readdir(objects)).length;
  try {
    await assert.rejects(cli(authorHome, 'publish', repo), /publish protected file/);
    assert.equal((await readdir(objects)).length, objectsBefore + 2);
    assert.equal((await publication()).manifest.sha256, old.manifest.sha256);
    await assertRef(first, old, 1n);
  } finally {
    await rm(state, { recursive: true });
    await rename(savedState, state);
  }
  await git(tmp, readerHome, 'clone', url, join(tmp, 'after-failure'));
  await webRead('已验证并解密仓库');

  assert.equal(await cli(authorHome, 'publish', repo), second);
  await git(clone, readerHome, 'fetch', 'origin');
  assert.equal(await git(clone, readerHome, 'rev-parse', 'origin/main'), second);
  await webRead('已验证并解密仓库');
  await page.getByRole('button', { name: 'README.md' }).click();
  await page.locator('#content').filter({ hasText: /private content: second/ }).waitFor();
  const beforeRevoke = await publication();
  await assertRef(second, beforeRevoke, 2n);
  const beforeAccess = await readerAccess(beforeRevoke);
  await cli(authorHome, 'revoke', repo, reader.address);
  await assert.rejects(readerAccess(beforeRevoke), /access denied/i);
  const third = await record('Fictional private content: after revocation\n');
  assert.equal(await cli(authorHome, 'publish', repo), third);
  await assert.rejects(git(clone, readerHome, 'fetch', 'origin'), /access denied/i);
  await webRead('访问被拒绝');
  assert.equal(await git(clone, readerHome, 'rev-parse', 'origin/main'), second);
  assert.match(await readFile(join(clone, 'README.md'), 'utf8'), /private content: first/);
  const rotated = await publication();
  await assertRef(third, rotated, 3n);
  await assert.rejects(readerAccess(rotated), /access denied/i);

  // Confirm the captured key for the prior revision cannot open the new ciphertext.
  const authorIdentity = JSON.parse(await readFile(join(authorHome, 'v5-key-' + author.address.toLowerCase() + '.json'), 'utf8'));
  const priorKey = await crypto.subtle.importKey('pkcs8', Buffer.from(readerIdentity.privateKey, 'base64url'),
    { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['decrypt']);
  const { contextFor } = await import('./reader.mjs');
  const oldBytes = await crypto.subtle.decrypt({ name: 'RSA-OAEP', label: contextFor(profile, beforeRevoke.resource, 'key') },
    priorKey, Buffer.from(beforeAccess.envelope, 'base64url'));
  const oldAES = await crypto.subtle.importKey('raw', oldBytes, 'AES-GCM', false, ['decrypt']);
  const cipher = await readFile(join(objects, rotated.manifest.sha256));
  await assert.rejects(crypto.subtle.decrypt({ name: 'AES-GCM', iv: cipher.subarray(0, 12),
    additionalData: contextFor(profile, rotated.resource, 'manifest') }, oldAES, cipher.subarray(12)), { name: 'OperationError' });
  await stop(server);
  server = await launch();
  await assert.rejects(readerAccess(rotated), /access denied/i);
  const reopened = await openResource({ ...profile, publisher: author.address }, author, authorIdentity, rotated.resource,
    { publication: rotated });
  assert.equal(reopened.manifest.commit, third);
});

