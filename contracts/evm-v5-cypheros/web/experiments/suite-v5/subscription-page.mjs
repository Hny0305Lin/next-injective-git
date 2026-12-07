import { formatUnits } from 'viem';
import { authorize, encryptionIdentity, openResource } from './reader.mjs';
import { subscriptionKind, updateContent, verifyPlan } from './subscription.mjs';
import { browserSigner, downloadJSON, fetchJSON, loadIdentity } from './wallet-browser.mjs';

const el = (id) => document.getElementById(id);
const controls = [el('generate'), el('order'), el('read')];
let identity;
let generation = 0;
function clear() {
  generation++;
  el('update').hidden = true;
  el('update-title').textContent = el('update-text').textContent = '';
  el('state').textContent = '签名查询当前订阅状态';
}
globalThis.ethereum?.on?.('accountsChanged', clear);
globalThis.ethereum?.on?.('chainChanged', clear);
try {
  const profile = await fetchJSON('/profile');
  const { subscription: plan } = await fetchJSON('/catalog');
  if (profile.origin !== location.origin) throw new Error('错误的服务来源');
  await verifyPlan(profile, plan);
  el('title').textContent = plan.title;
  el('price').textContent = formatUnits(BigInt(plan.amount), 18) + (profile.cypherosTestnet ? ' WINJ' : ' INJ（模拟）') +
    ' / ' + (plan.durationMs / 86400000) + ' 天';
  const run = (operation) => async () => {
    clear();
    const active = generation;
    controls.forEach((button) => button.disabled = true);
    el('key').disabled = true;
    el('status').textContent = '';
    try { await operation(active); }
    catch (error) { if (active === generation) el('status').textContent = error.message; }
    finally { controls.forEach((button) => button.disabled = false); el('key').disabled = false; }
  };
  el('generate').onclick = run(async (active) => {
    const key = await encryptionIdentity();
    if (active !== generation) return;
    identity = key;
    downloadJSON(key, 'igit-subscription-key.json');
    el('status').textContent = '请保存读取密钥，续费时使用同一密钥。';
  });
  el('key').onchange = run(async () => { identity = undefined; identity = await loadIdentity(el('key').files[0]); });
  el('order').onclick = run(async (active) => {
    if (!identity) throw new Error('请选择读取密钥');
    const wallet = await browserSigner(profile);
    const order = await authorize(profile, wallet, identity, plan.resource, 'order');
    if (active !== generation) return;
    if (order.resource !== plan.resource || order.digest !== plan.digest || order.amount !== plan.amount ||
        order.buyer !== wallet.address.toLowerCase() || order.publicKey !== identity.publicKey) throw new Error('订单不匹配');
    downloadJSON(order, 'subscription-order.json');
    el('status').textContent = profile.cypherosTestnet ? '私密收款地址 ' + order.recipient : '本地订单已创建，等待模拟验款。';
  });
  el('read').onclick = run(async (active) => {
    if (!identity) throw new Error('请选择读取密钥');
    const wallet = await browserSigner(profile);
    const state = await authorize(profile, wallet, identity, plan.resource, 'subscription-status');
    if (active !== generation) return;
    el('state').textContent = state.expires > Date.now() ? '有效至 ' + new Date(state.expires).toLocaleString() : '未开通或已到期';
    if (!state.publication) return;
    const { manifest, payload } = await openResource(profile, wallet, identity, state.publication.resource, { publication: state.publication });
    await wallet.verifyAccount();
    if (active !== generation || state.expires <= Date.now()) return;
    if (manifest.kind !== subscriptionKind) throw new Error('错误的订阅资源');
    const update = updateContent(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload)));
    el('update-title').textContent = update.title;
    el('update-text').textContent = update.text;
    el('update').hidden = false;
  });
  controls.forEach((button) => button.disabled = false);
} catch (error) { el('status').textContent = error.message; }
