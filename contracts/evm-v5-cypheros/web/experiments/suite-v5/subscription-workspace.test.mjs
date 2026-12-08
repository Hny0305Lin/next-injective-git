import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { authorize, encryptionIdentity, openResource, post } from './reader.mjs';
import { makeSubscription, publishUpdate, fulfillSubscription } from './cli.mjs';
import { receiptMessage } from './orders.mjs';
import { start } from './service.mjs';
import { decryptRecord, encryptRecord, verifyAudience } from './workspace-crypto.mjs';
import { publishSubscriptionUpdate, wrapSubscriptionReader } from './publisher.mjs';
import { cypherosTestnet, paymentMessage } from './cypheros.mjs';

const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
const cli = (...args) => promisify(execFile)(process.execPath, [join(import.meta.dirname, 'cli.mjs'), ...args], { windowsHide: true });
const newActor = async () => ({ wallet: privateKeyToAccount(generatePrivateKey()), identity: await encryptionIdentity() });
async function freePort() {
  const listener = createServer();
  await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve));
  const { port } = listener.address();
  await new Promise((resolve) => listener.close(resolve));
  return port;
}
async function mockBrowser(t, actor, keyFile, url) {
  const browser = await chromium.launch({ executablePath: process.env.IGIT_V5_CHROMIUM });
  t.after(() => browser.close());
  const page = await browser.newPage({ acceptDownloads: true });
  page.on('pageerror', (error) => t.diagnostic(error.message));
  await page.exposeFunction('signFixture', (hex) => actor.wallet.signMessage({ message: { raw: hex } }));
  await page.addInitScript(({ address }) => {
    const listeners = {};
    window.ethereum = { on(event, listener) { listeners[event] = listener; }, request({ method, params }) {
      if (method === 'eth_accounts' || method === 'eth_requestAccounts') return [address];
      if (method === 'eth_chainId') return '0x7a69';
      if (method === 'personal_sign') return window.signFixture(params[0]);
      throw Error('Unexpected wallet method');
    } };
    window.accountChange = () => listeners.accountsChanged?.([]);
  }, { address: actor.wallet.address });
  await page.goto(url);
  await page.waitForFunction(() => !document.querySelector('#generate').disabled);
  await page.locator('#key').setInputFiles(keyFile);
  await page.waitForFunction(() => !document.querySelector('#generate').disabled);
  return page;
}

test('private subscription renews its term and grants only current ciphertext', async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'igit-subscription-'));
  const state = join(tmp, 'state');
  const terms = join(tmp, 'terms.json');
  const update = join(tmp, 'update.json');
  writeFileSync(terms, JSON.stringify({ title: 'Fictional updates', amount: '1000', durationMs: 86400000 }));
  const url = (await cli('init-subscription', state, String(await freePort()), terms)).stdout.trim();
  const directory = join(state, 'service');
  const config = json(join(directory, 'service.json'));
  const seller = json(join(state, 'seller.json'));
  const { profile, catalog: { subscription: plan } } = config;
  let service = await start(directory, config);
  t.after(async () => { await service.close(); rmSync(tmp, { recursive: true, force: true }); });
  const buyer = await newActor();
  const other = await newActor();
  const keyFile = join(tmp, 'buyer.json');
  writeFileSync(keyFile, JSON.stringify(buyer.identity));
  const call = (actor, action, resource = plan.resource) =>
    authorize(profile, actor.wallet, actor.identity, resource, action);
  writeFileSync(update, JSON.stringify({ title: 'First update', text: 'Fictional private content one' }));
  const first = JSON.parse((await cli('publish-update', state, update)).stdout);
  assert.equal((await call(other, 'subscription-status')).publication, null);
  assert(!JSON.stringify(await (await fetch(profile.origin + '/catalog')).json()).includes('Fictional private content'));
  await assert.rejects(openResource(profile, buyer.wallet, buyer.identity, first.resource), /Access denied/);
  const page = await mockBrowser(t, buyer, keyFile, url);
  const pending = page.waitForEvent('download');
  await page.locator('#order').click();
  const order = json(await (await pending).path());
  assert.equal(order.id, (await call(buyer, 'order')).id);
  const redeem = async (order, commitment) => {
    const receipt = { ...order, orderId: order.id, commitment };
    const signature = await privateKeyToAccount(seller.verifierKey).signMessage({ message: receiptMessage(receipt) });
    return post(profile.origin, 'redeem', { receipt, signature });
  };
  const grant = await redeem(order, 'a'.repeat(64));
  const expiry = (await call(buyer, 'subscription-status')).expires;
  assert.deepEqual(await redeem(order, 'a'.repeat(64)), grant);
  assert.equal((await call(buyer, 'subscription-status')).expires, expiry);
  await assert.rejects(openResource(profile, buyer.wallet, buyer.identity, first.resource), /Access denied/);
  assert.deepEqual(JSON.parse((await cli('fulfill-subscription', state)).stdout), { granted: 1 });
  await page.locator('#read').click();
  await page.waitForFunction(() => !document.querySelector('#update').hidden);
  assert.equal(await page.locator('#update-text').textContent(), 'Fictional private content one');
  await page.evaluate(() => window.accountChange());
  assert.equal(await page.locator('#update').isVisible(), false);
  const renewal = await call(buyer, 'order');
  assert.notEqual(renewal.id, order.id);
  await assert.rejects(redeem(renewal, 'a'.repeat(64)), /already used/);
  await redeem(renewal, 'b'.repeat(64));
  assert.equal((await call(buyer, 'subscription-status')).expires, expiry + plan.durationMs);
  const author = privateKeyToAccount(seller.publisherKey);
  const authorCall = (action, body) => authorize(profile, author, seller.identity, plan.resource, action, { body });
  const snapshot = await authorCall('subscription-readers');
  const staged = await publishSubscriptionUpdate(directory, profile, author, plan, first.resource,
    { title: 'Broken update', text: 'Fictional content pending verification' });
  const { contentKey, ...publication } = staged;
  const grants = await Promise.all(snapshot.readers.map((reader) =>
    wrapSubscriptionReader(seller, staged.record, contentKey, reader)));
  const objectPath = join(directory, 'objects', publication.record.object);
  const corrupted = readFileSync(objectPath);
  corrupted[4] ^= 1;
  writeFileSync(objectPath, corrupted);
  await assert.rejects(authorCall('subscription-publish', { ...publication, grants }), /object verification failed/);
  assert.equal((await call(buyer, 'subscription-status')).publication.resource, first.resource);
  assert.equal((await openResource(profile, buyer.wallet, buyer.identity, first.resource)).manifest.kind, 'subscription-update');
  const second = await publishUpdate(state, { title: 'Second update', text: 'Fictional private content two' });
  const read = async (actor, resource) => JSON.parse(new TextDecoder().decode((await openResource(profile, actor.wallet, actor.identity, resource)).payload));
  assert.equal((await read(buyer, second.resource)).text, 'Fictional private content two');
  await assert.rejects(read(buyer, first.resource), /Access denied/);
  await assert.rejects(read(other, second.resource), /Access denied/);
  await assert.rejects(read({ wallet: buyer.wallet, identity: other.identity }, second.resource), /Access denied/);
  service.orders.db.prepare('UPDATE subscription_terms SET expires = ?').run(Date.now() - 1);
  await service.close();
  service = await start(directory, config);
  assert.equal((await call(buyer, 'subscription-status')).publication, null);
  await assert.rejects(read(buyer, second.resource), /Access denied/);
  const third = await publishUpdate(state, { title: 'Third update', text: 'Fictional private content three' });
  await assert.rejects(read(buyer, third.resource), /Access denied/);
  const latest = await call(buyer, 'order');
  await redeem(latest, 'c'.repeat(64));
  await fulfillSubscription(state);
  assert.equal((await read(buyer, third.resource)).text, 'Fictional private content three');
  for (const file of readdirSync(join(directory, 'objects'))) {
    assert(!readFileSync(join(directory, 'objects', file)).includes('Fictional private content'));
  }
});

test('repository team scopes private discussions, disclosure and reward records', async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'igit-workspace-'));
  const state = join(tmp, 'state');
  const url = (await cli('init-workspace', state, String(await freePort()), 'fictional-private')).stdout.trim();
  const directory = join(state, 'service');
  const config = json(join(directory, 'service.json'));
  const { profile, catalog: { workspace: room } } = config;
  const ownerFixture = json(join(state, 'owner.json'));
  const owner = { wallet: privateKeyToAccount(ownerFixture.identity.walletKey), identity: ownerFixture.identity };
  const member = await newActor();
  const outsider = await newActor();
  let service = await start(directory, config);
  t.after(async () => { await service.close(); rmSync(tmp, { recursive: true, force: true }); });
  const call = (actor, action, body) => authorize(profile, actor.wallet, actor.identity, room.resource, action, { body });
  const addr = (actor) => actor.wallet.address.toLowerCase();
  const compose = async (actor, kind, text, parent = '', details = {}) => {
    const { audience, revision } = await call(actor, 'workspace-audience', { kind, parent });
    await verifyAudience(profile, room, audience);
    return encryptRecord(profile, room.resource, actor.wallet, kind, { title: kind + ' fixture', text, ...details }, audience, revision, parent);
  };
  const submit = async (actor, kind, text, parent, details) => {
    const record = await compose(actor, kind, text, parent, details);
    await call(actor, 'workspace-submit', record);
    return record;
  };
  const list = async (actor) => (await call(actor, 'workspace-list')).records;
  const read = (actor, record) => decryptRecord(profile, room.resource, actor.wallet, actor.identity, record);
  const team = (actor, granted) => cli('workspace-member', join(state, 'owner.json'), room.resource,
    addr(actor), granted ? 'invite' : 'revoke');
  await call(member, 'workspace-register');
  await call(outsider, 'workspace-register');
  await assert.rejects(call(outsider, 'workspace-members'), /Access denied/);
  await assert.rejects(compose(outsider, 'issue', 'denied'), /Access denied/);
  const key = join(tmp, 'reporter.json');
  writeFileSync(key, JSON.stringify(outsider.identity));
  const page = await mockBrowser(t, outsider, key, url);
  await page.locator('#register').click();
  await page.waitForFunction(() => !document.querySelector('#compose').hidden);
  await page.locator('#record-title').fill('Fictional disclosure');
  await page.locator('#record-text').fill('Benign fictional disclosure body');
  await page.locator('#submit').click();
  await page.waitForFunction(() => document.querySelector('#list').textContent.includes('Benign fictional disclosure body'));
  const report = (await list(outsider))[0];
  assert.equal((await list(member)).length, 0);
  assert.equal((await read(owner, report)).text, 'Benign fictional disclosure body');
  await assert.rejects(read(member, report), /Access denied/);
  const openWorkspace = async (actor, name) => {
    const file = join(tmp, name + '.json');
    writeFileSync(file, JSON.stringify(actor.identity));
    const view = await mockBrowser(t, actor, file, url);
    await view.locator('#register').click();
    await view.locator('#compose').waitFor();
    return view;
  };
  const ownerPage = await openWorkspace(owner, 'owner');
  const memberPage = await openWorkspace(member, 'member');
  const manageInBrowser = async (action, memberStatus) => {
    await ownerPage.locator('#subject').fill(addr(member));
    await ownerPage.locator('#' + action).click();
    await ownerPage.locator('#members').getByText(addr(member) + ' · ' + memberStatus, { exact: true }).waitFor();
  };
  await manageInBrowser('invite', '成员');
  await memberPage.locator('#refresh').click();
  await memberPage.locator('#account').filter({ hasText: '团队成员' }).waitFor();
  const submitInBrowser = async (view, actor, kind, text, parent = '', stage, value) => {
    await view.locator('#kind').selectOption(kind);
    await view.locator('#record-title').fill(kind + ' fixture');
    await view.locator('#record-text').fill(text);
    await view.locator('#parent').fill(parent);
    if (stage) await view.locator('#reward-stage').selectOption(stage);
    if (value) await view.locator('#reward-value').fill(value);
    await view.locator('#submit').click();
    const article = view.locator('#list article').filter({ hasText: text });
    await article.waitFor();
    const [, recordID] = (await article.locator('small').textContent()).match(/记录 ([a-f0-9]{32})/);
    const record = (await list(actor)).find(({ id }) => id === recordID);
    assert(record);
    return record;
  };
  const issue = await submitInBrowser(memberPage, member, 'issue', 'Fictional issue discussion');
  const pr = await submitInBrowser(ownerPage, owner, 'pull-request', 'Fictional proposed change');
  await submitInBrowser(memberPage, member, 'pull-request', 'Fictional review', pr.id);
  const reply = await submitInBrowser(ownerPage, owner, 'disclosure', 'Fictional maintainer acknowledgement', report.id);
  assert.equal((await read(outsider, reply)).text, 'Fictional maintainer acknowledgement');
  const reward = await submitInBrowser(ownerPage, owner, 'reward', 'Fictional contribution reward', addr(member),
    'award', '1000000000000000000');
  assert.equal((await read(member, reward)).amount, '1000000000000000000');
  const receiving = await submitInBrowser(memberPage, member, 'reward', 'Fictional receiving address', reward.id,
    'receiving-address', 'b'.repeat(64));
  assert.equal((await read(owner, receiving)).recipient, 'b'.repeat(64));
  const paid = await submitInBrowser(ownerPage, owner, 'reward', 'Fictional payment notice', reward.id,
    'payment-reported', '0x' + 'c'.repeat(64));
  assert.equal((await read(member, paid)).stage, 'payment-reported');
  const confirmation = await submitInBrowser(memberPage, member, 'reward', 'Fictional receipt acknowledgement', reward.id, 'received');
  assert.equal((await read(owner, confirmation)).stage, 'received');
  assert.equal((await list(outsider)).length, 2);
  assert.equal((await list(member)).length, 7);
  await assert.rejects(call(outsider, 'workspace-audience', { kind: 'disclosure', parent: 'a'.repeat(32) }), /Access denied/);
  const stale = await compose(owner, 'issue', 'Stale encrypted draft');
  await team(member, false);
  await assert.rejects(call(owner, 'workspace-submit', stale), /Membership changed/);
  await assert.rejects(compose(member, 'issue', 'Blocked'), /Access denied/);
  const next = await submit(owner, 'issue', 'Fictional post-revocation update');
  await assert.rejects(read(member, next), /Access denied/);
  await team(member, true);
  await manageInBrowser('revoke', '已登记');
  const altered = { ...issue, ciphertext: (issue.ciphertext[0] === 'a' ? 'b' : 'a') + issue.ciphertext.slice(1) };
  await assert.rejects(read(owner, altered), /Invalid private record/);
  await service.close();
  service = await start(directory, config);
  assert.equal((await list(member)).length, 4);
  assert((await list(member)).every((record) => record.kind === 'reward'));
  assert.equal((await list(outsider)).length, 2);
  assert.equal((await read(owner, next)).text, 'Fictional post-revocation update');
  assert(!readFileSync(join(directory, 'workspace.sqlite')).includes('Benign fictional disclosure body'));
  assert(!JSON.stringify(await (await fetch(profile.origin + '/catalog')).json()).includes(addr(member)));
});

test('subscription accepts bound CypherOS attestation and consumes each output once', async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'igit-subscription-payment-'));
  const state = join(tmp, 'state');
  const issuerKey = generatePrivateKey();
  const issuer = privateKeyToAccount(issuerKey);
  const payment = { ...cypherosTestnet, issuer: issuer.address.toLowerCase(), amount: '1000000000000000',
    firstBlock: '99', recipients: ['a'.repeat(64), 'b'.repeat(64)] };
  await makeSubscription(state, await freePort(), { title: 'Paid updates' }, { payment, issuerKey });
  const directory = join(state, 'service');
  const config = json(join(directory, 'service.json'));
  const { profile, catalog: { subscription: plan } } = config;
  const service = await start(directory, config, { web: false });
  t.after(async () => { await service.close(); rmSync(tmp, { recursive: true, force: true }); });
  const buyer = await newActor();
  const call = (action) => authorize(profile, buyer.wallet, buyer.identity, plan.resource, action);
  const order = await call('order');
  const receipt = { ...order, orderId: order.id, commitment: '0x' + '1'.repeat(64), transaction: '0x' + '2'.repeat(64),
    block: '100', blockHash: '0x' + '3'.repeat(64), logIndex: '8', outputIndex: '0' };
  const redeem = async (receipt) => post(profile.origin, 'redeem-cypheros', { receipt,
    signature: await issuer.signMessage({ message: paymentMessage(profile, receipt) }) });
  await assert.rejects(redeem({ ...receipt, digest: 'f'.repeat(64) }), /does not match order/);
  const first = await redeem(receipt);
  const expires = (await call('subscription-status')).expires;
  assert.deepEqual(await redeem(receipt), first);
  assert.equal((await call('subscription-status')).expires, expires);
  const next = await call('order');
  assert.notEqual(next.recipient, order.recipient);
  await assert.rejects(redeem({ ...receipt, ...next, orderId: next.id }), /already used/);
  const update = await publishUpdate(state, { title: 'Private update', text: 'Paid subscription data' });
  assert.equal((await openResource(profile, buyer.wallet, buyer.identity, update.resource)).manifest.kind, 'subscription-update');
});
