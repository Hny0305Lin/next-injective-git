import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer as httpServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { createPublicClient, http, recoverMessageAddress, verifyMessage } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { decode, encode, hash, keyAlgorithm, publisherMessage, readMessage } from './reader.mjs';
import { Orders } from './orders.mjs';
import { ownerPath, profileKind, releaseOrderID, settlementMessage, stableReleaseOrigin } from './paid-profile.mjs';
import { verifyPlan } from './subscription.mjs';
import { SubscriptionStore } from './subscription-store.mjs';
import { Workspace } from './workspace-store.mjs';
import { verifyWorkspace } from './workspace-crypto.mjs';
import { cypherosTestnet, denomination, matchesPayment, paymentAsset } from './cypheros.mjs';
import { sponsorAction, verifySponsorship } from './sponsorship.mjs';
import { attestPayment, privateTransferAddress } from './verify-cypheros.mjs';
import { wrapReleaseOrder } from './publisher.mjs';
import { releaseObjectToken } from './release-storage.mjs';
import { fixedReleaseMessage, releaseRepositoryBinding } from './release-publication.mjs';

const address = /^0x[0-9a-f]{40}$/;
const opaqueID = /^[0-9a-f]{32}$/;
const nonceTTL = 60_000;
const releaseNonceTTL = 300_000;
const linkTTL = 30_000;
const legacyDemoDescription = /^A testnet release containing the single selected test file\.?$/i;

class ChallengeStore {
  constructor(db) {
    this.db = db;
    db.exec('CREATE TABLE IF NOT EXISTS release_challenges (nonce TEXT PRIMARY KEY, value TEXT NOT NULL, expires INTEGER NOT NULL)');
  }

  get(nonce) {
    const row = this.db.prepare('SELECT value FROM release_challenges WHERE nonce = ?').get(nonce);
    return row ? JSON.parse(row.value) : undefined;
  }

  set(nonce, value) {
    this.db.prepare('INSERT OR REPLACE INTO release_challenges VALUES (?, ?, ?)')
      .run(nonce, JSON.stringify(value), value.expires);
    return this;
  }

  delete(nonce) {
    const row = this.db.prepare('SELECT 1 AS found FROM release_challenges WHERE nonce = ?').get(nonce);
    this.db.prepare('DELETE FROM release_challenges WHERE nonce = ?').run(nonce);
    return Boolean(row);
  }

  get size() {
    return this.db.prepare('SELECT COUNT(*) AS count FROM release_challenges').get().count;
  }

  *[Symbol.iterator]() {
    const rows = this.db.prepare('SELECT nonce, value FROM release_challenges').all();
    for (const row of rows) yield [row.nonce, JSON.parse(row.value)];
  }
}

function send(res, payload, status = 200, type = 'application/json') {
  if (type === 'application/json' && status >= 400) {
    payload = { ...payload, code: payload.code ?? (status === 403 ? 'ACCESS_DENIED' : status === 404 ? 'RELEASE_NOT_FOUND' : 'REQUEST_FAILED'),
      stage: res.stage ?? 'authorization', requestId: res.requestId };
  }
  res.writeHead(status, {
    'Content-Type': type, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(type === 'application/json' ? JSON.stringify(payload) : payload);
}

async function body(req, maxLength = 8192) {
  if (req.headers['content-type'] !== 'application/json') throw new Error('Expected JSON request');
  let length = 0;
  const chunks = [];
  for await (const chunk of req) {
    length += chunk.length;
    if (length > maxLength) throw new Error('Request too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

async function checkReleaseRPC() {
  const client = createPublicClient({ transport: http(cypherosTestnet.rpc, { timeout: 5000, retryCount: 0 }) });
  const [chainId, block] = await Promise.all([client.getChainId(), client.getBlock({ blockTag: 'finalized' })]);
  if (chainId !== 1439 || typeof block.number !== 'bigint') throw new Error('Invalid fixed Release RPC');
}

export async function start(directory, config, { web = true, demoWallets = false, paymentVerifier = attestPayment,
  releaseOrigin, checkRPC = checkReleaseRPC, listen = true, orderPath: configuredOrderPath } = {}) {
  const { catalog, resources, publicSnapshot, accounts, offer, verifier, payment } = config;
  const paidRelease = catalog.release?.kind === 'fixed-release';
  if (releaseOrigin !== undefined && !paidRelease) throw new Error('API origin override requires a fixed Release');
  const originalOrigin = config.profile.origin;
  const profile = releaseOrigin === undefined ? config.profile : { ...config.profile, origin: stableReleaseOrigin(releaseOrigin) };
  const origin = new URL(profile.origin);
  const localProfile = origin.protocol === 'http:' && origin.hostname === '127.0.0.1' && Boolean(origin.port);
  const webOrigin = profile.webOrigin;
  const validWebOrigin = typeof webOrigin === 'string' && webOrigin.startsWith('https://') &&
    new URL(webOrigin).origin === webOrigin;
  const apiBase = profile.apiBase ?? '';
  if (paidRelease && !localProfile) stableReleaseOrigin(profile.origin);
  if (profile.version !== 5 || origin.origin !== profile.origin || (!localProfile &&
      !(paidRelease && profile.chainId === 1439 && origin.protocol === 'https:' && validWebOrigin)) ||
      (profile.webOrigin && !(paidRelease && validWebOrigin)) ||
      (apiBase && !/^\/api\/[a-z0-9]+(?:-[a-z0-9]+)*$/.test(apiBase))) {
    throw new Error('Expected an isolated Suite v5 origin and an optional HTTPS web origin');
  }
  const listenPort = listen ? Number(profile.listenPort ?? origin.port) : 0;
  if (listen && (!Number.isInteger(listenPort) || listenPort < 1 || listenPort > 65535)) {
    throw new Error('Invalid Suite v5 service listen port');
  }
  const paidProfile = catalog.ownerProfile;
  const plan = catalog.subscription;
  const room = catalog.workspace;
  const sponsorship = catalog.sponsorship;
  if (sponsorship) {
    await verifySponsorship(profile, sponsorship);
    if (plan || room || paidProfile || catalog.release || publicSnapshot || demoWallets || !payment ||
        sponsorship.resource !== offer?.resource || sponsorship.digest !== offer?.digest ||
        !matchesPayment(sponsorship, payment) || sponsorship.issuer !== payment.issuer) {
      throw new Error('Invalid isolated sponsorship profile');
    }
  }
  if (room) {
    await verifyWorkspace(profile, room);
    if (plan || paidProfile || payment || demoWallets || catalog.release || publicSnapshot ||
        room.ownerKey !== accounts[profile.publisher]?.publicKey) throw new Error('Invalid isolated workspace profile');
  }
  const ownerRoute = paidProfile && ownerPath(profile.publisher);
  const sponsorRoute = sponsorship && '/sponsor/' + sponsorship.repository;
  if (plan) {
    await verifyPlan(profile, plan);
    if (paidProfile || catalog.release || publicSnapshot || demoWallets || plan.resource !== offer?.resource ||
        plan.digest !== offer?.digest || plan.amount !== offer?.amount || (payment && payment.amount !== plan.amount) ||
        !accounts[profile.publisher]?.publicKey) throw new Error('Invalid isolated subscription profile');
  }
  if (paidProfile && (paidProfile.kind !== profileKind || catalog.release || publicSnapshot || demoWallets ||
      paidProfile.resource !== offer?.resource || offer?.digest !== resources[paidProfile.resource]?.manifest?.sha256)) {
    throw new Error('Expected a fixed owner profile publication');
  }
  if (paidRelease && (!payment || catalog.release.resource !== offer?.resource ||
      catalog.release.digest !== offer?.digest || offer?.digest !== resources[offer?.resource]?.manifest?.sha256 ||
      !opaqueID.test(offer?.resource ?? '') || !/^[0-9a-f]{64}$/.test(offer?.digest ?? '') ||
      demoWallets || plan || room || sponsorship || paidProfile)) {
    throw new Error('Expected a paid fixed Release with a matching encrypted source archive');
  }
  if (payment && !plan && !sponsorship && (offer?.digest !== resources[offer?.resource]?.manifest?.sha256 ||
      (paidProfile ?? catalog.release)?.resource !== offer?.resource || demoWallets)) {
    throw new Error('CypherOS profile requires a fixed resource and explicit reader authorization');
  }
  let seller;
  let storage;
  let publicRelease;
  if (paidRelease) {
    const { title, description, filename, binding: configuredBinding, signature } = catalog.release;
    const binding = releaseRepositoryBinding(profile, configuredBinding);
    if (typeof title !== 'string' || typeof description !== 'string' ||
        typeof filename !== 'string' || !/^[A-Za-z0-9._-]{1,100}$/.test(filename)) {
      throw new Error('Invalid fixed Release listing');
    }
    seller = config.seller ?? JSON.parse(readFileSync(join(directory, '..', 'seller.json'), 'utf8'));
    const publisher = privateKeyToAccount(seller.publisherKey);
    const issuer = privateKeyToAccount(seller.issuerKey).address.toLowerCase();
    const entry = resources[offer.resource];
    const message = fixedReleaseMessage(profile, offer.resource, offer.digest, binding);
    // Existing listings signed the full binding. Verify it before signing the public projection.
    const legacyBinding = entry.releaseBinding;
    if (publisher.address.toLowerCase() !== profile.publisher || issuer !== payment.issuer ||
        seller.profile.origin !== originalOrigin ||
        ['directory', 'chainId', 'version', 'publisher'].some(field => seller.profile[field] !== profile[field]) ||
        seller.offer.resource !== offer.resource || seller.offer.digest !== offer.digest ||
        !matchesPayment(seller.payment, payment) || seller.payment.firstBlock !== payment.firstBlock ||
        decode(seller.contentKey).length !== 32 || payment.recipients.some(recipient =>
          !seller.payment.recipients.includes(recipient) ||
          privateTransferAddress(BigInt(seller.recipientScalars[recipient])) !== recipient) ||
        !opaqueID.test(entry.manifest.id) || !opaqueID.test(entry.object) ||
        entry.signature !== signature ||
        (legacyBinding && (JSON.stringify(legacyBinding) !== JSON.stringify(configuredBinding) ||
          entry.manifest.size !== catalog.release.manifest?.size || offer.digest !== catalog.release.manifest?.sha256)) ||
        !await verifyMessage({ address: publisher.address, signature, message: legacyBinding
          ? publisherMessage(profile, offer.resource, entry.manifest, legacyBinding) : message })) {
      throw new Error('Fixed Release seller credentials do not match the public offer');
    }
    publicRelease = {
      kind: 'fixed-release', resource: offer.resource, digest: offer.digest, title, filename, binding,
      description: legacyDemoDescription.test(description.trim()) ? '' : description,
      signature: legacyBinding ? await publisher.signMessage({ message }) : signature,
      ...paymentAsset(payment), amount: payment.amount,
    };
    seller = { ...seller, profile: { ...seller.profile, origin: profile.origin } };
    if (config.storage) storage = (await import('./release-storage.mjs')).releaseStorage(config.storage, 'READER');
    if (config.storage?.origin !== profile.objectOrigin || (!localProfile && !storage)) {
      throw new Error('Public fixed Release requires private R2 ciphertext storage');
    }
  }
  const demoReaders = new Map();
  if (web && demoWallets) {
    if (profile.chainId !== 31337) throw new Error('Demo wallets require the local simulation chain');
    for (const role of ['invited', 'other']) {
      const fixture = JSON.parse(readFileSync(join(directory, '..', role + '.json'), 'utf8'));
      const { identity, profile: walletProfile } = fixture;
      const wallet = privateKeyToAccount(identity.walletKey).address.toLowerCase();
      if (wallet === profile.publisher || wallet === verifier || wallet !== identity.address ||
          Object.keys(profile).some((key) => profile[key] !== walletProfile[key]) ||
          accounts[wallet]?.publicKey !== identity.publicKey) {
        throw new Error('Invalid local demo reader fixture: ' + role);
      }
      demoReaders.set('/demo-wallets/' + role, fixture);
    }
  }
  const orderPath = configuredOrderPath ?? join(directory, 'orders.sqlite');
  if (releaseOrigin !== undefined && originalOrigin !== profile.origin && !existsSync(orderPath)) {
    throw new Error('Restore the existing fixed Release orders.sqlite before changing the API origin');
  }
  const orders = new Orders(orderPath, profile, offer, verifier, payment,
    Boolean(paidProfile), plan, sponsorship, paidRelease);
  const challenges = new ChallengeStore(orders.db);
  const urlKey = config.objectProxyKey ? Buffer.from(config.objectProxyKey) : randomBytes(32);
  if (urlKey.length !== 32) throw new Error('Invalid fixed Release object proxy key');
  const subscriptions = plan && new SubscriptionStore(orders, directory, profile, plan);
  const workspace = room && new Workspace(join(directory, 'workspace.sqlite'), profile, room.resource, room.ownerKey);
  const invites = new Set(config.invites.map(({ wallet, resource }) => wallet + '/' + resource));
  orders.db.exec('CREATE TABLE IF NOT EXISTS invite_changes (wallet TEXT, resource TEXT, granted INTEGER, PRIMARY KEY (wallet, resource))');
  const changeInvite = orders.db.prepare('INSERT OR REPLACE INTO invite_changes VALUES (?, ?, ?)');
  const inviteChange = orders.db.prepare('SELECT granted FROM invite_changes WHERE wallet = ? AND resource = ?');
  const hasInvite = (wallet, resource) =>
    inviteChange.get(wallet, resource)?.granted ?? invites.has(wallet + '/' + resource);
  const bundle = web ? (await (await import('esbuild')).build({
    absWorkingDir: import.meta.dirname, entryPoints: [sponsorship ? 'sponsor-page.mjs' : room ? 'workspace-page.mjs' :
      plan ? 'subscription-page.mjs' : paidProfile ? 'profile-page.mjs' : paidRelease ? 'release-page.mjs' : 'main.mjs'], platform: 'browser', format: 'esm',
    bundle: true, write: false, minify: true, logLevel: 'silent',
  })).outputFiles[0].contents : null;

  const mac = (object, expires) => releaseObjectToken(urlKey, object, expires);
  const link = (object) => {
    if (storage && !apiBase) return storage.link(object);
    const expires = Date.now() + linkTTL;
    const url = new URL(apiBase + '/objects/' + object, profile.origin);
    url.searchParams.set('expires', String(expires));
    url.searchParams.set('token', mac(object, expires).toString('hex'));
    return url.toString();
  };

  async function checkObjects() {
    const { manifest, object } = resources[offer.resource];
    await Promise.all([manifest.id, object].map(async (id) => {
      if (storage) return storage.check(id);
      const file = await open(join(directory, 'objects', id), 'r');
      try {
        if (!(await file.stat()).isFile()) throw new Error('Fixed Release ciphertext is unavailable');
      } finally {
        await file.close();
      }
    }));
  }

  let health;
  let healthUntil = 0;
  async function releaseHealth() {
    if (Date.now() >= healthUntil) {
      healthUntil = Date.now() + 10_000;
      const probes = { orders: () => orders.checkWritable(), storage: checkObjects, rpc: checkRPC };
      health = Promise.all(Object.entries(probes).map(async ([name, check]) => {
        try {
          await check();
          return [name, true];
        } catch {
          return [name, false];
        }
      })).then(Object.fromEntries);
    }
    const checks = await health;
    return { ok: Object.values(checks).every(Boolean), checks };
  }

  const handleRequest = async (req, res) => {
    const url = new URL(req.url, origin);
    const { pathname } = url;
    const requestOrigin = req.headers.origin;
    if (req.headers.host !== origin.host || (requestOrigin && requestOrigin !== origin.origin && requestOrigin !== webOrigin)) {
      return send(res, { code: 'ORIGIN_DENIED', error: 'Invalid origin' }, 403);
    }
    if (webOrigin) res.setHeader('Vary', 'Origin');
    if (requestOrigin) {
      res.setHeader('Access-Control-Allow-Origin', requestOrigin);
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Request-ID');
      res.setHeader('Access-Control-Expose-Headers', 'X-Request-ID');
      res.setHeader('Access-Control-Max-Age', '600');
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === 'GET' && paidRelease && pathname === '/health') {
      const health = await releaseHealth();
      return send(res, health, health.ok ? 200 : 503);
    }
    if (req.method === 'GET' && pathname === '/profile') {
      const { listenPort: _listenPort, ...publicProfile } = profile;
      return send(res, payment ? { ...publicProfile, cypherosTestnet: true } :
        demoReaders.size ? { ...publicProfile, demoWallets: true } : publicProfile);
    }
    if (req.method === 'GET' && demoReaders.has(pathname) && req.headers['x-igit-demo'] === '1') {
      return send(res, demoReaders.get(pathname));
    }
    if (req.method === 'GET' && pathname === '/catalog') {
      return send(res, paidProfile ? { ownerProfile: {
        kind: profileKind, resource: offer.resource, ownerRoute, amount: payment?.amount ?? offer.amount,
        manifest: { sha256: offer.digest, size: resources[offer.resource].manifest.size },
        signature: resources[offer.resource].signature,
      } } : paidRelease ? { release: publicRelease } : catalog);
    }
    if (req.method === 'GET' && publicSnapshot && pathname === '/public/source.tar') {
      return send(res, readFileSync(join(directory, publicSnapshot)), 200, 'application/x-tar');
    }
    if (req.method === 'GET' && pathname.startsWith('/objects/')) {
      const object = pathname.slice('/objects/'.length);
      const expires = Number(url.searchParams.get('expires'));
      const token = url.searchParams.get('token') ?? '';
      if (!opaqueID.test(object) || !Number.isSafeInteger(expires) || expires <= Date.now() ||
          !/^[0-9a-f]{64}$/.test(token) || !timingSafeEqual(Buffer.from(token, 'hex'), mac(object, expires))) {
        return send(res, { error: 'Invalid or expired object link' }, 403);
      }
      const bytes = storage ? await storage.read(object) : readFileSync(join(directory, 'objects', object));
      return send(res, bytes, 200, 'application/octet-stream');
    }
    if (req.method === 'POST' && pathname.startsWith('/api/')) {
      const input = await body(req, ['/api/subscription-publish', '/api/workspace-submit'].includes(pathname) ? 1024 * 1024 : 8192);
      if (pathname === '/api/redeem') {
        return send(res, await orders.redeem(input.receipt, input.signature, undefined, input.fulfillment));
      }
      if (pathname === '/api/redeem-cypheros') {
        if (paidRelease) return send(res, { error: 'Use the buyer-signed fixed Release settlement flow' }, 404);
        return send(res, await orders.redeemCypherOS(input.receipt, input.signature, undefined, input.fulfillment));
      }
      if (pathname === '/api/settle-cypheros' || pathname === '/api/payment-submitted') {
        res.stage = 'payment-verification';
        if (!paidRelease) return send(res, { error: 'Fixed Release payments are disabled' }, 404);
        const { orderId, transaction, signature } = input;
        if (typeof orderId !== 'string' || !releaseOrderID.test(orderId) ||
            typeof transaction !== 'string' || !/^0x[0-9a-f]{64}$/.test(transaction) ||
            typeof signature !== 'string') return send(res, { error: 'Invalid settlement request' }, 400);
        const order = orders.settlementOrder(orderId);
        if ((await recoverMessageAddress({ message: settlementMessage(profile, order, transaction), signature }))
            .toLowerCase() !== order.buyer) return send(res, { error: 'Settlement wallet signature is invalid' }, 403);
        const settled = orders.settledReleaseGrant(order.id, transaction);
        if (settled) return send(res, settled);
        orders.recordReleasePayment(order.id, transaction, 'submitted');
        if (pathname === '/api/payment-submitted') return send(res, orders.releasePaymentState(order.id));
        let attestation;
        try {
          attestation = await paymentVerifier(seller, { ...order, ...denomination(payment) }, transaction);
        } catch (error) {
          const paymentStatus = error.code === 'PAYMENT_REVERTED' ? 'reverted' :
            ['PAYMENT_AMOUNT_MISMATCH', 'PAYMENT_EVENT_MISMATCH'].includes(error.code) ? 'rejected' : 'pending';
          orders.recordReleasePayment(order.id, transaction, paymentStatus,
            error.code ?? 'PAYMENT_VERIFICATION_FAILED', error.receipt);
          throw error;
        }
        orders.recordReleasePayment(order.id, transaction, 'confirmed', undefined, attestation.receipt);
        res.stage = 'grant-issuance';
        const fulfillment = await wrapReleaseOrder(seller, order, { originalOrigin });
        await orders.redeemCypherOS(attestation.receipt, attestation.signature, undefined, fulfillment);
        return send(res, orders.settledReleaseGrant(order.id, transaction));
      }
      const { resource, wallet, publicKey, action = 'read' } = input;
      const invitation = typeof action === 'string' ? /^(invite|revoke)\/(0x[0-9a-f]{40})$/.exec(action) : null;
      const [operation, subject] = invitation?.slice(1) ?? [];
      const subscriptionAction = plan && ['subscription-status', 'subscription-readers', 'subscription-publish', 'subscription-grant'].includes(action);
      const workspaceAction = room && ['workspace-register', 'workspace-members', 'workspace-member', 'workspace-audience', 'workspace-submit', 'workspace-list'].includes(action);
      const sponsorOrder = sponsorship && typeof action === 'string' && sponsorAction.exec(action);
      const sponsorStatus = sponsorship && action === 'sponsor-status';
      const sponsor = sponsorOrder || sponsorStatus;
      const releaseOrders = paidRelease && action === 'release-orders';
      const recoveryID = paidRelease && typeof action === 'string' && action.startsWith('release-recover/') &&
        action.slice('release-recover/'.length);
      const recovery = recoveryID && releaseOrderID.test(recoveryID);
      const adminAction = subscriptionAction && action !== 'subscription-status';
      if (!opaqueID.test(resource) || !address.test(wallet) || (!['read', 'order'].includes(action) &&
          !invitation && !subscriptionAction && !workspaceAction && !sponsor && !releaseOrders && !recovery)) {
        return send(res, { error: 'Access denied / 访问被拒绝' }, 403);
      }
      if (room && (!workspaceAction || resource !== room.resource)) return send(res, { error: 'Access denied' }, 403);
      if (sponsorship && (!sponsor || resource !== sponsorship.resource)) return send(res, { error: 'Access denied' }, 403);
      if (pathname === '/api/challenge') {
        if (typeof publicKey !== 'string' || publicKey.length > 700) throw new Error('Invalid encryption public key');
        const spki = decode(publicKey);
        const key = await crypto.subtle.importKey('spki', spki, keyAlgorithm, false, ['encrypt']);
        if (key.algorithm.modulusLength !== 3072 || encode(spki) !== publicKey) throw new Error('Invalid encryption public key');
        for (const [nonce, challenge] of challenges) if (challenge.expires <= Date.now()) challenges.delete(nonce);
        if (challenges.size >= 512) return send(res, { error: 'Too many active challenges' }, 429);
        const nonce = randomBytes(32).toString('hex');
        const expires = Date.now() + (paidRelease ? releaseNonceTTL : nonceTTL);
        challenges.set(nonce, { profile, wallet, resource, publicKey, keyHash: await hash(spki), nonce, expires, action });
        return send(res, { nonce, expires });
      }
      const route = sponsorOrder ? 'sponsor-order' : sponsorStatus || subscriptionAction || workspaceAction ? action :
        releaseOrders ? 'release-orders' : recovery ? 'release-recover' :
        operation || (action === 'read' ? 'access' : 'order');
      if (pathname !== '/api/' + route) return send(res, { error: 'Unknown action' }, 404);
      const deny = () => send(res, { error: 'Access denied / 访问被拒绝' }, 403);
      if (typeof input.nonce !== 'string' || !/^[0-9a-f]{64}$/.test(input.nonce)) return deny();
      const challenge = challenges.get(input.nonce);
      challenges.delete(input.nonce);
      if (!challenge || challenge.expires <= Date.now()) {
        if (!paidRelease) return deny();
        return send(res, { code: 'CHALLENGE_EXPIRED', error: 'Wallet authorization expired. Request a new signature.' }, 409);
      }
      if (challenge.wallet !== wallet || challenge.resource !== resource || challenge.publicKey !== publicKey ||
          challenge.action !== action) {
        if (!paidRelease) return deny();
        return send(res, { code: 'CHALLENGE_MISMATCH', error: 'Wallet authorization does not match this request. Retry from the current Release page.' }, 403);
      }
      if ((!paidProfile && !paidRelease && !plan && !room && !sponsorship || adminAction) &&
          publicKey !== accounts[wallet]?.publicKey) return deny();
      let signer;
      try {
        signer = (await recoverMessageAddress({ message: readMessage(challenge), signature: input.signature })).toLowerCase();
      } catch {
        if (!paidRelease) return deny();
        return send(res, { code: 'INVALID_SIGNATURE', error: 'Wallet returned an invalid signature. Retry with the original wallet.' }, 400);
      }
      if (signer !== wallet) {
        if (!paidRelease) return deny();
        return send(res, { code: 'WALLET_SIGNATURE_MISMATCH', error: 'The signature does not match the requested wallet. Retry with the original wallet.' }, 403);
      }
      if (releaseOrders || recovery) {
        if (resource !== offer.resource) return deny();
        if (releaseOrders) return send(res, { orders: orders.releaseOrders(wallet, publicKey) });
        const settledOrder = orders.settlementOrder(recoveryID, wallet);
        if (!settledOrder) return deny();
        const proof = { nonce: challenge.nonce, expires: challenge.expires, signature: input.signature,
          origin: profile.origin, action };
        const fulfillment = await wrapReleaseOrder(seller, { ...settledOrder, publicKey, proof }, { action });
        return send(res, await orders.recoverReleaseKey(settledOrder, publicKey, proof, fulfillment));
      }
      if (sponsorOrder) return send(res, orders.createSponsorship(wallet, resource, sponsorOrder[1]));
      if (sponsorStatus) return send(res, { orders: orders.sponsorships(wallet, resource) });
      if (workspaceAction) {
        if (action === 'workspace-register') return send(res, workspace.register(wallet, publicKey, {
          nonce: challenge.nonce, expires: challenge.expires, signature: input.signature,
        }));
        if (workspace.actor(wallet)?.publicKey !== publicKey) return deny();
        if (action === 'workspace-list') return send(res, { records: workspace.list(wallet), member: Boolean(workspace.actor(wallet).member) });
        if (action === 'workspace-audience') {
          const { kind, parent } = input.body ?? {};
          const audience = workspace.audience(wallet, kind, parent).map(({ wallet, publicKey, proof }) => ({
            wallet, publicKey, proof: proof && JSON.parse(proof),
          }));
          return send(res, { audience, revision: workspace.revision() });
        }
        if (action === 'workspace-submit') return send(res, await workspace.submit(wallet, input.body));
        if (wallet !== profile.publisher) return deny();
        if (action === 'workspace-members') {
          return send(res, { members: workspace.db.prepare('SELECT wallet, member FROM actors ORDER BY wallet').all() });
        }
        const { subject, granted } = input.body ?? {};
        if (typeof granted !== 'boolean') return deny();
        return send(res, workspace.setMember(wallet, subject, granted));
      }
      if (action === 'order') {
        if (paidProfile || paidRelease || plan) {
          if (resource !== offer.resource) return deny();
          return send(res, orders.create(wallet, resource, { publicKey, proof: {
            nonce: challenge.nonce, expires: challenge.expires, signature: input.signature,
            ...(paidRelease ? { origin: profile.origin } : {}),
          } }));
        }
        if (!resources[resource]?.envelopes[wallet]) return deny();
        return send(res, orders.create(wallet, resource));
      }
      if (subscriptionAction) {
        if (action === 'subscription-status') {
          if (resource !== plan.resource) return deny();
          return send(res, subscriptions.state(wallet, publicKey));
        }
        if (wallet !== profile.publisher) return deny();
        if (action === 'subscription-readers' && resource === plan.resource) {
          return send(res, { current: subscriptions.current(), readers: orders.subscriptionReaders() });
        }
        if (action === 'subscription-publish' && resource === plan.resource) {
          return send(res, await subscriptions.publish(input.body));
        }
        if (action === 'subscription-grant') return send(res, await subscriptions.grant(resource, input.body));
        return deny();
      }
      if (operation) {
        if (paidProfile || paidRelease || plan || wallet !== profile.publisher || !resources[resource]?.envelopes[subject]) return deny();
        const granted = operation === 'invite';
        changeInvite.run(subject, resource, Number(granted));
        return send(res, { granted });
      }
      if (plan) {
        const access = subscriptions.access(resource, wallet, publicKey);
        if (!access) return deny();
        const { entry, envelope } = access;
        const { size, sha256, id } = entry.manifest;
        return send(res, { manifest: { size, sha256, url: link(id) }, payloadUrl: link(entry.object), signature: entry.signature, envelope });
      }
      const entry = resources[resource];
      if (!entry) return deny();
      const envelope = paidProfile || paidRelease
        ? orders.profileEnvelope(wallet, resource, entry.manifest.sha256, publicKey)
        : entry.envelopes[wallet];
      if (!envelope || (!(paidProfile || paidRelease) && !(hasInvite(wallet, resource) ||
          orders.hasAccess(wallet, resource, entry.manifest.sha256)))) return deny();
      const { size, sha256, id } = entry.manifest;
      return send(res, { manifest: { size, sha256, url: await link(id) }, payloadUrl: await link(entry.object),
        envelope, ...(paidRelease
          ? { signature: publicRelease.signature, binding: publicRelease.binding }
          : { signature: entry.signature }) });
    }
    const pageRoute = paidRelease ? '/release/' : sponsorRoute ||
      (room ? '/workspace/' + room.repository : plan ? '/subscription' : ownerRoute || '/');
    if (bundle && req.method === 'GET' && pathname === pageRoute) {
      if (paidRelease && webOrigin) res.setHeader('Content-Security-Policy', `frame-ancestors 'self' ${webOrigin}`);
      const page = readFileSync(join(import.meta.dirname, sponsorship ? 'sponsor-page.html' : room ? 'workspace-page.html' :
        plan ? 'subscription-page.html' : paidProfile ? 'profile-page.html' : paidRelease ? 'fixed-release-page.html' : 'index.html'),
      'utf8');
      if (paidRelease) {
        const { listenPort: _listenPort, ...publicProfile } = profile;
        const bootstrap = JSON.stringify({ profile: publicProfile, release: publicRelease })
          .replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
        const html = page.replace('<script id="suite-v5-bootstrap" type="application/json"></script>',
          `<script id="suite-v5-bootstrap" type="application/json">${bootstrap}</script>`);
        return send(res, html, 200, 'text/html; charset=utf-8');
      }
      return send(res, page, 200, 'text/html; charset=utf-8');
    }
    if (bundle && req.method === 'GET' && pathname === (paidRelease ? '/release/main.mjs' : '/main.mjs')) {
      return send(res, bundle, 200, 'text/javascript; charset=utf-8');
    }
    return send(res, { error: 'Not found' }, 404);
  };
  const handle = async (req, res) => {
    res.requestId = req.requestId ?? randomUUID();
    res.stage = 'authorization';
    res.setHeader('X-Request-ID', res.requestId);
    try {
      return await handleRequest(req, res);
    } catch (error) {
      if (res.headersSent) return res.destroy();
      return send(res, { code: error.code ?? 'REQUEST_FAILED', error: error.publicMessage ??
        (error.code ? 'Payment verification could not complete. Continue the original order.' : error.message) }, error.status ?? 400);
    }
  };
  const server = listen ? httpServer(handle) : null;
  if (server) {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(listenPort, '127.0.0.1', resolve);
    });
  }
  return { orders, origin: profile.origin, handle,
    close: async () => {
      if (server) await new Promise((resolve) => server.close(resolve));

      orders.db.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE');
      orders.db.close();
      workspace?.db.close();
    },
  };
}
