import { Merkletree, InMemoryDB } from '@iden3/js-merkletree';
import { Base8, inCurve, mulPointEscalar, packPoint, r, subOrder, unpackPoint } from '@zk-kit/baby-jubjub';
import { EdDSAPoseidon, packSignature } from '@zk-kit/eddsa-poseidon';
import { poseidon3 } from 'poseidon-lite/poseidon3';
import { poseidon4 } from 'poseidon-lite/poseidon4';
import { groth16 } from 'snarkjs';
import { createPublicClient, defineChain, encodeAbiParameters, encodeFunctionData, getAddress, hexToBytes, http, parseAbi, toHex } from 'viem';
import { cypherosTestnet, paymentAsset } from './cypheros.mjs';
import { decode, encode, hash } from './reader.mjs';
import { proofFiles } from './release-proof-artifacts.mjs';
import { ReleaseIssue, releaseStep } from './release-errors.mjs';

const indexer = 'https://testnet.cypheros.injective.tech';
const chain = defineChain({ id: 1439, name: 'Injective EVM Testnet', nativeCurrency: {
  name: 'Injective', symbol: 'INJ', decimals: 18,
}, rpcUrls: { default: { http: [cypherosTestnet.rpc] } } });
const client = createPublicClient({ chain, transport: http(undefined, { timeout: 15_000 }), pollingInterval: 2500 });
const abi = parseAbi([
  'function balanceOf(address owner) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function deposit() payable',
  'function deposit(uint256 amount, uint256[] outputs, bytes proof, bytes data)',
  'function getRoot() view returns (uint256)',
  'function transfer(uint256[] inputs, uint256[] outputs, bytes proof, bytes data)',
]);
const uint = { type: 'uint256' };
const proofType = { type: 'tuple', components: [{ type: 'uint256[2]' }, { type: 'uint256[2][2]' }, { type: 'uint256[2]' }] };
const random = (length) => crypto.getRandomValues(new Uint8Array(length));
const asBigInt = (bytes) => BigInt(toHex(bytes));
const littleEndian = (number) => hexToBytes(toHex(number, { size: 32 })).reverse();
const nonceLimit = 1n << 128n;
const inField = (n) => n >= 0n && n < r;
const mod = (n) => (n + r) % r;
const nonzeroKey = (point) => point.every(inField) && point[0] !== 0n && inCurve(point) &&
  mulPointEscalar(point, subOrder)[0] === 0n;
const packedAddress = (point) => toHex(littleEndian(packPoint(point))).slice(2);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function paymentIdentity(profile, order, identity) {
  // A domain-separated payment key can be recovered from the original reading key.
  const privateBytes = decode(identity.privateKey);
  try {
    const key = await crypto.subtle.importKey('raw', privateBytes, { name: 'HKDF' }, false, ['deriveBits']);
    const info = new TextEncoder().encode(JSON.stringify(['igit-cypheros-checkout', 1, profile.chainId,
      profile.directory, order.buyer]));
    const seed = new Uint8Array(await crypto.subtle.deriveBits({
      name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info,
    }, key, 256));
    try {
      const scalar = asBigInt(seed) % (subOrder - 1n) + 1n;
      return { scalar, point: mulPointEscalar(Base8, scalar) };
    } finally { seed.fill(0); }
  } finally { privateBytes.fill(0); }
}

async function indexRequest(path, options = {}) {
  const response = await fetch(indexer + '/v1/' + path, {
    cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(20_000), ...options,
  });
  if (!response.ok) throw Object.assign(new Error('CypherOS request failed'), { status: response.status });
  return response.json();
}

async function* indexPages(pool, kind, from = 0) {
  const [key, position] = kind === 'commitments' ? ['cmms', 'o'] : ['sps', 'i'];
  let cursor = [from, 0, 0];
  for (let page = 0; page < 100; page++) {
    const params = new URLSearchParams({ contract: getAddress(pool), limit: '1000',
      after_block: cursor[0], after_log: cursor[1], ['after_' + (position === 'o' ? 'output' : 'input')]: cursor[2] });
    const rows = (await releaseStep('POOL-INDEX', () => indexRequest(kind + '?' + params)))[key];
    if (!Array.isArray(rows) || rows.length > 1000) throw new Error('CypherOS 索引响应无效。');
    yield rows;
    if (rows.length < 1000) return;
    const last = rows.at(-1);
    const next = [last.bn, last.li, last[position + 'i']];
    if (!next.every(Number.isSafeInteger) || next.every((n, i) => n === cursor[i])) {
      throw new Error('CypherOS 索引分页异常。');
    }
    cursor = next;
  }
  throw new Error('CypherOS 索引扫描超时，请稍后重试。');
}

export async function findPayment(pool, commitment, from) {
  for await (const rows of indexPages(pool, 'commitments', from)) {
    const row = rows.find(row => row.cmm === commitment);
    if (row && /^0x[0-9a-f]{64}$/.test(row.tx)) return row.tx;
  }
}

function cipherState(peer, scalar, nonce) {
  const shared = mulPointEscalar(peer, scalar);
  return poseidon4([0n, ...shared, nonce + 2n * nonceLimit], 4);
}

function openNote(key, point, nonce, ciphertext, commitment) {
  if (nonce < 0n || nonce >= nonceLimit || !point.every(inField) || !inCurve(point) ||
      ciphertext.length !== 4 || !ciphertext.every(inField)) return;
  const initial = cipherState(point, key.scalar, nonce);
  const [value, salt, padding] = ciphertext.slice(0, 3).map((n, i) => mod(n - initial[i + 1]));
  if (padding === 0n && value > 0n && poseidon4([initial[0], ...ciphertext.slice(0, 3)], 4)[1] === ciphertext[3] &&
      poseidon4([value, salt, ...key.point]) === commitment) {
    return { commitment, value, salt, nullifier: poseidon3([value, salt, key.scalar]).toString() };
  }
}

function readNote(row, commitment, key) {
  if (row.enc && row.epk?.length === 2 && row.ev?.length === 4) {
    return openNote(key, row.epk.map(BigInt), BigInt(row.non), row.ev.map(BigInt), commitment);
  }
  const data = row.d;
  if (row.e !== 'UTXOMint' || !/^0x5a31[0-9a-f]+$/i.test(data ?? '')) return;
  const count = parseInt(data.slice(6, 10), 16);
  if (count > 10 || data.length !== 10 + count * 448) return;
  for (let i = 0; i < count; i++) {
    const offset = 10 + i * 448;
    const [x, y, nonce, ...encrypted] = Array.from({ length: 7 }, (_, j) =>
      BigInt('0x' + data.slice(offset + j * 64, offset + (j + 1) * 64)));
    const note = openNote(key, [x, y], nonce, encrypted, commitment);
    if (note) return note;
  }
}

export async function scanPool(pool, key, check = () => {}) {
  const target = getAddress(pool);
  const tree = new Merkletree(new InMemoryDB(new Uint8Array()), true, 64);
  const commitments = new Set();
  const notes = [];
  for await (const rows of indexPages(pool, 'commitments')) {
    check();
    for (const row of rows) {
      const commitment = BigInt(row.cmm);
      if (!inField(commitment)) throw new Error('CypherOS 承诺无效。');
      if (commitment === 0n || commitments.has(commitment)) continue;
      commitments.add(commitment);
      await tree.add(commitment, commitment);
      const note = readNote(row, commitment, key);
      if (note) notes.push(note);
    }
  }
  const root = await tree.root();
  if (root.bigInt() !== await releaseStep('POOL-RPC', () => client.readContract({ address: target, abi, functionName: 'getRoot' }))) {
    throw new ReleaseIssue('POOL-INDEX-ROOT', 'CypherOS 索引还未追上链上状态。请稍后继续原订单。');
  }
  if (!notes.length) return { tree, root, notes };
  const spent = new Set();
  for await (const rows of indexPages(pool, 'spends')) {
    check();
    for (const row of rows) spent.add(row.cmm);
  }
  return { tree, root, notes: notes.filter(note => !spent.has(note.nullifier))
    .sort((a, b) => a.value === b.value ? 0 : a.value > b.value ? -1 : 1) };
}

function makeNote(value, point) {
  const salt = asBigInt(random(32)) % r;
  return { value, point, salt, commitment: poseidon4([value, salt, ...point]) };
}

async function prove(circuit, input, update, proofBase = new URL('./proof/', document.baseURI)) {
  update('正在生成 CypherOS 零知识证明…');
  const [wasm, zkey] = await releaseStep('PROOF-ARTIFACTS', () => Promise.all(proofFiles[circuit].map(async ([name, length, digest]) => {
    const response = await fetch(new URL(name, proofBase), {
      credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(90_000),
    });
    if (!response.ok) throw Object.assign(new Error('Proof download failed'), { status: response.status });
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length !== length || await hash(bytes) !== digest) {
      throw new ReleaseIssue('PROOF-ARTIFACTS-INTEGRITY', 'CypherOS 证明文件校验失败。请刷新页面，载入原读取密钥后继续。');
    }
    return bytes;
  })));
  const stage = circuit === 'deposit' ? 'DEPOSIT-PROOF' : 'TRANSFER-PROOF';
  const { proof, publicSignals } = await releaseStep(stage, () =>
    groth16.fullProve(input, wasm, zkey, undefined, undefined, { singleThread: true }));
  const [a, b, c] = [proof.pi_a, proof.pi_b, proof.pi_c];
  const points = [a.slice(0, 2).map(BigInt), b.slice(0, 2).map(row => row.slice().reverse().map(BigInt)), c.slice(0, 2).map(BigInt)];
  return { points, signals: publicSignals.map(BigInt) };
}

const outputInputs = (notes) => ({
  outputCommitments: notes.map(note => note.commitment), outputValues: notes.map(note => note.value),
  outputSalts: notes.map(note => note.salt), outputOwnerPublicKeys: notes.map(note => note.point),
});

export async function preparePayment(order, key, pool, update, proofBase) {
  const amount = BigInt(order.amount);
  const { tree, root, notes } = pool;
  const inputs = notes.slice(0, 2);
  const total = inputs.reduce((sum, note) => sum + note.value, 0n);
  if (total < amount) return;
  const recipient = unpackPoint(asBigInt(hexToBytes('0x' + order.recipient).reverse()));
  if (!recipient || !nonzeroKey(recipient)) throw new Error('CypherOS 收款地址无效。');
  const enabled = [1n, inputs.length === 2 ? 1n : 0n];
  if (inputs.length === 1) inputs.push(makeNote(0n, key.point));
  const nullifiers = inputs.map((note, i) => enabled[i] ? BigInt(note.nullifier) : 0n);
  const merkleProof = await Promise.all(inputs.map(async (note) =>
    (await tree.generateCircomVerifierProof(note.commitment, root)).siblings.slice(0, 64).map(node => node.bigInt())));
  const outputs = [makeNote(amount, recipient), makeNote(total - amount, key.point)];
  const nonce = asBigInt(random(16));
  const ephemeral = asBigInt(random(32)) % (subOrder - 1n) + 1n;
  const { points, signals } = await prove('anon_enc_nullifier', {
    nullifiers, inputCommitments: inputs.map(note => note.commitment), inputValues: inputs.map(note => note.value),
    inputSalts: inputs.map(note => note.salt), inputOwnerPrivateKey: key.scalar, enabled,
    ...outputInputs(outputs), encryptionNonce: nonce, ecdhPrivateKey: ephemeral, root: root.bigInt(), merkleProof,
  }, update, proofBase);
  const proof = encodeAbiParameters([uint, uint, { type: 'uint256[2]' }, { type: 'uint256[]' }, proofType],
    [root.bigInt(), nonce, signals.slice(0, 2), signals.slice(2, 10), points]);
  const commitments = outputs.map(note => note.commitment);
  const submitter = await relayerStatus();
  update('正在链上预检 CypherOS 私密付款…');
  await releaseStep('TRANSFER-RPC', () => client.simulateContract({
    address: order.pool, account: getAddress(submitter), abi, functionName: 'transfer',
    args: [nullifiers, commitments, proof, '0x'],
  }));
  return { contract: getAddress(order.pool), nullifiers: nullifiers.map(String), outputs: commitments.map(String), proof, data: '0x' };
}

export async function relayerStatus() {
  const { submitter, funded, evm_chain_id: chainId } = await releaseStep('RELAYER-STATUS', () => indexRequest('relayer'));
  if (!funded || chainId !== chain.id || !/^0x[0-9a-f]{40}$/i.test(submitter ?? '')) {
    throw new ReleaseIssue('RELAYER-STATUS-UNAVAILABLE', 'CypherOS 测试网中继暂不可用。请稍后继续原订单。');
  }
  return getAddress(submitter.toLowerCase());
}

export async function submitPayment(payload) {
  const key = new EdDSAPoseidon(random(32));
  const utf8 = new TextEncoder();
  const json = (value) => encode(utf8.encode(JSON.stringify(value)));
  const iat = Math.floor(Date.now() / 1000);
  const token = json({ alg: 'EdDSA-BJJ', typ: 'JWT' }) + '.' +
    json({ sub: packedAddress(key.publicKey), aud: 'zeto-indexer.cypheros.testnet', iat,
      exp: iat + 300, jti: toHex(random(16)).slice(2), scope: 'relayer:submit' });
  const digest = asBigInt(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8.encode(token)))) % r;
  const response = await releaseStep('RELAYER-SUBMIT', () => indexRequest('relayer/transfers', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json',
      Authorization: 'Bearer ' + token + '.' + encode(packSignature(key.signMessage(digest))) },
    body: JSON.stringify(payload),
  }));
  const transaction = response.tx_hash ?? response.txHash;
  if (!/^0x[0-9a-f]{64}$/.test(transaction ?? '')) {
    throw new ReleaseIssue('RELAYER-SUBMIT-PENDING', '正在等待 CypherOS 中继回执。请继续原订单查询这笔付款。');
  }
  return transaction;
}

function encryptDeposit(key, note) {
  const ephemeral = asBigInt(random(32)) % (subOrder - 1n) + 1n;
  const nonce = asBigInt(random(16));
  const initial = cipherState(key.point, ephemeral, nonce);
  const ciphertext = [note.value, note.salt, 0n].map((n, i) => (n + initial[i + 1]) % r);
  return [...mulPointEscalar(Base8, ephemeral), nonce, ...ciphertext, poseidon4([initial[0], ...ciphertext], 4)[1]];
}

export async function prepareDeposit(key, amount, update, proofBase) {
  const notes = [makeNote(amount, key.point), makeNote(0n, key.point)];
  const { points } = await prove('deposit', outputInputs(notes), update, proofBase);
  const data = '0x5a310002' + notes.flatMap(note => encryptDeposit(key, note))
    .map(value => toHex(value, { size: 32 }).slice(2)).join('');
  return { commitment: String(notes[0].commitment), args: [amount, notes.map(note => note.commitment),
    encodeAbiParameters([proofType], [points]), data] };
}

export async function fundingStep(order, wallet, amount) {
  const { asset, pool, currency } = paymentAsset(order);
  const balance = await releaseStep('FUNDING-RPC', () =>
    client.readContract({ address: asset, abi, functionName: 'balanceOf', args: [wallet.address] }));
  if (balance < amount) {
    if (currency !== 'WINJ') throw new Error('测试网钱包的付款代币余额不足。');
    return { address: asset, functionName: 'deposit', args: [], value: amount - balance };
  }
  const allowance = await releaseStep('FUNDING-RPC', () =>
    client.readContract({ address: asset, abi, functionName: 'allowance', args: [wallet.address, pool] }));
  if (allowance < amount) return { address: asset, functionName: 'approve', args: [pool, amount] };
}

export async function sendFunding(wallet, tx, check, beforeSend = () => {}) {
  const { address, functionName, args, value } = tx;
  const data = encodeFunctionData({ abi, functionName, args });
  const [gas, price] = await releaseStep('FUNDING-RPC', () => Promise.all([
    client.estimateGas({ account: wallet.address, to: address, data, value }),
    client.getGasPrice(),
  ]));
  await wallet.verifyAccount();
  check();
  await beforeSend();
  check();
  const transaction = await releaseStep('WALLET-FUNDING', () => wallet.sendTransaction({
    from: wallet.address, to: address, data, value: toHex(value ?? 0n), gas: toHex(gas * 12n / 10n),
    gasPrice: toHex(price > 160000000n ? price : 160000000n), type: '0x0', chainId: '0x59f',
  }));
  if (!/^0x[0-9a-f]{64}$/.test(transaction ?? '')) throw new Error('钱包尚未返回交易哈希。');
  return transaction;
}

export const getPaymentBlock = async () => Number(await releaseStep('CHAIN-CONFIRM', () => client.getBlockNumber()));

export async function confirmPayment(transaction, check) {
  const receipt = await releaseStep('CHAIN-CONFIRM', () => client.waitForTransactionReceipt({
    hash: transaction, timeout: 75_000, checkReplacement: false,
  }));
  if (receipt.status !== 'success') return false;
  for (let i = 0; i < 20; i++) {
    check();
    const { number } = await releaseStep('CHAIN-CONFIRM', () => client.getBlock({ blockTag: 'finalized' }));
    if (number >= receipt.blockNumber) {
      const block = await releaseStep('CHAIN-CONFIRM', () => client.getBlock({ blockNumber: receipt.blockNumber }));
      if (block.hash === receipt.blockHash) return true;
      throw new ReleaseIssue('CHAIN-CONFIRM-REORG', '交易区块已变化，请继续原订单重新查询。');
    }
    await pause(2500);
  }
  throw new ReleaseIssue('CHAIN-CONFIRM-PENDING', '交易正在等待最终确认。请稍后继续原订单查询。');
}
