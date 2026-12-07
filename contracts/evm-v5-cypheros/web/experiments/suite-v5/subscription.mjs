import { verifyMessage } from 'viem';

export const subscriptionKind = 'subscription-update';
export const subscriptionTerms = (profile, plan) => JSON.stringify([
  'igit-v5-subscription-plan', profile.origin, profile.chainId, profile.directory, profile.publisher,
  plan.resource, plan.title, plan.amount, plan.durationMs,
]);

export async function verifyPlan(profile, plan) {
  if (!plan) throw new Error('Missing subscription plan');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(subscriptionTerms(profile, plan)));
  const sha256 = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  if (!/^[0-9a-f]{32}$/.test(plan?.resource ?? '') || typeof plan.title !== 'string' ||
      !plan.title.trim() || plan.title.length > 100 || !/^[1-9][0-9]{0,77}$/.test(plan.amount ?? '') ||
      !Number.isSafeInteger(plan.durationMs) || plan.durationMs < 1 || plan.durationMs > 366 * 86400000 ||
      plan.digest !== sha256 ||
      !(await verifyMessage({ address: profile.publisher, message: subscriptionTerms(profile, plan), signature: plan.signature }))) {
    throw new Error('Invalid subscription plan');
  }
}

export function updateContent(input) {
  if (typeof input?.title !== 'string' || !input.title.trim() || input.title.length > 100 ||
      typeof input.text !== 'string' || !input.text.trim() || input.text.length > 12000) {
    throw new Error('订阅更新需要 title（1–100 字符）及 text（1–12000 字符）');
  }
  return { title: input.title.trim(), text: input.text };
}

export const updateMessage = (profile, plan, previous, record) => JSON.stringify([
  'igit-v5-subscription-publication', profile.origin, profile.chainId, profile.directory, profile.publisher,
  plan.resource, plan.digest, previous, record.resource, record.manifest.id, record.manifest.sha256,
  record.manifest.size, record.object, record.payloadCommitment.sha256, record.payloadCommitment.size, record.signature,
]);

export const subscriptionEnvelopeMessage = (profile, plan, record, reader, envelope) => JSON.stringify([
  'igit-v5-subscription-envelope', profile.origin, profile.chainId, profile.directory, profile.publisher,
  plan.resource, plan.digest, record.resource, record.manifest.sha256, reader.wallet, reader.publicKey, envelope,
]);
