import { DatabaseSync } from 'node:sqlite';
import { recoverMessageAddress } from 'viem';
import { randomUUID } from 'node:crypto';
import { denomination, matchesPayment, paymentMessage, validatePaymentConfig, validateAttestation } from './cypheros.mjs';
import { profileEnvelopeMessage, releaseEnvelopeMessage } from './paid-profile.mjs';

const receiptFields = ['orderId', 'buyer', 'recipient', 'asset', 'amount', 'digest', 'network', 'pool',
  'reference', 'commitment'];
export const receiptMessage = (receipt) =>
  JSON.stringify(['igit-v5-simulated-payment', ...receiptFields.map((field) => receipt[field])]);

export class Orders {
  constructor(path, profile, offer, verifier, payment, paidProfile = false, subscription, sponsorship, paidRelease = false) {
    this.profile = profile;
    this.offer = offer;
    this.verifier = verifier;
    this.payment = payment && validatePaymentConfig(payment, offer);
    this.paidProfile = paidProfile;
    this.paidRelease = paidRelease;
    this.subscription = subscription;
    this.sponsorship = sponsorship;
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON');
    this.db.exec([
      'CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, buyer TEXT, resource TEXT, digest TEXT,',
      ' recipient TEXT, asset TEXT, amount TEXT, network TEXT, pool TEXT, reference TEXT UNIQUE);',
      'CREATE TABLE IF NOT EXISTS redemptions (payment TEXT PRIMARY KEY, orderId TEXT UNIQUE REFERENCES orders(id),',
      ' grantId TEXT UNIQUE, evidence TEXT);',
      'CREATE TABLE IF NOT EXISTS profile_order_keys (orderId TEXT PRIMARY KEY REFERENCES orders(id),',
      ' publicKey TEXT NOT NULL, proof TEXT NOT NULL, envelope TEXT);',
      'CREATE TABLE IF NOT EXISTS subscription_terms (orderId TEXT PRIMARY KEY REFERENCES orders(id), expires INTEGER NOT NULL);',
      "CREATE UNIQUE INDEX IF NOT EXISTS cypheros_recipient ON orders(network, pool, recipient) WHERE network = '1439';",
    ].join(' '));
    if (paidRelease) {
      this.db.exec(`PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS release_health (id INTEGER PRIMARY KEY CHECK (id = 1), checked_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS release_order_times (
          orderId TEXT PRIMARY KEY REFERENCES orders(id), createdAt INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS release_payments (
          orderId TEXT PRIMARY KEY REFERENCES orders(id), transactionHash TEXT NOT NULL UNIQUE,
          status TEXT NOT NULL, code TEXT, receipt TEXT, updatedAt INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS release_payment_attempts (
          orderId TEXT NOT NULL REFERENCES orders(id), sequence INTEGER NOT NULL, transactionHash TEXT NOT NULL UNIQUE,
          status TEXT NOT NULL, code TEXT, receipt TEXT, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
          PRIMARY KEY (orderId, sequence)
        );
        INSERT OR IGNORE INTO release_payment_attempts
          (orderId, sequence, transactionHash, status, code, receipt, createdAt, updatedAt)
          SELECT orderId, 1, transactionHash, status, code, receipt, updatedAt, updatedAt FROM release_payments;
        CREATE TABLE IF NOT EXISTS release_key_recoveries (
          orderId TEXT NOT NULL REFERENCES orders(id), sequence INTEGER NOT NULL, recoveredAt INTEGER NOT NULL,
          oldKey TEXT NOT NULL, newKey TEXT NOT NULL, oldProof TEXT NOT NULL, newProof TEXT NOT NULL,
          PRIMARY KEY (orderId, sequence)
        );`);
    }
  }

  orderFields(buyer, resource, sponsorAmount) {
    if (!this.payment) {
      return { buyer, ...this.offer, network: String(this.profile.chainId), pool: this.profile.directory };
    }
    const { network, pool, asset, amount, recipients } = this.payment;
    const assigned = this.db.prepare('SELECT recipient FROM orders WHERE network = ? AND pool = ?');
    const used = new Set(assigned.all(network, pool).map(({ recipient }) => recipient));
    const recipient = recipients.find((candidate) => !used.has(candidate));
    if (!recipient) throw new Error('No testnet receiving addresses available / 测试网收款地址已用完');
    return { buyer, resource, digest: this.offer.digest, network, pool, asset, amount: sponsorAmount ?? amount, recipient };
  }

  createSponsorship(buyer, resource, amount) {
    if (!this.sponsorship || resource !== this.offer.resource ||
        !matchesPayment({ ...this.payment, amount }, this.payment, true)) throw new Error('Invalid sponsorship amount or resource');
    return this.transaction(() => ({
      ...this.insert(this.orderFields(buyer, resource, amount)), ...denomination(this.payment),
    }));
  }

  sponsorships(buyer, resource) {
    return this.db.prepare([
      'SELECT orders.*, redemptions.grantId FROM orders',
      'LEFT JOIN redemptions ON redemptions.orderId = orders.id',
      'WHERE buyer = ? AND resource = ? AND digest = ? ORDER BY orders.rowid DESC',
    ].join(' ')).all(buyer, resource, this.offer.digest).map(order => ({ ...order, ...denomination(this.payment) }));
  }

  create(buyer, resource, reader) {
    if (resource !== this.offer?.resource) throw new Error('Unknown offer');
    return this.transaction(() => {
      const details = this.payment ? denomination(this.payment) : {};
      if (!this.paidProfile && !this.paidRelease && !this.subscription) {
        return { ...this.insert(this.orderFields(buyer, resource)), ...details };
      }
      const existing = this.db.prepare([
        'SELECT orders.*, profile_order_keys.proof',
        'FROM orders JOIN profile_order_keys ON profile_order_keys.orderId = orders.id',
        'WHERE buyer = ? AND resource = ? AND digest = ? AND publicKey = ?',
        this.subscription ? 'AND orders.id NOT IN (SELECT orderId FROM redemptions)' : '',
        'LIMIT 1',
      ].join(' ')).get(buyer, resource, this.offer.digest, reader.publicKey);
      if (existing) {
        const { proof, ...order } = existing;
        return { ...order, ...details, publicKey: reader.publicKey, proof: JSON.parse(proof),
          ...(this.paidRelease ? this.releasePaymentState(order.id) : {}) };
      }
      if (this.paidRelease && this.db.prepare('SELECT 1 FROM orders WHERE buyer = ? AND resource = ? AND digest = ?')
        .get(buyer, resource, this.offer.digest)) {
        throw Object.assign(new Error('Load the original reading key or use signed reading-key recovery.'),
          { code: 'READING_KEY_MISMATCH', status: 409,
            publicMessage: 'Load the original reading key or use signed reading-key recovery.' });
      }
      const order = this.insert(this.orderFields(buyer, resource));
      this.db.prepare('INSERT INTO profile_order_keys (orderId, publicKey, proof) VALUES (?, ?, ?)')
        .run(order.id, reader.publicKey, JSON.stringify(reader.proof));
      if (this.paidRelease) {
        const createdAt = Date.now();
        this.db.prepare('INSERT INTO release_order_times VALUES (?, ?)').run(order.id, createdAt);
        return { ...order, ...details, ...reader, createdAt };
      }
      return { ...order, ...details, ...reader };
    });
  }

  insert(fields) {
    const order = { id: randomUUID(), ...fields, reference: randomUUID() };
    this.db.prepare('INSERT INTO orders VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(order.id, order.buyer, order.resource, order.digest, order.recipient, order.asset, order.amount,
        order.network, order.pool, order.reference);
    return order;
  }

  async redeem(receipt, signature, beforeIssue = () => {}, fulfillment) {
    if (this.payment) throw new Error('Simulated receipts are disabled for this profile');
    if (receiptFields.some((field) => typeof receipt?.[field] !== 'string') || !/^[0-9a-f]{64}$/.test(receipt.commitment)) {
      throw new Error('Malformed simulated receipt');
    }
    const verifiedFields = Object.fromEntries(receiptFields.map((field) => [field, receipt[field]]));
    const message = receiptMessage(verifiedFields);
    if ((await recoverMessageAddress({ message, signature })).toLowerCase() !== this.verifier) {
      throw new Error('Invalid simulated receipt signature');
    }
    const order = this.db.prepare('SELECT * FROM orders WHERE id = ?').get(verifiedFields.orderId);
    if (!order || receiptFields.slice(1, -1).some((field) => order[field] !== verifiedFields[field])) {
      throw new Error('Receipt does not match order');
    }
    const envelope = await this.verifyProfileEnvelope(order, fulfillment);
    return this.settle(order, verifiedFields.commitment, message, beforeIssue, envelope);
  }

  async redeemCypherOS(receipt, signature, beforeIssue = () => {}, fulfillment) {
    if (!this.payment) throw new Error('CypherOS payments are disabled for this profile');
    validateAttestation(receipt);
    const message = paymentMessage(this.profile, receipt);
    if ((await recoverMessageAddress({ message, signature })).toLowerCase() !== this.payment.issuer) {
      throw new Error('Invalid CypherOS attestation signature');
    }
    const order = this.db.prepare('SELECT * FROM orders WHERE id = ?').get(receipt.orderId);
    const boundFields = ['buyer', 'resource', 'digest', 'recipient', 'network', 'pool', 'asset', 'amount', 'reference'];
    if (!order || boundFields.some((field) => order[field] !== receipt[field]) ||
        order.resource !== this.offer.resource || order.digest !== this.offer.digest ||
        !matchesPayment(receipt, this.payment, Boolean(this.sponsorship)) ||
        !this.payment.recipients.includes(order.recipient) ||
        BigInt(receipt.block) < BigInt(this.payment.firstBlock)) {
      throw new Error('CypherOS attestation does not match order');
    }
    const envelope = await this.verifyProfileEnvelope(order, fulfillment);
    return this.settle(order, receipt.commitment, JSON.stringify({ receipt, signature, message }), beforeIssue, envelope);
  }

  async verifyProfileEnvelope(order, fulfillment, replacementKey) {
    if (!this.paidProfile && !this.paidRelease) return;
    const publicKey = replacementKey ?? this.db.prepare('SELECT publicKey FROM profile_order_keys WHERE orderId = ?').get(order.id)?.publicKey;
    const { envelope, signature } = fulfillment ?? {};
    if (!publicKey || order.resource !== this.offer.resource || order.digest !== this.offer.digest ||
        typeof envelope !== 'string' || !/^[A-Za-z0-9_-]{512}$/.test(envelope) ||
        typeof signature !== 'string' ||
        (await recoverMessageAddress({
          message: this.paidRelease
            ? releaseEnvelopeMessage(this.profile, order, publicKey, envelope)
            : profileEnvelopeMessage(this.profile, order, publicKey, envelope), signature,
        })).toLowerCase() !== this.profile.publisher) {
      throw new Error('Missing or invalid paid profile key envelope');
    }
    return envelope;
  }

  settlementOrder(orderId, recoveryWallet) {
    if (!this.paidRelease) throw new Error('Fixed Release payments are disabled');
    const order = this.db.prepare([
      'SELECT orders.*, profile_order_keys.publicKey, profile_order_keys.proof',
      'FROM orders JOIN profile_order_keys ON orders.id = profile_order_keys.orderId',
      'WHERE orders.id = ?',
      recoveryWallet ? 'AND buyer = ? AND EXISTS (SELECT 1 FROM redemptions WHERE orderId = orders.id)' : '',
    ].join(' ')).get(...(recoveryWallet ? [orderId, recoveryWallet] : [orderId]));
    if (!order || order.resource !== this.offer.resource || order.digest !== this.offer.digest) {
      if (recoveryWallet) return;
      throw new Error('Unknown fixed Release order');
    }
    return { ...order, proof: JSON.parse(order.proof) };
  }

  settledReleaseGrant(orderId, expectedTransaction) {
    const settled = this.db.prepare(
      'SELECT grantId, evidence, createdAt FROM redemptions LEFT JOIN release_order_times USING (orderId) WHERE orderId = ?',
    ).get(orderId);
    if (!settled) return;
    const { transaction, block, blockHash } = JSON.parse(settled.evidence).receipt;
    if (expectedTransaction !== undefined && transaction !== expectedTransaction) {
      throw Object.assign(new Error('Order already settled'), { code: 'ORDER_ALREADY_SETTLED', status: 409 });
    }
    return { grantId: settled.grantId, receipt: { transaction, block, blockHash },
      ...(settled.createdAt === null ? {} : { createdAt: settled.createdAt }) };
  }

  releasePaymentState(orderId) {
    const settled = this.settledReleaseGrant(orderId);
    if (settled) return { status: 'settled', ...settled };
    const payment = this.db.prepare('SELECT transactionHash, status, code, receipt FROM release_payments WHERE orderId = ?').get(orderId);
    if (!payment) return { status: 'pending' };
    return { status: payment.status, transaction: payment.transactionHash,
      ...(payment.code ? { paymentCode: payment.code } : {}),
      ...(payment.receipt ? { paymentReceipt: JSON.parse(payment.receipt) } : {}) };
  }

  recordReleasePayment(orderId, transaction, status, code, receipt) {
    return this.transaction(() => {
      const current = this.db.prepare('SELECT * FROM release_payments WHERE orderId = ?').get(orderId);
      const transactionOwner = this.db.prepare('SELECT orderId FROM release_payment_attempts WHERE transactionHash = ?')
        .get(transaction);
      if (transactionOwner && transactionOwner.orderId !== orderId) {
        throw Object.assign(new Error('Continue the existing payment transaction.'), { code: 'PAYMENT_TRANSACTION_CONFLICT', status: 409,
          publicMessage: 'Continue the existing payment transaction.' });
      }
      const now = Date.now();
      if (!current) {
        this.db.prepare(`INSERT INTO release_payment_attempts
          (orderId, sequence, transactionHash, status, code, receipt, createdAt, updatedAt)
          VALUES (?, 1, ?, ?, ?, ?, ?, ?)`)
          .run(orderId, transaction, status, code ?? null, receipt ? JSON.stringify(receipt) : null, now, now);
        this.db.prepare('INSERT INTO release_payments VALUES (?, ?, ?, ?, ?, ?)')
          .run(orderId, transaction, status, code ?? null, receipt ? JSON.stringify(receipt) : null, now);
        return;
      }

      if (current.transactionHash !== transaction) {
        if (current.status !== 'reverted' || status !== 'submitted') {
          throw Object.assign(new Error('Continue the existing payment transaction.'), { code: 'PAYMENT_TRANSACTION_CONFLICT', status: 409,
            publicMessage: 'Continue the existing payment transaction.' });
        }
        const sequence = this.db.prepare('SELECT COALESCE(MAX(sequence), 0) + 1 AS sequence FROM release_payment_attempts WHERE orderId = ?')
          .get(orderId).sequence;
        this.db.prepare(`INSERT INTO release_payment_attempts
          (orderId, sequence, transactionHash, status, code, receipt, createdAt, updatedAt)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(orderId, sequence, transaction, status, code ?? null, receipt ? JSON.stringify(receipt) : null, now, now);
        this.db.prepare(`UPDATE release_payments SET transactionHash = ?, status = ?, code = ?, receipt = ?, updatedAt = ?
          WHERE orderId = ?`).run(transaction, status, code ?? null, receipt ? JSON.stringify(receipt) : null, now, orderId);
        return;
      }

      if (['confirmed', 'reverted', 'rejected'].includes(current.status) && current.status !== status) return;
      if (current.status === 'failed' && status === 'submitted') return;
      const paymentReceipt = receipt ? JSON.stringify(receipt) : current.receipt;
      this.db.prepare('UPDATE release_payment_attempts SET status = ?, code = ?, receipt = ?, updatedAt = ? WHERE orderId = ? AND transactionHash = ?')
        .run(status, code ?? null, paymentReceipt, now, orderId, transaction);
      this.db.prepare(`UPDATE release_payments SET status = ?, code = ?, receipt = ?, updatedAt = ?
        WHERE orderId = ?`).run(status, code ?? null, paymentReceipt, now, orderId);
    });
  }

  releaseOrders(buyer, publicKey) {
    return this.db.prepare(`SELECT orders.id, profile_order_keys.publicKey FROM orders
      JOIN profile_order_keys ON orders.id = profile_order_keys.orderId
      WHERE buyer = ? AND resource = ? AND digest = ? ORDER BY orders.rowid DESC`)
      .all(buyer, this.offer.resource, this.offer.digest)
      .map(({ id, publicKey: orderKey }) => ({ id, ...this.releasePaymentState(id), keyMatches: orderKey === publicKey }));
  }

  async recoverReleaseKey(order, newKey, proof, fulfillment) {
    const grant = this.settledReleaseGrant(order.id);
    if (!grant) throw new Error('Only settled Release orders can recover a reading key');
    if (newKey === order.publicKey) return { orderId: order.id, ...grant };
    const envelope = await this.verifyProfileEnvelope(order, fulfillment, newKey);
    return this.transaction(() => {
      const current = this.db.prepare('SELECT publicKey, proof FROM profile_order_keys WHERE orderId = ?').get(order.id);
      if (current.publicKey === newKey) return { orderId: order.id, ...grant };
      if (current.publicKey !== order.publicKey) throw new Error('Release reading key changed. Retry with a new challenge');
      const history = this.db.prepare('SELECT oldKey, newKey FROM release_key_recoveries WHERE orderId = ?').all(order.id);
      if (history.length >= 3) throw new Error('Release reading key recovery limit reached');
      if (history.some(({ oldKey, newKey: previousKey }) => newKey === oldKey || newKey === previousKey) ||
          this.db.prepare(`SELECT 1 FROM profile_order_keys JOIN orders ON orders.id = profile_order_keys.orderId
            WHERE buyer = ? AND resource = ? AND digest = ? AND publicKey = ?`).get(order.buyer, order.resource, order.digest, newKey)) {
        throw new Error('Use a new reading key for this Release order');
      }
      const newProof = JSON.stringify(proof);
      this.db.prepare('INSERT INTO release_key_recoveries VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(order.id, history.length + 1, Date.now(), current.publicKey, newKey, current.proof, newProof);
      this.db.prepare('UPDATE profile_order_keys SET publicKey = ?, proof = ?, envelope = ? WHERE orderId = ?')
        .run(newKey, newProof, envelope, order.id);
      return { orderId: order.id, ...grant };
    });
  }

  checkWritable() {
    this.db.prepare(`INSERT INTO release_health VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET checked_at = excluded.checked_at`)
      .run(Date.now());
  }

  settle(order, commitment, evidence, beforeIssue, envelope) {
    const payment = [order.network, order.pool, commitment].join('/');
    return this.transaction(() => {
      const existing = this.db.prepare('SELECT * FROM redemptions WHERE payment = ? OR orderId = ?').all(payment, order.id);
      if (existing.length) {
        if (existing.length !== 1 || existing[0].payment !== payment || existing[0].orderId !== order.id) {
          throw new Error('Payment or order already used');
        }
        return { grantId: existing[0].grantId };
      }
      const grantId = randomUUID();
      this.db.prepare('INSERT INTO redemptions VALUES (?, ?, ?, ?)').run(payment, order.id, grantId, evidence);
      if (envelope) this.db.prepare('UPDATE profile_order_keys SET envelope = ? WHERE orderId = ?').run(envelope, order.id);
      if (this.subscription) {
        const publicKey = this.db.prepare('SELECT publicKey FROM profile_order_keys WHERE orderId = ?').get(order.id)?.publicKey;
        if (!publicKey || order.resource !== this.offer.resource || order.digest !== this.offer.digest) throw new Error('Invalid subscription order');
        const expires = Math.max(Date.now(), this.subscriptionExpiry(order.buyer, publicKey) ?? 0) + this.subscription.durationMs;
        this.db.prepare('INSERT INTO subscription_terms VALUES (?, ?)').run(order.id, expires);
      }
      beforeIssue();
      return { grantId };
    });
  }

  transaction(operation) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  hasAccess(wallet, resource, digest) {
    if (this.sponsorship) return false;
    return Boolean(this.db.prepare([
      'SELECT 1 FROM redemptions JOIN orders ON orders.id = redemptions.orderId',
      'WHERE orders.buyer = ? AND orders.resource = ? AND orders.digest = ?',
    ].join(' ')).get(wallet, resource, digest));
  }

  profileEnvelope(wallet, resource, digest, publicKey) {
    return this.db.prepare([
      'SELECT envelope FROM profile_order_keys JOIN orders ON orders.id = profile_order_keys.orderId',
      'JOIN redemptions ON orders.id = redemptions.orderId',
      'WHERE buyer = ? AND resource = ? AND digest = ? AND publicKey = ? AND envelope IS NOT NULL',
    ].join(' ')).get(wallet, resource, digest, publicKey)?.envelope;
  }

  subscriptionExpiry(wallet, publicKey) {
    return this.db.prepare([
      'SELECT MAX(expires) AS expires FROM subscription_terms JOIN orders ON orders.id = subscription_terms.orderId',
      'JOIN profile_order_keys ON orders.id = profile_order_keys.orderId',
      'WHERE buyer = ? AND resource = ? AND digest = ? AND publicKey = ?',
    ].join(' ')).get(wallet, this.offer.resource, this.offer.digest, publicKey)?.expires;
  }

  subscriptionReaders() {
    const readers = this.db.prepare([
      'SELECT orders.id, orders.buyer AS wallet, profile_order_keys.publicKey, profile_order_keys.proof, subscription_terms.expires',
      'FROM orders JOIN profile_order_keys ON orders.id = profile_order_keys.orderId',
      'JOIN subscription_terms ON orders.id = subscription_terms.orderId',
      'WHERE orders.resource = ? AND orders.digest = ? AND expires > ? ORDER BY expires DESC',
    ].join(' ')).all(this.offer.resource, this.offer.digest, Date.now()).map(({ proof, ...reader }) => ({ ...reader, proof: JSON.parse(proof) }));
    const seen = new Set();
    return readers.filter(({ wallet, publicKey }) => {
      const key = wallet + '/' + publicKey;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }
}
