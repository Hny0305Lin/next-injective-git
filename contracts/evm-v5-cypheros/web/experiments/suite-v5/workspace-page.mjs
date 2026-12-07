import { authorize, encryptionIdentity } from './reader.mjs';
import { encryptRecord, decryptRecord, verifyAudience, verifyWorkspace } from './workspace-crypto.mjs';
import { browserSigner, downloadJSON, fetchJSON, loadIdentity } from './wallet-browser.mjs';

const el = (id) => document.getElementById(id);
const controls = ['generate', 'register', 'refresh', 'submit', 'invite', 'revoke'].map(el);
const labels = { issue: 'Issue', 'pull-request': 'PR', disclosure: '漏洞报告', reward: '贡献奖励记录' };
let identity;
let generation = 0;
function clear() {
  generation++;
  el('account').textContent = '请签名读取当前钱包的协作记录';
  for (const id of ['compose', 'admin', 'records']) el(id).hidden = true;
  el('list').replaceChildren();
  el('members').replaceChildren();
  el('record-title').value = el('record-text').value = el('parent').value = el('subject').value = '';
  el('reward-value').value = '';
}
globalThis.ethereum?.on?.('accountsChanged', clear);
globalThis.ethereum?.on?.('chainChanged', clear);
try {
  const profile = await fetchJSON('/profile');
  const { workspace: room } = await fetchJSON('/catalog');
  if (profile.origin !== location.origin || location.pathname !== '/workspace/' + room.repository) throw new Error('错误的协作入口');
  await verifyWorkspace(profile, room);
  el('title').textContent = room.repository + ' · 私密协作';
  const call = (wallet, action, body) => authorize(profile, wallet, identity, room.resource, action, { body });
  const signer = async () => {
    if (!identity) throw new Error('请选择读取密钥');
    return browserSigner(profile);
  };
  const run = (operation) => async () => {
    const active = generation;
    controls.forEach((button) => button.disabled = true);
    el('key').disabled = true;
    el('status').textContent = '';
    try { await operation(active); }
    catch (error) { if (active === generation) el('status').textContent = error.message; }
    finally { controls.forEach((button) => button.disabled = false); el('key').disabled = false; }
  };
  async function refresh(wallet, active) {
    const { records, member } = await call(wallet, 'workspace-list');
    const owner = wallet.address.toLowerCase() === profile.publisher;
    const members = owner ? (await call(wallet, 'workspace-members')).members : [];
    const rendered = [];
    for (const record of records) {
      const content = await decryptRecord(profile, room.resource, wallet, identity, record);
      const article = document.createElement('article');
      const title = document.createElement('h3');
      title.textContent = labels[record.kind] + ' · ' + content.title;
      const body = document.createElement('pre');
      body.textContent = content.text;
      if (record.kind === 'reward') {
        const stageLabel = { award: '提出奖励', 'receiving-address': '私密收款地址', 'payment-reported': '已登记付款', received: '收款人确认' };
        body.textContent += '\n' + stageLabel[content.stage] + ' ' +
          (content.amount ? content.amount + ' WINJ（原子单位）' : content.recipient ?? content.transaction ?? '');
      }
      const meta = document.createElement('small');
      meta.textContent = '记录 ' + record.id + ' · ' + record.author + (record.parent ? ' · 关联 ' + record.parent : '');
      article.append(title, body, meta);
      rendered.push(article);
    }
    await wallet.verifyAccount();
    if (active !== generation) return;
    el('account').textContent = wallet.address + (member ? ' · 团队成员' : ' · 报告者');
    el('list').replaceChildren(...rendered);
    el('members').replaceChildren(...members.map(({wallet, member}) => {
      const item = document.createElement('p');
      item.className = 'mono';
      item.textContent = wallet + (member ? ' · 成员' : ' · 已登记');
      return item;
    }));
    const rewardParticipant = records.some((record) => record.kind === 'reward');
    for (const option of el('kind').options) {
      option.disabled = option.value !== 'disclosure' && !member && !(option.value === 'reward' && rewardParticipant);
    }
    if (el('kind').selectedOptions[0]?.disabled) el('kind').value = 'disclosure';
    for (const option of el('reward-stage').options) {
      option.disabled = ['award', 'payment-reported'].includes(option.value) !== owner;
    }
    if (el('reward-stage').selectedOptions[0]?.disabled) el('reward-stage').value = owner ? 'award' : 'receiving-address';
    updateRewardFields();
    el('compose').hidden = el('records').hidden = false;
    el('admin').hidden = !owner;
  }
  el('generate').onclick = run(async () => {
    const key = await encryptionIdentity();
    clear();
    identity = key;
    downloadJSON(key, 'igit-workspace-key.json');
    el('status').textContent = '请保存密钥，然后签名登记。';
  });
  el('key').onchange = run(async () => { clear(); identity = undefined; identity = await loadIdentity(el('key').files[0]); });
  el('register').onclick = run(async (active) => {
    const wallet = await signer();
    await call(wallet, 'workspace-register');
    await refresh(wallet, active);
  });
  el('refresh').onclick = run(async (active) => refresh(await signer(), active));
  function updateRewardFields() {
    el('reward-fields').hidden = el('kind').value !== 'reward';
    const stage = el('reward-stage').value;
    el('reward-label').hidden = el('reward-value').hidden = stage === 'received';
    el('reward-label').textContent = { award: 'WINJ 金额（原子单位）', 'receiving-address': 'CypherOS 私密收款地址',
      'payment-reported': '付款交易哈希', received: '' }[stage];
  }
  el('kind').onchange = updateRewardFields;
  el('reward-stage').onchange = updateRewardFields;
  el('submit').onclick = run(async (active) => {
    const wallet = await signer();
    const kind = el('kind').value;
    const parent = el('parent').value.trim().toLowerCase();
    const content = { title: el('record-title').value, text: el('record-text').value };
    if (kind === 'reward') {
      content.stage = el('reward-stage').value;
      const value = el('reward-value').value.trim();
      if (content.stage === 'award') content.amount = value;
      if (content.stage === 'receiving-address') content.recipient = value;
      if (content.stage === 'payment-reported') content.transaction = value;
    }
    const { audience, revision } = await call(wallet, 'workspace-audience', { kind, parent });
    await verifyAudience(profile, room, audience);
    if (kind === 'disclosure') {
      let parties = [...new Set([wallet.address.toLowerCase(), profile.publisher])].sort();
      if (parent) {
        const { records } = await call(wallet, 'workspace-list');
        const original = records.find((record) => record.id === parent && record.kind === 'disclosure');
        if (!original) throw new Error('报告接收者不匹配');
        await decryptRecord(profile, room.resource, wallet, identity, original);
        parties = original.recipients;
      }
      if (JSON.stringify(audience.map(({ wallet }) => wallet).sort()) !== JSON.stringify(parties)) throw new Error('报告接收者不匹配');
    }
    if (kind === 'reward') {
      let parties = [profile.publisher, parent].sort();
      if (content.stage !== 'award') {
        const { records } = await call(wallet, 'workspace-list');
        const original = records.find((record) => record.id === parent && record.kind === 'reward' && record.author === profile.publisher);
        if (!original || (await decryptRecord(profile, room.resource, wallet, identity, original)).stage !== 'award') {
          throw new Error('请关联有效的原始奖励记录');
        }
        parties = original.recipients;
        const isOwner = wallet.address.toLowerCase() === profile.publisher;
        if ((content.stage === 'payment-reported') !== isOwner) throw new Error('奖励状态与当前钱包角色不匹配');
      } else if (wallet.address.toLowerCase() !== profile.publisher) throw new Error('只有维护者可以提出奖励');
      if (JSON.stringify(audience.map(({ wallet }) => wallet).sort()) !== JSON.stringify(parties)) throw new Error('奖励接收者不匹配');
    }
    const record = await encryptRecord(profile, room.resource, wallet, kind, content, audience, revision, parent);
    await call(wallet, 'workspace-submit', record);
    if (active !== generation) return;
    el('record-title').value = el('record-text').value = el('parent').value = '';
    el('reward-value').value = '';
    await refresh(wallet, active);
  });
  for (const action of ['invite', 'revoke']) {
    el(action).onclick = run(async (active) => {
      const wallet = await signer();
      await call(wallet, 'workspace-member', { subject: el('subject').value.trim().toLowerCase(), granted: action === 'invite' });
      await refresh(wallet, active);
    });
  }
  controls.forEach((button) => button.disabled = false);
} catch (error) { el('status').textContent = error.message; }
