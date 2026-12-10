import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { request as httpRequest } from 'node:http';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { Base8, mulPointEscalar, r } from '@zk-kit/baby-jubjub';
import { poseidon4 } from 'poseidon-lite/poseidon4';
import { chromium } from 'playwright';
import { encodeAbiParameters, encodeEventTopics, keccak256, parseAbiItem } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { makeFixedRelease } from './cli.mjs';
import { cypherosAssets } from './cypheros.mjs';
import { authorize, decode, encryptionIdentity, hash, openResource, post, publisherMessage, readMessage } from './reader.mjs';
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
  const sale = Buffer.from('fixed release source archive fixture\n');
  const header = Buffer.alloc(512);
  header.write('demo-private-test/sale.txt');
  header.write('0000644\0', 100);
  header.write('0000000\0', 108);
  header.write('0000000\0', 116);
  header.write(sale.length.toString(8).padStart(11, '0') + '\0', 124);
  header.write('00000000000\0', 136);
  header.fill(32, 148, 156);
  header[156] = 48;
  header.write('ustar\0', 257);
  header.write('00', 263);
  header.write(header.reduce((sum, value) => sum + value, 0).toString(8).padStart(6, '0') + '\0 ', 148);
  const payload = Buffer.concat([header, sale, Buffer.alloc(512 - sale.length), Buffer.alloc(1024)]);
  const issuerKey = generatePrivateKey();
  const issuer = privateKeyToAccount(issuerKey);
  const recipient = privateTransferAddress(1n);
  const secondRecipient = privateTransferAddress(2n);
  const thirdRecipient = privateTransferAddress(3n);
  const fourthRecipient = privateTransferAddress(4n);
  const paymentConfig = {
    issuerKey,
    recipientScalars: { [recipient]: '1', [secondRecipient]: '2', [thirdRecipient]: '3', [fourthRecipient]: '4' },
    payment: { ...cypherosAssets.WINJ, issuer: issuer.address.toLowerCase(), amount: '2000000000000000',
      firstBlock: '99', recipients: [recipient, secondRecipient, thirdRecipient, fourthRecipient] },
  };
  const publicProfile = { origin: `http://127.0.0.1:${port}`, webOrigin: 'https://suite-v5.igit.xyz',
    chainId: 1439, directory: '0x227b8a511660244a63a896026644397c081ed26f', listenPort: port };
  const repositoryOwner = '0x1111111111111111111111111111111111111111';
  const repositoryName = 'demo-suitev5';
  const repositoryId = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'string' }],
    [repositoryOwner, repositoryName]));
  const binding = { schema: 1, chainId: 1439, directory: publicProfile.directory, repositoryId,
    repositoryOwner, repositoryName, sourceCommit: 'a'.repeat(40),
    files: [{ path: 'demo-private-test/sale.txt', sha256: createHash('sha256').update(sale).digest('hex'),
      gitBlobOid: createHash('sha1').update(`blob ${sale.length}\0`).update(sale).digest('hex') }] };
  await makeFixedRelease(state, publicProfile,
    { title: 'Suite v5 test release', description: 'A testnet release containing the single selected test file.',
      filename: 'source.tar', binding },
    paymentConfig, payload);

  const serviceDirectory = join(state, 'service');
  const config = JSON.parse(readFileSync(join(serviceDirectory, 'service.json'), 'utf8'));
  const buyer = privateKeyToAccount(generatePrivateKey());
  const identity = await encryptionIdentity();
  const transaction = '0x' + '2'.repeat(64);
  const legacyTransaction = '0x' + '5'.repeat(64);
  const recoveryTransaction = '0x' + '6'.repeat(64);
  const blockHash = '0x' + '3'.repeat(64);
  const logs = [paymentLog(paymentConfig.payment.pool, issuer.address, 1n, BigInt(paymentConfig.payment.amount))];
  let finalized = 100n;
  let rpcChainId = 1439;
  let receiptError;
  let revertedTransaction;
  const chain = {
    getChainId: async () => rpcChainId,
    getBlock: async ({ blockTag }) => blockTag === 'finalized' ? { number: finalized } : { hash: blockHash },
    getTransactionReceipt: async ({ hash }) => {
      if (receiptError) throw receiptError;
      return { status: hash === revertedTransaction ? 'reverted' : 'success', transactionHash: hash, blockNumber: 100n,
      blockHash, logs: hash === transaction ? logs : hash === recoveryTransaction ?
        [paymentLog(paymentConfig.payment.pool, issuer.address, 3n, BigInt(paymentConfig.payment.amount))] : [paymentLog(paymentConfig.payment.pool, issuer.address,
        hash === legacyTransaction ? 2n : 1n, hash === legacyTransaction ? BigInt(paymentConfig.payment.amount) : 1n)] };
    },
    readContract: async ({ address }) => address === paymentConfig.payment.pool ? 4 : 18,
  };
  const paymentVerifier = (seller, order, hash) => attestPayment(seller, order, hash, undefined, chain);
  let service, browser;
  t.after(async () => {
    await browser?.close();
    await service?.close();
    rmSync(root, { recursive: true, force: true });
  });
  service = await start(serviceDirectory, config, { paymentVerifier, checkRPC: async () => {} });

  const profile = config.profile;
  const resource = config.offer.resource;
  const record = config.resources[resource];
  const listing = async () => (await (await fetch(profile.origin + '/catalog')).json()).release;
  const publication = await listing();
  assert.equal(publication.digest, config.offer.digest);
  assert.equal(publication.description, '');
  assert.equal(Object.hasOwn(publication, 'manifest'), false);
  assert.equal(Object.hasOwn(publication.binding, 'files'), false);
  assert.equal(Object.hasOwn(publication.binding, 'sourceCommit'), false);
  assert.equal(Object.hasOwn(record, 'releaseBinding'), false);
  const releasePage = await fetch(profile.origin + '/release/');
  assert.equal(releasePage.status, 200);
  const bootstrap = (await releasePage.text()).match(/id="suite-v5-bootstrap" type="application\/json">([^<]+)<\/script>/)[1];
  assert.deepEqual(JSON.parse(bootstrap).release, publication);
  assert.equal(service.orders.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  const health = await fetch(profile.origin + '/health');
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true, checks: { orders: true, storage: true, rpc: true } });
  assert.equal((await fetch(profile.origin + '/api/settle-cypheros', {
    method: 'OPTIONS', headers: { Origin: profile.webOrigin, 'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'content-type' },
  })).headers.get('access-control-allow-origin'), profile.webOrigin);
  await assert.rejects(fetch(profile.origin + '/profile', { headers: { Origin: 'https://example.invalid' } })
    .then(async (response) => { if (!response.ok) throw new Error((await response.json()).error); }), /Invalid origin/);
  await assert.rejects(openResource(profile, buyer, identity, resource), /Access denied/);

  let signatureAttempts = 0;
  const slowBuyer = {
    ...buyer,
    signMessage: async ({ message }) => {
      const signature = await buyer.signMessage({ message });
      if (signatureAttempts++ === 0) {
        const nonce = message.split('\n')[7];
        const challenge = JSON.parse(service.orders.db.prepare('SELECT value FROM release_challenges WHERE nonce = ?')
          .get(nonce).value);
        challenge.expires = Date.now() - 1;
        const expired = service.orders.db.prepare('UPDATE release_challenges SET value = ?, expires = ? WHERE nonce = ?')
          .run(JSON.stringify(challenge), challenge.expires, nonce);
        assert.equal(expired.changes, 1, 'the first signing challenge is present in durable order state');
      }
      return signature;
    },
  };
  const order = await authorize(profile, slowBuyer, identity, resource, 'order');
  assert.equal(signatureAttempts, 2, 'an expired wallet challenge is renewed once');
  assert.equal(order.buyer, buyer.address.toLowerCase());
  assert.equal(order.digest, config.offer.digest);
  assert.equal(order.publicKey, identity.publicKey);
  assert.equal(order.amount, paymentConfig.payment.amount);
  assert.equal(order.receipt, undefined);
  const malformedWallet = { ...buyer, signMessage: async () =>
    '0x' + '11'.repeat(32) + '11'.repeat(32) + '1b' };
  await assert.rejects(authorize(profile, malformedWallet, identity, resource, 'order'),
    error => error.status === 400 && error.code === 'INVALID_SIGNATURE');
  await assert.rejects(openResource(profile, buyer, identity, resource), /Access denied/);

  const invalidSignature = await privateKeyToAccount(generatePrivateKey())
    .signMessage({ message: settlementMessage(profile, order, transaction) });
  await assert.rejects(post(profile.origin, 'settle-cypheros', {
    orderId: order.id, transaction, signature: invalidSignature,
  }), /signature is invalid/);
  await assert.rejects(post(profile.origin, 'redeem-cypheros', {}), /buyer-signed/);

  const other = privateKeyToAccount(generatePrivateKey());
  const wrongKey = await encryptionIdentity();
  const otherOrder = await authorize(profile, other, wrongKey, resource, 'order');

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
    await page.waitForFunction(() => {
      const releaseData = document.getElementById('release-data');
      const status = document.getElementById('status');
      return !releaseData?.hidden || Boolean(status?.textContent);
    });
    const pageStatus = await page.locator('#status').textContent();
    assert.equal(await page.locator('#release-data').isVisible(), true,
      `Release page initialization failed: ${pageStatus}`);
    await page.locator('#release-data > summary').click();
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
  assert.equal(await page.locator('#read').isDisabled(), true,
    'a pending order cannot request the paid Release envelope');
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
  const recoverySignature = await other.signMessage({ message: settlementMessage(profile, otherOrder, legacyTransaction) });
  finalized = 99n;
  await assert.rejects(post(profile.origin, 'settle-cypheros', { orderId: otherOrder.id,
    transaction: legacyTransaction, signature: recoverySignature }), /not a finalized/);
  const pendingPayment = service.orders.releasePaymentState(otherOrder.id);
  assert.equal(pendingPayment.status, 'pending');
  assert.equal(pendingPayment.transaction, legacyTransaction);
  assert.deepEqual(pendingPayment.paymentReceipt, {
    transaction: legacyTransaction, block: '100', blockHash, receiptStatus: 'success',
    finalizedBlock: '99', finalized: false,
  });
  const restored = await authorize(profile, other, wrongKey, resource, 'order');
  assert.equal(restored.id, otherOrder.id);
  assert.equal(restored.transaction, legacyTransaction);
  assert.equal(restored.status, 'pending');
  assert.deepEqual(restored.paymentReceipt, pendingPayment.paymentReceipt);
  finalized = 100n;
  rpcChainId = 1;
  await assert.rejects(paymentVerifier({ ...config, ...JSON.parse(readFileSync(join(state, 'seller.json'), 'utf8')) },
    otherOrder, legacyTransaction), error => error.code === 'PAYMENT_CHAIN_MISMATCH');
  rpcChainId = 1439;
  receiptError = Object.assign(new Error('sensitive RPC provider response'), { name: 'TimeoutError' });
  await assert.rejects(paymentVerifier({ ...config, ...JSON.parse(readFileSync(join(state, 'seller.json'), 'utf8')) },
    otherOrder, legacyTransaction), error => error.code === 'PAYMENT_RPC_TIMEOUT' && error.status === 504);
  receiptError = undefined;
  revertedTransaction = recoveryTransaction;
  await assert.rejects(paymentVerifier({ ...config, ...JSON.parse(readFileSync(join(state, 'seller.json'), 'utf8')) },
    { ...otherOrder, recipient: fourthRecipient }, recoveryTransaction), error =>
      error.code === 'PAYMENT_REVERTED' && error.receipt.finalized && error.receipt.receiptStatus === 'reverted');
  revertedTransaction = undefined;
  const wrong = '0x' + '4'.repeat(64);
  await assert.rejects(paymentVerifier({ ...config, ...JSON.parse(readFileSync(join(state, 'seller.json'), 'utf8')) }, order, wrong),
    error => error.code === 'PAYMENT_AMOUNT_MISMATCH');
  await assert.rejects(post(profile.origin, 'settle-cypheros', { orderId: otherOrder.id, transaction: wrong,
    signature: await other.signMessage({ message: settlementMessage(profile, otherOrder, wrong) }) }),
    error => error.code === 'PAYMENT_TRANSACTION_CONFLICT');
  await assert.rejects(post(profile.origin, 'settle-cypheros', { orderId: order.id,
    transaction: legacyTransaction,
    signature: await buyer.signMessage({ message: settlementMessage(profile, order, legacyTransaction) }),
  }), /existing payment transaction/);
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
  const signature = await buyer.signMessage({ message: settlementMessage(profile, order, transaction) });
  const submit = (value = transaction, sig = signature) => post(profile.origin, 'settle-cypheros',
    { orderId: order.id, transaction: value, signature: sig });
  let grant;
  try {
    grant = await (await browserGrant).json();
    assert.ok(grant.grantId);
    assert.ok(Number.isSafeInteger(order.createdAt));
    assert.equal(grant.createdAt, order.createdAt);
    assert.deepEqual(grant.receipt, { transaction, block: '100', blockHash });
  } catch (error) {
    throw new Error(await page.locator('#status').textContent(), { cause: error });
  }
  assert.deepEqual(readFileSync(await (await recovered).path()), payload);
  assert.equal(await page.locator('#receipt-order').innerText(), order.id);
  assert.equal(await page.locator('#receipt-transaction').innerText(), transaction);
  assert.equal(await page.locator('#receipt-block').innerText(), '100');
  assert.equal(relayed, 0);
  assert.equal(await page.evaluate(key => JSON.parse(localStorage.getItem(key)).transaction, journalKey), transaction);
  await assert.rejects(openResource(profile, other, identity, resource), /Access denied/);
  await assert.rejects(openResource(profile, buyer, wrongKey, resource), /Access denied/);
  await assert.rejects(submit(transaction, invalidSignature), /signature is invalid/);

  await service.close();
  const legacyPublisher = privateKeyToAccount(JSON.parse(readFileSync(join(state, 'seller.json'), 'utf8')).publisherKey);
  const legacySignature = await legacyPublisher.signMessage({
    message: publisherMessage(profile, resource, record.manifest, binding),
  });
  const legacyConfig = { ...config,
    catalog: { release: { ...config.catalog.release, signature: legacySignature, binding,
      manifest: { sha256: record.manifest.sha256, size: record.manifest.size } } },
    resources: { [resource]: { ...record, signature: legacySignature, releaseBinding: binding } },
  };
  service = await start(serviceDirectory, legacyConfig, { paymentVerifier: (seller, order, hash) => {
    assert.equal(hash, recoveryTransaction, 'Settled order must not query RPC');
    return paymentVerifier(seller, order, hash);
  } });
  assert.deepEqual(await submit(), grant);
  assert.deepEqual(await listing(), publication, 'Legacy configuration exposes the same public listing');
  const access = await authorize(profile, buyer, identity, resource, 'read');
  assert.equal(Object.hasOwn(access, 'releaseBinding'), false);
  assert.deepEqual(access.binding, publication.binding);
  const reopened = await openResource(profile, buyer, identity, resource, { publication });
  assert.equal(reopened.manifest.plaintext.sha256, createHash('sha256').update(payload).digest('hex'));
  assert.deepEqual(Buffer.from(reopened.payload), payload);
  assert.deepEqual(reopened.files, [{ ...binding.files[0], size: sale.length }]);
  await loadReader();
  const download = page.waitForEvent('download');
  await page.locator('#checkout').click();
  assert.deepEqual(readFileSync(await (await download).path()), payload);
  assert.equal(await page.locator('#receipt-order').innerText(), order.id);
  assert.equal(await page.locator('#receipt-transaction').innerText(), transaction);
  assert.equal(await page.locator('#receipt-block').innerText(), '100');

  await assert.rejects(authorize(profile, other, wrongKey, resource, 'release-recover/' + otherOrder.id), /Access denied/);
  await assert.rejects(authorize(profile, other, wrongKey, resource, 'release-recover/' + order.id), /Access denied/);
  assert.deepEqual(await authorize(profile, other, wrongKey, resource, 'release-orders'),
    { orders: [{ id: otherOrder.id, status: 'pending', transaction: legacyTransaction,
      paymentCode: 'PAYMENT_UNFINALIZED', paymentReceipt: pendingPayment.paymentReceipt, keyMatches: true }] });
  await assert.rejects(authorize(profile, buyer, wrongKey, resource, 'order'),
    error => error.status === 409 && error.code === 'READING_KEY_MISMATCH' && !!error.requestId);
  // Preserve recovery coverage for duplicate orders created by older deployments.
  const challenge = await post(profile, 'challenge', { resource, wallet: buyer.address.toLowerCase(), publicKey: wrongKey.publicKey, action: 'order' });
  const proof = { ...challenge, origin: profile.origin, signature: await buyer.signMessage({ message: readMessage({
    ...challenge, profile, resource, wallet: buyer.address.toLowerCase(), keyHash: await hash(decode(wrongKey.publicKey)), action: 'order',
  }) }) };
  const pending = service.orders.transaction(() => {
    const value = service.orders.insert(service.orders.orderFields(buyer.address.toLowerCase(), resource));
    service.orders.db.prepare('INSERT INTO profile_order_keys (orderId, publicKey, proof) VALUES (?, ?, ?)')
      .run(value.id, wrongKey.publicKey, JSON.stringify(proof));
    return value;
  });

  const replacementDownload = page.waitForEvent('download');
  await page.locator('#generate').click();
  const replacementFile = await (await replacementDownload).path();
  const replacement = JSON.parse(readFileSync(replacementFile, 'utf8'));
  assert.equal(await page.locator('#order').isDisabled(), true);
  assert.equal(await page.locator('#read').isDisabled(), true);
  await page.locator('#key-file').setInputFiles(replacementFile);
  await page.getByText('读取密钥丢失', { exact: true }).click();
  await page.locator('#list-recovery').click();
  await page.locator('#recovery-order').selectOption(order.id);
  const rotate = page.waitForResponse(response => response.url().endsWith('/api/release-recover'));
  await page.locator('#recover-key').click();
  const rotated = await rotate;
  assert.deepEqual(await rotated.json(), { orderId: order.id, ...grant });
  await assert.rejects(post(profile.origin, 'release-recover', rotated.request().postDataJSON()),
    error => error.status === 409 && error.code === 'CHALLENGE_EXPIRED');
  await assert.rejects(openResource(profile, buyer, identity, resource), /Access denied/);
  await assert.rejects(authorize(profile, buyer, identity, resource, 'release-recover/' + order.id), /Use a new reading key/);
  assert.equal(service.orders.db.prepare('SELECT count(*) AS count FROM release_key_recoveries').get().count, 1);
  assert.deepEqual(Buffer.from((await openResource(profile, buyer, replacement, resource)).payload), payload);
  let latestRecoveryKey = replacement;
  for (let recovery = 0; recovery < 2; recovery++) {
    const nextIdentity = await encryptionIdentity();
    await authorize(profile, buyer, nextIdentity, resource, 'release-recover/' + order.id);
    assert.deepEqual(Buffer.from((await openResource(profile, buyer, nextIdentity, resource)).payload), payload);
    latestRecoveryKey = nextIdentity;
  }
  const fourthKey = await encryptionIdentity();
  await assert.rejects(authorize(profile, buyer, fourthKey, resource, 'release-recover/' + order.id),
    /recovery limit reached/);
  assert.equal(service.orders.db.prepare('SELECT count(*) AS count FROM release_key_recoveries WHERE orderId = ?')
    .get(order.id).count, 3);

  const pendingReplacement = await encryptionIdentity();
  await page.locator('#key-file').setInputFiles({ name: 'new-reader.json', mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(pendingReplacement)) });
  await page.locator('#list-recovery').click();
  await page.locator('#recovery-order').selectOption(pending.id);
  assert.equal(await page.locator('#recover-key').isDisabled(), true);
  await page.locator('#recovery-transaction').fill(recoveryTransaction);
  const pendingRecovery = page.waitForResponse(response => response.url().endsWith('/api/release-recover'));
  await page.locator('#recover-key').click();
  assert.equal((await (await pendingRecovery).json()).orderId, pending.id);
  await assert.rejects(openResource(profile, buyer, wrongKey, resource), /Access denied/);
  assert.deepEqual(Buffer.from((await openResource(profile, buyer, pendingReplacement, resource)).payload), payload);

  // Older databases persisted only the nonce, expiry and wallet signature.
  service.orders.db.prepare(`UPDATE profile_order_keys SET proof = json_remove(proof, '$.origin') WHERE orderId = ?`).run(otherOrder.id);
  await service.close();
  service = undefined;

  const storage = { origin: `https://${'a'.repeat(32)}.r2.cloudflarestorage.com`, bucket: 'fixture-bucket',
    prefix: `acceptance/fixed-release-${'b'.repeat(32)}/suite-v5` };
  const releaseOrigin = 'https://release-api.example.test';
  const newProfile = { ...profile, origin: releaseOrigin, objectOrigin: storage.origin };
  const publicConfig = { ...config, storage, profile: { ...profile, objectOrigin: storage.origin } };
  const env = { IGIT_V5_R2_READER_ID: 'test-reader', IGIT_V5_R2_READER_SECRET: 'test-secret' };
  for (const [name, value] of Object.entries(env)) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
  }
  const fetchOriginal = globalThis.fetch;
  let heads = 0;
  t.mock.method(globalThis, 'fetch', (input, options) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin === releaseOrigin) {
      return new Promise((resolve, reject) => {
        const req = httpRequest(profile.origin + url.pathname, { method: options?.method,
          headers: { ...options?.headers, Host: url.host }, agent: false }, response => {
          const chunks = [];
          response.on('data', chunk => chunks.push(chunk));
          response.on('error', reject);
          response.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: response.statusCode })));
        });
        req.on('error', reject);
        req.end(options?.body);
      });
    }
    if (url.origin === storage.origin) {
      if ((options?.method ?? input.method) === 'HEAD') {
        heads++;
        return Promise.resolve(new Response(null));
      }
      return Promise.resolve(new Response(readFileSync(join(serviceDirectory, 'objects', url.pathname.split('/').at(-1))), {
        headers: { 'Content-Type': 'application/octet-stream' },
      }));
    }
    return fetchOriginal(input, options);
  });
  await assert.rejects(start(serviceDirectory, publicConfig, { releaseOrigin: 'https://temporary.trycloudflare.com' }), /stable HTTPS/);
  service = await start(serviceDirectory, publicConfig, { web: false, releaseOrigin, paymentVerifier,
    checkRPC: async () => { throw new Error('dependency details must remain private'); } });
  const migratedHealth = await fetch(releaseOrigin + '/health');
  assert.equal(migratedHealth.status, 503, await migratedHealth.clone().text());
  const healthResult = await migratedHealth.json();
  assert.deepEqual(healthResult.checks, { orders: true, storage: true, rpc: false });
  assert.equal(healthResult.ok, false);
  assert.equal(healthResult.code, 'REQUEST_FAILED');
  assert.equal(healthResult.stage, 'authorization');
  assert.match(healthResult.requestId, /^[a-f0-9-]{36}$/);
  assert.equal(heads, 2);
  assert.equal((await (await fetch(releaseOrigin + '/profile')).json()).origin, releaseOrigin);
  assert.equal((await fetch(profile.origin + '/profile')).status, 403);
  assert.deepEqual(Buffer.from((await openResource(newProfile, buyer, latestRecoveryKey, resource)).payload), payload);
  const migratedSignature = await other.signMessage({ message: settlementMessage(newProfile, otherOrder, legacyTransaction) });
  assert.ok((await post(releaseOrigin, 'settle-cypheros', { orderId: otherOrder.id, transaction: legacyTransaction,
    signature: migratedSignature })).grantId);
  assert.deepEqual(Buffer.from((await openResource(newProfile, other, wrongKey, resource)).payload), payload);
});
