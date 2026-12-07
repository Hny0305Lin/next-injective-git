import { DatabaseSync } from 'node:sqlite';
import { verifyRecord, kinds } from './workspace-crypto.mjs';

const address = /^0x[0-9a-f]{40}$/;
const id = /^[0-9a-f]{32}$/;

export class Workspace {
  constructor(path, profile, room, ownerKey) {
    this.profile = profile;
    this.room = room;
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS actors (wallet TEXT PRIMARY KEY, publicKey TEXT NOT NULL, member INTEGER NOT NULL, proof TEXT);
      CREATE TABLE IF NOT EXISTS revision (id INTEGER PRIMARY KEY CHECK(id = 1), value INTEGER NOT NULL);
      INSERT OR IGNORE INTO revision VALUES (1, 0);
      CREATE TABLE IF NOT EXISTS records (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    `);
    this.db.prepare('INSERT OR IGNORE INTO actors VALUES (?, ?, 1, NULL)').run(profile.publisher, ownerKey);
    if (this.actor(profile.publisher)?.publicKey !== ownerKey) throw new Error('Incorrect workspace owner key');
  }

  actor(wallet) {
    return this.db.prepare('SELECT * FROM actors WHERE wallet = ?').get(wallet);
  }

  revision() {
    return this.db.prepare('SELECT value FROM revision WHERE id = 1').get().value;
  }

  register(wallet, publicKey, proof) {
    const existing = this.actor(wallet);
    if (existing && existing.publicKey !== publicKey) throw new Error('Wallet already registered with a different key');
    this.db.prepare('INSERT OR IGNORE INTO actors VALUES (?, ?, 0, ?)').run(wallet, publicKey, JSON.stringify(proof));
    return { registered: true, member: Boolean(this.actor(wallet).member) };
  }

  setMember(wallet, subject, granted) {
    if (wallet !== this.profile.publisher || !address.test(subject) || subject === wallet || !this.actor(subject)) {
      throw new Error('Access denied');
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('UPDATE actors SET member = ? WHERE wallet = ?').run(Number(granted), subject);
      this.db.prepare('UPDATE revision SET value = value + 1 WHERE id = 1').run();
      this.db.exec('COMMIT');
      return { granted };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  audience(wallet, kind, parent = '') {
    const actor = this.actor(wallet);
    if (!actor || !kinds.includes(kind)) throw new Error('Access denied');
    const owner = this.actor(this.profile.publisher);
    if (kind === 'disclosure') {
      if (parent) {
        if (!id.test(parent)) throw new Error('Invalid report ID');
        const row = this.db.prepare('SELECT data FROM records WHERE id = ?').get(parent);
        const report = row && JSON.parse(row.data);
        if (!report || report.kind !== 'disclosure' || !report.recipients.includes(wallet)) throw new Error('Access denied');
        return report.recipients.map((recipient) => this.actor(recipient));
      }
      return actor.wallet === owner.wallet ? [owner] : [actor, owner];
    }
    if (kind === 'reward') {
      if (address.test(parent)) {
        const contributor = this.actor(parent);
        if (wallet !== owner.wallet || !contributor?.member || contributor.wallet === owner.wallet) throw new Error('Access denied');
        return [owner, contributor];
      }
      const row = id.test(parent) && this.db.prepare('SELECT data FROM records WHERE id = ?').get(parent);
      const award = row && JSON.parse(row.data);
      if (!award || award.kind !== 'reward' || award.author !== owner.wallet ||
          !address.test(award.parent) || !award.recipients.includes(wallet)) throw new Error('Access denied');
      return award.recipients.map((recipient) => this.actor(recipient));
    }
    if (!actor.member) throw new Error('Access denied');
    if (parent) {
      if (!id.test(parent)) throw new Error('Invalid parent record');
      const row = this.db.prepare('SELECT data FROM records WHERE id = ?').get(parent);
      const record = row && JSON.parse(row.data);
      if (!record || record.kind !== kind || !record.recipients.includes(wallet)) throw new Error('Access denied');
      return this.db.prepare('SELECT * FROM actors WHERE member = 1 ORDER BY wallet').all()
        .filter((actor) => record.recipients.includes(actor.wallet));
    }
    return this.db.prepare('SELECT * FROM actors WHERE member = 1 ORDER BY wallet').all();
  }

  async submit(wallet, record) {
    if (!record || record.author !== wallet || !id.test(record.id ?? '') || !kinds.includes(record.kind) ||
        typeof record.parent !== 'string' || !Array.isArray(record.recipients) || !record.envelopes ||
        typeof record.ciphertext !== 'string' || record.ciphertext.length > 40000 ||
        !/^[0-9a-f]{64}$/.test(record.digest ?? '') || !Number.isSafeInteger(record.revision)) throw new Error('Invalid record');
    const clean = { id: record.id, author: record.author, kind: record.kind, parent: record.parent, revision: record.revision,
      recipients: record.recipients, digest: record.digest, envelopes: record.envelopes, ciphertext: record.ciphertext, signature: record.signature };
    await verifyRecord(this.profile, this.room, clean);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const expected = this.audience(wallet, clean.kind, clean.parent).map((actor) => actor.wallet).sort();
      if (clean.revision !== this.revision() || JSON.stringify(expected) !== JSON.stringify(clean.recipients) ||
          expected.some((recipient) => !/^[A-Za-z0-9_-]{512}$/.test(clean.envelopes[recipient] ?? '')) ||
          Object.keys(clean.envelopes).length !== expected.length) throw new Error('Membership changed or invalid audience');
      const existing = this.db.prepare('SELECT data FROM records WHERE id = ?').get(clean.id);
      const serialized = JSON.stringify(clean);
      if (existing && existing.data !== serialized) throw new Error('Record ID already used');
      if (!existing) this.db.prepare('INSERT INTO records VALUES (?, ?)').run(clean.id, serialized);
      this.db.exec('COMMIT');
      return { id: clean.id };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  list(wallet) {
    const actor = this.actor(wallet);
    if (!actor) throw new Error('Access denied');
    return this.db.prepare('SELECT data FROM records ORDER BY rowid').all().map(({ data }) => JSON.parse(data))
      .filter((record) => record.recipients.includes(wallet) &&
        (record.kind === 'disclosure' || record.kind === 'reward' || actor.member));
  }
}
