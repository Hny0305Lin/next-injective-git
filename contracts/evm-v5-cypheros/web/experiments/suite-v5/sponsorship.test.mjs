import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { Base8, mulPointEscalar, r } from '@zk-kit/baby-jubjub';
import { poseidon4 } from 'poseidon-lite/poseidon4';
import { chromium } from 'playwright';
import { decodeEventLog, encodeAbiParameters, encodeEventTopics, hexToString, parseAbiItem } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { cypherosAssets, parsePaymentAmount, paymentMessage, validatePaymentConfig } from './cypheros.mjs';
import { authorize, encryptionIdentity, post } from './reader.mjs';
import { start } from './service.mjs';
import { attestPayment } from './verify-cypheros.mjs';

const readJSON = path => JSON.parse(readFileSync(path, 'utf8'));
const cli = (...args) => promisify(execFile)(process.execPath, [join(import.meta.dirname, 'cli.mjs'), ...args], { windowsHide: true });
const transfer = parseAbiItem('event UTXOTransferWithEncryptedValues(uint256[] inputs, uint256[] outputs, uint256 encryptionNonce, uint256[2] ecdhPublicKey, uint256[] encryptedValues, address indexed submitter, bytes data)');

function transferLog(seller, order, amount) {
  const scalar = BigInt(seller.recipientScalars[order.recipient]);
  const recipient = mulPointEscalar(Base8, scalar);
  const ephemeral = 12345n;
  const publicKey = mulPointEscalar(Base8, ephemeral);
  const nonce = 42n;
  const state = poseidon4([0n, ...mulPointEscalar(recipient, ephemeral), nonce + (1n << 129n)], 4);
  const salt = 254n;
  const body = [amount, salt, 0n].map((value, i) => (value + state[i + 1]) % r);
  const encrypted = [...body, poseidon4([state[0], ...body], 4)[1]];
  return { address: order.pool, logIndex: 9, topics: encodeEventTopics({ abi: [transfer],
    eventName: transfer.name, args: { submitter: seller.profile.publisher } }),
  data: encodeAbiParameters(transfer.inputs.filter(input => !input.indexed),
    [[17n], [0n, poseidon4([amount, salt, ...recipient])], nonce, publicKey, [0n, 0n, 0n, 0n, ...encrypted], '0x']) };
}

test('pUSDC denomination binds the pool and underlying base units', () => {
  const asset = cypherosAssets.pUSDC;
  const offer = { resource: 'a'.repeat(32), digest: 'b'.repeat(64) };
  const payment = { ...asset, amount: '1', firstBlock: '1', issuer: '0x' + 'd'.repeat(40), recipients: ['e'.repeat(64)] };
  assert.equal(parsePaymentAmount('0.000001', asset.assetDecimals), '1');
  assert.equal(parsePaymentAmount('0.0001', asset.assetDecimals), '100');
  for (const value of ['0', '0.0000001', '1e-6', 'NaN']) assert.throws(() => parsePaymentAmount(value, asset.assetDecimals));
  assert.equal(validatePaymentConfig(payment, offer), payment);
  for (const mismatch of [{ pool: cypherosAssets.WINJ.pool }, { asset: cypherosAssets.WINJ.asset },
    { assetDecimals: 4 }, { poolDecimals: 6 }, { currency: undefined }]) {
    assert.throws(() => validatePaymentConfig({ ...payment, ...mismatch }, offer), /asset or precision/);
  }
});

test('wallet signs a private sponsorship and one finalized output settles it once', { timeout: 60_000 }, async t => {
  const parent = mkdtempSync(join(tmpdir(), 'igit-v5-sponsor-'));
  const directory = join(parent, 'demo');
  const listener = createServer();
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  const { port } = listener.address();
  await new Promise(resolve => listener.close(resolve));
  let service, browser;
  t.after(async () => {
    await browser?.close();
    await service?.close();
    rmSync(parent, { recursive: true, force: true });
  });

  const url = (await cli('init-sponsor', directory, String(port), 'fictional-repo', '99')).stdout.trim();
  const seller = readJSON(join(directory, 'seller.json'));
  const serviceDirectory = join(directory, 'service');
  const config = readJSON(join(serviceDirectory, 'service.json'));
  assert.equal(config.recipientScalars, undefined);
  assert.equal(config.issuerKey, undefined);
  service = await start(serviceDirectory, config);
  const { profile, sponsorship } = seller;
  const walletKey = generatePrivateKey();
  const sponsor = privateKeyToAccount(walletKey);
  const other = privateKeyToAccount(generatePrivateKey());
  const identity = await encryptionIdentity();
  browser = await chromium.launch({ executablePath: process.env.IGIT_V5_CHROMIUM });
  const page = await browser.newPage();
  await page.exposeFunction('testWallet', async (method, params) => {
    if (method === 'eth_accounts' || method === 'eth_requestAccounts') return [sponsor.address];
    if (method === 'eth_chainId') return '0x59f';
    if (method === 'personal_sign') return sponsor.signMessage({ message: hexToString(params[0]) });
    throw new Error('Unknown wallet method');
  });
  await page.addInitScript(() => {
    window.ethereum = { request: ({ method, params }) => window.testWallet(method, params ?? []) };
  });
  await page.goto(url);
  const orderResponse = page.waitForResponse(response => response.url().endsWith('/api/sponsor-order'));
  await page.getByRole('button', { name: '签名创建订单' }).click();
  const first = await (await orderResponse).json();
  assert.equal(first.amount, '1');
  assert.equal(first.currency, 'pUSDC');
  assert.equal(first.assetDecimals, 6);
  assert.equal(first.poolDecimals, 4);
  const actorFile = join(parent, 'sponsor.json');
  const orderFile = join(parent, 'order.json');
  writeFileSync(actorFile, JSON.stringify({ profile, identity: { ...identity, walletKey } }));
  await cli('sponsor-order', actorFile, '0.0001', orderFile);
  const second = readJSON(orderFile);
  assert.equal(second.amount, '100');
  assert.notEqual(first.recipient, second.recipient);

  const transaction = '0x' + '2'.repeat(64);
  const blockHash = '0x' + '3'.repeat(64);
  const log = transferLog(seller, first, 1n);
  assert.equal(decodeEventLog({ abi: [transfer], ...log }).args.outputs.length, 2);
  const chain = {
    getChainId: async () => 1439,
    getTransactionReceipt: async () => ({
      status: 'success', transactionHash: transaction, blockNumber: 100n, blockHash, logs: [log],
    }),
    getBlock: async ({ blockTag }) => blockTag === 'finalized' ? { number: 101n } : { hash: blockHash },
    readContract: async ({ address, blockNumber }) => {
      assert.equal(blockNumber, 100n);
      return address === first.pool ? 4 : 6;
    },
  };
  const settle = (order, client = chain, position = 1) => attestPayment(seller, order, transaction, position, client);
  await assert.rejects(settle({ ...first, amount: '100' }), /does not match recipient and amount/);
  await assert.rejects(settle({ ...first, pool: cypherosAssets.WINJ.pool }), /does not match seller/);
  await assert.rejects(settle(first, { ...chain, readContract: async () => 4 }), /precision changed/);
  await assert.rejects(settle(first, chain, 0), /does not match recipient and amount/);
  await assert.rejects(settle(first, { ...chain, getBlock: async () => ({ number: 99n }) }), /not a finalized/);

  const attestation = await settle(first);
  const before = await authorize(profile, sponsor, identity, sponsorship.resource, 'sponsor-status');
  assert.equal(before.orders.find(order => order.id === first.id).grantId, null);
  const result = await post(profile.origin, 'redeem-cypheros', attestation);
  assert.ok(result.grantId);
  assert.deepEqual(await post(profile.origin, 'redeem-cypheros', attestation), result);
  const duplicate = { ...attestation.receipt, orderId: second.id, reference: second.reference,
    recipient: second.recipient, amount: second.amount };
  const signature = await privateKeyToAccount(seller.issuerKey).signMessage({ message: paymentMessage(profile, duplicate) });
  await assert.rejects(post(profile.origin, 'redeem-cypheros', { receipt: duplicate, signature }), /already used/);
  assert.equal(service.orders.hasAccess(first.buyer, first.resource, first.digest), false);
  assert.deepEqual(await authorize(profile, other, identity, sponsorship.resource, 'sponsor-status'), { orders: [] });
  await page.getByRole('button', { name: '查看我的订单' }).click();
  await page.getByText('0.000001 USDC · 已核销', { exact: false }).waitFor();

  await service.close();
  service = undefined;
  service = await start(serviceDirectory, config, { web: false });
  assert.deepEqual(await post(profile.origin, 'redeem-cypheros', attestation), result);
});
