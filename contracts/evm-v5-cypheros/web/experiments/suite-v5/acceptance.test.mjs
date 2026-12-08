import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { createHash, randomBytes } from 'node:crypto';
import { chromium } from 'playwright';
import { privateKeyToAccount } from 'viem/accounts';
import { receiptMessage } from './orders.mjs';
import { authorize, decode, hash, openResource, post, readMessage } from './reader.mjs';
import { start } from './service.mjs';

const run = promisify(execFile);
const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
const cli = (...args) => run(process.execPath, [join(import.meta.dirname, 'cli.mjs'), ...args]);
const commitment = () => randomBytes(32).toString('hex');

async function freePort() {
  const server = createServer();
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port;
}

test('isolated Suite v5 acceptance', async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'igit-v5-test-'));
  const directory = join(tmp, 'state');
  await cli('init', directory, String(await freePort()));
  const actor = (name) => json(join(directory, name + '.json')).identity;
  const serviceDirectory = join(directory, 'service');
  const config = json(join(serviceDirectory, 'service.json'));
  const ids = json(join(directory, 'resources.json'));
  const { profile } = config;
  const owner = actor('owner');
  const invited = actor('invited');
  const other = actor('other');
  const account = (identity) => privateKeyToAccount(identity.walletKey);
  let server = await start(serviceDirectory, config, { demoWallets: true });
  let browser;
  t.after(async () => {
    await browser?.close();
    await server.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  const read = (identity, id) => openResource(profile, account(identity), identity, id);
  const access = (identity, id) => authorize(profile, account(identity), identity, id, 'read');
  const signOrder = (identity) => authorize(profile, account(identity), identity, ids.release, 'order');
  const cliRead = (name, id, output) => cli('read', join(directory, name + '.json'), id, join(tmp, output));
  const signReceipt = async (receipt) => account({ walletKey: json(join(directory, 'simulator.json')).verifierKey })
    .signMessage({ message: receiptMessage(receipt) });
  const receiptFor = (order, payment) => ({ ...order, orderId: order.id, commitment: payment });
  const redeem = async (receipt) => post(profile.origin, 'redeem', { receipt, signature: await signReceipt(receipt) });

  await t.test('wallet-bound CLI export, wrong key, signed challenge replay and ciphertext checks', async () => {
    await assert.rejects(access(invited, ids.invited), /Access denied/);
    await assert.rejects(authorize(profile, account(other), other, ids.invited, 'invite/' + invited.address), /Access denied/);
    await cli('invite', join(directory, 'owner.json'), ids.invited, invited.address);
    await cliRead('invited', ids.invited, 'invite.git');
    execFileSync('git', ['clone', '--quiet', join(tmp, 'invite.git'), join(tmp, 'check')]);
    assert.match(readFileSync(join(tmp, 'check/README.md'), 'utf8'), /Invitation version one/);
    assert.equal(execFileSync('git', ['-C', join(tmp, 'check'), 'rev-list', '--count', 'HEAD']).toString().trim(), '2');
    await assert.rejects(cliRead('other', ids.invited, 'denied.git'), /Access denied/);
    await assert.rejects(openResource(profile, account(invited), other, ids.invited), /Access denied/);
    const input = { resource: ids.invited, wallet: invited.address, publicKey: invited.publicKey, action: 'read' };
    const challenge = await post(profile.origin, 'challenge', input);
    const message = readMessage({ ...input, ...challenge, profile, keyHash: await hash(decode(invited.publicKey)) });
    const signature = await account(invited).signMessage({ message });
    const proof = { ...input, nonce: challenge.nonce, signature };
    const response = await post(profile.origin, 'access', proof);
    await assert.rejects(post(profile.origin, 'access', proof), /Access denied/);
    assert.equal((await fetch(response.payloadUrl.split('?')[0])).status, 403);
    assert.equal((await fetch(response.payloadUrl.replace(/expires=\d+/, 'expires=1'))).status, 403);
    const object = join(serviceDirectory, 'objects', config.resources[ids.invited].object);
    const bytes = readFileSync(object);
    const corrupted = Buffer.from(bytes);
    corrupted[15] ^= 1;
    writeFileSync(object, corrupted);
    try {
      await assert.rejects(read(invited, ids.invited), /Integrity check failed/);
    } finally {
      writeFileSync(object, bytes);
    }
  });

  let page;
  const browserSubmitRead = async (expectation) => {
    const readButton = page.getByRole('button', { name: '读取', exact: true });
    await readButton.click();
    await page.waitForFunction((value) => document.querySelector('#result').textContent.includes(value), expectation, { timeout: 10_000 });
    assert.equal(await readButton.isEnabled(), true);
  };
  const browserRead = async (name, resource, expectation) => {
    await page.locator('#wallet-choice').selectOption('file');
    await page.locator('#wallet').setInputFiles(join(directory, name + '.json'));
    await page.locator('#resource').fill(resource);
    await browserSubmitRead(expectation);
  };

  await t.test('Chromium reads invited Git and denies the second wallet without a wallet file', async () => {
    browser = await chromium.launch({ executablePath: process.env.IGIT_V5_CHROMIUM });
    page = await browser.newPage();
    page.on('pageerror', (error) => t.diagnostic(error.message));

    await page.goto(profile.origin);
    try {
      const choice = page.getByRole('combobox', { name: '测试钱包' });
      await choice.waitFor();
      assert.equal(await choice.inputValue(), 'invited');
      assert.equal(await page.locator('#wallet').isVisible(), false);
      assert.equal(await page.locator('#resource').inputValue(), ids.invited);
      await browserSubmitRead('Invitation version one');
      await choice.selectOption('other');
      await browserSubmitRead('Access denied');
      assert.equal((await fetch(profile.origin + '/demo-wallets/invited')).status, 404);
      const headers = { 'X-IGIT-Demo': '1' };
      for (const role of ['owner', 'simulator']) {
        assert.equal((await fetch(profile.origin + '/demo-wallets/' + role, { headers })).status, 404);
      }
      assert.equal((await fetch(profile.origin + '/demo-wallets/invited', {
        headers: { ...headers, Origin: 'http://127.0.0.1:1' },
      })).status, 403);
    } catch (error) {
      t.diagnostic(await page.locator('#result').textContent());
      throw error;
    }
  });

  await t.test('owner revocation persists and rotated version excludes former reader', async () => {
    await assert.rejects(authorize(profile, account(other), other, ids.invited, 'revoke/' + invited.address), /Access denied/);
    await cli('revoke', join(directory, 'owner.json'), ids.invited, invited.address);
    await assert.rejects(access(invited, ids.invited), /Access denied/);
    await assert.rejects(read(invited, ids.rotated), /Access denied/);
    await browserRead('invited', ids.rotated, 'Access denied');
    assert.equal((await read(owner, ids.rotated)).manifest.kind, 'git-pack');
    assert.match(readFileSync(join(tmp, 'check/README.md'), 'utf8'), /Invitation version one/);
  });

  await t.test('verified simulated receipt issues one durable fixed-release grant', async () => {
    await assert.rejects(access(other, ids.release), /Access denied/);
    await browserRead('other', ids.release, 'Access denied');
    await page.getByRole('button', { name: '创建模拟订单' }).click();
    const browserOrderDownload = page.waitForEvent('download');
    await page.getByRole('link', { name: '下载', exact: true }).click();
    const browserOrder = json(await (await browserOrderDownload).path());
    await cli('order', join(directory, 'other.json'), ids.release, join(tmp, 'order.json'));
    const cliOrder = json(join(tmp, 'order.json'));
    assert.notEqual(browserOrder.id, cliOrder.id);
    assert.equal(browserOrder.buyer, cliOrder.buyer);
    assert.equal(browserOrder.digest, cliOrder.digest);
    assert.equal(browserOrder.resource, cliOrder.resource);
    const order = browserOrder;
    const first = receiptFor(order, commitment());
    for (const [field, wrong] of Object.entries({ buyer: invited.address, recipient: 'wrong', asset: 'wrong', amount: '1',
      digest: 'wrong', reference: 'wrong', network: '1', pool: 'wrong' })) {
      await assert.rejects(redeem({ ...first, [field]: wrong }), /does not match/);
    }
    const validSignature = await signReceipt(first);
    await assert.rejects(server.orders.redeem(first, validSignature, () => { throw new Error('Failed to issue'); }), /Failed to issue/);
    await assert.rejects(access(other, ids.release), /Access denied/);
    const [grant, retry] = await Promise.all([redeem(first), redeem(first)]);
    assert.deepEqual(retry, grant);
    const second = await signOrder(invited);
    await assert.rejects(redeem(receiptFor(second, first.commitment)), /already used/);
    await assert.rejects(redeem(receiptFor(order, commitment())), /already used/);
    await assert.rejects(access(invited, ids.release), /Access denied/);
    await browserRead('other', ids.release, '源码快照已验证');
    const downloadPromise = page.waitForEvent('download');
    await page.getByRole('link', { name: '下载', exact: true }).click();
    const browserTar = readFileSync(await (await downloadPromise).path());
    await cliRead('other', ids.release, 'source.tar');
    const tar = readFileSync(join(tmp, 'source.tar'));
    const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
    assert.deepEqual(browserTar, tar);
    t.diagnostic('Fixed Release Web and CLI SHA-256 ' + digest(tar));
    assert.match(tar.toString(), /Invitation version one/);
    assert.doesNotMatch(tar.toString(), /Rotated version two|Fictional Aurora Author|aurora@example\.invalid|pax_global_header|\.git\//);
    await server.close();
    server = await start(serviceDirectory, config);
    assert.equal((await fetch(profile.origin + '/demo-wallets/invited', { headers: { 'X-IGIT-Demo': '1' } })).status, 404);
    assert.deepEqual(await redeem(first), grant);
    assert.deepEqual(Buffer.from((await read(other, ids.release)).payload), tar);
    await assert.rejects(access(invited, ids.invited), /Access denied/);
    await cli('order', join(directory, 'invited.json'), ids.release, join(tmp, 'another-order.json'));
    const simulated = await cli('simulate', directory, join(tmp, 'another-order.json'));
    assert.equal((await cli('simulate', directory, join(tmp, 'another-order.json'))).stdout, simulated.stdout);
    assert.deepEqual(Buffer.from((await read(invited, ids.release)).payload), tar);
  });

  await t.test('mode 2 source and mode 3 private resources exclude fixture identifiers from public output', async () => {
    const get = (path) => fetch(profile.origin + path);
    const catalog = await (await get('/catalog')).json();
    const snapshot = Buffer.from(await (await get(catalog.publicSnapshot)).arrayBuffer());
    const mode2 = await read(invited, ids.mode2);
    const mode3 = await read(invited, ids.mode3);
    assert.equal(mode2.manifest.repo, 'concealed-river-repository');
    assert.equal(mode2.manifest.kind, 'git-pack');
    assert.equal(mode3.manifest.repo, 'concealed-canyon-repository');
    const objectNames = readdirSync(join(serviceDirectory, 'objects'));
    assert.ok(objectNames.every((id) => /^[a-f0-9]{32}$/.test(id)));
    const hidden = [ids.mode2, ids.mode3, ...[mode2, mode3].flatMap(({ manifest }) =>
      ['repo', 'branch', 'commit', 'member', 'updatedBy'].map((key) => manifest[key])),
    'hidden-river@example.invalid', 'Hidden River Author', 'hidden-canyon@example.invalid', 'Hidden Canyon Author',
    'pax_global_header'];
    for (const marker of hidden) {
      assert.equal(JSON.stringify(catalog).includes(marker), false);
      assert.equal(snapshot.includes(Buffer.from(marker)), false);
      assert.equal(objectNames.join('/').includes(marker), false);
    }
    for (const protectedPath of ['/service.json', '/owner.json', '/objects', '/publisher.mjs']) {
      assert.equal((await get(protectedPath)).status, 404);
    }
    await assert.rejects(access(other, ids.mode3), /Access denied/);
  });
});
