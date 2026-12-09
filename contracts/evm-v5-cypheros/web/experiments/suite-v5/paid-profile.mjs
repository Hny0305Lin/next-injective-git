import { bech32 } from '@scure/base';
import { hexToBytes } from 'viem';

export const profileKind = 'owner-profile';
export const ownerPath = (wallet) => '/' + bech32.encode('inj', bech32.toWords(hexToBytes(wallet)), 90);

export function profileContent(value) {
  if (typeof value?.displayName !== 'string' || !value.displayName.trim() || value.displayName.length > 100 ||
      typeof value.bio !== 'string' || value.bio.length > 8000) {
    throw new Error('主页资料需要 displayName（1–100 字符）和 bio（最多 8000 字符）');
  }
  const result = { displayName: value.displayName.trim(), bio: value.bio };
  for (const field of ['repositories', 'badges']) {
    if (value[field] === undefined) continue;
    if (!Array.isArray(value[field]) || value[field].length > 100 ||
        value[field].some((item) => typeof item !== 'string' || item.length > 500)) {
      throw new Error(field + ' 最多包含 100 条，每条最多 500 字符');
    }
    result[field] = value[field];
  }
  return result;
}

export const profileEnvelopeMessage = (profile, order, publicKey, envelope) =>
  JSON.stringify(['igit-v5-owner-profile-envelope', 1, profile.origin, profile.chainId, profile.directory,
    order.id, order.buyer, order.resource, order.digest, publicKey, envelope]);

export const releaseEnvelopeMessage = (profile, order, publicKey, envelope) =>
  JSON.stringify(['igit-v5-fixed-release-envelope', 1, profile.origin, profile.chainId, profile.directory,
    order.id, order.buyer, order.resource, order.digest, publicKey, envelope]);

export const settlementMessage = (profile, order, transaction) =>
  JSON.stringify(['igit-v5-cypheros-settlement-request', profile.origin, profile.chainId, profile.directory,
    order.id, order.buyer, order.resource, order.digest, transaction]);

export const releaseOrderID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export function stableReleaseOrigin(value) {
  const url = new URL(value);
  if (url.origin !== value || url.protocol !== 'https:' ||
      /(?:^|\.)trycloudflare\.com$/.test(url.hostname)) {
    throw new Error('Fixed Release requires a stable HTTPS API origin');
  }
  return url.origin;
}
