import { formatUnits } from 'viem';
import { parsePaymentAmount } from './cypheros.mjs';
import { authorize, encryptionIdentity } from './reader.mjs';
import { verifySponsorship } from './sponsorship.mjs';
import { browserSigner, downloadJSON, fetchJSON } from './wallet-browser.mjs';

const element = id => document.getElementById(id);
const amount = element('amount');
const create = element('order');
const refresh = element('refresh');
const status = element('status');

function render(orders, decimals) {
  const list = element('orders');
  list.replaceChildren();
  element('instructions').hidden = !orders.some(order => !order.grantId);
  for (const order of orders) {
    const item = document.createElement('li');
    item.textContent = formatUnits(BigInt(order.amount), decimals) + ' USDC · ' + (order.grantId ? '已核销' : '待付款或验款');
    const address = document.createElement('code');
    address.textContent = order.recipient;
    const save = document.createElement('button');
    save.type = 'button';
    save.textContent = '下载订单';
    save.addEventListener('click', () => downloadJSON(order, 'sponsorship-' + order.id + '.json'));
    item.append(address, save);
    list.append(item);
  }
}

async function initialize() {
  const [profile, { sponsorship }] = await Promise.all([fetchJSON('/profile'), fetchJSON('/catalog')]);
  if (profile.origin !== location.origin || location.pathname !== '/sponsor/' + sponsorship.repository) {
    throw new Error('私密赞赏地址与配置不匹配');
  }
  await verifySponsorship(profile, sponsorship);
  const decimals = sponsorship.assetDecimals;
  element('repository').textContent = sponsorship.repository + ' · CypherOS pUSDC 测试网';
  amount.value = formatUnits(BigInt(sponsorship.amount), decimals);
  const identity = await encryptionIdentity();

  async function run(action) {
    create.disabled = refresh.disabled = true;
    try {
      const wallet = await browserSigner(profile);
      await action(wallet);
      status.textContent = '';
    } catch (error) {
      status.textContent = error.message;
    } finally {
      create.disabled = refresh.disabled = false;
    }
  }

  element('sponsor-form').addEventListener('submit', event => {
    event.preventDefault();
    run(async wallet => {
      const atomic = parsePaymentAmount(amount.value.trim(), decimals);
      const order = await authorize(profile, wallet, identity, sponsorship.resource, 'sponsor-order/' + atomic);
      render([order], decimals);
    });
  });
  refresh.addEventListener('click', () => run(async wallet => {
    element('orders').replaceChildren();
    element('instructions').hidden = true;
    const { orders } = await authorize(profile, wallet, identity, sponsorship.resource, 'sponsor-status');
    render(orders, decimals);
  }));
  amount.disabled = create.disabled = refresh.disabled = false;
}

initialize().catch(error => { status.textContent = error.message; });
