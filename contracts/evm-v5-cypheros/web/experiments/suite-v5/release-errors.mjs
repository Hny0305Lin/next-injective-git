const walletErrors = new Map([
  [4001, '已取消钱包确认，可以继续原订单。'],
  [4100, '钱包未授权当前操作。请在扩展中允许此站点访问已连接的账户。'],
  [4200, '当前钱包不支持此操作。请使用支持该操作的 EVM 钱包。'],
  [4900, '钱包已断开。请打开钱包扩展并重新连接。'],
  [4901, '钱包未连接 Injective EVM 测试网。请切换到链 1439。'],
  [4902, '钱包缺少 Injective EVM 测试网配置。请添加链 1439。'],
  [-32002, '钱包已打开一个待处理请求。请到钱包扩展处理该请求。'],
]);

const steps = {
  'WALLET-NETWORK': ['切换钱包网络', '请打开钱包，确认已连接 Injective EVM 测试网。'],
  'WALLET-CONNECT': ['连接钱包', '请解锁钱包并检查此站点的连接权限。'],
  'ORDER-SIGN': ['签名确认订单', '请打开钱包，用创建订单的账户确认签名。'],
  'ORDER-SERVICE': ['获取订单', '授权服务暂时无法完成订单请求。请用原钱包和读取密钥继续。'],
  'PAYMENT-LOAD': ['加载付款组件', '请刷新页面，载入原读取密钥后继续。'],
  'POOL-INDEX': ['读取 CypherOS 索引', '请稍后继续原订单。已入池的款项会重新查询。'],
  'POOL-RPC': ['读取链上隐私池状态', '请稍后继续原订单。'],
  'FUNDING-RPC': ['查询余额或预检入池交易', '请在测试网检查 INJ 手续费余额，再继续原订单。'],
  'WALLET-FUNDING': ['钱包提交入池准备交易', '请先在钱包活动中检查原交易，再回到原订单。'],
  'PROOF-ARTIFACTS': ['下载或校验 CypherOS 证明文件', '请刷新页面并载入原读取密钥，再继续原订单。'],
  'DEPOSIT-PROOF': ['在浏览器生成入池证明', '请关闭占用内存的标签页，再继续原订单。'],
  'TRANSFER-PROOF': ['在浏览器生成私密付款证明', '请保留原读取密钥，在当前订单重试生成。已入池的款项可继续使用。'],
  'TRANSFER-RPC': ['链上预检私密付款', '请稍后继续原订单，让页面重新查询私密余额并预检。'],
  'RELAYER-STATUS': ['检查 CypherOS 中继', '请稍后继续原订单，保留原读取密钥。'],
  'RELAYER-SUBMIT': ['提交 CypherOS 私密付款', '提交结果尚未确认。请继续原订单查询原付款。'],
  'CHAIN-CONFIRM': ['查询链上交易确认', '请稍后继续原订单查询原交易。'],
  'SETTLE-SIGN': ['签名确认验款', '请用原订单的钱包继续验款。'],
  'SETTLE-SERVICE': ['核验付款并发放权限', '请继续原订单核验原付款。'],
  'READ-SIGN': ['签名读取文件', '请用购买时的钱包确认读取签名。'],
  'RELEASE-READ': ['获取并解密文件', '如付款已核验，请用原钱包和读取密钥再次下载。'],
};

const authorizationErrors = new Map([
  ['CHALLENGE_EXPIRED', '钱包确认超时。请再次点击并及时在钱包中确认签名。'],
  ['CHALLENGE_MISMATCH', '授权请求与当前 Release 不匹配。请刷新仓库页后重试。'],
  ['WALLET_SIGNATURE_MISMATCH', '签名账户与当前钱包地址不匹配。请切回原钱包后重试。'],
  ['INVALID_SIGNATURE', '钱包返回的签名无效。请用原钱包重新确认。'],
  ['READING_KEY_MISMATCH', '此钱包已有订单。请载入原读取密钥，或在恢复订单中用原钱包换钥。'],
  ['PAYMENT_AMOUNT_MISMATCH', '原交易的付款金额与订单不匹配。请核对订单详情和原交易，避免重复付款。'],
  ['PAYMENT_EVENT_MISMATCH', '原交易的收款方或付款事件与订单不匹配。请核对订单详情，避免重复付款。'],
  ['PAYMENT_TRANSACTION_CONFLICT', '服务已记录另一笔交易。请恢复原订单并核验已记录的交易。'],
  ['PAYMENT_UNFINALIZED', '付款仍在等待链上最终确认。请稍后查询原交易。'],
  ['PAYMENT_RPC_TIMEOUT', '链上查询超时。请稍后核验同一笔原交易。'],
  ['PAYMENT_PENDING', '付款仍在等待链上确认。请稍后查询原交易。'],
  ['PAYMENT_REVERTED', '链上付款已回滚。请再次恢复原订单以检查可重试状态。'],
]);

export class ReleaseIssue extends Error {
  constructor(code, message, cause) {
    super(message, { cause });
    this.code = code;
    this.requestId = cause?.requestId;
    this.stage = cause?.stage;
  }
}

export function walletErrorCode(error) {
  for (let current = error, depth = 0; current && depth < 8; current = current.cause, depth++) {
    if (walletErrors.has(current.code)) return current.code;
  }
}

export async function releaseStep(code, action) {
  try {
    return await action();
  } catch (error) {
    if (error instanceof ReleaseIssue) throw error;
    const [label, recovery] = steps[code];
    const walletCode = code.startsWith('WALLET-') || code.endsWith('-SIGN') ? walletErrorCode(error) : undefined;
    if (walletCode !== undefined) {
      throw new ReleaseIssue(code + '-' + walletCode, label + '：' + walletErrors.get(walletCode), error);
    }
    let detail = 'ERROR';
    let reason = '未完成。';
    for (let current = error, depth = 0; current && depth < 8; current = current.cause, depth++) {
      if (typeof current.code === 'string' && /^[A-Z][A-Z0-9_]{2,70}$/.test(current.code) && !authorizationErrors.has(current.code)) {
        throw new ReleaseIssue(code + '-' + current.code, label + '未完成。' + recovery, current);
      }
      if (authorizationErrors.has(current.code)) {
        throw new ReleaseIssue(code + '-' + current.code, authorizationErrors.get(current.code), error);
      }
      if (current.name === 'ContractFunctionRevertedError') {
        detail = 'REVERT';
        reason = '被链上合约拒绝。';
        break;
      }
      if (Number.isInteger(current.status) && current.status >= 400 && current.status <= 599) {
        detail = 'HTTP-' + current.status;
        reason = '收到服务错误。';
        break;
      }
      if (['AbortError', 'TimeoutError', 'WaitForTransactionReceiptTimeoutError'].includes(current.name)) {
        detail = 'TIMEOUT';
        reason = '请求超时。';
        break;
      }
      if (['TypeError', 'HttpRequestError'].includes(current.name)) {
        detail = 'IO';
        reason = '请求失败。';
      }
    }
    throw new ReleaseIssue(code + '-' + detail, label + reason + recovery, error);
  }
}
