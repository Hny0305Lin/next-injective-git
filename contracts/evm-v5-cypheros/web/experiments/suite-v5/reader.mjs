import { verifyMessage } from 'viem';
import { profileKind } from './paid-profile.mjs';
import { subscriptionKind } from './subscription.mjs';
import { verifyReleaseArchive } from './release-verify.mjs';
import { fixedReleaseMessage } from './release-publication.mjs';

const utf8 = new TextEncoder();
const text = new TextDecoder('utf-8', { fatal: true });
export const encode = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const decode = (value) => Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
export const hash = async (bytes) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
  (b) => b.toString(16).padStart(2, '0')).join('');
export const contextFor = (profile, resource, kind) =>
  utf8.encode(JSON.stringify(['igit-v5', profile.chainId, profile.directory, resource, kind]));
export const maxBytes = 32 * 1024 * 1024;
export const readMessage = ({ nonce, wallet, keyHash, resource, expires, profile, action }) =>
  ['igit Suite v5 read (local experiment)', profile.origin, String(profile.chainId), profile.directory,
    wallet, keyHash, resource, nonce, String(expires), action].join('\n');

export const keyAlgorithm = { name: 'RSA-OAEP', hash: 'SHA-256' };
export async function encryptionIdentity() {
  const pair = await crypto.subtle.generateKey({
    ...keyAlgorithm, modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]),
  }, true, ['encrypt', 'decrypt']);
  return {
    publicKey: encode(await crypto.subtle.exportKey('spki', pair.publicKey)),
    privateKey: encode(await crypto.subtle.exportKey('pkcs8', pair.privateKey)),
  };
}

export async function describe(bytes) {
  return { size: bytes.byteLength, sha256: await hash(bytes) };
}

export const publisherMessage = (profile, resource, manifest, releaseBinding) =>
  ['igit Suite v5 publication (local experiment)', String(profile.chainId), profile.directory,
    resource, manifest.sha256, String(manifest.size), ...(releaseBinding ? [JSON.stringify(releaseBinding)] : [])].join('\n');

async function verified(bytes, expected) {
  if (!Number.isSafeInteger(expected.size) || expected.size < 1 || expected.size > maxBytes ||
      bytes.byteLength !== expected.size || await hash(bytes) !== expected.sha256) {
    throw Object.assign(new Error('Integrity check failed / 完整性校验失败'), { code: 'OBJECT_INTEGRITY_FAILED' });
  }
  return bytes;
}

function readFailure(code, stage, message, cause, requestId) {
  return Object.assign(new Error(message, cause ? { cause } : undefined), { code, stage, requestId });
}

export async function post(profileOrOrigin, route, body, requestId) {
  const profile = typeof profileOrOrigin === 'string' ? undefined : profileOrOrigin;
  const origin = profile?.origin ?? profileOrOrigin;
  const apiBase = profile?.apiBase ?? '';
  if (apiBase && !/^\/api\/[a-z0-9]+(?:-[a-z0-9]+)*$/.test(apiBase)) {
    throw new Error('Invalid Suite v5 API base path');
  }
  const headers = { 'Content-Type': 'application/json' };
  if (requestId) headers['X-Request-ID'] = requestId;
  const response = await fetch(new URL(apiBase + '/api/' + route, origin), {
    method: 'POST', headers, body: JSON.stringify(body), cache: 'no-store', redirect: 'error',
    signal: AbortSignal.timeout(65_000),
  });
  if (!response.ok) {
    const result = await response.json().catch(() => ({}));
    throw Object.assign(new Error(result.error ?? 'Authorization service request failed'), {
      status: response.status,
      requestId: response.headers.get('x-request-id') ?? result.requestId,
      stage: result.stage,
      ...(typeof result.code === 'string' ? { code: result.code } : {}),
    });
  }
  return response.json();
}

async function readObject(profile, url, expected, key, resource, kind, requestId) {
  let location;
  try {
    location = new URL(url);
  } catch (cause) {
    throw Object.assign(new Error('Invalid private object URL', { cause }),
      { code: 'OBJECT_URL_INVALID', stage: kind + '-read', requestId });
  }
  const apiBase = profile.apiBase ?? '';
  const sameOriginProxy = location.origin === profile.origin && apiBase &&
    location.pathname.startsWith(apiBase + '/objects/') && !!location.search;
  const validOrigin = profile.objectOrigin
    ? (location.origin === profile.objectOrigin && location.protocol === 'https:' && !!location.search) || sameOriginProxy
    : location.origin === profile.origin && location.pathname.startsWith(apiBase + '/objects/');
  if (!validOrigin || location.username || location.password || location.hash) {
    throw Object.assign(new Error('Invalid private object URL'),
      { code: 'OBJECT_URL_INVALID', stage: kind + '-read', requestId });
  }
  if (!Number.isSafeInteger(expected?.size) || expected.size < 29 || expected.size > maxBytes ||
      !/^[a-f0-9]{64}$/.test(expected.sha256 ?? '')) {
    throw Object.assign(new Error('Invalid private object metadata'),
      { code: 'OBJECT_METADATA_INVALID', stage: kind + '-read', requestId });
  }
  const headers = sameOriginProxy && requestId ? { 'X-Request-ID': requestId } : undefined;
  let response;
  try {
    response = await fetch(location, { headers, redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(35_000) });
  } catch (cause) {
    const code = cause?.name === 'TimeoutError' || cause?.name === 'AbortError' ? 'OBJECT_TIMEOUT' : 'OBJECT_NETWORK_FAILED';
    throw Object.assign(new Error('Private object request failed', { cause }), { code, stage: kind + '-read', requestId });
  }
  if (!response.ok || !response.body) {
    const result = await response.json().catch(() => ({}));
    throw Object.assign(new Error('Ciphertext unavailable / 无法下载密文'), { status: response.status,
      code: result.code ?? 'OBJECT_HTTP_' + response.status, stage: result.stage ?? kind + '-read',
      requestId: response.headers.get('x-request-id') ?? result.requestId });
  }
  const responseRequestId = response.headers.get('x-request-id');
  try {
    if (response.headers.get('content-type')?.split(';')[0] !== 'application/octet-stream') {
      throw Object.assign(new Error('Invalid ciphertext Content-Type'), { code: 'OBJECT_CONTENT_TYPE' });
    }
  const reader = response.body.getReader();
  const bytes = new Uint8Array(expected.size);
  let offset = 0;
  try {
    for (let item = await reader.read(); !item.done; item = await reader.read()) {
      if (offset + item.value.length > expected.size) throw new Error('Ciphertext exceeds committed size');
      bytes.set(item.value, offset);
      offset += item.value.length;
    }
  } finally {
    await reader.cancel();
  }
  await verified(bytes.subarray(0, offset), expected);
    try {
      return new Uint8Array(await crypto.subtle.decrypt({
        name: 'AES-GCM', iv: bytes.subarray(0, 12), additionalData: contextFor(profile, resource, kind),
      }, key, bytes.subarray(12)));
    } catch (cause) {
      throw Object.assign(new Error('Release decryption failed', { cause }), { code: 'OBJECT_DECRYPT_FAILED' });
    }
  } catch (error) {
    throw Object.assign(error, { requestId: responseRequestId ?? requestId, stage: kind + '-read' });
  }
}

export async function authorize(profile, wallet, identity, resource, action, options = {}) {
  if (profile.version !== 5 || !/^0x[0-9a-f]{40}$/.test(profile.directory) || !/^[a-f0-9]{32}$/.test(resource)) {
    throw new Error('Invalid Suite v5 profile or resource ID');
  }
  const request = { resource, wallet: wallet.address.toLowerCase(), publicKey: identity.publicKey, action };
  const route = options.route ?? (action === 'read' ? 'access' : action.split('/')[0]);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const { nonce, expires } = await post(profile, 'challenge', request, options.requestId);
    if (!/^[0-9a-f]{64}$/.test(nonce) || !Number.isSafeInteger(expires) ||
        expires <= Date.now() || expires > Date.now() + 305_000) throw new Error('Invalid wallet challenge');
    const message = readMessage({ ...request, nonce, expires, keyHash: await hash(decode(request.publicKey)), profile });
    const signature = await wallet.signMessage({ message });
    try {
      return await post(profile, route, { ...request, nonce, signature, body: options.body }, options.requestId);
    } catch (error) {
      if (error.code !== 'CHALLENGE_EXPIRED' || attempt > 0) throw error;
    }
  }
  throw new Error('Wallet authorization could not be completed');
}

export async function openResource(profile, wallet, identity, resource, { publication, requestId, includeFileOffsets = false } = {}) {
  const access = await authorize(profile, wallet, identity, resource, 'read', { requestId });
  if (publication) {
    const matchesManifest = publication.kind === 'fixed-release'
      ? access.binding && access.manifest.sha256 === publication.digest
      : access.manifest.sha256 === publication.manifest.sha256 && access.manifest.size === publication.manifest.size;
    if (!matchesManifest || resource !== publication.resource || access.signature !== publication.signature) {
      throw readFailure('PUBLICATION_MISMATCH', 'publication-verification',
        'Access does not match the verified publication', undefined, requestId);
    }
  }
  let message;
  try {
    message = access.binding
      ? fixedReleaseMessage(profile, resource, access.manifest.sha256, access.binding)
      : publisherMessage(profile, resource, access.manifest);
    if (!(await verifyMessage({ address: profile.publisher, signature: access.signature, message }))) {
      throw readFailure('PUBLICATION_SIGNATURE_INVALID', 'publication-verification',
        'Publication signature invalid', undefined, requestId);
    }
  } catch (cause) {
    if (cause?.code === 'PUBLICATION_SIGNATURE_INVALID') throw cause;
    throw readFailure('PUBLICATION_SIGNATURE_INVALID', 'publication-verification',
      'Publication signature verification failed', cause, requestId);
  }

  let keyBytes;
  try {
    const privateKey = await crypto.subtle.importKey('pkcs8', decode(identity.privateKey), keyAlgorithm, false, ['decrypt']);
    keyBytes = await crypto.subtle.decrypt({
      name: 'RSA-OAEP', label: contextFor(profile, resource, 'key'),
    }, privateKey, decode(access.envelope));
  } catch (cause) {
    throw readFailure('RELEASE_KEY_DECRYPT_FAILED', 'key-decryption',
      'The reading key could not decrypt this order envelope', cause, requestId);
  }
  let key;
  try {
    key = await crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['decrypt']);
  } catch (cause) {
    throw readFailure('RELEASE_KEY_IMPORT_FAILED', 'key-decryption',
      'The order envelope did not contain a valid Release key', cause, requestId);
  }

  let manifest;
  try {
    manifest = JSON.parse(text.decode(await readObject(profile, access.manifest.url, access.manifest, key, resource, 'manifest', requestId)));
  } catch (cause) {
    if (cause?.code) throw cause;
    throw readFailure('MANIFEST_DECRYPT_FAILED', 'manifest-decryption',
      'The encrypted Release manifest could not be decoded', cause, requestId);
  }
  if (manifest.schema !== 1 || manifest.suiteVersion !== 5 || manifest.resource !== resource ||
      !['git-pack', 'source-tar', profileKind, subscriptionKind].includes(manifest.kind)) {
    throw readFailure('MANIFEST_INVALID', 'manifest-verification', 'Invalid private manifest', undefined, requestId);
  }
  if (access.binding) {
    try {
      if (manifest.kind !== 'source-tar' || !/^[a-f0-9]{40}$/.test(manifest.releaseBinding?.sourceCommit ?? '') ||
          fixedReleaseMessage(profile, resource, access.manifest.sha256, manifest.releaseBinding) !== message) {
        throw new Error('Fixed Release repository binding differs from its public listing');
      }
    } catch (cause) {
      throw readFailure('RELEASE_BINDING_MISMATCH', 'manifest-verification',
        'Fixed Release repository binding does not match its signed manifest', cause, requestId);
    }
  }
  if (manifest.kind === 'git-pack' && !/^[0-9a-f]{40}$/.test(manifest.commit)) {
    throw readFailure('MANIFEST_INVALID', 'manifest-verification', 'Invalid Git commit', undefined, requestId);
  }
  const payload = await readObject(profile, access.payloadUrl, manifest.ciphertext, key, resource, 'payload', requestId);
  try {
    await verified(payload, manifest.plaintext);
  } catch (cause) {
    throw readFailure(cause.code ?? 'PAYLOAD_INTEGRITY_FAILED', 'payload-verification',
      'Decrypted Release payload failed its integrity check', cause, requestId);
  }
  let files;
  if (manifest.kind === 'source-tar') {
    try {
      files = await verifyReleaseArchive(payload, manifest.releaseBinding ?? manifest,
        { includeSizes: true, includeOffsets: includeFileOffsets });
    } catch (cause) {
      throw readFailure(cause.code ?? 'RELEASE_ARCHIVE_INVALID', 'archive-verification',
        'Decrypted Release archive failed its signed file-list check', cause, requestId);
    }
  }
  return { manifest, payload, files };
}
