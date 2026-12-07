import { verifyMessage } from 'viem';
import { decode, encode, hash, keyAlgorithm, readMessage } from './reader.mjs';

export const kinds = ['issue', 'pull-request', 'disclosure', 'reward'];
const utf8 = new TextEncoder();
const context = (profile, room, id, use) => utf8.encode(JSON.stringify([
  'igit-v5-private-workspace', profile.origin, profile.chainId, profile.directory, room, id, use,
]));
export const workspaceMessage = (profile, room, record) => JSON.stringify([
  'igit-v5-workspace-record', profile.origin, profile.chainId, profile.directory,
  room, record.id, record.author, record.kind, record.parent, record.revision, record.recipients,
  record.digest, record.envelopes,
]);
export const workspaceTerms = (profile, room) => JSON.stringify([
  'igit-v5-private-workspace', profile.origin, profile.chainId, profile.directory, profile.publisher,
  room.resource, room.ownerKey, room.repository,
]);

export async function verifyWorkspace(profile, room) {
  if (!/^[0-9a-f]{32}$/.test(room?.resource ?? '') || typeof room.ownerKey !== 'string' ||
      !/^[a-z0-9-]{1,100}$/.test(room.repository ?? '') ||
      !(await verifyMessage({ address: profile.publisher, message: workspaceTerms(profile, room), signature: room.signature }))) {
    throw new Error('Invalid workspace publication');
  }
}

export async function verifyAudience(profile, room, audience) {
  await verifyWorkspace(profile, room);
  for (const actor of audience) {
    if (actor.wallet === profile.publisher && actor.publicKey === room.ownerKey) continue;
    const { nonce, expires, signature } = actor.proof ?? {};
    if (!/^[0-9a-f]{64}$/.test(nonce ?? '') || !Number.isSafeInteger(expires) ||
        !(await verifyMessage({ address: actor.wallet, signature, message: readMessage({
          nonce, expires, profile, wallet: actor.wallet, resource: room.resource,
          keyHash: await hash(decode(actor.publicKey)), action: 'workspace-register',
        }) }))) throw new Error('Invalid workspace member key');
  }
}

export function validateContent(kind, value) {
  if (!kinds.includes(kind) || typeof value?.title !== 'string' || !value.title.trim() || value.title.length > 120 ||
      typeof value.text !== 'string' || !value.text.trim() || value.text.length > 6000) {
    throw new Error('标题为 1–120 字符，正文为 1–6000 字符');
  }
  const content = { title: value.title.trim(), text: value.text };
  if (kind === 'reward') {
    const stage = value.stage ?? 'award';
    if (!['award', 'receiving-address', 'payment-reported', 'received'].includes(stage)) {
      throw new Error('Invalid contribution reward stage');
    }
    content.stage = stage;
    if (stage === 'award') {
      if (!/^[1-9][0-9]{0,77}$/.test(value.amount ?? '')) throw new Error('奖励金额必须为正整数原子单位');
      content.amount = value.amount;
      content.asset = 'WINJ';
    } else if (stage === 'receiving-address') {
      if (!/^[0-9a-f]{64}$/.test(value.recipient ?? '')) throw new Error('请输入 CypherOS 私密收款地址');
      content.recipient = value.recipient;
    } else if (stage === 'payment-reported') {
      if (!/^0x[0-9a-f]{64}$/.test(value.transaction ?? '')) throw new Error('请输入付款交易哈希');
      content.transaction = value.transaction;
    }
  }
  return content;
}

export async function encryptRecord(profile, room, wallet, kind, content, audience, revision, parent = '') {
  const raw = crypto.getRandomValues(new Uint8Array(32));
  const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']);
  const id = crypto.randomUUID().replaceAll('-', '');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const payload = utf8.encode(JSON.stringify(validateContent(kind, content)));
  const cipher = new Uint8Array(await crypto.subtle.encrypt({
    name: 'AES-GCM', iv, additionalData: context(profile, room, id, 'payload'),
  }, key, payload));
  const encrypted = new Uint8Array(iv.length + cipher.length);
  encrypted.set(iv); encrypted.set(cipher, iv.length);
  const recipients = audience.map(({ wallet }) => wallet).sort();
  const envelopes = {};
  try {
    for (const recipient of recipients) {
      const { publicKey } = audience.find((actor) => actor.wallet === recipient);
      const key = await crypto.subtle.importKey('spki', decode(publicKey), keyAlgorithm, false, ['encrypt']);
      if (key.algorithm.modulusLength !== 3072) throw new Error('Invalid encryption public key');
      envelopes[recipient] = encode(await crypto.subtle.encrypt({ name: 'RSA-OAEP', label: context(profile, room, id, 'key') }, key, raw));
    }
  } finally { raw.fill(0); }
  const record = { id, author: wallet.address.toLowerCase(), kind, parent, revision, recipients,
    digest: await hash(encrypted), envelopes, ciphertext: encode(encrypted) };
  record.signature = await wallet.signMessage({ message: workspaceMessage(profile, room, record) });
  return record;
}

export async function verifyRecord(profile, room, record) {
  const encrypted = decode(record.ciphertext);
  if (encrypted.length < 29 || encrypted.length > 30_000 || await hash(encrypted) !== record.digest ||
      !(await verifyMessage({ address: record.author, message: workspaceMessage(profile, room, record), signature: record.signature }))) {
    throw new Error('Invalid private record signature or ciphertext');
  }
  return encrypted;
}

export async function decryptRecord(profile, room, wallet, identity, record) {
  const encrypted = await verifyRecord(profile, room, record);
  const envelope = record.envelopes[wallet.address.toLowerCase()];
  if (!envelope) throw new Error('Access denied');
  const privateKey = await crypto.subtle.importKey('pkcs8', decode(identity.privateKey), keyAlgorithm, false, ['decrypt']);
  const raw = await crypto.subtle.decrypt({ name: 'RSA-OAEP', label: context(profile, room, record.id, 'key') }, privateKey, decode(envelope));
  const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: encrypted.subarray(0, 12),
    additionalData: context(profile, room, record.id, 'payload') }, key, encrypted.subarray(12));
  const content = validateContent(record.kind, JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plain)));
  if (record.kind === 'reward') {
    const owner = record.author === profile.publisher;
    const initial = /^0x[0-9a-f]{40}$/.test(record.parent);
    if ((content.stage === 'award') !== initial ||
        (['award', 'payment-reported'].includes(content.stage)) !== owner) {
      throw new Error('Invalid signed reward stage');
    }
  }
  return content;
}
