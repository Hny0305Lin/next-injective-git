import { formatUnits } from 'viem';
import { authorize, decode, keyAlgorithm, openResource, post } from './reader.mjs';
import { matchesPayment, paymentAsset } from './cypheros.mjs';
import { releaseOrderID, settlementMessage } from './paid-profile.mjs';
import { ReleaseIssue, releaseStep, walletErrorCode } from './release-errors.mjs';
import { loadIdentity } from './wallet-browser.mjs';

export const readingKeyMarker = (profile, release) =>
  ['igit-v5-release-key', profile.directory, release.resource].join(':');

export async function importReadingKey(file) {
  return validateReadingKey(await loadIdentity(file));
}

export async function validateReadingKey(candidate) {
  const [publicKey, privateKey] = await Promise.all([
    crypto.subtle.importKey('spki', decode(candidate.publicKey), keyAlgorithm, true, ['encrypt']),
    crypto.subtle.importKey('pkcs8', decode(candidate.privateKey), keyAlgorithm, true, ['decrypt']),
  ]);
  const [pub, priv] = await Promise.all([publicKey, privateKey].map(key => crypto.subtle.exportKey('jwk', key)));
  if (pub.n !== priv.n || pub.e !== priv.e || publicKey.algorithm.modulusLength !== 3072) {
    throw new Error('读取密钥的公钥与私钥不匹配');
  }
  return { publicKey: candidate.publicKey, privateKey: candidate.privateKey };
}

export { encryptionIdentity } from './reader.mjs';
export { downloadJSON } from './wallet-browser.mjs';

export function createReleaseCheckout({
  profile, release, identity, requestId: activeRequestId, setStatus, showOrder,
  onDownload, confirmPayment, proofBase,
}) {
  paymentAsset(release);

  function validateOrder(value) {
    const payment = value.currency === undefined && release.currency === 'WINJ'
      ? { ...value, currency: 'WINJ', assetDecimals: 18, poolDecimals: 4 }
      : value;
    if (value.resource !== release.resource || value.digest !== release.digest || !matchesPayment(payment, release) ||
        !/^0x[0-9a-f]{40}$/.test(value.buyer) || !/^[0-9a-f]{64}$/.test(value.recipient) ||
        !releaseOrderID.test(value.id)) {
      throw new ReleaseIssue('ORDER-MISMATCH', '订单金额、资产或 Release 与清单不匹配。请刷新仓库页核对价格和订单。');
    }
    if (!identity || value.publicKey !== identity.publicKey) throw new Error('请先载入创建订单时的读取密钥');
    return payment;
  }

  async function findOrder(wallet, check) {
    setStatus('请在钱包中签名，获取或创建原订单。');
    const created = await releaseStep('ORDER-SERVICE', () => authorize(profile, {
      ...wallet,
      signMessage: (request) => releaseStep('ORDER-SIGN', () => wallet.signMessage(request)),
    }, identity, release.resource, 'order', { requestId: activeRequestId }));
    await wallet.verifyAccount();
    check();
    const current = validateOrder(created);
    if (current.buyer !== wallet.address.toLowerCase()) throw new Error('订单的买家钱包不匹配');
    await showOrder(current);
    return current;
  }

  function withPaymentLock(wallet, operation) {
    if (!navigator.locks) throw new ReleaseIssue('CHECKOUT-LOCK-UNAVAILABLE', '请用支持 Web Locks 的新版浏览器结账。');
    const fundingKey = ['igit-cypheros', profile.chainId, profile.directory, wallet.address.toLowerCase()].join(':');
    return navigator.locks.request(fundingKey, { ifAvailable: true }, (lock) => {
      if (!lock) throw new ReleaseIssue('CHECKOUT-LOCK-BUSY', '此钱包正在另一标签页处理付款，请回到该标签页继续。');
      return operation(fundingKey);
    });
  }

  async function verifyPayment(wallet, current, transaction, check, recordOnly = false) {
    setStatus('请在钱包中确认验款。');
    if (!/^0x[0-9a-f]{64}$/.test(transaction ?? '')) throw new Error('请输入完整的原付款交易哈希');
    const signature = await releaseStep('SETTLE-SIGN', () => wallet.signMessage({ message: settlementMessage(profile, current, transaction) }));
    check();
    setStatus('正在核验链上付款…');
    const grant = await releaseStep('SETTLE-SERVICE', () => post(profile, recordOnly ? 'payment-submitted' : 'settle-cypheros',
      { orderId: current.id, transaction, signature }, activeRequestId));
    await wallet.verifyAccount();
    check();
    return grant;
  }

  async function settleOrder(wallet, current, transaction, check) {
    if (current.transaction && current.status !== 'reverted' && current.transaction !== transaction) {
      throw new ReleaseIssue('PAYMENT-TRANSACTION-CONFLICT', '请核验订单已记录的原交易哈希。');
    }
    let grant;
    try {
      grant = await verifyPayment(wallet, current, transaction, check);
    } catch (error) {
      check();
      if (['SETTLE-SERVICE-PAYMENT_AMOUNT_MISMATCH', 'SETTLE-SERVICE-PAYMENT_EVENT_MISMATCH'].includes(error.code)) {
        await showOrder({ ...current, status: 'rejected', transaction, paymentCode: error.code });
      }
      if (error.code === 'SETTLE-SERVICE-PAYMENT_REVERTED') {
        await showOrder({ ...current, status: 'reverted', transaction, paymentCode: error.code });
      }
      throw error;
    }
    if (!grant.grantId || grant.receipt?.transaction !== transaction) {
      throw new ReleaseIssue('PAYMENT-GRANT-MISMATCH', '未收到与原交易匹配的下载授权。请继续核验原付款。');
    }
    await showOrder({ ...current, ...grant, status: 'settled', transaction });
    setStatus('付款已核验，可以签名解密 Release。');
  }

  async function readRelease(wallet, check, automatic = false) {
    setStatus('请在钱包中确认读取 Release。');
    const { manifest, payload, files } = await releaseStep('RELEASE-READ', () => openResource(profile, {
      ...wallet,
      signMessage: (request) => releaseStep('READ-SIGN', () => wallet.signMessage(request)),
    }, identity, release.resource, { publication: release, requestId: activeRequestId, includeFileOffsets: true }));
    await wallet.verifyAccount();
    check();
    if (manifest.kind !== 'source-tar') throw new Error('Release 内容类型无效');
    onDownload(payload, manifest.plaintext.sha256, automatic, files, manifest.releaseBinding.sourceCommit);
  }

  async function checkout(wallet, check) {
    const update = (message) => { check(); setStatus(message); };

    await withPaymentLock(wallet, async (fundingKey) => {
      await wallet.verifyAccount();
      check();
      const current = await findOrder(wallet, check);
      const journalKey = fundingKey + ':' + current.id;
      if (current.grantId) return readRelease(wallet, check, true);
      if (current.status === 'rejected') {
        throw new ReleaseIssue(current.paymentCode ?? 'PAYMENT_REJECTED',
          '此订单的付款已被拒绝。请在订单详情核对原交易哈希和金额，避免重复付款。');
      }
      if (current.transaction && current.status !== 'reverted') {
        await settleOrder(wallet, current, current.transaction, check);
        return readRelease(wallet, check, true);
      }
      const payments = await releaseStep('PAYMENT-LOAD', () => import('./release-payment.mjs'));
      check();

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
        if (!entry.transaction && entry.uncertain) {
          throw new ReleaseIssue('WALLET-FUNDING-UNCERTAIN',
            '钱包未返回准备交易的哈希。请在原钱包活动中检查包装或授权交易，避免重复提交。');
        }
        if (!entry.transaction) throw new ReleaseIssue('CHAIN-CONFIRM-PENDING', '交易仍在确认中。稍后点击「继续结账」查询原交易。');
        delete entry.payload;
        localStorage.setItem(key, JSON.stringify(entry));
        check();
        if (key === journalKey && !entry.recorded) {
          await showOrder({ ...current, transaction: entry.transaction, status: 'submitted' });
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
      if (!await confirmPayment('在 Injective 测试网支付 ' + displayAmount + ' 解锁当前 Release？' + details +
        '\n若已在 CypherOS 付款，请取消并在恢复订单中核验原交易。')) {
        update('已取消付款。原订单可继续使用。');
        return;
      }
      await wallet.verifyAccount();
      check();
      update('正在检查 CypherOS 中继…');
      await payments.relayerStatus();
      if (missing > 0n) {
        const deposit = await payments.prepareDeposit(key, missing, update, proofBase);
        for (let i = 0; i < 2; i++) {
          const step = await payments.fundingStep(current, wallet, missing);
          if (!step) break;
          update(step.functionName === 'approve'
            ? '请在钱包中确认 ' + formatUnits(missing, current.assetDecimals) + ' ' + current.currency + ' 代币授权。'
            : '请在钱包中确认包装 ' + formatUnits(step.value, current.assetDecimals) + ' INJ。');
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
        update('请在钱包中确认存入（Shield）' + formatUnits(missing, current.assetDecimals) + ' ' + current.currency + '。');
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

      const payload = await payments.preparePayment(current, key, pool, update, proofBase);
      if (!payload) throw new Error('CypherOS 可用余额不足，请稍后继续结账。');
      const block = await payments.getPaymentBlock();
      update('正在提交 ' + displayAmount + ' CypherOS 私密付款…');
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

  async function listOrders(wallet, check) {
    setStatus('请在原钱包中签名查询订单。');
    const { orders } = await releaseStep('ORDER-SERVICE', () => authorize(profile, {
      ...wallet,
      signMessage: request => releaseStep('ORDER-SIGN', () => wallet.signMessage(request)),
    }, identity, release.resource, 'release-orders', { requestId: activeRequestId }));
    await wallet.verifyAccount();
    check();
    return orders.filter(({ id }) => releaseOrderID.test(id));
  }

  async function recoverKey(wallet, selected, transaction, check) {
    const { id, status } = selected;
    if (!releaseOrderID.test(id) || status === 'rejected') throw new Error('请选择可恢复的原订单');
    if (status !== 'settled') {
      if (selected.transaction && status !== 'reverted' && selected.transaction !== transaction) {
        throw new ReleaseIssue('PAYMENT-TRANSACTION-CONFLICT', '请核验订单已记录的原交易哈希。');
      }
      await verifyPayment(wallet, { id, buyer: wallet.address.toLowerCase(), resource: release.resource, digest: release.digest }, transaction, check);
    }
    setStatus('请签名确认更换此订单的读取密钥。');
    const { orderId, grantId, receipt, createdAt } = await releaseStep('ORDER-SERVICE', () => authorize(profile, {
      ...wallet,
      signMessage: request => releaseStep('ORDER-SIGN', () => wallet.signMessage(request)),
    }, identity, release.resource, 'release-recover/' + id, { requestId: activeRequestId }));
    await wallet.verifyAccount();
    check();
    if (orderId !== id || !grantId) throw new Error('授权服务返回的订单与换钥请求不匹配');
    await showOrder({ id, status: 'settled', grantId, receipt, createdAt, buyer: wallet.address.toLowerCase() });
  }
  return {
    checkout, findOrder, readRelease, listOrders,
    verifyOriginalPayment: (wallet, order, transaction, check) => withPaymentLock(wallet, () =>
      settleOrder(wallet, { ...order, buyer: wallet.address.toLowerCase(), resource: release.resource, digest: release.digest }, transaction, check)),
    settleOrder: (wallet, ...args) => withPaymentLock(wallet, () => settleOrder(wallet, ...args)),
    recoverKey: (wallet, ...args) => withPaymentLock(wallet, () => recoverKey(wallet, ...args)),
  };
}
