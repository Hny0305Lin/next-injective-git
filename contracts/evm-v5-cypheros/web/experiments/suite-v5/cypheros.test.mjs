import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { cypherosTestnet, paymentMessage } from './cypheros.mjs';
import { Orders } from './orders.mjs';

test('CypherOS order assignment, settlement rollback, and durable fixed Release access', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'igit-v5-cypheros-'));
  const issuer = privateKeyToAccount(generatePrivateKey());
  const buyer = '0x' + '3'.repeat(40);
  const profile = { version: 5, origin: 'http://127.0.0.1:47388', chainId: 31337,
    directory: '0x' + '0'.repeat(39) + '5', publisher: '0x' + '4'.repeat(40) };
  const offer = { resource: 'a'.repeat(32), digest: 'b'.repeat(64) };
  const payment = { ...cypherosTestnet, issuer: issuer.address.toLowerCase(), amount: '2000000000000000',
    firstBlock: '99', recipients: ['c'.repeat(64), 'd'.repeat(64)] };
  const open = () => new Orders(join(dir, 'orders.sqlite'), profile, offer, undefined, payment);
  let orders = open();
  try {
    const first = orders.create(buyer, offer.resource);
    const second = orders.create(buyer, offer.resource);
    assert.notEqual(first.recipient, second.recipient);
    assert.throws(() => orders.create(buyer, offer.resource), /No testnet receiving addresses/);
    const receipt = {
      ...first, orderId: first.id, commitment: '0x' + '1'.repeat(64), transaction: '0x' + '2'.repeat(64),
      block: '100', blockHash: '0x' + '3'.repeat(64), logIndex: '8', outputIndex: '0',
    };
    const sign = (proof) => issuer.signMessage({ message: paymentMessage(profile, proof) });
    const signature = await sign(receipt);
    await assert.rejects(orders.redeem(receipt, signature), /Simulated receipts are disabled/);
    for (const altered of [{ ...receipt, block: '98' }, { ...receipt, digest: 'f'.repeat(64) }]) {
      await assert.rejects(orders.redeemCypherOS(altered, await sign(altered)), /does not match order/);
    }
    await assert.rejects(orders.redeemCypherOS(receipt, signature, () => { throw new Error('storage failed'); }), /storage failed/);
    assert.equal(orders.hasAccess(buyer, offer.resource, offer.digest), false);
    const grant = await orders.redeemCypherOS(receipt, signature);
    const duplicate = { ...receipt, ...second, orderId: second.id };
    await assert.rejects(orders.redeemCypherOS(duplicate, await sign(duplicate)), /already used/);

    orders.db.close();
    orders = open();
    assert.deepEqual(await orders.redeemCypherOS(receipt, signature), grant);
    assert.equal(orders.hasAccess(buyer, offer.resource, offer.digest), true);
    assert.equal(orders.hasAccess(buyer, offer.resource, 'f'.repeat(64)), false);
  } finally {
    orders.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
