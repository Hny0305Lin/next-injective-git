import { Base8, mulPointEscalar, packPoint, r } from '@zk-kit/baby-jubjub';
import { poseidon4 } from 'poseidon-lite/poseidon4';
import { createPublicClient, decodeEventLog, http, parseAbi } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { cypherosTestnet, denomination, matchesPayment, paymentAsset, paymentMessage, validateAttestation, validatePaymentConfig } from './cypheros.mjs';

const events = parseAbi([
  'event UTXOTransferWithEncryptedValues(uint256[] inputs, uint256[] outputs, uint256 encryptionNonce, uint256[2] ecdhPublicKey, uint256[] encryptedValues, address indexed submitter, bytes data)',
]);
const metadata = parseAbi(['function decimals() view returns (uint8)']);

const inField = (value) => value >= 0n && value < r;
const modulo = (value) => ((value % r) + r) % r;
const nonceLimit = 1n << 128n;

export function privateTransferAddress(scalar) {
  const publicKey = mulPointEscalar(Base8, scalar);
  const packed = Buffer.from(packPoint(publicKey).toString(16).padStart(64, '0'), 'hex');
  return packed.reverse().toString('hex');
}

function verifyOutput({ ecdhPublicKey, encryptionNonce, encryptedValues, outputs }, position, scalar, expected) {
  const encrypted = encryptedValues.slice(position * 4, position * 4 + 4);
  if (encryptionNonce >= nonceLimit || !ecdhPublicKey.every(inField) ||
      encrypted.length !== 4 || !encrypted.every(inField) || !inField(outputs[position])) {
    throw new Error('Invalid CypherOS encrypted output');
  }
  const [x, y] = mulPointEscalar(ecdhPublicKey, scalar);
  const initial = poseidon4([0n, x, y, encryptionNonce + 2n * nonceLimit], 4);
  const [amount, salt, padding] = encrypted.slice(0, 3).map((value, i) => modulo(value - initial[i + 1]));
  const tag = poseidon4([initial[0], ...encrypted.slice(0, 3)], 4)[1];
  const commitment = poseidon4([amount, salt, ...mulPointEscalar(Base8, scalar)]);
  if (padding !== 0n || tag !== encrypted[3] || amount !== expected || commitment !== outputs[position]) {
    throw new Error('CypherOS payment output does not match recipient and amount');
  }
  return '0x' + commitment.toString(16).padStart(64, '0');
}

export async function attestPayment(seller, order, transaction, position,
  client = createPublicClient({ transport: http(cypherosTestnet.rpc, { timeout: 15_000 }) })) {
  const { profile, offer, recipientScalars } = seller;
  const payment = validatePaymentConfig(seller.payment, offer);
  const issuer = privateKeyToAccount(seller.issuerKey);
  if (issuer.address.toLowerCase() !== payment.issuer || order.resource !== offer.resource ||
      order.digest !== offer.digest ||
      !matchesPayment(order, payment, Boolean(seller.sponsorship)) ||
      !payment.recipients.includes(order.recipient)) {
    throw new Error('Order does not match seller payment configuration');
  }

  const scalar = BigInt(recipientScalars[order.recipient]);
  if (scalar <= 0n || scalar >= r || privateTransferAddress(scalar) !== order.recipient) {
    throw new Error('Wrong CypherOS recipient key');
  }
  if (!/^0x[0-9a-f]{64}$/.test(transaction) ||
      (position !== undefined && (!Number.isSafeInteger(position) || position < 0))) {
    throw new Error('Invalid CypherOS transaction or output index');
  }
  const [chainId, txReceipt, finalized] = await Promise.all([
    client.getChainId(), client.getTransactionReceipt({ hash: transaction }), client.getBlock({ blockTag: 'finalized' }),
  ]);
  if (String(chainId) !== payment.network || txReceipt.status !== 'success' || txReceipt.transactionHash !== transaction ||
      !finalized.number || txReceipt.blockNumber > finalized.number || txReceipt.blockNumber < BigInt(payment.firstBlock)) {
    throw new Error('CypherOS payment is not a finalized successful testnet transaction in this experiment');
  }
  const block = await client.getBlock({ blockNumber: txReceipt.blockNumber });
  if (block.hash !== txReceipt.blockHash) throw new Error('CypherOS receipt block is no longer canonical');

  const matches = [];
  for (const log of txReceipt.logs) {
    if (log.address.toLowerCase() !== payment.pool) continue;
    try {
      const { args } = decodeEventLog({ abi: events, data: log.data, topics: log.topics });
      matches.push({ log, args });
    } catch {} // The pool may emit other events in the same transaction.
  }
  if (matches.length !== 1) throw new Error('Expected one CypherOS transfer event');
  if (payment.currency !== undefined) {
    const asset = paymentAsset(payment);
    const [poolDecimals, assetDecimals] = await Promise.all([asset.pool, asset.asset].map(address => client.readContract({
      address, abi: metadata, functionName: 'decimals', blockNumber: txReceipt.blockNumber,
    })));
    if (poolDecimals !== asset.poolDecimals || assetDecimals !== asset.assetDecimals) {
      throw new Error('CypherOS pool or underlying asset precision changed');
    }
  }
  const [{ log, args }] = matches;
  if (args.outputs.length > 10) throw new Error('Unexpected number of CypherOS outputs');
  const candidates = position === undefined
    ? Array.from({ length: args.outputs.length }, (_, index) => index)
    : [position];
  const verifiedOutputs = [];
  for (const outputIndex of candidates) {
    if (outputIndex >= args.outputs.length) continue;
    try {
      verifiedOutputs.push({ outputIndex, commitment: verifyOutput(args, outputIndex, scalar, BigInt(order.amount)) });
    } catch (error) {
      if (position !== undefined) throw error;
    }
  }
  if (verifiedOutputs.length !== 1) {
    throw new Error('CypherOS transaction must contain exactly one output matching this order');
  }
  const [{ outputIndex, commitment }] = verifiedOutputs;
  const receipt = {
    orderId: order.id, reference: order.reference, buyer: order.buyer, resource: order.resource, digest: order.digest,
    recipient: order.recipient, network: order.network, pool: order.pool, asset: order.asset, amount: order.amount,
    ...denomination(payment),
    commitment, transaction, block: String(txReceipt.blockNumber), blockHash: txReceipt.blockHash,
    logIndex: String(log.logIndex), outputIndex: String(outputIndex),
  };
  validateAttestation(receipt);
  const signature = await issuer.signMessage({ message: paymentMessage(profile, receipt) });
  return { receipt, signature };
}
