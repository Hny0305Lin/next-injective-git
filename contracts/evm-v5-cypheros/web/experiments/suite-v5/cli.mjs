import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { createReleaseArchive } from './release-archive.mjs';
import { authorize, encryptionIdentity, hash, maxBytes, openResource, post } from './reader.mjs';
import { ownerPath, profileKind, stableReleaseOrigin } from './paid-profile.mjs';
import { subscriptionKind, subscriptionTerms } from './subscription.mjs';
import { workspaceTerms } from './workspace-crypto.mjs';
import { cypherosAssets, parsePaymentAmount, validatePaymentConfig } from './cypheros.mjs';
import { sponsorshipTerms, verifySponsorship } from './sponsorship.mjs';

const readJSON = (path) => JSON.parse(readFileSync(path, 'utf8'));
const writeJSON = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
const git = (cwd, args, input) => execFileSync('git', ['-C', cwd, ...args], {
  input, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
});

function exportGit(destination, commit, bytes) {
  if (existsSync(destination)) throw new Error('Destination already exists / 目标已存在');
  const staging = mkdtempSync(join(dirname(destination), '.igit-v5-'));
  try {
    git(staging, ['init', '--bare', '--quiet', '--object-format=sha1', '--initial-branch=main']);
    git(staging, ['index-pack', '--stdin', '--strict'], bytes);
    git(staging, ['fsck', '--strict', '--no-reflogs', '--no-dangling', commit]);
    git(staging, ['update-ref', 'refs/heads/main', commit]);
    renameSync(staging, destination);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

export async function makeDemo(directory, port) {
  const { fixtures } = await import('./publisher.mjs');
  const newActor = async () => {
    const walletKey = generatePrivateKey();
    return { walletKey, address: privateKeyToAccount(walletKey).address.toLowerCase(), ...await encryptionIdentity() };
  };
  const [owner, invited, other] = await Promise.all([newActor(), newActor(), newActor()]);
  const verifierKey = generatePrivateKey();
  const profile = {
    version: 5, origin: 'http://127.0.0.1:' + port, chainId: 31337,
    directory: '0x0000000000000000000000000000000000000005', publisher: owner.address,
  };
  mkdirSync(directory, { mode: 0o700 });
  const serviceDirectory = join(directory, 'service');
  const releaseFiles = await fixtures(serviceDirectory, profile, { owner, invited, other });
  const { catalog, snapshot, release } = releaseFiles;
  const versions = ['invited', 'rotated', 'release', 'mode2', 'mode3'];
  const config = {
    profile, catalog, publicSnapshot: 'public-source.tar',
    accounts: Object.fromEntries([owner, invited, other].map((actor) => [actor.address, { publicKey: actor.publicKey }])),
    resources: Object.fromEntries(versions.map((version) => {
      const record = releaseFiles[version];
      return [record.resource, record];
    })),
    invites: ['mode2', 'mode3'].map((key) => ({ resource: releaseFiles[key].resource, wallet: invited.address }))
      .concat({ wallet: owner.address, resource: releaseFiles.rotated.resource }),
    offer: { resource: release.resource, digest: release.manifest.sha256,
      recipient: 'fixture-zeto-recipient', asset: 'fixture-INJ', amount: '1000000000000000000' },
    verifier: privateKeyToAccount(verifierKey).address.toLowerCase(),
  };
  writeFileSync(join(serviceDirectory, config.publicSnapshot), snapshot);
  writeJSON(join(serviceDirectory, 'service.json'), config);
  writeJSON(join(directory, 'simulator.json'), { profile, verifierKey });
  writeJSON(join(directory, 'resources.json'), Object.fromEntries(versions.map((key) => [key, releaseFiles[key].resource])));
  for (const [name, actor] of Object.entries({ owner, invited, other })) {
    writeJSON(join(directory, name + '.json'), { profile, identity: actor });
  }
}

export async function makeProfile(directory, port, content, paymentConfig) {
  const { publishProfile } = await import('./publisher.mjs');
  const publisherKey = generatePrivateKey();
  const publisher = privateKeyToAccount(publisherKey);
  const verifierKey = paymentConfig?.issuerKey ?? generatePrivateKey();
  const payment = paymentConfig?.payment;
  const profile = {
    version: 5, origin: 'http://127.0.0.1:' + port, chainId: payment ? 1439 : 31337,
    directory: '0x0000000000000000000000000000000000000005', publisher: publisher.address.toLowerCase(),
  };
  mkdirSync(directory, { mode: 0o700 });
  const serviceDirectory = join(directory, 'service');
  const { record, contentKey } = await publishProfile(serviceDirectory, profile, publisher, content);
  const offer = { resource: record.resource, digest: record.manifest.sha256,
    recipient: 'fixture-zeto-recipient', asset: 'fixture-INJ',
    amount: payment?.amount ?? content.amount ?? '1000000000000000000' };
  if (!/^[1-9][0-9]{0,77}$/.test(offer.amount)) throw new Error('Invalid atomic price');
  const verifier = privateKeyToAccount(verifierKey).address.toLowerCase();
  if (payment && (validatePaymentConfig(payment, offer).issuer !== verifier)) throw new Error('Incorrect receipt issuer');
  writeJSON(join(serviceDirectory, 'service.json'), {
    profile, catalog: { ownerProfile: { kind: profileKind, resource: record.resource } },
    accounts: {}, invites: [], resources: { [record.resource]: record }, offer, verifier, payment,
  });
  writeJSON(join(directory, 'seller.json'), {
    profile, offer, publisherKey, contentKey,
    ...(payment ? { payment, issuerKey: verifierKey, recipientScalars: paymentConfig.recipientScalars } : { verifierKey }),
  });
  return profile.origin + ownerPath(profile.publisher);
}

export async function makeFixedRelease(directory, publicProfile, metadata, paymentConfig, payload, storageOverride) {
  const binding = metadata?.binding;
  if (existsSync(directory)) throw new Error('Destination already exists / 目标已存在');
  if (!Buffer.isBuffer(payload) || payload.length < 1 || payload.length > maxBytes - 28 ||
      typeof metadata?.title !== 'string' || !metadata.title.trim() || metadata.title.length > 120 ||
      typeof metadata?.description !== 'string' || metadata.description.length > 1000 ||
      (metadata.filename !== undefined && (typeof metadata.filename !== 'string' ||
        !/^[A-Za-z0-9._-]{1,100}$/.test(metadata.filename))) ||
      binding?.schema !== 1 || binding.chainId !== 1439 ||
      binding.directory !== publicProfile?.directory?.toLowerCase() ||
      !/^0x[0-9a-f]{64}$/.test(binding.repositoryId ?? '') ||
      !/^0x[0-9a-f]{40}$/.test(binding.repositoryOwner ?? '') ||
      typeof binding.repositoryName !== 'string' || !/^[A-Za-z0-9._-]{1,100}$/.test(binding.repositoryName) ||
      !/^[a-f0-9]{40}$/.test(binding.sourceCommit ?? '') || !Array.isArray(binding.files) ||
      binding.files.length < 1 || binding.files.length > 100 ||
      binding.files.some((file) => !file || typeof file.path !== 'string' || !file.path ||
        !/^[a-f0-9]{64}$/.test(file.sha256 ?? '') || !/^[a-f0-9]{40}$/.test(file.gitBlobOid ?? '')) ||
      new Set(binding.files.map((file) => file.path)).size !== binding.files.length) {
    throw new Error('Invalid fixed Release archive or metadata');
  }
  const origin = new URL(publicProfile?.origin);
  const local = origin.protocol === 'http:' && origin.hostname === '127.0.0.1' && Boolean(origin.port);
  if (!local) stableReleaseOrigin(publicProfile.origin);
  const webOrigin = publicProfile?.webOrigin;
  if ((!local && (origin.protocol !== 'https:' || typeof webOrigin !== 'string' ||
      !webOrigin.startsWith('https://') || new URL(webOrigin).origin !== webOrigin)) ||
      origin.origin !== publicProfile.origin || !/^0x[0-9a-f]{40}$/.test(publicProfile.directory ?? '') ||
      publicProfile.chainId !== 1439) {
    throw new Error('Invalid Suite v5 public test profile');
  }
  if (publicProfile.apiBase && !/^\/api\/[a-z0-9]+(?:-[a-z0-9]+)*$/.test(publicProfile.apiBase)) {
    throw new Error('Invalid Suite v5 API base path');
  }
  const listenPort = Number(publicProfile.listenPort ?? origin.port);
  if (!Number.isInteger(listenPort) || listenPort < 1024 || listenPort > 65535) {
    throw new Error('Invalid fixed Release service port');
  }
  const publisherKey = generatePrivateKey();
  const publisher = privateKeyToAccount(publisherKey);
  const verifier = privateKeyToAccount(paymentConfig.issuerKey).address.toLowerCase();
  if (paymentConfig.payment.issuer !== verifier) throw new Error('Incorrect receipt issuer');
  const storage = publicProfile.storage;
  const writer = storageOverride ?? (storage && (await import('./release-storage.mjs')).releaseStorage(storage, 'WRITER'));
  const profile = { version: 5, origin: origin.origin, webOrigin, listenPort,
    chainId: publicProfile.chainId, directory: publicProfile.directory.toLowerCase(),
    ...(publicProfile.apiBase ? { apiBase: publicProfile.apiBase } : {}),
    publisher: publisher.address.toLowerCase(), objectOrigin: storage?.origin };
  const serviceDirectory = join(directory, 'service');
  mkdirSync(directory, { mode: 0o700 });
  const { publishFixedRelease } = await import('./publisher.mjs');
  const { record, contentKey } = await publishFixedRelease(serviceDirectory, profile, publisher, payload, writer, binding);
  const offer = { resource: record.resource, digest: record.manifest.sha256, amount: paymentConfig?.payment?.amount };
  const payment = validatePaymentConfig(paymentConfig.payment, offer);
  const catalog = { release: { kind: 'fixed-release', resource: record.resource, digest: offer.digest,
    title: metadata.title.trim(), description: metadata.description, filename: metadata.filename ?? 'source.tar',
    manifest: { sha256: offer.digest, size: record.manifest.size }, signature: record.signature, binding } };
  const config = { profile, catalog, accounts: {}, invites: [], resources: { [record.resource]: record }, offer, verifier, payment, storage };
  writeJSON(join(serviceDirectory, 'service.json'), config);
  writeJSON(join(directory, 'seller.json'), { profile, offer, publisherKey, contentKey, payment,
    issuerKey: paymentConfig.issuerKey, recipientScalars: paymentConfig.recipientScalars });
  return origin.origin + '/release/';
}

export async function makeSubscription(directory, port, terms, paymentConfig) {
  const { randomID } = await import('./publisher.mjs');
  const { verifyPlan } = await import('./subscription.mjs');
  const publisherKey = generatePrivateKey();
  const publisher = privateKeyToAccount(publisherKey);
  const owner = await encryptionIdentity();
  const verifierKey = paymentConfig?.issuerKey ?? generatePrivateKey();
  const payment = paymentConfig?.payment;
  const profile = { version: 5, origin: 'http://127.0.0.1:' + port, chainId: payment ? 1439 : 31337,
    directory: '0x0000000000000000000000000000000000000005', publisher: publisher.address.toLowerCase() };
  const plan = { resource: randomID(), title: terms.title, amount: payment?.amount ?? terms.amount,
    durationMs: terms.durationMs ?? 30 * 86400000 };
  const message = subscriptionTerms(profile, plan);
  plan.digest = await hash(new TextEncoder().encode(message));
  plan.signature = await publisher.signMessage({ message });
  await verifyPlan(profile, plan);
  const offer = { resource: plan.resource, digest: plan.digest, amount: plan.amount, recipient: 'fixture-subscription', asset: 'fixture-INJ' };
  const verifier = privateKeyToAccount(verifierKey).address.toLowerCase();
  if (payment && validatePaymentConfig(payment, offer).issuer !== verifier) throw new Error('Incorrect receipt issuer');
  mkdirSync(directory, { mode: 0o700 });
  const serviceDirectory = join(directory, 'service');
  mkdirSync(join(serviceDirectory, 'objects'), { recursive: true });
  mkdirSync(join(directory, 'keys'));
  writeJSON(join(serviceDirectory, 'service.json'), { profile, catalog: { subscription: plan },
    accounts: { [profile.publisher]: { publicKey: owner.publicKey } }, resources: {}, invites: [], offer, verifier, payment });
  writeJSON(join(directory, 'seller.json'), { profile, plan, offer, publisherKey, identity: owner,
    ...(payment ? { payment, issuerKey: verifierKey, recipientScalars: paymentConfig.recipientScalars } : { verifierKey }) });
  return profile.origin + '/subscription';
}

export async function makeSponsorship(directory, port, repository, firstBlock, minimum = '0.000001') {
  const { privateTransferAddress } = await import('./verify-cypheros.mjs');
  const asset = cypherosAssets.pUSDC;
  const publisher = privateKeyToAccount(generatePrivateKey());
  const issuerKey = generatePrivateKey();
  const issuer = privateKeyToAccount(issuerKey).address.toLowerCase();
  const profile = { version: 5, origin: 'http://127.0.0.1:' + port, chainId: Number(asset.network),
    directory: '0x0000000000000000000000000000000000000005', publisher: publisher.address.toLowerCase() };
  const sponsorship = { ...asset, issuer, resource: randomBytes(16).toString('hex'), repository,
    amount: parsePaymentAmount(minimum, asset.assetDecimals) };
  const message = sponsorshipTerms(profile, sponsorship);
  sponsorship.digest = await hash(new TextEncoder().encode(message));
  sponsorship.signature = await publisher.signMessage({ message });
  const offer = { resource: sponsorship.resource, digest: sponsorship.digest };
  const recipientScalars = {};
  while (Object.keys(recipientScalars).length < 32) {
    const scalar = BigInt('0x' + randomBytes(31).toString('hex'));
    if (scalar) recipientScalars[privateTransferAddress(scalar)] = scalar.toString();
  }
  const payment = validatePaymentConfig({ ...asset, issuer, amount: sponsorship.amount, firstBlock,
    recipients: Object.keys(recipientScalars) }, offer);
  mkdirSync(directory, { mode: 0o700 });
  const serviceDirectory = join(directory, 'service');
  mkdirSync(serviceDirectory);
  writeJSON(join(serviceDirectory, 'service.json'), {
    profile, catalog: { sponsorship }, accounts: {}, resources: {}, invites: [], offer, payment,
  });
  writeJSON(join(directory, 'seller.json'), { profile, offer, payment, issuerKey, recipientScalars, sponsorship });
  return profile.origin + '/sponsor/' + repository;
}

export async function publishUpdate(directory, content) {
  const { publishSubscriptionUpdate, wrapSubscriptionReader } = await import('./publisher.mjs');
  const seller = readJSON(join(directory, 'seller.json'));
  const { profile, plan, identity } = seller;
  const publisher = privateKeyToAccount(seller.publisherKey);
  const { current, readers } = await authorize(profile, publisher, identity, plan.resource, 'subscription-readers');
  const publication = await publishSubscriptionUpdate(join(directory, 'service'), profile, publisher, plan, current?.resource ?? '', content);
  const { contentKey, ...record } = publication;
  // Keep the key before publishing so fulfillment can be retried after interruption.
  writeJSON(join(directory, 'keys', record.record.resource + '.json'), { contentKey });
  const grants = await Promise.all(readers.map((reader) => wrapSubscriptionReader(seller, record.record, contentKey, reader)));
  return authorize(profile, publisher, identity, plan.resource, 'subscription-publish', { body: { ...record, grants } });
}

export async function fulfillSubscription(directory) {
  const { wrapSubscriptionReader } = await import('./publisher.mjs');
  const seller = readJSON(join(directory, 'seller.json'));
  const { profile, plan, identity } = seller;
  const publisher = privateKeyToAccount(seller.publisherKey);
  const { current, readers } = await authorize(profile, publisher, identity, plan.resource, 'subscription-readers');
  if (!current) return { granted: 0 };
  const { contentKey } = readJSON(join(directory, 'keys', current.resource + '.json'));
  for (const reader of readers) {
    const grant = await wrapSubscriptionReader(seller, current, contentKey, reader);
    await authorize(profile, publisher, identity, current.resource, 'subscription-grant', { body: grant });
  }
  return { granted: readers.length };
}

export async function makeWorkspace(directory, port, repository) {
  const { generatePrivateKey } = await import('viem/accounts');
  const { randomID } = await import('./publisher.mjs');
  const { verifyWorkspace } = await import('./workspace-crypto.mjs');
  const walletKey = generatePrivateKey();
  const publisher = privateKeyToAccount(walletKey);
  const identity = { ...await encryptionIdentity(), walletKey, address: publisher.address.toLowerCase() };
  const profile = { version: 5, origin: 'http://127.0.0.1:' + port, chainId: 31337,
    directory: '0x0000000000000000000000000000000000000005', publisher: identity.address };
  const workspace = { repository, resource: randomID(), ownerKey: identity.publicKey };
  workspace.signature = await publisher.signMessage({ message: workspaceTerms(profile, workspace) });
  await verifyWorkspace(profile, workspace);
  mkdirSync(directory, { mode: 0o700 });
  const serviceDirectory = join(directory, 'service');
  mkdirSync(serviceDirectory);
  writeJSON(join(directory, 'owner.json'), { profile, identity });
  writeJSON(join(serviceDirectory, 'service.json'), { profile, catalog: { workspace }, accounts: {
    [profile.publisher]: { publicKey: identity.publicKey },
  }, resources: {}, invites: [] });
  return profile.origin + '/workspace/' + repository;
}

async function main([command, ...args]) {
  if (command === 'init-sponsor' && [4, 5].includes(args.length) && /^\d+$/.test(args[1]) &&
      Number(args[1]) >= 1024 && Number(args[1]) <= 65535) {
    console.log(await makeSponsorship(resolve(args[0]), Number(args[1]), args[2], args[3], args[4]));
    return;
  }
  if (command === 'init' && args.length === 2 && /^\d+$/.test(args[1]) && Number(args[1]) >= 1024 && Number(args[1]) <= 65535) {
    return makeDemo(resolve(args[0]), Number(args[1]));
  }
  if (command === 'init-profile' && [3, 4].includes(args.length) && /^\d+$/.test(args[1]) &&
      Number(args[1]) >= 1024 && Number(args[1]) <= 65535) {
    console.log(await makeProfile(resolve(args[0]), Number(args[1]), readJSON(args[2]), args[3] && readJSON(args[3])));
    return;
  }
  if (command === 'init-release' && args.length === 5) {
    console.log(await makeFixedRelease(resolve(args[0]), readJSON(args[1]), readJSON(args[2]),
      readJSON(args[3]), readFileSync(args[4])));
    return;
  }
  if (command === 'pack-release' && args.length === 5) {
    const { payload, binding, archiveSha256 } = createReleaseArchive(
      resolve(args[0]), readJSON(args[1]), args[2], readJSON(args[3]));
    writeFileSync(resolve(args[4]), payload, { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ archiveSha256, binding }));
    return;
  }
  if (command === 'init-subscription' && [3, 4].includes(args.length) && /^\d+$/.test(args[1]) &&
      Number(args[1]) >= 1024 && Number(args[1]) <= 65535) {
    console.log(await makeSubscription(resolve(args[0]), Number(args[1]), readJSON(args[2]), args[3] && readJSON(args[3])));
    return;
  }
  if (command === 'init-workspace' && args.length === 3 && /^\d+$/.test(args[1]) &&
      Number(args[1]) >= 1024 && Number(args[1]) <= 65535) {
    console.log(await makeWorkspace(resolve(args[0]), Number(args[1]), args[2]));
    return;
  }
  if (command === 'workspace-member' && args.length === 4 && ['invite', 'revoke'].includes(args[3])) {
    const { profile, identity } = readJSON(args[0]);
    const wallet = privateKeyToAccount(identity.walletKey);
    console.log(JSON.stringify(await authorize(profile, wallet, identity, args[1], 'workspace-member', {
      body: { subject: args[2].toLowerCase(), granted: args[3] === 'invite' },
    })));
    return;
  }
  if (command === 'publish-update' && args.length === 2) {
    console.log(JSON.stringify(await publishUpdate(resolve(args[0]), readJSON(args[1]))));
    return;
  }
  if (command === 'fulfill-subscription' && args.length === 1) {
    console.log(JSON.stringify(await fulfillSubscription(resolve(args[0]))));
    return;
  }
  if (command === 'serve' && (args.length === 1 || (args.length === 2 && args[1] === '--demo-wallets'))) {
    const { start } = await import('./service.mjs');
    const directory = resolve(args[0]);
    const config = readJSON(join(directory, 'service.json'));
    const service = await start(directory, config, { demoWallets: args[1] === '--demo-wallets',
      releaseOrigin: process.env.IGIT_V5_RELEASE_ORIGIN });
    console.log(service.origin);
    return;
  }
  if (command === 'settle-cypheros' && args.length === 4 && /^(0|[1-9]\d*)$/.test(args[3])) {
    const { attestPayment } = await import('./verify-cypheros.mjs');
    const [sellerFile, orderFile, transaction, outputIndex] = args;
    const seller = readJSON(sellerFile);
    const order = readJSON(orderFile);
    if (seller.profile.version !== 5 || !/^http:\/\/127\.0\.0\.1:\d+$/.test(seller.profile.origin)) {
      throw new Error('Expected an isolated Suite v5 loopback profile');
    }
    const attestation = await attestPayment(seller, order, transaction.toLowerCase(), Number(outputIndex));
    if (seller.contentKey) {
      const { wrapProfileOrder } = await import('./publisher.mjs');
      attestation.fulfillment = await wrapProfileOrder(seller, order);
    }
    console.log(JSON.stringify(await post(seller.profile.origin, 'redeem-cypheros', attestation)));
    return;
  }
  if (command === 'sponsor-order' && args.length === 3) {
    const [fixture, value, destination] = args;
    const { profile, identity } = readJSON(fixture);
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(profile.origin)) throw new Error('Expected an isolated Suite v5 loopback profile');
    const { sponsorship } = await fetch(profile.origin + '/catalog', { redirect: 'error' }).then(response => response.json());
    await verifySponsorship(profile, sponsorship);
    const amount = parsePaymentAmount(value, sponsorship.assetDecimals);
    const wallet = privateKeyToAccount(identity.walletKey);
    const order = await authorize(profile, wallet, identity, sponsorship.resource, 'sponsor-order/' + amount);
    writeJSON(destination, order);
    return;
  }
  if (command === 'simulate' && args.length === 2) {
    const { receiptMessage } = await import('./orders.mjs');
    const { createHash } = await import('node:crypto');
    const sellerPath = join(args[0], 'seller.json');
    const seller = readJSON(existsSync(sellerPath) ? sellerPath : join(args[0], 'simulator.json'));
    const { profile, verifierKey } = seller;
    const order = readJSON(args[1]);
    const commitment = createHash('sha256').update('igit-v5-simulated-output/' + order.reference).digest('hex');
    const receipt = { ...order, orderId: order.id, commitment };
    const signature = await privateKeyToAccount(verifierKey).signMessage({ message: receiptMessage(receipt) });
    const payload = { receipt, signature };
    if (seller.contentKey) {
      const { wrapProfileOrder } = await import('./publisher.mjs');
      payload.fulfillment = await wrapProfileOrder(seller, order);
    }
    console.log(JSON.stringify(await post(profile.origin, 'redeem', payload)));
    return;
  }
  if (['read', 'order', 'invite', 'revoke'].includes(command) && args.length === 3) {
    const [fixture, resource, destination] = args;
    const { profile, identity } = readJSON(fixture);
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(profile.origin)) throw new Error('Expected a loopback profile / 需要回环配置');
    const wallet = privateKeyToAccount(identity.walletKey);
    if (command === 'invite' || command === 'revoke') {
      await authorize(profile, wallet, identity, resource, command + '/' + destination.toLowerCase());
      return;
    }
    if (command === 'order') {
      writeJSON(destination, await authorize(profile, wallet, identity, resource, 'order'));
      return;
    }
    const { manifest, payload } = await openResource(profile, wallet, identity, resource);
    if (manifest.kind === 'source-tar' || manifest.kind === profileKind || manifest.kind === subscriptionKind) writeFileSync(destination, payload, { flag: 'wx' });
    else exportGit(resolve(destination), manifest.commit, payload);
    return;
  }
  throw new Error('Usage / 用法: cli.mjs init <new-directory> <port> | init-profile <new-directory> <port> <profile.json> [<payment-config.json>] | init-release <new-directory> <public-profile.json> <release-metadata.json> <payment-config.json> <source.tar> | pack-release <worktree> <repository-binding.json> <commit> <paths.json> <source.tar> | init-subscription <new-directory> <port> <terms.json> [<payment-config.json>] | publish-update <directory> <update.json> | fulfill-subscription <directory> | init-workspace <directory> <port> <repository> | workspace-member <owner.json> <resource> <wallet> <invite|revoke> | init-sponsor <new-directory> <port> <repository> <first-block> [<minimum-USDC>] | sponsor-order <wallet.json> <amount-USDC> <order.json> | serve <directory> [--demo-wallets] | read <wallet.json> <resource> <output> | order <wallet.json> <resource> <order.json> | invite <owner.json> <resource> <wallet> | revoke <owner.json> <resource> <wallet> | simulate <directory> <order.json> | settle-cypheros <seller.json> <order.json> <tx-hash> <output-index>');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
