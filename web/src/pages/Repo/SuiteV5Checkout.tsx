import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { ChevronDown, CloudDownload, KeyRound, LoaderCircle, WalletCards } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import { WalletOptions } from "@/components/WalletModal";
import { listenWalletEvent, useWallet } from "@/lib/WalletContext";
import { loadConfig } from "@/lib/profile";
import { ensureWalletChain, type Eip1193 } from "@/lib/transport";
import { truncateAddress } from "@/lib/utils";
import {
  createReleaseCheckout, downloadJSON, encryptionIdentity, importReadingKey, readingKeyMarker,
  type CheckoutOrder, type CheckoutProfile, type ReadingKey, type ReleaseOrder, type ReleaseSigner,
} from "../../../../contracts/evm-v5-cypheros/web/experiments/suite-v5/release-checkout.mjs";
import { ReleaseIssue, releaseStep } from "../../../../contracts/evm-v5-cypheros/web/experiments/suite-v5/release-errors.mjs";
import { connectedReleaseSigner } from "../../../../contracts/evm-v5-cypheros/web/experiments/suite-v5/wallet-browser.mjs";

type Release = Parameters<typeof createReleaseCheckout>[0]["release"] & { title: string };
type Checkout = ReturnType<typeof createReleaseCheckout>;
type Action = (flow: Checkout, wallet: ReleaseSigner, check: () => void) => Promise<void>;
type CheckoutIssue = { message: string; code: string; id: string };
const transactionHash = /^0x[0-9a-fA-F]{64}$/;
const orderStatus = {
  pending: "待付款或待验款", submitted: "已登记，等待链上确认", confirmed: "已最终确认，待恢复授权",
  reverted: "原交易已回滚", rejected: "原交易与订单不匹配", settled: "付款已核验",
};
let activeOperation: object | null = null;

export function SuiteV5Checkout({ profile, release }: { profile: CheckoutProfile; release: Release }) {
  const { connected, provider, connecting, cancelWalletConnect } = useWallet();
  const [open, setOpen] = useState(false);
  const [chooseWallet, setChooseWallet] = useState(false);
  const [identity, setIdentity] = useState<ReadingKey | null>(null);
  const keyMarker = readingKeyMarker(profile, release);
  const [hasKey, setHasKey] = useState(() => localStorage.getItem(keyMarker) === "saved");
  const [recovery, setRecovery] = useState(false);
  const [order, setOrder] = useState<CheckoutOrder | null>(null);
  const [orders, setOrders] = useState<ReleaseOrder[]>([]);
  const [selected, setSelected] = useState<ReleaseOrder | null>(null);
  const [transaction, setTransaction] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [issue, setIssue] = useState<CheckoutIssue | null>(null);
  const [confirmation, setConfirmation] = useState("");
  const [download, setDownload] = useState<{ url: string; digest: string } | null>(null);
  const confirm = useRef<((accepted: boolean) => void) | null>(null);
  const downloadUrl = useRef("");
  const generation = useRef(0);
  const liveRequest = useRef("");
  const account = connected?.ethAddress;
  const chain = connected?.chainId;
  const session = useRef({ provider, account, chain });
  const keyId = useId();
  const transactionId = useId();

  function clearDownload() {
    if (downloadUrl.current) URL.revokeObjectURL(downloadUrl.current);
    downloadUrl.current = "";
    setDownload(null);
  }

  useLayoutEffect(() => {
    const previous = session.current;
    session.current = { provider, account, chain };
    if (previous.provider === provider && previous.account === account && previous.chain === chain) return;
    generation.current++;
    confirm.current?.(false);
    setOrder(null);
    setOrders([]);
    setSelected(null);
    setTransaction("");
    clearDownload();
  }, [account, chain, provider]);

  useEffect(() => () => {
    generation.current++;
    confirm.current?.(false);
    if (downloadUrl.current) URL.revokeObjectURL(downloadUrl.current);
  }, []);

  function changeOpen(next: boolean) {
    if (!next) {
      if (confirm.current) {
        confirm.current(false);
      } else if (liveRequest.current) {
        return;
      }
      if (chooseWallet) cancelWalletConnect();
      setChooseWallet(false);
    }
    setOpen(next);
  }

  async function run(action: (requestId: string) => Promise<void>) {
    if (liveRequest.current) return;
    const id = crypto.randomUUID();
    if (activeOperation) {
      setIssue({ id, code: "CHECKOUT-BUSY", message: "此页面正在处理另一项付款操作。请等待原操作完成。" });
      return;
    }
    const token = {};
    activeOperation = token;
    liveRequest.current = id;
    setBusy(true);
    setStatus("");
    setIssue(null);
    const timer = window.setTimeout(() => {
      if (liveRequest.current === id) setIssue({ id, code: "CHECKOUT-WAITING",
        message: "请求耗时较长。请检查钱包是否有待确认请求。若已提交交易，请保留原订单并等待结果。" });
    }, 75_000);
    try {
      await action(id);
      setIssue(null);
    } catch (error) {
      const failure = error instanceof ReleaseIssue ? error : null;
      if (failure && /READING_KEY_MISMATCH|PAYMENT_(AMOUNT_MISMATCH|EVENT_MISMATCH|TRANSACTION_CONFLICT)/.test(failure.code)) {
        setRecovery(true);
      }
      setIssue({
        id: failure?.requestId ?? id,
        code: failure?.code ?? "CHECKOUT-ERROR",
        message: failure?.message ?? "操作未完成。请用原钱包和读取密钥继续原订单。",
      });
    } finally {
      window.clearTimeout(timer);
      if (activeOperation === token) activeOperation = null;
      liveRequest.current = "";
      setBusy(false);
    }
  }

  function saveKeyMarker() {
    localStorage.setItem(keyMarker, "saved");
    setHasKey(true);
  }

  function generateKey() {
    return run(async () => {
      setStatus("正在生成读取密钥…");
      const key = await encryptionIdentity();
      saveKeyMarker();
      downloadJSON(key, "igit-v5-reading-key.json");
      setStatus("读取密钥已下载。请保存并载入该文件后继续。");
    });
  }

  function loadKey(file: File) {
    return run(async () => {
      setStatus("正在校验读取密钥…");
      const key = await importReadingKey(file).catch(() => {
        throw new ReleaseIssue("KEY-INVALID", "读取密钥文件无效。请选择原订单的 JSON 密钥文件。");
      });
      saveKeyMarker();
      clearDownload();
      setOrder(null);
      setOrders([]);
      setSelected(null);
      setTransaction("");
      setIdentity(key);
      setStatus("读取密钥已载入。");
    });
  }

  function runWithWallet(action: Action) {
    if (!identity || !provider || !account) return;
    return run(async (id) => {
      const expectedGeneration = generation.current;
      let changed = false;
      const onChange = () => {
        changed = true;
        confirm.current?.(false);
        setIssue({ id, code: "WALLET-SESSION-CHANGED", message: "钱包账户或网络已变化。请处理钱包中的请求，然后切回原钱包与链 1439。" });
      };
      const check = () => {
        if (changed || generation.current !== expectedGeneration) {
          throw new ReleaseIssue("WALLET-SESSION-CHANGED", "钱包账户或网络已变化。请切回原钱包与链 1439，恢复原订单。");
        }
      };
      const unsubscribe = ["accountsChanged", "chainChanged", "disconnect"]
        .map((event) => listenWalletEvent(provider, event, onChange));
      try {
        if (chain !== profile.chainId) throw new ReleaseIssue("WALLET-WRONG-CHAIN", "请切换到 Injective EVM 测试网（链 1439）再继续。");
        const wallet = await releaseStep("WALLET-CONNECT", () => connectedReleaseSigner(profile, provider, account, check));
        const flow = createReleaseCheckout({
          profile, release, identity, requestId: id,
          setStatus, showOrder: setOrder,
          proofBase: new URL("/suite-v5-release/proof/", location.origin),
          confirmPayment: (message) => new Promise<boolean>((resolve) => {
            confirm.current = (accepted) => {
              confirm.current = null;
              setConfirmation("");
              resolve(accepted);
            };
            setConfirmation(message);
          }),
          onDownload: (payload, digest, automatic) => {
            clearDownload();
            const url = URL.createObjectURL(new Blob([payload], { type: "application/x-tar" }));
            downloadUrl.current = url;
            setDownload({ url, digest });
            setStatus("已验证签名和文件清单，可下载 Release。");
            if (automatic) {
              const link = document.createElement("a");
              link.href = url;
              link.download = release.filename;
              link.click();
            }
          },
        });
        await action(flow, wallet, check);
        check();
      } finally {
        unsubscribe.forEach((remove) => remove());
      }
    });
  }

  function switchNetwork(current: Eip1193) {
    return run(async () => {
      setStatus("请在钱包中切换到 Injective EVM 测试网（链 1439）。");
      await releaseStep("WALLET-NETWORK", () => ensureWalletChain(current, loadConfig()));
      setStatus("网络已切换。可以继续原订单。");
    });
  }

  const connectedToTestnet = provider && chain === profile.chainId;
  const knownTransaction = order?.transaction ?? order?.receipt?.transaction;
  const waiting = !order?.grantId && Boolean(knownTransaction) && order?.status !== "reverted" && order?.status !== "rejected";
  const showKeyInput = !identity && hasKey;
  const walletLabel = connected ? connected.label + " · " + truncateAddress(connected.ethAddress) : "尚未连接钱包";
  const recovered = selected?.status === "settled";
  const originalHash = selected?.transaction && selected.status !== "reverted" ? selected.transaction : "";
  const manualHash = (originalHash || transaction).trim().toLowerCase();

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger render={<Button size="lg" />}>购买并解锁</DialogTrigger>
      <DialogContent className="suite-v5-checkout-popup sm:max-w-lg" showCloseButton={!busy || Boolean(confirmation)}>
        <DialogHeader className="pr-8">
          <DialogTitle className="text-lg leading-snug">{chooseWallet ? "选择付款钱包" : release.title}</DialogTitle>
          <DialogDescription>固定 Release · 0.1 WINJ · Injective EVM 测试网（链 1439）</DialogDescription>
        </DialogHeader>
        {chooseWallet ? (
          <>
            <WalletOptions onConnected={() => setChooseWallet(false)} />
            <Button variant="ghost" onClick={() => { cancelWalletConnect(); setChooseWallet(false); }}>返回付款</Button>
          </>
        ) : (
          <>
            <div className="suite-v5-wallet-summary">
              <WalletCards size={18} aria-hidden />
              <span>{walletLabel}</span>
              {connected && <span className="text-muted-foreground">{chain === profile.chainId ? "链 1439" : "网络不匹配"}</span>}
            </div>

            {issue && (
              <Alert variant="destructive">
                <AlertTitle>{issue.message}</AlertTitle>
                <AlertDescription className="break-all">{issue.code} · Request ID {issue.id}</AlertDescription>
              </Alert>
            )}
            {status && <p className="m-0 text-sm" role="status">{status}</p>}
            {busy && !confirmation && <Progress value={null} aria-label="付款流程进行中" className="suite-v5-progress" />}

            {confirmation && (
              <Alert role="status">
                <AlertTitle>确认本次付款</AlertTitle>
                <AlertDescription className="whitespace-pre-line">{confirmation}</AlertDescription>
                  {order?.recipient && (
                    <AlertDescription className="break-all">
                      CypherOS 私密收款地址 <code>{order.recipient}</code>
                    </AlertDescription>
                  )}
              </Alert>
            )}

            {showKeyInput && (
              <div className="grid gap-2">
                <Label htmlFor={keyId}>载入设备上的读取密钥</Label>
                <Input id={keyId} type="file" accept=".json,application/json" className="h-10" disabled={busy}
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    event.target.value = "";
                    if (file) void loadKey(file);
                  }} />
                <span className="text-xs text-muted-foreground">密钥用于在此设备验证和解密文件。</span>
              </div>
            )}

            {download && <div className="grid gap-1">
              <a className="inline-flex items-center gap-2" href={download.url} download={release.filename}>
                <CloudDownload size={16} /> 再次下载已验证的 Release
              </a>
              <code className="break-all text-xs text-muted-foreground">SHA-256 {download.digest}</code>
            </div>}

            <div className="grid gap-2">
              {confirmation ? (
                <>
                  <Button size="lg" onClick={() => confirm.current?.(true)}>确认支付 0.1 WINJ</Button>
                  <Button variant="ghost" onClick={() => confirm.current?.(false)}>取消本次付款</Button>
                </>
              ) : !provider || !account ? (
                <Button size="lg" disabled={busy || connecting} onClick={() => setChooseWallet(true)}>连接钱包</Button>
              ) : !connectedToTestnet ? (
                <Button size="lg" disabled={busy || connecting} onClick={() => void switchNetwork(provider)}>切换到链 1439</Button>
              ) : !identity ? (
                !hasKey && <Button size="lg" disabled={busy} onClick={() => void generateKey()}><KeyRound /> 生成并下载读取密钥</Button>
              ) : !download && (
                <Button size="lg" disabled={busy || order?.status === "rejected"} onClick={() =>
                  void runWithWallet((flow, wallet, check) => flow.checkout(wallet, check))}>
                  {busy && <LoaderCircle className="motion-safe:animate-spin" />}
                  {busy ? "正在处理…" : order?.grantId ? "读取并下载" : waiting ? "查询原交易" :
                    order ? "继续原订单" : "继续结账 · 0.1 WINJ"}
                </Button>
              )}
            </div>

            {!busy && (
              <Collapsible open={recovery} onOpenChange={setRecovery}>
                <CollapsibleTrigger render={<Button variant="ghost" className="w-full justify-between" />}>
                  {order ? "订单详情与恢复" : "已有订单或读取密钥"} <ChevronDown />
                </CollapsibleTrigger>
                <CollapsibleContent className="suite-v5-recovery grid gap-3 pt-2">
                  {order && (
                    <dl className="grid gap-1 text-xs wrap-anywhere" aria-label="付款回执">
                      <div>订单 <code>{order.id}</code></div>
                      <div>{order.grantId ? orderStatus.settled : orderStatus[order.status ?? "pending"]}</div>
                      {order.recipient && !order.grantId && <div>CypherOS 收款地址 <code>{order.recipient}</code></div>}
                      {knownTransaction && <div>原交易 <code>{knownTransaction}</code></div>}
                      {order.receipt?.block && <div>最终确认区块 {order.receipt.block}</div>}
                      {order.paymentReceipt?.finalized === false && (
                        <div>观察区块 {order.paymentReceipt.block} · 最终区块 {order.paymentReceipt.finalizedBlock ?? "未知"}</div>
                      )}
                    </dl>
                  )}
                  {!showKeyInput && !download && <div className="grid gap-2">
                    <Label htmlFor={keyId}>载入读取密钥</Label>
                    <Input id={keyId} type="file" accept=".json,application/json" className="h-10"
                      onChange={(event) => {
                        const file = event.target.files?.[0];
                        event.target.value = "";
                        if (file) void loadKey(file);
                      }} />
                  </div>}
                  {!order?.grantId && <div className="grid gap-2">
                    <Button variant="outline" onClick={() => void generateKey()}>下载备用读取密钥</Button>
                    <Button variant="outline" disabled={!connectedToTestnet || !identity} onClick={() => void runWithWallet(async (flow, wallet, check) => {
                      const found = await flow.listOrders(wallet, check);
                      setOrders(found);
                      setSelected(found[0] ?? null);
                      setTransaction("");
                      setStatus(found.length ? "已找到订单。使用原密钥可查询付款，使用新密钥可签名换钥。" : "当前钱包没有此 Release 的订单。");
                    })}>签名查询原订单</Button>
                  </div>}
                  {orders.length > 0 && (
                    <fieldset className="grid min-w-0 gap-2 border-0 p-0">
                      <legend className="mb-2 text-sm font-medium">选择原订单</legend>
                      {orders.map((item) => (
                        <label key={item.id} className="flex items-start gap-2 text-xs wrap-anywhere">
                          <input type="radio" name={transactionId} checked={selected?.id === item.id}
                            onChange={() => { setSelected(item); setTransaction(""); }} />
                          <span>{orderStatus[item.status ?? "pending"]} · {item.id}{item.receipt?.transaction && <><br />{item.receipt.transaction}</>}</span>
                        </label>
                      ))}
                      {selected && selected.status !== "rejected" && (
                        <>
                          {!recovered && <div className="grid gap-2">
                            <Label htmlFor={transactionId}>原付款交易哈希</Label>
                            <Input id={transactionId} value={originalHash || transaction} readOnly={Boolean(originalHash)}
                              onChange={(event) => setTransaction(event.target.value)} spellCheck={false} autoComplete="off"
                              placeholder="0x…" />
                          </div>}
                          <Button variant="outline" disabled={!recovered && !transactionHash.test(manualHash)}
                            onClick={() => void runWithWallet(async (flow, wallet, check) => {
                              await flow.recoverKey(wallet, selected, manualHash, check);
                              setStatus("订单读取密钥已确认。请备份该文件，再读取 Release。");
                              setOrders([]);
                              setSelected(null);
                            })}>核验原订单并确认读取密钥</Button>
                        </>
                      )}
                    </fieldset>
                  )}
                </CollapsibleContent>
              </Collapsible>
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
