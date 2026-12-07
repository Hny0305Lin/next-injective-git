import { verifyMessage } from 'viem';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, maxBytes, publisherMessage } from './reader.mjs';
import { subscriptionEnvelopeMessage, updateMessage } from './subscription.mjs';

export class SubscriptionStore {
  constructor(orders, directory, profile, plan) {
    this.orders = orders;
    this.db = orders.db;
    this.directory = directory;
    this.profile = profile;
    this.plan = plan;
    this.db.exec([
      'CREATE TABLE IF NOT EXISTS subscription_updates (id TEXT PRIMARY KEY, previous TEXT NOT NULL, record TEXT NOT NULL);',
      'CREATE TABLE IF NOT EXISTS subscription_current (singleton INTEGER PRIMARY KEY CHECK(singleton = 1), resource TEXT NOT NULL);',
      'CREATE TABLE IF NOT EXISTS subscription_envelopes (resource TEXT, wallet TEXT, publicKey TEXT, envelope TEXT NOT NULL,',
      ' PRIMARY KEY(resource, wallet, publicKey));',
    ].join(' '));
  }

  current() {
    const row = this.db.prepare('SELECT record FROM subscription_updates JOIN subscription_current ON id = resource WHERE singleton = 1').get();
    return row ? JSON.parse(row.record) : null;
  }

  async publish({ record, previous, signature, grants = [] }) {
    if (!record || !/^[0-9a-f]{32}$/.test(record.resource) || record.resource === this.plan.resource ||
        !/^[0-9a-f]{32}$/.test(record.manifest?.id) || !/^[0-9a-f]{32}$/.test(record.object) ||
        !/^[0-9a-f]{64}$/.test(record.manifest.sha256) || !Number.isSafeInteger(record.manifest.size) ||
        record.manifest.size < 29 || record.manifest.size > maxBytes ||
        !/^[0-9a-f]{64}$/.test(record.payloadCommitment?.sha256 ?? '') || !Number.isSafeInteger(record.payloadCommitment?.size) ||
        record.payloadCommitment.size < 29 || record.payloadCommitment.size > maxBytes) throw new Error('Invalid subscription publication');
    if (!(await verifyMessage({ address: this.profile.publisher, signature,
      message: updateMessage(this.profile, this.plan, previous, record) })) ||
        !(await verifyMessage({ address: this.profile.publisher, signature: record.signature,
          message: publisherMessage(this.profile, record.resource, record.manifest) }))) {
      throw new Error('Invalid subscription publication signature');
    }
    const readback = await describe(readFileSync(join(this.directory, 'objects', record.manifest.id)));
    const payload = await describe(readFileSync(join(this.directory, 'objects', record.object)));
    if (readback.size !== record.manifest.size || readback.sha256 !== record.manifest.sha256 ||
        payload.size !== record.payloadCommitment.size || payload.sha256 !== record.payloadCommitment.sha256) {
      throw new Error('Subscription object verification failed');
    }
    const verifiedGrants = [];
    for (const grant of grants) {
      await this.verifyGrant(record, grant);
      verifiedGrants.push(grant);
    }
    const publicRecord = { resource: record.resource, manifest: record.manifest, object: record.object,
      payloadCommitment: record.payloadCommitment, signature: record.signature };
    return this.orders.transaction(() => {
      const current = this.current();
      if (current?.resource === record.resource && JSON.stringify(current) === JSON.stringify(publicRecord)) return current;
      if ((current?.resource ?? '') !== previous) throw new Error('Subscription publication changed');
      const activeReaders = this.orders.subscriptionReaders();
      if (activeReaders.some((reader) => !verifiedGrants.some((grant) =>
        grant.reader.wallet === reader.wallet && grant.reader.publicKey === reader.publicKey))) {
        throw new Error('Subscription readers changed; refresh grants before publishing');
      }
      this.db.prepare('INSERT INTO subscription_updates VALUES (?, ?, ?)').run(record.resource, previous, JSON.stringify(publicRecord));
      this.db.prepare('INSERT OR REPLACE INTO subscription_current VALUES (1, ?)').run(record.resource);
      for (const grant of verifiedGrants) {
        if (this.orders.subscriptionExpiry(grant.reader.wallet, grant.reader.publicKey) > Date.now()) {
          this.db.prepare('INSERT OR IGNORE INTO subscription_envelopes VALUES (?, ?, ?, ?)')
            .run(record.resource, grant.reader.wallet, grant.reader.publicKey, grant.envelope);
        }
      }
      return publicRecord;
    });
  }

  state(wallet, publicKey) {
    const expires = this.orders.subscriptionExpiry(wallet, publicKey);
    const record = this.current();
    return { expires, publication: expires > Date.now() && record ? {
      resource: record.resource, manifest: { size: record.manifest.size, sha256: record.manifest.sha256 },
      signature: record.signature,
    } : null };
  }

  async verifyGrant(record, { reader, envelope, signature }) {
    if (!reader || !/^0x[0-9a-f]{40}$/.test(reader.wallet ?? '') ||
        !/^[A-Za-z0-9_-]{512}$/.test(envelope ?? '') ||
        !(await verifyMessage({ address: this.profile.publisher, signature,
          message: subscriptionEnvelopeMessage(this.profile, this.plan, record, reader, envelope) }))) {
      throw new Error('Invalid subscription key envelope');
    }
  }

  async grant(resource, grant) {
    const record = this.current();
    if (!record || record.resource !== resource) throw new Error('Subscription publication changed');
    await this.verifyGrant(record, grant);
    const { reader, envelope } = grant;
    return this.orders.transaction(() => {
      if (this.current()?.resource !== resource || !(this.orders.subscriptionExpiry(reader.wallet, reader.publicKey) > Date.now())) {
        throw new Error('Subscription inactive or publication changed');
      }
      this.db.prepare('INSERT OR IGNORE INTO subscription_envelopes VALUES (?, ?, ?, ?)').run(resource, reader.wallet, reader.publicKey, envelope);
      return { granted: true };
    });
  }

  access(resource, wallet, publicKey) {
    const entry = this.current();
    if (entry?.resource !== resource || !(this.orders.subscriptionExpiry(wallet, publicKey) > Date.now())) return null;
    const envelope = this.db.prepare('SELECT envelope FROM subscription_envelopes WHERE resource = ? AND wallet = ? AND publicKey = ?')
      .get(resource, wallet, publicKey)?.envelope;
    return envelope ? { entry, envelope } : null;
  }
}
