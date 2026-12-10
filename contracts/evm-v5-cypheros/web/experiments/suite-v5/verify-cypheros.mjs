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

function paymentError(code, message, status = 422, receipt) {
  return Object.assign(new Error(message), { code, status, publicMessage: message, ...(receipt ? { receipt } : {}) });
}

function receiptEvidence(receipt, finalized, canonical) {
  return {
    transaction: receipt.transactionHash,
    block: String(receipt.blockNumber),
    blockHash: receipt.blockHash,
    receiptStatus: receipt.status,
    ...(typeof finalized?.number === 'bigint' ? { finalizedBlock: String(finalized.number) } : {}),
    finalized: typeof finalized?.number === 'bigint' && receipt.blockNumber <= finalized.number,
    ...(canonical === undefined ? {} : { canonical }),
  };
}

function rpcPaymentError(error) {
  if (error?.name === 'TransactionReceiptNotFoundError') {
    return paymentError('PAYMENT_PENDING', 'Payment receipt is pending. Continue the original transaction.', 409);
  }
  for (let current = error, depth = 0; current && depth < 8; current = current.cause, depth++) {
    if (['TimeoutError', 'AbortError', 'WaitForTransactionReceiptTimeoutError'].includes(current.name) ||
        ['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT'].includes(current.code)) {
      return paymentError('PAYMENT_RPC_TIMEOUT', 'Payment RPC timed out. Continue the original transaction.', 504);
    }
  }
  return paymentError('PAYMENT_RPC_UNAVAILABLE', 'Payment RPC is unavailable. Continue the original transaction.', 503);
}

async function paymentRpc(action) {
  try {
    return await action();
  } catch (error) {
    throw rpcPaymentError(error);
  }
}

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
    throw paymentError('PAYMENT_AMOUNT_MISMATCH', 'CypherOS payment output does not match recipient and amount');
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
  const chainId = await paymentRpc(() => client.getChainId());
  if (String(chainId) !== payment.network) throw paymentError('PAYMENT_CHAIN_MISMATCH', 'Payment RPC must use Injective EVM chain 1439.');
  const txReceipt = await paymentRpc(() => client.getTransactionReceipt({ hash: transaction }));
  if (txReceipt.transactionHash !== transaction) {
    throw paymentError('PAYMENT_HASH_MISMATCH', 'Payment receipt transaction hash mismatch.', 422,
      receiptEvidence(txReceipt));
  }
  let finalized;
  try {
    finalized = await paymentRpc(() => client.getBlock({ blockTag: 'finalized' }));
  } catch (error) {
    error.receipt = receiptEvidence(txReceipt);
    throw error;
  }
  const observedReceipt = receiptEvidence(txReceipt, finalized);
  if (typeof finalized.number !== 'bigint' || txReceipt.blockNumber > finalized.number) {
    throw paymentError('PAYMENT_UNFINALIZED', 'CypherOS payment is not a finalized successful testnet transaction yet. Continue the original transaction.', 409, observedReceipt);
  }
  if (txReceipt.blockNumber < BigInt(payment.firstBlock)) {
    throw paymentError('PAYMENT_BLOCK_MISMATCH', 'Payment predates this Release payment configuration.', 422, observedReceipt);
  }
  let block;
  try {
    block = await paymentRpc(() => client.getBlock({ blockNumber: txReceipt.blockNumber }));
  } catch (error) {
    error.receipt = observedReceipt;
    throw error;
  }
  if (block.hash !== txReceipt.blockHash) {
    throw paymentError('PAYMENT_REORG', 'CypherOS receipt block is no longer canonical', 409,
      { ...observedReceipt, canonical: false });
  }
  const confirmedReceipt = { ...observedReceipt, finalized: true, canonical: true };
  if (txReceipt.status !== 'success') {
    throw paymentError('PAYMENT_REVERTED', 'Payment transaction reverted. Continue the original order.', 422, confirmedReceipt);
  }

  try {
  const matches = [];
  for (const log of txReceipt.logs) {
    if (log.address.toLowerCase() !== payment.pool) continue;
    try {
      const { args } = decodeEventLog({ abi: events, data: log.data, topics: log.topics });
      matches.push({ log, args });
    } catch {} // The pool may emit other events in the same transaction.
  }
  if (matches.length !== 1) throw paymentError('PAYMENT_EVENT_MISMATCH', 'Expected one CypherOS transfer event');
  if (payment.currency !== undefined) {
    const asset = paymentAsset(payment);
    const [poolDecimals, assetDecimals] = await Promise.all([asset.pool, asset.asset].map(address => paymentRpc(() => client.readContract({
      address, abi: metadata, functionName: 'decimals', blockNumber: txReceipt.blockNumber,
    }))));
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
    throw paymentError('PAYMENT_AMOUNT_MISMATCH', 'CypherOS transaction must contain exactly one output matching this order recipient and amount');
  }
  const [{ outputIndex, commitment }] = verifiedOutputs;
  const receipt = {
    orderId: order.id, reference: order.reference, buyer: order.buyer, resource: order.resource, digest: order.digest,
    recipient: order.recipient, network: order.network, pool: order.pool, asset: order.asset, amount: order.amount,
    ...denomination(payment),
    commitment, transaction, block: String(txReceipt.blockNumber), blockHash: txReceipt.blockHash,
    finalizedBlock: String(finalized.number), receiptStatus: txReceipt.status, canonical: true,
    logIndex: String(log.logIndex), outputIndex: String(outputIndex),
  };
  validateAttestation(receipt);
  const signature = await issuer.signMessage({ message: paymentMessage(profile, receipt) });
  return { receipt, signature };
  } catch (error) {
    error.receipt ??= confirmedReceipt;
    throw error;
  }
}
