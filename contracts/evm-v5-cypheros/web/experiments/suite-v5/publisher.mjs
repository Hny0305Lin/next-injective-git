import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { privateKeyToAccount } from 'viem/accounts';
import { verifyMessage } from 'viem';
import { contextFor, decode, describe, encode, hash, keyAlgorithm, maxBytes, publisherMessage, readMessage } from './reader.mjs';
import { profileContent, profileEnvelopeMessage, profileKind, releaseEnvelopeMessage } from './paid-profile.mjs';
import { subscriptionKind, updateContent, updateMessage, subscriptionEnvelopeMessage } from './subscription.mjs';
import { fixedReleaseMessage } from './release-publication.mjs';

const git = (cwd, args, input) => execFileSync('git', ['-C', cwd, ...args], { input, maxBuffer: maxBytes, windowsHide: true });
const bytes = (value) => new TextEncoder().encode(JSON.stringify(value));
export const randomID = () => randomBytes(16).toString('hex');

async function seal(profile, resource, publicKey, contentKey) {
  const key = await crypto.subtle.importKey('spki', decode(publicKey), keyAlgorithm, false, ['encrypt']);
  if (key.algorithm.modulusLength !== 3072) throw new Error('Invalid encryption public key');
  return encode(await crypto.subtle.encrypt(
    { name: 'RSA-OAEP', label: contextFor(profile, resource, 'key') }, key, contentKey));
}

async function publish(directory, profile, publisher, payload, metadata, audience, raw = randomBytes(32), storage) {
  if (payload.byteLength > maxBytes - 28) throw new Error('Fixture exceeds the prototype limit');
  const resource = randomID();
  const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']);
  const put = async (plain, kind) => {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const cipher = await crypto.subtle.encrypt({
      name: 'AES-GCM', iv, additionalData: contextFor(profile, resource, kind),
    }, key, plain);
    const object = Buffer.concat([iv, Buffer.from(cipher)]);
    const commitment = await describe(object);
    const id = randomID();
    if (storage) {
      await storage.put(id, object, commitment);
      return { id, ...commitment };
    }
    const path = join(directory, 'objects', id);
    writeFileSync(path, object, { flag: 'wx' });
    const readback = await describe(readFileSync(path));
    if (readback.sha256 !== commitment.sha256 || readback.size !== commitment.size) throw new Error('Object readback mismatch');
    return { id, ...commitment };
  };
  const object = await put(payload, 'payload');
  const manifest = await put(bytes({ schema: 1, suiteVersion: 5, resource, ...metadata,
    ciphertext: { size: object.size, sha256: object.sha256 }, plaintext: await describe(payload) }), 'manifest');
  const envelopes = {};
  for (const [wallet, identity] of Object.entries(audience)) {
    envelopes[wallet] = await seal(profile, resource, identity.publicKey, raw);
  }
  raw.fill(0);
  const releaseBinding = metadata.releaseBinding;
  const signature = await publisher.signMessage({ message: releaseBinding
    ? fixedReleaseMessage(profile, resource, manifest.sha256, releaseBinding)
    : publisherMessage(profile, resource, manifest) });
  return { resource, manifest, object: object.id, signature, envelopes,
    ...(metadata.kind === subscriptionKind ? { payloadCommitment: { size: object.size, sha256: object.sha256 } } : {}) };
}

export async function publishProfile(directory, profile, publisher, input) {
  mkdirSync(join(directory, 'objects'), { recursive: true });
  const raw = randomBytes(32);
  const contentKey = encode(raw);
  const record = await publish(directory, profile, publisher, bytes(profileContent(input)), { kind: profileKind }, {}, raw);
  return { record, contentKey };
}

export async function publishFixedRelease(directory, profile, publisher, payload, storage, releaseBinding) {
  mkdirSync(storage ? directory : join(directory, 'objects'), { recursive: true });
  const raw = randomBytes(32);
  const contentKey = encode(raw);
  try {
    const record = await publish(directory, profile, publisher, payload,
      { kind: 'source-tar', releaseBinding }, {}, raw, storage);
    return { record, contentKey };
  } finally {
    raw.fill(0);
  }
}

export async function publishSubscriptionUpdate(directory, profile, publisher, plan, previous, input) {
  mkdirSync(join(directory, 'objects'), { recursive: true });
  const raw = randomBytes(32);
  const contentKey = encode(raw);
  const record = await publish(directory, profile, publisher, bytes(updateContent(input)), { kind: subscriptionKind }, {}, raw);
  return { record, contentKey, previous, signature: await publisher.signMessage({
    message: updateMessage(profile, plan, previous, record),
  }) };
}

export async function wrapSubscriptionReader(seller, record, contentKey, reader) {
  const { profile, plan, publisherKey } = seller;
  const publisher = privateKeyToAccount(publisherKey);
  const { nonce, expires, signature } = reader.proof;
  if (publisher.address.toLowerCase() !== profile.publisher ||
      !(await verifyMessage({ address: reader.wallet, signature, message: readMessage({
        nonce, expires, profile, wallet: reader.wallet, resource: plan.resource,
        keyHash: await hash(decode(reader.publicKey)), action: 'order',
      }) }))) throw new Error('Invalid subscription reader proof');
  const key = decode(contentKey);
  try {
    if (key.length !== 32) throw new Error('Invalid subscription content key');
    const envelope = await seal(profile, record.resource, reader.publicKey, key);
    return { reader: { wallet: reader.wallet, publicKey: reader.publicKey }, envelope,
      signature: await publisher.signMessage({ message: subscriptionEnvelopeMessage(profile, plan, record, reader, envelope) }) };
  } finally {
    key.fill(0);
  }
}

export async function wrapProfileOrder(seller, order) {
  const { profile, offer, publisherKey } = seller;
  const publisher = privateKeyToAccount(publisherKey);
  if (publisher.address.toLowerCase() !== profile.publisher || order.resource !== offer.resource ||
      order.digest !== offer.digest || !/^[A-Za-z0-9_-]{1,700}$/.test(order.publicKey ?? '')) {
    throw new Error('Order does not match the paid profile or encryption key');
  }
  const { nonce, expires, signature: proofSignature } = order.proof ?? {};
  if (!/^[0-9a-f]{64}$/.test(nonce ?? '') || !Number.isSafeInteger(expires) ||
      !(await verifyMessage({ address: order.buyer, signature: proofSignature, message: readMessage({
        nonce, expires, profile, wallet: order.buyer, resource: order.resource,
        keyHash: await hash(decode(order.publicKey)), action: 'order',
      }) }))) throw new Error('Invalid buyer profile order signature');
  const key = decode(seller.contentKey);
  try {
    if (key.length !== 32) throw new Error('Invalid profile content key');
    const envelope = await seal(profile, order.resource, order.publicKey, key);
    const signature = await publisher.signMessage({ message: profileEnvelopeMessage(profile, order, order.publicKey, envelope) });
    return { envelope, signature };
  } finally {
    key.fill(0);
  }
}

export async function wrapReleaseOrder(seller, order, { originalOrigin = seller.profile.origin, action = 'order' } = {}) {
  const { profile, offer, publisherKey } = seller;
  const publisher = privateKeyToAccount(publisherKey);
  if (publisher.address.toLowerCase() !== profile.publisher || order.resource !== offer.resource ||
      order.digest !== offer.digest || !/^[A-Za-z0-9_-]{1,700}$/.test(order.publicKey ?? '')) {
    throw new Error('Order does not match the fixed Release or encryption key');
  }
  const { nonce, expires, signature: proofSignature } = order.proof ?? {};
  if (!/^[0-9a-f]{64}$/.test(nonce ?? '') || !Number.isSafeInteger(expires) ||
      !(await verifyMessage({ address: order.buyer, signature: proofSignature, message: readMessage({
        nonce, expires, profile: { ...profile, origin: order.proof.origin ?? originalOrigin },
        wallet: order.buyer, resource: order.resource, keyHash: await hash(decode(order.publicKey)), action,
      }) }))) throw new Error('Invalid buyer fixed Release order signature');
  const key = decode(seller.contentKey);
  try {
    if (key.length !== 32) throw new Error('Invalid fixed Release content key');
    const envelope = await seal(profile, order.resource, order.publicKey, key);
    const signature = await publisher.signMessage({
      message: releaseEnvelopeMessage(profile, order, order.publicKey, envelope),
    });
    return { envelope, signature };
  } finally {
    key.fill(0);
  }
}

export async function fixtures(directory, profile, actors) {
  mkdirSync(join(directory, 'objects'), { recursive: true });
  const workspace = mkdtempSync(join(tmpdir(), 'igit-v5-git-'));
  try {
    const publisher = privateKeyToAccount(actors.owner.walletKey);
    const member = actors.invited.address;
    const buyer = actors.other.address;
    const pack = (cwd, commit) => git(cwd, ['pack-objects', '--stdout', '--revs'], commit + '\n');
    const begin = (cwd, branch, author, email) => {
      git(cwd, ['init', '-q', '-b', branch]);
      git(cwd, ['config', 'user.name', author]);
      git(cwd, ['config', 'user.email', email]);
      git(cwd, ['config', 'commit.gpgSign', 'false']);
      git(cwd, ['config', 'core.autocrlf', 'false']);
    };
    const record = (cwd, content) => {
      writeFileSync(join(cwd, 'README.md'), content);
      git(cwd, ['add', '--', 'README.md']);
      git(cwd, ['commit', '-qm', 'Update fictional repository']);
      return git(cwd, ['rev-parse', 'HEAD']).toString().trim();
    };
    const source = (cwd, commit, identifiers) => {
      // A tree OID prevents Git from inserting the commit ID as tar PAX metadata.
      const tree = git(cwd, ['rev-parse', commit + '^{tree}']).toString().trim();
      const listing = git(cwd, ['ls-tree', '-r', '-z', tree]).toString().split('\0').filter(Boolean);
      for (const entry of listing) {
        const path = entry.slice(entry.indexOf('\t') + 1);
        if (!entry.startsWith('100644 blob ') || path !== 'README.md') throw new Error('Unreviewed snapshot path');
      }
      const tar = git(cwd, ['-c', 'tar.umask=0022', 'archive', '--format=tar', '--mtime=2000-01-01T00:00:00Z', tree]);
      if ([commit, tree, ...identifiers].some((value) => tar.includes(Buffer.from(value)))) {
        throw new Error('Snapshot leaks a fixture identifier');
      }
      return tar;
    };
    const repo = 'fictional-aurora-private';
    const branch = 'branch-fictional-private';
    const author = 'Fictional Aurora Author';
    const email = 'aurora@example.invalid';
    begin(workspace, branch, author, email);
    record(workspace, '# Fictional aurora\n');
    const first = record(workspace, '# Fictional aurora\n\nInvitation version one.\n');
    const next = record(workspace, '# Fictional aurora\n\nRotated version two.\n');
    const publicFields = { repo, branch, commit: first, member, updatedBy: actors.owner.address };
    const gitMeta = { kind: 'git-pack', ...publicFields };
    const invited = await publish(directory, profile, publisher, pack(workspace, first), gitMeta, { [member]: actors.invited });
    const rotated = await publish(directory, profile, publisher, pack(workspace, next), { ...gitMeta, commit: next },
      { [actors.owner.address]: actors.owner });
    const releaseTar = source(workspace, first, [repo, branch, author, email, actors.owner.address, member, buyer, next]);
    const releaseFile = 'README.md';
    const release = await publish(directory, profile, publisher, releaseTar, { kind: 'source-tar',
      files: [{ path: releaseFile, gitBlobOid: git(workspace, ['rev-parse', first + ':' + releaseFile]).toString().trim(),
        sha256: await hash(git(workspace, ['show', first + ':' + releaseFile])) }],
    }, { [buyer]: actors.other, [member]: actors.invited });
    const privateFixture = async (mode) => {
      const cwd = mkdtempSync(join(workspace, 'hidden-'));
      const repo = mode === 2 ? 'concealed-river-repository' : 'concealed-canyon-repository';
      const branch = mode === 2 ? 'private-river-branch' : 'private-canyon-branch';
      const author = mode === 2 ? 'Hidden River Author' : 'Hidden Canyon Author';
      const email = mode === 2 ? 'hidden-river@example.invalid' : 'hidden-canyon@example.invalid';
      begin(cwd, branch, author, email);
      const commit = record(cwd, mode === 2 ? '# Public source sample\n' : '# Private source sample\n');
      const metadata = { repo, branch, commit, member: buyer, updatedBy: buyer };
      const snapshot = mode === 2 ? source(cwd, commit, [...Object.values(metadata), author, email]) : null;
      const result = await publish(directory, profile, publisher, pack(cwd, commit),
        { ...metadata, kind: 'git-pack' }, { [member]: actors.invited });
      return { result, snapshot };
    };
    const { result: mode2, snapshot } = await privateFixture(2);
    const { result: mode3 } = await privateFixture(3);
    const catalog = {
      mode1: { ...publicFields, resource: invited.resource },
      publicSnapshot: '/public/source.tar',
      release: { resource: release.resource, title: 'Aurora 1.0', description: 'Fictional source snapshot' },
    };
    return { catalog, snapshot, invited, rotated, release, mode2, mode3 };
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}
