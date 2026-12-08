import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { makeProfile } from './cli.mjs';
import { receiptMessage } from './orders.mjs';
import { authorize, encryptionIdentity, openResource, post } from './reader.mjs';
import { wrapProfileOrder } from './publisher.mjs';
import { start } from './service.mjs';
import { cypherosTestnet, paymentMessage } from './cypheros.mjs';

const cli = (...args) => promisify(execFile)(process.execPath, [join(import.meta.dirname, 'cli.mjs'), ...args], { windowsHide: true });

async function freePort() {
  const listener = createServer();
  await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve));
  const { port } = listener.address();
  await new Promise((resolve) => listener.close(resolve));
  return port;
}

test('locked owner route releases encrypted profile after wallet-bound payment', async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'igit-paid-profile-'));
  const state = join(tmp, 'state');
  const directory = join(state, 'service');
  const content = { displayName: 'Fictional private name', bio: 'Private fictional profile text',
    repositories: ['Fictional private repository'], badges: ['Fictional private badge'] };
  const input = join(tmp, 'profile.json');
  writeFileSync(input, JSON.stringify(content));
  const url = (await cli('init-profile', state, String(await freePort()), input)).stdout.trim();
  const config = JSON.parse(readFileSync(join(directory, 'service.json'), 'utf8'));
  const seller = JSON.parse(readFileSync(join(state, 'seller.json'), 'utf8'));
  const { profile, offer } = config;
  let service = await start(directory, config);
  const buyer = privateKeyToAccount(generatePrivateKey());
  const otherKey = generatePrivateKey();
  const other = privateKeyToAccount(otherKey);
  const identity = await encryptionIdentity();
  const wrongKey = await encryptionIdentity();
  const keyFile = join(tmp, 'reader.json');
  writeFileSync(keyFile, JSON.stringify(identity));
  let browser;
  t.after(async () => {
    await browser?.close();
    await service.close();
    rmSync(tmp, { recursive: true, force: true });
  });
  const html = await (await fetch(url)).text();
  assert.equal((await fetch(profile.origin + '/inj1not-the-owner')).status, 404);
  assert(!html.includes(content.displayName));
  assert(!JSON.stringify(config).includes(content.bio));
  for (const object of readdirSync(join(directory, 'objects'))) {
    assert(!readFileSync(join(directory, 'objects', object)).includes(content.bio));
  }
  const catalog = await (await fetch(profile.origin + '/catalog')).text();
  assert(!catalog.includes(content.bio));
  assert(!catalog.includes(seller.contentKey));
  await assert.rejects(openResource(profile, buyer, identity, offer.resource), /Access denied/);

  browser = await chromium.launch({ executablePath: process.env.IGIT_V5_CHROMIUM });
  const page = await browser.newPage({ acceptDownloads: true });
  await page.exposeFunction('signFixture', async (hex) => buyer.signMessage({ message: { raw: hex } }));
  await page.addInitScript(({ address }) => {
    const events = {};
    window.ethereum = {
      on(event, listener) { events[event] = listener; },
      request({ method, params }) {
        if (method === 'eth_accounts' || method === 'eth_requestAccounts') return [address];
        if (method === 'eth_chainId') return '0x7a69';
        if (method === 'personal_sign') return window.signFixture(params[0]);
        throw new Error('Unexpected wallet method');
      },
    };
    window.switchFixtureAccount = () => events.accountsChanged?.([]);
  }, { address: buyer.address });
  await page.goto(url);
  await page.waitForFunction(() => !document.querySelector('#read').disabled);
  await page.locator('#key-file').setInputFiles(keyFile);
  await page.waitForFunction(() => document.querySelector('#status').textContent.includes('已载入读取密钥'));
  await page.getByRole('button', { name: '签名读取主页' }).click();
  await page.waitForFunction(() => document.querySelector('#status').textContent.includes('Access denied'));
  assert.equal(await page.locator('#profile-content').isVisible(), false);
  await page.getByRole('button', { name: '创建付款订单' }).click();
  await page.waitForFunction(() => document.querySelector('#status').textContent.includes('本地模拟订单已创建'));
  const pendingDownload = page.waitForEvent('download');
  await page.getByRole('link', { name: '下载订单' }).click();
  const downloaded = await pendingDownload;
  const order = JSON.parse(readFileSync(await downloaded.path(), 'utf8'));
  assert.equal(order.buyer, buyer.address.toLowerCase());
  assert.equal(order.id, (await authorize(profile, buyer, identity, offer.resource, 'order')).id);
  await assert.rejects(wrapProfileOrder(seller, { ...order, publicKey: wrongKey.publicKey }));
  const receipt = { ...order, orderId: order.id, commitment: 'a'.repeat(64) };
  const signature = await privateKeyToAccount(seller.verifierKey).signMessage({ message: receiptMessage(receipt) });
  await assert.rejects(post(profile.origin, 'redeem', { receipt, signature }), /key envelope/);
  const fulfillment = await wrapProfileOrder(seller, order);
  const first = await post(profile.origin, 'redeem', { receipt, signature, fulfillment });
  assert.deepEqual(await post(profile.origin, 'redeem', { receipt, signature, fulfillment }), first);
  await page.getByRole('button', { name: '签名读取主页' }).click();
  await page.waitForFunction(() => !document.querySelector('#profile-content').hidden);
  assert.equal(await page.locator('#bio').textContent(), content.bio);
  assert.equal(await page.locator('#repositories li').textContent(), content.repositories[0]);
  assert.equal(await page.locator('#badges li').textContent(), content.badges[0]);
  await page.evaluate(() => window.switchFixtureAccount());
  assert.equal(await page.locator('#profile-content').isVisible(), false);
  await assert.rejects(openResource(profile, other, identity, offer.resource), /Access denied/);
  await assert.rejects(openResource(profile, buyer, wrongKey, offer.resource), /Access denied/);
  await service.close();
  service = await start(directory, config);
  const { payload } = await openResource(profile, buyer, identity, offer.resource);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(payload)), content);
  const orderFile = join(tmp, 'order.json');
  const fixture = join(tmp, 'cli-buyer.json');
  writeFileSync(fixture, JSON.stringify({ profile, identity: { ...wrongKey, walletKey: otherKey, address: other.address } }));
  await cli('order', fixture, offer.resource, orderFile);
  await cli('simulate', state, orderFile);
  const output = join(tmp, 'cli-output.json');
  await cli('read', fixture, offer.resource, output);
  assert.deepEqual(JSON.parse(readFileSync(output, 'utf8')), content);
});

test('paid owner profile accepts only its finalized-payment attestation and signed envelope', async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'igit-profile-attestation-'));
  const state = join(tmp, 'state');
  const directory = join(state, 'service');
  const issuerKey = generatePrivateKey();
  const issuer = privateKeyToAccount(issuerKey);
  const payment = { ...cypherosTestnet, issuer: issuer.address.toLowerCase(), amount: '1000000000000000',
    firstBlock: '99', recipients: ['c'.repeat(64), 'd'.repeat(64)] };
  await makeProfile(state, await freePort(), { displayName: 'Test profile', bio: 'Paid bio' },
    { issuerKey, payment });
  const config = JSON.parse(readFileSync(join(directory, 'service.json'), 'utf8'));
  const seller = JSON.parse(readFileSync(join(state, 'seller.json'), 'utf8'));
  const { profile, offer } = config;
  const service = await start(directory, config, { web: false });
  t.after(async () => {
    await service.close();
    rmSync(tmp, { recursive: true, force: true });
  });
  const buyer = privateKeyToAccount(generatePrivateKey());
  const identity = await encryptionIdentity();
  const order = await authorize(profile, buyer, identity, offer.resource, 'order');
  assert.equal(order.amount, payment.amount);
  const receipt = {
    ...order, orderId: order.id, commitment: '0x' + '1'.repeat(64), transaction: '0x' + '2'.repeat(64),
    block: '100', blockHash: '0x' + '3'.repeat(64), logIndex: '8', outputIndex: '0',
  };
  const sign = (value) => issuer.signMessage({ message: paymentMessage(profile, value) });
  const fulfillment = await wrapProfileOrder(seller, order);
  const signature = await sign(receipt);
  await assert.rejects(post(profile.origin, 'redeem', { receipt, signature, fulfillment }), /disabled/);
  await assert.rejects(post(profile.origin, 'redeem-cypheros', { receipt, signature }), /key envelope/);
  const altered = { ...receipt, amount: '1' };
  await assert.rejects(post(profile.origin, 'redeem-cypheros', {
    receipt: altered, signature: await sign(altered), fulfillment,
  }), /does not match order/);
  const replacement = { ...fulfillment, envelope: 'x'.repeat(512) };
  await assert.rejects(post(profile.origin, 'redeem-cypheros', {
    receipt, signature, fulfillment: replacement,
  }), /key envelope/);
  await assert.rejects(openResource(profile, buyer, identity, offer.resource), /Access denied/);
  const grant = await post(profile.origin, 'redeem-cypheros', { receipt, signature, fulfillment });
  assert.deepEqual(await post(profile.origin, 'redeem-cypheros', { receipt, signature, fulfillment }), grant);
  assert.equal(JSON.parse(new TextDecoder().decode((await openResource(profile, buyer, identity, offer.resource)).payload)).bio, 'Paid bio');
});
