import { formatUnits, verifyMessage } from 'viem';
import { publisherMessage } from './reader.mjs';
import { createReleaseCheckout, encryptionIdentity, importReadingKey, readingKeyMarker } from './release-checkout.mjs';
import { cypherosTestnet, paymentAsset, validAtomicAmount } from './cypheros.mjs';
import { releaseOrderID } from './paid-profile.mjs';
import { ReleaseIssue, releaseStep } from './release-errors.mjs';
import { browserSigner, downloadJSON, fetchJSON } from './wallet-browser.mjs';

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
const keyMarker = () => readingKeyMarker(profile, release);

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

async function generateKey(check) {
  status.textContent = '正在生成读取密钥…';
  const generated = await encryptionIdentity();
  check();
  identity = undefined;
  localStorage.setItem(keyMarker(), 'saved');
  el('key-file').value = '';
  showOrder(undefined);
  clearRecovery();
  clearDownload();
  downloadJSON(generated, 'igit-v5-reading-key.json');
  el('release-data').open = true;
  status.textContent = '读取密钥已生成。请重新选择下载的文件，确认保存后再继续。';
}

function checkoutFlow() {
  return createReleaseCheckout({
    profile, release, identity, requestId: activeRequestId, showOrder,
    setStatus: (message) => { status.textContent = message; },
    confirmPayment: (message) => globalThis.confirm(message),
    onDownload: (payload, digest, automatic) => {
      clearDownload();
      objectURL = URL.createObjectURL(new Blob([payload], { type: 'application/x-tar' }));
      const link = el('download-release');
      link.href = objectURL;
      link.download = release.filename;
      link.hidden = false;
      if (automatic) link.click();
      status.textContent = '已验签并解密固定 Release。SHA-256 ' + digest;
    },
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
    if (!identity && localStorage.getItem(keyMarker())) {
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
    await checkoutFlow().checkout(wallet, check);
  });
  el('generate').onclick = operation(generateKey);
  el('key-file').onchange = operation(async (check) => {
    identity = undefined;
    showOrder(undefined);
    clearRecovery();
    clearDownload();
    const candidate = await importReadingKey(el('key-file').files[0]);
    check();
    identity = candidate;
    localStorage.setItem(keyMarker(), 'saved');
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
    const orders = await checkoutFlow().listOrders(wallet, check);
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
    const transaction = el('recovery-transaction').value.trim().toLowerCase();
    await checkoutFlow().recoverKey(wallet,
      { id: selected.value, status: selected.dataset.status, transaction: selected.dataset.transaction }, transaction, check);
    clearRecovery();
    clearDownload();
    status.textContent = '读取密钥已更换。请备份新密钥，再签名读取已购 Release。';
  });
  el('order').onclick = operation(async (check) => {
    const wallet = await releaseStep('WALLET-CONNECT', () => browserSigner(profile));
    check();
    const created = await checkoutFlow().findOrder(wallet, check);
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
    await checkoutFlow().settleOrder(wallet, current, transaction, check);
  });
  el('read').onclick = operation(async (check) => {
    const wallet = await releaseStep('WALLET-CONNECT', () => browserSigner(profile));
    check();
    await checkoutFlow().readRelease(wallet, check);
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
