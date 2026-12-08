import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { Base8, mulPointEscalar, r } from '@zk-kit/baby-jubjub';
import { poseidon4 } from 'poseidon-lite/poseidon4';
import { chromium } from 'playwright';
import { encodeAbiParameters, encodeEventTopics, parseAbiItem } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { makeFixedRelease } from './cli.mjs';
import { cypherosAssets } from './cypheros.mjs';
import { authorize, encryptionIdentity, openResource, post } from './reader.mjs';
import { settlementMessage } from './paid-profile.mjs';
import { start } from './service.mjs';
import { attestPayment, privateTransferAddress } from './verify-cypheros.mjs';

const transfer = parseAbiItem('event UTXOTransferWithEncryptedValues(uint256[] inputs, uint256[] outputs, uint256 encryptionNonce, uint256[2] ecdhPublicKey, uint256[] encryptedValues, address indexed submitter, bytes data)');

function paymentLog(pool, submitter, scalar, amount) {
  const recipient = mulPointEscalar(Base8, scalar);
  const ephemeral = 12345n;
  const publicKey = mulPointEscalar(Base8, ephemeral);
  const nonce = 42n;
  const state = poseidon4([0n, ...mulPointEscalar(recipient, ephemeral), nonce + (1n << 129n)], 4);
  const salt = 254n;
  const body = [amount, salt, 0n].map((value, index) => (value + state[index + 1]) % r);
  const encrypted = [...body, poseidon4([state[0], ...body], 4)[1]];
  return { address: pool, logIndex: 9, topics: encodeEventTopics({ abi: [transfer],
    eventName: transfer.name, args: { submitter } }),
  data: encodeAbiParameters(transfer.inputs.filter(input => !input.indexed),
    [[17n], [0n, poseidon4([amount, salt, ...recipient])], nonce, publicKey, [0n, 0n, 0n, 0n, ...encrypted], '0x']) };
}

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test('fixed Release order, buyer-signed CypherOS verification, envelope delivery, and restart read', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'igit-v5-fixed-release-'));
  const state = join(root, 'state');
  const port = await freePort();
  const payload = Buffer.from('fixed release source archive fixture\n');
  const issuerKey = generatePrivateKey();
  const issuer = privateKeyToAccount(issuerKey);
  const recipient = privateTransferAddress(1n);
  const secondRecipient = privateTransferAddress(2n);
  const paymentConfig = {
    issuerKey,
    recipientScalars: { [recipient]: '1', [secondRecipient]: '2' },
    payment: { ...cypherosAssets.WINJ, issuer: issuer.address.toLowerCase(), amount: '2000000000000000',
      firstBlock: '99', recipients: [recipient, secondRecipient] },
  };
  const publicProfile = { origin: `http://127.0.0.1:${port}`, webOrigin: 'https://suite-v5.igit.xyz',
    chainId: 1439, directory: '0x227b8a511660244a63a896026644397c081ed26f', listenPort: port };
  await makeFixedRelease(state, publicProfile,
    { title: 'Suite v5 test release', description: 'Encrypted fixed release fixture', filename: 'source.tar' },
    paymentConfig, payload);

  const serviceDirectory = join(state, 'service');
  const config = JSON.parse(readFileSync(join(serviceDirectory, 'service.json'), 'utf8'));
  const buyer = privateKeyToAccount(generatePrivateKey());
  const identity = await encryptionIdentity();
  const transaction = '0x' + '2'.repeat(64);
  const blockHash = '0x' + '3'.repeat(64);
  const logs = [paymentLog(paymentConfig.payment.pool, issuer.address, 1n, BigInt(paymentConfig.payment.amount))];
  let finalized = 100n;
  const chain = {
    getChainId: async () => 1439,
    getBlock: async ({ blockTag }) => blockTag === 'finalized' ? { number: finalized } : { hash: blockHash },
    getTransactionReceipt: async ({ hash }) => ({ status: 'success', transactionHash: hash, blockNumber: 100n,
      blockHash, logs: hash === transaction ? logs : [paymentLog(paymentConfig.payment.pool, issuer.address, 1n, 1n)] }),
    readContract: async ({ address }) => address === paymentConfig.payment.pool ? 4 : 18,
  };
  const paymentVerifier = (seller, order, hash) => attestPayment(seller, order, hash, undefined, chain);
  let service, browser;
  t.after(async () => {
    await browser?.close();
    await service?.close();
    rmSync(root, { recursive: true, force: true });
  });
  service = await start(serviceDirectory, config, { paymentVerifier });

  const profile = config.profile;
  const resource = config.offer.resource;
  assert.equal((await fetch(profile.origin + '/release/')).status, 200);
  assert.equal((await fetch(profile.origin + '/api/settle-cypheros', {
    method: 'OPTIONS', headers: { Origin: profile.webOrigin, 'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'content-type' },
  })).headers.get('access-control-allow-origin'), profile.webOrigin);
  await assert.rejects(fetch(profile.origin + '/profile', { headers: { Origin: 'https://example.invalid' } })
    .then(async (response) => { if (!response.ok) throw new Error((await response.json()).error); }), /Invalid origin/);
  await assert.rejects(openResource(profile, buyer, identity, resource), /Access denied/);

  const order = await authorize(profile, buyer, identity, resource, 'order');
  assert.equal(order.buyer, buyer.address.toLowerCase());
  assert.equal(order.digest, config.offer.digest);
  assert.equal(order.publicKey, identity.publicKey);
  assert.equal(order.amount, paymentConfig.payment.amount);
  await assert.rejects(openResource(profile, buyer, identity, resource), /Access denied/);

  const invalidSignature = await privateKeyToAccount(generatePrivateKey())
    .signMessage({ message: settlementMessage(profile, order, transaction) });
  await assert.rejects(post(profile.origin, 'settle-cypheros', {
    orderId: order.id, transaction, signature: invalidSignature,
  }), /signature is invalid/);
  await assert.rejects(post(profile.origin, 'redeem-cypheros', {}), /buyer-signed/);

  const signature = await buyer.signMessage({ message: settlementMessage(profile, order, transaction) });
  const submit = (value = transaction, sig = signature) => post(profile.origin, 'settle-cypheros',
    { orderId: order.id, transaction: value, signature: sig });
  finalized = 99n;
  await assert.rejects(submit(), /not a finalized/);
  finalized = 100n;
  const wrong = '0x' + '4'.repeat(64);
  await assert.rejects(submit(wrong, await buyer.signMessage({ message: settlementMessage(profile, order, wrong) })), /exactly one output/);
  const other = privateKeyToAccount(generatePrivateKey());
  const wrongKey = await encryptionIdentity();
  const otherOrder = await authorize(profile, other, wrongKey, resource, 'order');
  const otherSignature = await other.signMessage({ message: settlementMessage(profile, otherOrder, transaction) });
  await assert.rejects(post(profile.origin, 'settle-cypheros', { orderId: otherOrder.id, transaction,
    signature: otherSignature }), /exactly one output/);

  browser = await chromium.launch({ executablePath: process.env.IGIT_V5_CHROMIUM });
  const page = await browser.newPage({ acceptDownloads: true });
  await page.exposeFunction('signFixture', (hex) => buyer.signMessage({ message: { raw: hex } }));
  await page.addInitScript((address) => {
    window.ethereum = { request({ method, params }) {
      if (method === 'eth_requestAccounts' && window.rejectConnect) {
        throw Object.assign(new Error('provider details must stay out of the page'), { code: 4100 });
      }
      if (method === 'eth_accounts' || method === 'eth_requestAccounts') return [address];
      if (method === 'eth_chainId') return '0x59f';
      if (method === 'personal_sign') return window.signFixture(params[0]);
      if (method === 'eth_sendTransaction') {
        window.fundingRequest = params[0];
        throw Object.assign(new Error('cancelled test transaction'), { code: 4001 });
      }
      throw new Error('Unexpected wallet method');
    } };
  }, buyer.address);
  const loadReader = async () => {
    await page.goto(profile.origin + '/release/');
    await page.locator('#release-data summary').click();
    await page.locator('#key-file').setInputFiles({ name: 'reader.json', mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(identity)) });
    await page.waitForFunction(() => document.getElementById('status').textContent === '读取密钥已载入');
  };
  await loadReader();
  await page.evaluate(() => { window.rejectConnect = true; });
  await page.locator('#checkout').click();
  await page.waitForFunction(() => document.querySelector('#status').textContent.includes('WALLET-CONNECT-4100'));
  assert.doesNotMatch(await page.locator('#status').textContent(), /provider details/);
  await page.evaluate(() => { window.rejectConnect = false; });
  const browserOrder = page.waitForResponse(response => response.url().endsWith('/api/order'));
  await page.locator('#order').click();
  assert.equal((await (await browserOrder).json()).id, order.id);
  assert.equal(await page.locator('#transaction').isVisible(), true);
  const baseCORS = { 'Access-Control-Allow-Origin': profile.origin };
  const rpcURL = 'https://testnet.sentry.chain.json-rpc.injective.network/';
  const indexURL = '**/v1/commitments?**';
  await page.route(indexURL, route => route.fulfill({ status: 503, headers: baseCORS, json: {} }));
  await page.locator('#checkout').click();
  await page.waitForFunction(() => document.querySelector('#status').textContent.includes('POOL-INDEX-HTTP-503'));
  await page.unroute(indexURL);
  await page.route(indexURL, route => route.fulfill({ headers: baseCORS, json: { cmms: [] } }));
  await page.route(rpcURL, route => route.fulfill({ headers: baseCORS,
    json: { jsonrpc: '2.0', id: route.request().postDataJSON().id, result: '0x' + '00'.repeat(32) } }));
  const relayerURL = '**/v1/relayer';
  await page.route(relayerURL, route => route.fulfill({ status: 503, headers: baseCORS, json: {} }));
  page.once('dialog', dialog => dialog.accept());
  await page.locator('#checkout').click();
  await page.waitForFunction(() => document.querySelector('#status').textContent.includes('RELAYER-STATUS-HTTP-503'));
  await page.unroute(relayerURL);
  await page.route(relayerURL, route => route.fulfill({ headers: baseCORS,
    json: { funded: true, evm_chain_id: 1439, submitter: issuer.address } }));
  let confirmation;
  page.once('dialog', dialog => {
    confirmation = dialog.message();
    return dialog.accept();
  });
  await page.locator('#checkout').click();
  await page.waitForFunction(() => document.querySelector('#status').textContent.includes('PROOF-ARTIFACTS-HTTP-404'));
  assert.match(confirmation, /本页.*0\.002 WINJ（Shield）/);
  assert.equal(page.url(), profile.origin + '/release/');
  if (process.env.IGIT_V5_PROOF_DIR) {
    await page.route('**/release/proof/deposit.*', route => route.fulfill({
      path: join(process.env.IGIT_V5_PROOF_DIR, new URL(route.request().url()).pathname.split('/').at(-1)),
    }));
    await page.route(rpcURL, route => {
      const { method, id } = route.request().postDataJSON();
      const result = {
        eth_call: '0x' + '00'.repeat(32),
        eth_estimateGas: '0x50000',
        eth_gasPrice: '0x9896800',
      }[method];
      assert.ok(result, method);
      return route.fulfill({ headers: baseCORS, json: { jsonrpc: '2.0', id, result } });
    });
    page.once('dialog', dialog => dialog.accept());
    await page.locator('#checkout').click();
    await page.waitForFunction(() => document.querySelector('#status').textContent.includes('WALLET-FUNDING-4001'));
    const request = await page.evaluate(() => window.fundingRequest);
    assert.equal(request.to.toLowerCase(), order.asset);
    assert.equal(BigInt(request.value), BigInt(order.amount));
    assert.equal(request.chainId, '0x59f');
    assert.equal(page.url(), profile.origin + '/release/');
  }
  await page.unroute(indexURL);
  await page.unroute(rpcURL);
  await page.unroute(relayerURL);
  const journalKey = ['igit-cypheros', profile.chainId, profile.directory, order.buyer, order.id].join(':');
  const commitment = '777';
  await page.evaluate(({ journalKey, commitment }) => {
    localStorage.setItem(journalKey, JSON.stringify({ commitment, block: 99 }));
  }, { journalKey, commitment });
  let relayed = 0;
  await page.route('**/v1/relayer/transfers', async route => { relayed++; await route.abort(); });
  await page.route('**/v1/commitments?**', route => route.fulfill({ json: { cmms: [{ cmm: commitment, tx: transaction }] } }));
  await page.route('https://testnet.sentry.chain.json-rpc.injective.network/', route => {
    const { method, id } = route.request().postDataJSON();
    const rpcReceipt = { transactionHash: transaction, blockHash, blockNumber: '0x64', status: '0x1',
      cumulativeGasUsed: '0x5208', gasUsed: '0x5208', logs: [], transactionIndex: '0x0' };
    const rpcBlock = { hash: blockHash, number: '0x64', transactions: [] };
    const result = { eth_getTransactionReceipt: rpcReceipt, eth_getBlockByNumber: rpcBlock,
      eth_blockNumber: '0x64' }[method];
    assert.ok(result, method);
    return route.fulfill({ headers: { 'Access-Control-Allow-Origin': profile.origin }, json: { jsonrpc: '2.0', id, result } });
  });
  await loadReader();
  const browserGrant = page.waitForResponse(response => response.url().endsWith('/api/settle-cypheros'));
  const recovered = page.waitForEvent('download');
  await page.locator('#checkout').click();
  let grant;
  try {
    grant = await (await browserGrant).json();
    assert.ok(grant.grantId);
  } catch (error) {
    throw new Error(await page.locator('#status').textContent(), { cause: error });
  }
  assert.deepEqual(readFileSync(await (await recovered).path()), payload);
  assert.equal(relayed, 0);
  assert.equal(await page.evaluate(key => JSON.parse(localStorage.getItem(key)).transaction, journalKey), transaction);
  await assert.rejects(openResource(profile, other, identity, resource), /Access denied/);
  await assert.rejects(openResource(profile, buyer, wrongKey, resource), /Access denied/);

  await service.close();
  service = await start(serviceDirectory, config, { paymentVerifier: () => assert.fail('Settled order must not query RPC') });
  assert.deepEqual(await submit(), grant);
  const reopened = await openResource(profile, buyer, identity, resource, { publication: config.catalog.release });
  assert.equal(reopened.manifest.plaintext.sha256, createHash('sha256').update(payload).digest('hex'));
  assert.deepEqual(Buffer.from(reopened.payload), payload);
  await loadReader();
  const download = page.waitForEvent('download');
  await page.locator('#checkout').click();
  assert.deepEqual(readFileSync(await (await download).path()), payload);
});
