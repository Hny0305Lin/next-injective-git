import { verifyMessage } from 'viem';
import { profileKind } from './paid-profile.mjs';
import { subscriptionKind } from './subscription.mjs';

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
    throw new Error('Integrity check failed / 完整性校验失败');
  }
  return bytes;
}

export async function post(profileOrOrigin, route, body) {
  const profile = typeof profileOrOrigin === 'string' ? undefined : profileOrOrigin;
  const origin = profile?.origin ?? profileOrOrigin;
  const apiBase = profile?.apiBase ?? '';
  if (apiBase && !/^\/api\/[a-z0-9]+(?:-[a-z0-9]+)*$/.test(apiBase)) {
    throw new Error('Invalid Suite v5 API base path');
  }
  const response = await fetch(new URL(apiBase + '/api/' + route, origin), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store', redirect: 'error',
  });
  if (!response.ok) {
    const result = await response.json().catch(() => ({}));
    throw Object.assign(new Error(result.error ?? 'Authorization service request failed'), {
      status: response.status,
      ...(typeof result.code === 'string' ? { code: result.code } : {}),
    });
  }
  return response.json();
}

async function readObject(profile, url, expected, key, resource, kind) {
  const location = new URL(url);
  const apiBase = profile.apiBase ?? '';
  const sameOriginProxy = location.origin === profile.origin && apiBase &&
    location.pathname.startsWith(apiBase + '/objects/') && !!location.search;
  const validOrigin = profile.objectOrigin
    ? (location.origin === profile.objectOrigin && location.protocol === 'https:' && !!location.search) || sameOriginProxy
    : location.origin === profile.origin && location.pathname.startsWith(apiBase + '/objects/');
  if (!validOrigin || location.username || location.password || location.hash) throw new Error('Invalid private object URL');
  if (!Number.isSafeInteger(expected.size) || expected.size < 29 || expected.size > maxBytes) throw new Error('Invalid object size');
  const response = await fetch(location, { redirect: 'error', cache: 'no-store' });
  if (!response.ok || !response.body) throw new Error('Ciphertext unavailable / 无法下载密文');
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
  return new Uint8Array(await crypto.subtle.decrypt({
    name: 'AES-GCM', iv: bytes.subarray(0, 12), additionalData: contextFor(profile, resource, kind),
  }, key, bytes.subarray(12)));
}

export async function authorize(profile, wallet, identity, resource, action, options = {}) {
  if (profile.version !== 5 || !/^0x[0-9a-f]{40}$/.test(profile.directory) || !/^[a-f0-9]{32}$/.test(resource)) {
    throw new Error('Invalid Suite v5 profile or resource ID');
  }
  const request = { resource, wallet: wallet.address.toLowerCase(), publicKey: identity.publicKey, action };
  const route = options.route ?? (action === 'read' ? 'access' : action.split('/')[0]);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const { nonce, expires } = await post(profile, 'challenge', request);
    if (!/^[0-9a-f]{64}$/.test(nonce) || !Number.isSafeInteger(expires) ||
        expires <= Date.now() || expires > Date.now() + 305_000) throw new Error('Invalid wallet challenge');
    const message = readMessage({ ...request, nonce, expires, keyHash: await hash(decode(request.publicKey)), profile });
    const signature = await wallet.signMessage({ message });
    try {
      return await post(profile, route, { ...request, nonce, signature, body: options.body });
    } catch (error) {
      if (error.code !== 'CHALLENGE_EXPIRED' || attempt > 0) throw error;
    }
  }
  throw new Error('Wallet authorization could not be completed');
}

export async function openResource(profile, wallet, identity, resource, { publication } = {}) {
  const access = await authorize(profile, wallet, identity, resource, 'read');
  if (publication && (access.manifest.size !== publication.manifest.size ||
      access.manifest.sha256 !== publication.manifest.sha256 || access.signature !== publication.signature)) {
    throw new Error('Access does not match the verified publication');
  }
  if (!(await verifyMessage({ address: profile.publisher, signature: access.signature,
    message: publisherMessage(profile, resource, access.manifest, access.releaseBinding) }))) throw new Error('Publication signature invalid');

  const privateKey = await crypto.subtle.importKey('pkcs8', decode(identity.privateKey), keyAlgorithm, false, ['decrypt']);
  const keyBytes = await crypto.subtle.decrypt({
    name: 'RSA-OAEP', label: contextFor(profile, resource, 'key'),
  }, privateKey, decode(access.envelope));
  const key = await crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['decrypt']);

  const manifest = JSON.parse(text.decode(await readObject(profile, access.manifest.url, access.manifest, key, resource, 'manifest')));
  if (manifest.schema !== 1 || manifest.suiteVersion !== 5 || manifest.resource !== resource ||
      !['git-pack', 'source-tar', profileKind, subscriptionKind].includes(manifest.kind)) throw new Error('Invalid private manifest');
  if (manifest.kind === 'source-tar' && JSON.stringify(manifest.releaseBinding) !== JSON.stringify(access.releaseBinding)) {
    throw new Error('Fixed Release repository binding does not match its signed manifest');
  }
  if (manifest.kind === 'git-pack' && !/^[0-9a-f]{40}$/.test(manifest.commit)) throw new Error('Invalid Git commit');
  const payload = await readObject(profile, access.payloadUrl, manifest.ciphertext, key, resource, 'payload');
  await verified(payload, manifest.plaintext);
  return { manifest, payload };
}
