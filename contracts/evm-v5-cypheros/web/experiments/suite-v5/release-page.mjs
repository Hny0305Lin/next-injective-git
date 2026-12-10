import { formatUnits, verifyMessage } from 'viem';
import { authorize, decode, encryptionIdentity, keyAlgorithm, openResource, post, publisherMessage } from './reader.mjs';
import { cypherosTestnet, matchesPayment, paymentAsset, validAtomicAmount } from './cypheros.mjs';
import { releaseOrderID, settlementMessage } from './paid-profile.mjs';
import { ReleaseIssue, releaseStep, walletErrorCode } from './release-errors.mjs';
import { browserSigner, downloadJSON, fetchJSON, loadIdentity } from './wallet-browser.mjs';

const el = (id) => document.getElementById(id);
const status = el('status');
const buttons = ['checkout', 'generate', 'order', 'settle', 'read', 'list-recovery', 'recover-key'].map(el);
let profile;
let release;
let identity;
let order;
let recoveryWallet;
let objectURL;
let working = false;
let generation = 0;
let switchingNetwork = false;
let connectingWallet = false;
let activeRequestId;
const readingKeyMarker = () => ['igit-v5-release-key', profile.directory, release.resource].join(':');

function setBusy(value) {
  working = value;
  buttons.forEach(button => button.disabled = value);
  el('order').disabled ||= !identity;
  el('settle').disabled ||= !order || Boolean(order.grantId) || !identity || !el('transaction').value.trim();
  el('read').disabled ||= !identity || !order?.grantId;
  el('list-recovery').disabled ||= !identity;
  el('recover-key').disabled ||= !identity || !recoveryWallet || !el('recovery-order').value ||
    (!el('recovery-payment').hidden && !el('recovery-transaction').value.trim());
  for (const id of ['key-file', 'transaction', 'recovery-order', 'recovery-transaction']) el(id).disabled = value;
}

function clearRecovery() {
  recoveryWallet = undefined;
  el('recovery-orders').hidden = true;
  el('recovery-order').replaceChildren();
  el('recovery-payment').hidden = true;
  el('recovery-transaction').value = '';
}

function clearDownload() {
  if (objectURL) URL.revokeObjectURL(objectURL);
  objectURL = undefined;
  el('download-release').removeAttribute('href');
  el('download-release').hidden = true;
}

function showOrder(value) {
  order = value;
  el('transaction').value = value?.transaction ?? '';
  el('payment-details').hidden = !value || Boolean(value.grantId);
  el('checkout').textContent = value?.grantId ? '读取并下载' : value ? '继续结账' : '付款并解锁';
  const receipt = value?.receipt;
  const paymentReceipt = value?.paymentReceipt;
  el('receipt-order').textContent = value?.id ?? '';
  el('receipt-transaction').textContent = receipt?.transaction ?? paymentReceipt?.transaction ?? value?.transaction ?? '';
  const paymentState = value?.status === 'settled' || value?.grantId
    ? '付款已核验，下载授权已生成。'
    : value?.status === 'confirmed' ? '付款已最终确认，正在恢复下载授权。'
      : value?.status === 'reverted' ? '原付款交易已回滚，可继续原订单。'
        : value?.status === 'rejected' ? '付款与订单要求不匹配，未生成下载授权。'
          : paymentReceipt?.finalized === false
            ? `已观察到区块 ${paymentReceipt.block}，等待最终确认区块超过该区块。当前最终区块 ${paymentReceipt.finalizedBlock ?? '未知'}。`
            : value?.transaction ? '原付款交易已记录，等待链上验款。' : '';
  el('payment-state').textContent = paymentState + (value?.paymentCode ? ` 排查码 ${value.paymentCode}` : '');
  el('receipt-block').textContent = receipt?.block ?? '';
  el('payment-receipt').hidden = !receipt && !paymentReceipt && !value?.transaction;
  if (!value) return;
  el('recipient').textContent = 'CypherOS 私密收款地址 ' + value.recipient;
  el('order-id').textContent = '订单 ' + value.id;
}

function operation(callback) {
  return async () => {
    if (working) return;
    setBusy(true);
    activeRequestId = crypto.randomUUID();
    const active = generation;
    const check = () => {
      if (active !== generation) throw new Error('钱包地址或网络已变化');
    };
    try {
      await callback(check);
    } catch (error) {
      if (active === generation) {
        const message = error?.message ?? '操作未完成。请继续原订单。';
        const code = error?.code ?? (error?.name && error.name !== 'Error' ? 'CHECKOUT-ERROR' : 'CLIENT-ERROR');
        const stage = error?.stage ?? (error instanceof ReleaseIssue
          ? error.code.split('-').slice(0, 2).join('-') : 'client-checkout');
        status.textContent = message + '\n排查码 ' + code + '\n阶段 ' + stage +
          '\nRequest ID ' + (error?.requestId ?? activeRequestId);
      }
    } finally {
      activeRequestId = undefined;
      setBusy(false);
    }
  };
}

function walletChanged() {
  generation++;
  clearDownload();
  showOrder(undefined);
  clearRecovery();
  status.textContent = '钱包地址或网络已变化。请确认当前钱包和读取密钥。';
  setBusy(working);
}

function validateOrder(value) {
  const payment = value.currency === undefined && release.currency === 'WINJ'
    ? { ...value, currency: 'WINJ', assetDecimals: 18, poolDecimals: 4 }
    : value;
  if (value.resource !== release.resource || value.digest !== release.digest || !matchesPayment(payment, release) ||
      !/^0x[0-9a-f]{40}$/.test(value.buyer) || !/^[0-9a-f]{64}$/.test(value.recipient) ||
      !releaseOrderID.test(value.id)) {
    throw new Error('订单与当前固定 Release 不匹配');
  }
  if (!identity || value.publicKey !== identity.publicKey) throw new Error('请先载入创建订单时的读取密钥');
  return payment;
}

async function generateKey(check) {
  status.textContent = '正在生成读取密钥…';
  const generated = await encryptionIdentity();
  check();
  identity = undefined;
  localStorage.setItem(readingKeyMarker(), 'saved');
  el('key-file').value = '';
  showOrder(undefined);
  clearRecovery();
  clearDownload();
  downloadJSON(generated, 'igit-v5-reading-key.json');
  el('release-data').open = true;
  status.textContent = '读取密钥已生成。请重新选择下载的文件，确认保存后再继续。';
}

async function findOrder(wallet, check) {
  status.textContent = '请在钱包中确认订单。';
  const created = await releaseStep('ORDER-SERVICE', () => authorize(profile, {
    ...wallet,
    signMessage: (request) => releaseStep('ORDER-SIGN', () => wallet.signMessage(request)),
  }, identity, release.resource, 'order', { requestId: activeRequestId }));
  await wallet.verifyAccount();
  check();
  const current = validateOrder(created);
  if (current.buyer !== wallet.address.toLowerCase()) throw new Error('订单的买家钱包不匹配');
  showOrder(current);
  return current;
}

async function verifyPayment(wallet, current, transaction, check, recordOnly = false) {
  status.textContent = '请在钱包中确认验款。';
  const signature = await releaseStep('SETTLE-SIGN', () => wallet.signMessage({ message: settlementMessage(profile, current, transaction) }));
  check();
  status.textContent = '正在核验链上付款…';
  const grant = await releaseStep('SETTLE-SERVICE', () => post(profile, recordOnly ? 'payment-submitted' : 'settle-cypheros',
    { orderId: current.id, transaction, signature }, activeRequestId));
  await wallet.verifyAccount();
  check();
  return grant;
}

async function settleOrder(wallet, current, transaction, check) {
  const grant = await verifyPayment(wallet, current, transaction, check);
  showOrder({ ...current, ...grant });
  status.textContent = '付款已核验，可以签名解密 Release。';
}

async function readRelease(wallet, check, automatic = false) {
  clearDownload();
  status.textContent = '请在钱包中确认读取 Release。';
  const { manifest, payload } = await releaseStep('RELEASE-READ', () => openResource(profile, {
    ...wallet,
    signMessage: (request) => releaseStep('READ-SIGN', () => wallet.signMessage(request)),
  }, identity, release.resource, { publication: release, requestId: activeRequestId }));
  await wallet.verifyAccount();
  check();
  if (manifest.kind !== 'source-tar') throw new Error('Release 内容类型无效');
  objectURL = URL.createObjectURL(new Blob([payload], { type: 'application/x-tar' }));
  const link = el('download-release');
  link.href = objectURL;
  link.download = release.filename;
  link.hidden = false;
  if (automatic) link.click();
  status.textContent = '已验签并解密固定 Release。SHA-256 ' + manifest.plaintext.sha256;
}

async function checkout(wallet, current, check) {
  if (current.grantId) return readRelease(wallet, check, true);
  if (!navigator.locks) throw new Error('请用支持 Web Locks 的 Chrome 或其他新版浏览器结账。');
  const payments = await releaseStep('PAYMENT-LOAD', () => import('./release-payment.mjs'));
  const fundingKey = ['igit-cypheros', profile.chainId, profile.directory, current.buyer].join(':');
  const journalKey = fundingKey + ':' + current.id;
  const update = (message) => { check(); status.textContent = message; };

  await navigator.locks.request(fundingKey, { ifAvailable: true }, async (lock) => {
    if (!lock) throw new Error('此钱包正在另一标签页结账，请回到该标签页继续。');
    await wallet.verifyAccount();
    check();
    current = await findOrder(wallet, check);
    if (current.grantId) return readRelease(wallet, check, true);
    if (current.transaction && current.status !== 'reverted') {
      await settleOrder(wallet, current, current.transaction, check);
      return readRelease(wallet, check, true);
    }

    const recover = async (key) => {
      const entry = JSON.parse(localStorage.getItem(key));
      if (!entry) return;
      if (!entry.transaction && entry.commitment) {
        update('正在查询已提交的付款或存入交易…');
        for (let i = 0; i < 8 && !entry.transaction; i++) {
          check();
          entry.transaction = await payments.findPayment(current.pool, entry.commitment, entry.block);
          if (!entry.transaction) await new Promise(resolve => setTimeout(resolve, 2500));
        }
      }
      if (!entry.transaction && key === journalKey && entry.payload) {
        await wallet.verifyAccount();
        check();
        update('正在使用原证明继续查询和提交付款…');
        // Reusing the same inputs and outputs cannot spend a second time.
        entry.transaction = await payments.submitPayment(entry.payload);
      }
      if (!entry.transaction) throw new ReleaseIssue('CHAIN-CONFIRM-PENDING', '交易仍在确认中。稍后点击「继续结账」查询原交易。');
      delete entry.payload;
      localStorage.setItem(key, JSON.stringify(entry));
      if (key === journalKey && !entry.recorded) {
        await verifyPayment(wallet, current, entry.transaction, check, true);
        entry.recorded = true;
        localStorage.setItem(key, JSON.stringify(entry));
      }
      update('正在等待链上最终确认…');
      if (!await payments.confirmPayment(entry.transaction, check)) {
        localStorage.removeItem(key);
        throw new ReleaseIssue('CHAIN-CONFIRM-REVERT', '交易已在链上回滚。可以继续原订单重试。');
      }
      return entry;
    };

    const finish = async () => {
      const entry = await recover(journalKey);
      await settleOrder(wallet, current, entry.transaction, check);
      await readRelease(wallet, check, true);
    };
    if (localStorage.getItem(journalKey)) return finish();
    const stepsJournal = fundingKey + ':funding';
    const depositJournal = journalKey + ':deposit';
    if (await recover(stepsJournal)) localStorage.removeItem(stepsJournal);
    let deposited = await recover(depositJournal);

    const amount = BigInt(current.amount);
    const displayAmount = formatUnits(amount, current.assetDecimals) + ' ' + current.currency;
    await wallet.verifyAccount();
    update('正在查询可用的 CypherOS 私密余额…');
    const key = await payments.paymentIdentity(profile, current, identity);
    let pool = await payments.scanPool(current.pool, key, check);
    const available = (state) => state.notes.slice(0, 2).reduce((sum, note) => sum + note.value, 0n);
    const awaitDeposit = async () => {
      update('正在等待 CypherOS 索引存入的余额…');
      for (let i = 0; i < 6; i++) {
        try {
          if (await payments.findPayment(current.pool, deposited.commitment, deposited.block)) {
            const scanned = await payments.scanPool(current.pool, key, check);
            const { proof } = await scanned.tree.generateProof(BigInt(deposited.commitment), scanned.root);
            if (proof.existence) {
              if (!scanned.notes.some(note => note.commitment === BigInt(deposited.commitment))) {
                throw new ReleaseIssue('SHIELD-NOTE-UNAVAILABLE',
                  '入池已确认，但当前读取密钥尚未找到可用的入池余额。请保留原密钥和浏览器数据，继续查询原入池记录。');
              }
              localStorage.removeItem(depositJournal);
              return scanned;
            }
          }
        } catch (error) {
          check();
          if ((error instanceof ReleaseIssue && error.code === 'SHIELD-NOTE-UNAVAILABLE') || i === 5) throw error;
        }
        await new Promise(resolve => setTimeout(resolve, 2500));
        check();
      }
      throw new ReleaseIssue('POOL-INDEX-PENDING', '入池已确认，CypherOS 索引正在同步。稍后点击「继续结账」查询原入池记录。');
    };
    if (deposited) pool = await awaitDeposit();
    const missing = available(pool) >= amount ? 0n : amount - (pool.notes[0]?.value ?? 0n);
    const details = missing > 0n ? '\n本页会先引导你用钱包存入 ' + formatUnits(missing, current.assetDecimals) +
      ' ' + current.currency + '（Shield），可能需要确认包装 INJ 和代币授权。' : '';
    await wallet.verifyAccount();
    check();
    if (!globalThis.confirm('在 Injective 测试网支付 ' + displayAmount + ' 解锁当前 Release？' + details +
      '\n若已在 CypherOS 付款，请取消并在恢复订单中核验原交易。')) {
      update('已取消付款。原订单可继续使用。');
      return;
    }
    update('正在检查 CypherOS 中继…');
    await payments.relayerStatus();
    if (missing > 0n) {
      const deposit = await payments.prepareDeposit(key, missing, update);
      for (let i = 0; i < 2; i++) {
        const step = await payments.fundingStep(current, wallet, missing);
        if (!step) break;
        update(step.functionName === 'approve' ? '请在钱包中确认代币授权。' : '请在钱包中确认把 INJ 包装为 WINJ。');
        const pendingFunding = { uncertain: true };
        let transaction;
        try {
          transaction = await payments.sendFunding(wallet, step, check, () => {
            localStorage.setItem(stepsJournal, JSON.stringify(pendingFunding));
          });
        } catch (error) {
          if (walletErrorCode(error) === 4001) localStorage.removeItem(stepsJournal);
          throw error;
        }
        localStorage.setItem(stepsJournal, JSON.stringify({ transaction }));
        await recover(stepsJournal);
        localStorage.removeItem(stepsJournal);
      }
      update('请在钱包中确认存入 CypherOS 私密余额。');
      const pending = { commitment: deposit.commitment };
      try {
        pending.transaction = await payments.sendFunding(wallet, {
          address: current.pool, functionName: 'deposit', args: deposit.args,
        }, check, async () => {
          pending.block = await payments.getPaymentBlock();
          check();
          localStorage.setItem(depositJournal, JSON.stringify(pending));
        });
      } catch (error) {
        if (walletErrorCode(error) === 4001 && pending.block !== undefined) localStorage.removeItem(depositJournal);
        throw error;
      }
      localStorage.setItem(depositJournal, JSON.stringify(pending));
      deposited = await recover(depositJournal);
      pool = await awaitDeposit();
    }

    const payload = await payments.preparePayment(current, key, pool, update);
    if (!payload) throw new Error('CypherOS 可用余额不足，请稍后继续结账。');
    const block = await payments.getPaymentBlock();
    update('正在提交 CypherOS 私密付款…');
    await wallet.verifyAccount();
    check();
    const pending = { commitment: payload.outputs[0], block, payload };
    localStorage.setItem(journalKey, JSON.stringify(pending));
    try {
      pending.transaction = await payments.submitPayment(payload);
      delete pending.payload;
      localStorage.setItem(journalKey, JSON.stringify(pending));
    } catch (error) {
      update('中继暂未确认接收，正在查询原付款…');
      pending.transaction = await payments.findPayment(current.pool, pending.commitment, pending.block);
      if (!pending.transaction) throw error;
      delete pending.payload;
      localStorage.setItem(journalKey, JSON.stringify(pending));
    }
    await finish();
  });
}

try {
  const bootstrap = el('suite-v5-bootstrap').textContent.trim();
  if (bootstrap) {
    ({ profile, release } = JSON.parse(bootstrap));
  } else {
    [profile, release] = await Promise.all([
      fetchJSON('/api/suite-v5/profile'),
      fetchJSON('/api/suite-v5/catalog').then(value => value.release),
    ]);
  }
  const api = new URL(profile.origin);
  const local = api.protocol === 'http:' && api.hostname === '127.0.0.1' && api.port && api.origin === location.origin;
  const embeddedOrigin = document.referrer ? new URL(document.referrer).origin : '';
  const publicSite = api.protocol === 'https:' && profile.webOrigin === embeddedOrigin &&
    /^https:\/\/[0-9a-f]{32}\.r2\.cloudflarestorage\.com$/.test(profile.objectOrigin ?? '');
  if (profile.version !== 5 || profile.chainId !== 1439 || api.origin !== profile.origin || (!local && !publicSite)) {
    throw new Error('Suite v5 服务来源或测试网配置无效');
  }
  if (!/^0x[0-9a-f]{40}$/.test(profile.directory) || !/^0x[0-9a-f]{40}$/.test(profile.publisher)) {
    throw new Error('Suite v5 Directory 或发布者地址无效');
  }
  if (release?.kind !== 'fixed-release' || !/^[a-f0-9]{32}$/.test(release.resource) ||
      !/^[a-f0-9]{64}$/.test(release.digest) || release.digest !== release.manifest?.sha256 ||
      !/^[A-Za-z0-9._-]{1,100}$/.test(release.filename) || !validAtomicAmount(release.amount)) {
    throw new Error('Suite v5 固定 Release 清单或价格无效');
  }
  if (profile.apiBase) {
    const expected = new URLSearchParams(location.search);
    if (expected.get('resource') !== release.resource || expected.get('digest') !== release.digest) {
      throw new Error('Release 已变化，请刷新仓库页后重试。');
    }
  }
  if (release.binding?.schema !== 1 || release.binding.chainId !== profile.chainId ||
      release.binding.directory?.toLowerCase() !== profile.directory.toLowerCase() ||
      !/^0x[a-f0-9]{64}$/.test(release.binding.repositoryId ?? '') ||
      !/^[a-f0-9]{40}$/.test(release.binding.sourceCommit ?? '') || !Array.isArray(release.binding.files) ||
      release.binding.files.length < 1) {
    throw new Error('Suite v5 固定 Release 仓库绑定无效');
  }
  if (!await verifyMessage({ address: profile.publisher, signature: release.signature,
    message: publisherMessage(profile, release.resource, release.manifest, release.binding) })) {
    throw new Error('Suite v5 固定 Release 发布者签名无效');
  }
  const asset = paymentAsset(release);
  el('title').textContent = release.title;
  el('description').textContent = release.description;
  el('price').textContent = formatUnits(BigInt(release.amount), asset.assetDecimals) + ' ' + asset.currency + ' · Injective EVM 测试网';
  el('release-data').hidden = false;

  globalThis.ethereum?.on?.('accountsChanged', () => {
    if (!connectingWallet) walletChanged();
  });
  globalThis.ethereum?.on?.('chainChanged', (id) => {
    if (!switchingNetwork || Number(id) !== profile.chainId) walletChanged();
  });
  el('checkout').onclick = operation(async (check) => {
    if (!identity && localStorage.getItem(readingKeyMarker())) {
      el('release-data').open = true;
      throw new Error('请先选择此前下载的读取密钥文件，继续原订单。');
    }
    if (!globalThis.ethereum) throw new ReleaseIssue('WALLET-CONNECT-MISSING', '请打开支持 EVM 钱包的浏览器，连接钱包后继续。');
    await releaseStep('WALLET-NETWORK', connectCheckout);
    check();
    let wallet;
    connectingWallet = true;
    try {
      wallet = await releaseStep('WALLET-CONNECT', () => browserSigner(profile));
    } finally {
      connectingWallet = false;
    }
    check();
    if (!identity) return generateKey(check);
    const current = await findOrder(wallet, check);
    await checkout(wallet, current, check);
  });
  el('generate').onclick = operation(generateKey);
  el('key-file').onchange = operation(async (check) => {
    identity = undefined;
    showOrder(undefined);
    clearRecovery();
    clearDownload();
    const candidate = await loadIdentity(el('key-file').files[0]);
    const [publicKey, privateKey] = await Promise.all([
      crypto.subtle.importKey('spki', decode(candidate.publicKey), keyAlgorithm, true, ['encrypt']),
      crypto.subtle.importKey('pkcs8', decode(candidate.privateKey), keyAlgorithm, true, ['decrypt']),
    ]);
    const [pub, priv] = await Promise.all([publicKey, privateKey].map(key => crypto.subtle.exportKey('jwk', key)));
    if (pub.n !== priv.n || pub.e !== priv.e || publicKey.algorithm.modulusLength !== 3072) {
      throw new Error('读取密钥的公钥与私钥不匹配');
    }
    check();
    identity = candidate;
    localStorage.setItem(readingKeyMarker(), 'saved');
    status.textContent = '读取密钥已载入';
  });
  el('recovery-order').onchange = () => {
    const selected = el('recovery-order').selectedOptions[0];
    el('recovery-payment').hidden = !['pending', 'submitted', 'confirmed', 'reverted'].includes(selected?.dataset.status);
    el('recovery-transaction').value = selected?.dataset.transaction ?? '';
    setBusy(working);
  };
  el('recovery-transaction').oninput = () => setBusy(working);
  el('list-recovery').onclick = operation(async (check) => {
    clearRecovery();
    const wallet = await releaseStep('WALLET-CONNECT', () => browserSigner(profile));
    check();
    status.textContent = '请签名查询订单。';
    const { orders } = await authorize(profile, wallet, identity, release.resource, 'release-orders',
      { requestId: activeRequestId });
    await wallet.verifyAccount();
    check();
    if (!orders.length) {
      status.textContent = '该钱包没有此 Release 的订单。';
      return;
    }
    recoveryWallet = wallet.address.toLowerCase();
    const options = orders.filter(({ id }) => releaseOrderID.test(id)).map((order) => {
      const { id, status } = order;
      const labels = { settled: '已核验', confirmed: '已最终确认，待恢复授权', submitted: '已登记，待验款',
        reverted: '原交易已回滚，可重试', rejected: '付款与订单不匹配', pending: '待验款' };
      const option = new Option(`${id} · ${labels[status] ?? '待验款'}${order.paymentCode ? ` · ${order.paymentCode}` : ''}`, id);
      option.disabled = status === 'rejected';
      option.dataset.status = status;
      option.dataset.transaction = order.transaction ?? '';
      return option;
    });
    el('recovery-order').replaceChildren(new Option('请选择订单', ''), ...options);
    el('recovery-orders').hidden = false;
    status.textContent = '选择订单后签名确认换钥。';
  });
  el('recover-key').onclick = operation(async (check) => {
    const wallet = await releaseStep('WALLET-CONNECT', () => browserSigner(profile));
    check();
    if (wallet.address.toLowerCase() !== recoveryWallet) throw new Error('请切换到查询订单时的钱包');
    const selected = el('recovery-order').selectedOptions[0];
    const id = selected.value;
    if (['pending', 'submitted', 'confirmed', 'reverted'].includes(selected.dataset.status)) {
      const transaction = el('recovery-transaction').value.trim().toLowerCase();
      if (!/^0x[0-9a-f]{64}$/.test(transaction)) throw new Error('请输入完整的原付款交易哈希');
      await verifyPayment(wallet, { id, buyer: recoveryWallet, resource: release.resource, digest: release.digest }, transaction, check);
      selected.dataset.status = 'settled';
      selected.textContent = `${id} · 已核验`;
      el('recovery-payment').hidden = true;
    }
    status.textContent = '请签名确认更换此订单的读取密钥。';
    const { orderId, grantId, receipt } = await authorize(profile, wallet, identity, release.resource,
      'release-recover/' + id, { requestId: activeRequestId });
    await wallet.verifyAccount();
    check();
    if (orderId !== id || !grantId) throw new Error('授权服务返回的订单与换钥请求不匹配');
    clearRecovery();
    clearDownload();
    showOrder({ id, grantId, receipt, buyer: wallet.address.toLowerCase() });
    status.textContent = '读取密钥已更换。请备份新密钥，再签名读取已购 Release。';
  });
  el('order').onclick = operation(async (check) => {
    const wallet = await releaseStep('WALLET-CONNECT', () => browserSigner(profile));
    check();
    const created = await findOrder(wallet, check);
    if (!created.grantId) downloadJSON(created, 'igit-v5-release-order.json');
    status.textContent = created.grantId ? '本订单已核验，可以签名解密 Release。' : '订单已就绪，可以继续结账。';
  });
  el('transaction').oninput = () => setBusy(working);
  el('settle').onclick = operation(async (check) => {
    const current = order;
    const transaction = el('transaction').value.trim().toLowerCase();
    if (!/^0x[0-9a-f]{64}$/.test(transaction)) throw new Error('请输入完整的 CypherOS 交易哈希');
    const wallet = await releaseStep('WALLET-CONNECT', () => browserSigner(profile));
    check();
    if (wallet.address.toLowerCase() !== current.buyer) throw new Error('请切换到创建订单的钱包');
    await settleOrder(wallet, current, transaction, check);
  });
  el('read').onclick = operation(async (check) => {
    const wallet = await releaseStep('WALLET-CONNECT', () => browserSigner(profile));
    check();
    await readRelease(wallet, check);
  });
  setBusy(false);
} catch (error) {
  status.textContent = error.message;
}

async function connectCheckout() {
  const provider = globalThis.ethereum;
  if (!provider || Number(await provider.request({ method: 'eth_chainId' })) === profile.chainId) return;
  switchingNetwork = true;
  try {
    try {
      await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0x59f' }] });
    } catch (error) {
      if (error.code !== 4902) throw error;
      await provider.request({ method: 'wallet_addEthereumChain', params: [{
        chainId: '0x59f', chainName: 'Injective EVM Testnet',
        nativeCurrency: { name: 'Injective', symbol: 'INJ', decimals: 18 },
        rpcUrls: [cypherosTestnet.rpc],
      }] });
      if (Number(await provider.request({ method: 'eth_chainId' })) !== profile.chainId) {
        await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0x59f' }] });
      }
    }
  } finally {
    switchingNetwork = false;
  }
}
