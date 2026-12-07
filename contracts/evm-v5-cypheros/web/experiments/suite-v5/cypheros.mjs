export const cypherosTestnet = Object.freeze({
  network: '1439',
  pool: '0xf20176d743ea59b550219c4221a23820d3508297',
  asset: '0x0000000088827d2d103ee2d9a6b781773ae03ffb',
  rpc: 'https://testnet.sentry.chain.json-rpc.injective.network/',
});

export const cypherosAssets = Object.freeze({
  WINJ: Object.freeze({ currency: 'WINJ', network: cypherosTestnet.network, pool: cypherosTestnet.pool,
    asset: cypherosTestnet.asset, assetDecimals: 18, poolDecimals: 4 }),
  pUSDC: Object.freeze({ currency: 'pUSDC', network: cypherosTestnet.network,
    pool: '0x27df839b6758cb657aedc6553f08c4f181040093',
    asset: '0x0c382e685bbeefe5d3d9c29e29e341fee8e84c5d', assetDecimals: 6, poolDecimals: 4 }),
});

const address = /^0x[0-9a-f]{40}$/;
const hash = /^0x[0-9a-f]{64}$/;
const recipient = /^[0-9a-f]{64}$/;
const positive = /^[1-9][0-9]{0,77}$/;
const index = /^(0|[1-9][0-9]{0,9})$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const rules = {
  orderId: uuid, reference: uuid, buyer: address, resource: /^[0-9a-f]{32}$/, digest: recipient,
  recipient, network: /^1439$/, pool: address, asset: address, amount: positive, commitment: hash,
  transaction: hash, block: positive, blockHash: hash, logIndex: index, outputIndex: index,
};

const denominationFields = ['currency', 'assetDecimals', 'poolDecimals'];
const assetFields = ['network', 'pool', 'asset', ...denominationFields];
export const validAtomicAmount = (amount) => typeof amount === 'string' && positive.test(amount) &&
  BigInt(amount) < 21888242871839275222246405745257275088548364400416034343698204186575808495617n;

export function paymentAsset(payment) {
  const explicit = payment?.currency !== undefined;
  const asset = cypherosAssets[explicit ? payment.currency : 'WINJ'];
  if (!Object.hasOwn(cypherosAssets, explicit ? payment.currency : 'WINJ') ||
      assetFields.some((field) => payment?.[field] !== asset[field] &&
        (explicit || !denominationFields.includes(field) || payment?.[field] !== undefined))) {
    throw new Error('Invalid CypherOS testnet asset or precision');
  }
  return asset;
}

export function denomination(payment) {
  return Object.fromEntries(denominationFields.filter((field) => payment[field] !== undefined)
    .map((field) => [field, payment[field]]));
}

export function matchesPayment(order, payment, sponsorship = false) {
  return assetFields.every((field) => order[field] === payment[field]) &&
    (sponsorship ? validAtomicAmount(order.amount) && BigInt(order.amount) >= BigInt(payment.amount)
      : order.amount === payment.amount);
}

export function parsePaymentAmount(value, decimals) {
  if (typeof value !== 'string' || value.length > 80 || !/^(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(value)) {
    throw new Error('请输入有效的十进制金额');
  }
  const [whole, fraction = ''] = value.split('.');
  if (fraction.length > decimals) throw new Error('金额精度超过底层资产的小数位数');
  const amount = BigInt(whole + fraction.padEnd(decimals, '0')).toString();
  if (!validAtomicAmount(amount)) throw new Error('金额超出允许范围');
  return amount;
}

export function validateAttestation(receipt) {
  if (!receipt || Object.entries(rules).some(([field, rule]) =>
    typeof receipt[field] !== 'string' || !rule.test(receipt[field]))) {
    throw new Error('Malformed CypherOS attestation');
  }
  paymentAsset(receipt);
  if (!validAtomicAmount(receipt.amount)) throw new Error('Invalid CypherOS attestation amount');
}

export function paymentMessage(profile, receipt) {
  const details = receipt.currency === undefined ? [] : denominationFields.map((field) => receipt[field]);
  return JSON.stringify(['igit-v5-cypheros-attestation', details.length ? 2 : 1, profile.origin, profile.version, profile.chainId,
    profile.directory, profile.publisher, ...Object.keys(rules).map((field) => receipt[field]), ...details]);
}

export function validatePaymentConfig(payment, offer) {
  paymentAsset(payment);
  if (!validAtomicAmount(payment.amount) ||
      typeof payment.firstBlock !== 'string' || !positive.test(payment.firstBlock) ||
      !address.test(payment.issuer) || !rules.resource.test(offer?.resource) || !recipient.test(offer?.digest) ||
      !Array.isArray(payment.recipients) || payment.recipients.length === 0 ||
      payment.recipients.some((key) => typeof key !== 'string' || !recipient.test(key)) ||
      new Set(payment.recipients).size !== payment.recipients.length) {
    throw new Error('Invalid CypherOS testnet payment configuration');
  }
  return payment;
}
