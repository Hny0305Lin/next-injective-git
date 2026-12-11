import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown, CloudDownload, KeyRound, WalletCards } from "lucide-react";
import { formatUnits, stringToHex } from "viem";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import { Separator } from "@/components/ui/separator";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { WalletOptions } from "@/components/WalletModal";
import {
  acquireWalletTransactionLock,
  assertWalletAuthorized,
  assertWalletAuthorizationCurrent,
  listenWalletEvent,
  useWallet,
} from "@/lib/WalletContext";
import { loadConfig } from "@/lib/profile";
import {
  checkoutStorageScope,
  loadCheckoutRecord,
  saveCheckoutKey,
  saveCheckoutOrder,
  setCheckoutKeyLookup,
} from "@/lib/suite-v5-checkout-storage";
import { ensureWalletChain } from "@/lib/transport";
import { truncateAddress } from "@/lib/utils";
import { onWalletConnectSignatureSent, walletConnectCanSign, WALLETCONNECT_ID } from "@/lib/walletconnect";
import {
  createReleaseCheckout, downloadJSON, encryptionIdentity, importReadingKey, readingKeyMarker, validateReadingKey,
  type CheckoutOrder, type CheckoutProfile, type ReadingKey, type ReleaseOrder, type ReleaseSigner, type VerifiedArchiveFile,
} from "../../../../contracts/evm-v5-cypheros/web/experiments/suite-v5/release-checkout.mjs";
import { ReleaseIssue, releaseStep } from "../../../../contracts/evm-v5-cypheros/web/experiments/suite-v5/release-errors.mjs";
import { connectedReleaseSigner } from "../../../../contracts/evm-v5-cypheros/web/experiments/suite-v5/wallet-browser.mjs";
import { archiveFileFormat, SuiteV5ReceiptButton } from "./SuiteV5Receipt";

type Release = Parameters<typeof createReleaseCheckout>[0]["release"] & {
  amount: string;
  currency: string;
  assetDecimals: number;
};
type Checkout = ReturnType<typeof createReleaseCheckout>;
type Check = () => void;
type Action = (flow: Checkout, wallet: ReleaseSigner, check: Check) => Promise<void>;
type CheckoutIssue = { message: string; code: string; id: string };
export type VerifiedReleaseArchive = { blob: Blob; files: VerifiedArchiveFile[]; sourceCommit: string };
type VerifiedDownload = VerifiedReleaseArchive & { url: string; digest: string; size: number; redownload: boolean };

const keyFilename = "igit-v5-reading-key.json";
const transactionHash = /^0x[0-9a-fA-F]{64}$/;
const orderStatus = {
  pending: "待付款或待验款", submitted: "已登记，等待链上确认", confirmed: "已最终确认，待恢复授权",
  reverted: "原交易已回滚", rejected: "原交易与订单不匹配", settled: "付款已核验",
};
const storageMessage = "浏览器存储不可用。请下载密钥备份，或在订单详情中用原钱包签名恢复。";
const keySavedMessage = "密钥已保存在此浏览器";
let activeOperation: object | null = null;

function legacyKeySaved(marker: string) {
  try {
    return localStorage.getItem(marker) === "saved";
  } catch {
    return false;
  }
}

function ReleaseDownloadLink({ download, filename, primary = false }: {
  download: VerifiedDownload; filename: string; primary?: boolean;
}) {
  return (
    <a data-slot="button" className={buttonVariants({
      variant: primary ? "default" : "outline",
      size: "lg",
      className: primary ? "btn suite-v5-release-button" : "btn suite-v5-download-link",
    })}
      href={download.url} download={filename}>
      {!primary && <CloudDownload className="size-3.5" aria-hidden />}
      {download.redownload ? "重新下载" : "下载"}
    </a>
  );
}

function DownloadArea({ download, filename, receipt }: { download: VerifiedDownload; filename: string; receipt: ReactNode }) {
  return (
    <section aria-label="已验证的 Release 下载" className="suite-v5-checkout-section">
      <div className="flex flex-wrap items-center gap-2">
        <ReleaseDownloadLink download={download} filename={filename} />
        {receipt}
      </div>
      <CheckoutDetailsTable title="归档详情" titleClassName="sr-only">
        <CheckoutDetailsRow label="归档文件名">{filename}</CheckoutDetailsRow>
        <CheckoutDetailsRow label="归档大小">{download.size.toLocaleString()} 字节</CheckoutDetailsRow>
        <CheckoutDetailsRow label="SHA-256"><code>{download.digest}</code></CheckoutDetailsRow>
      </CheckoutDetailsTable>
      {download.files.length > 0 && (
        <>
          <h3>包内文件 · {download.files.length} 个</h3>
          <Table aria-label="已验证的包内文件" className="suite-v5-download-table">
            <TableHeader>
              <TableRow>
                <TableHead>文件名或相对路径</TableHead>
                <TableHead>格式</TableHead>
                <TableHead>大小</TableHead>
                <TableHead>SHA-256</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {download.files.map((file) => (
                <TableRow key={file.path}>
                  <TableCell>{file.path}</TableCell>
                  <TableCell>{archiveFileFormat(file.path) ?? "无扩展名"}</TableCell>
                  <TableCell>{file.size.toLocaleString()} 字节</TableCell>
                  <TableCell><code>{file.sha256}</code></TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </>
      )}
    </section>
  );
}

function CheckoutDetailsTable({ title, titleClassName, children }: { title: string; titleClassName?: string; children: ReactNode }) {
  const headingId = useId();
  return (
    <section className="suite-v5-checkout-section" aria-labelledby={headingId}>
      <h3 id={headingId} className={titleClassName}>{title}</h3>
      <div className="overflow-hidden rounded-md border border-border">
        <Table aria-labelledby={headingId} className="table-fixed">
          <TableBody>{children}</TableBody>
        </Table>
      </div>
    </section>
  );
}

function CheckoutDetailsRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <TableRow className="border-border">
      <TableHead scope="row" className="h-auto w-[35%] bg-muted/40 px-2.5 py-2.5 whitespace-normal text-muted-foreground sm:w-32 sm:px-3">
        {label}
      </TableHead>
      <TableCell className="px-3 py-2.5 whitespace-normal wrap-anywhere [&_code]:font-mono [&_code]:text-xs">
        {children}
      </TableCell>
    </TableRow>
  );
}

function ReceiptLink({ href, children }: { href: string; children: string }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className="suite-v5-receipt-link"><code>{children}</code></a>
  );
}

export function SuiteV5Checkout({ profile, release, evmExplorer, evmRpc, renderPage }: {
  profile: CheckoutProfile;
  release: Release;
  evmExplorer: string;
  evmRpc: string;
  renderPage: (actions: ReactNode, archive: VerifiedReleaseArchive | null, paid: boolean) => ReactNode;
}) {
  const releasePrice = `${formatUnits(BigInt(release.amount), release.assetDecimals)} ${release.currency}`;
  const { connected, provider, connecting, cancelWalletConnect, disconnect } = useWallet();
  const account = connected?.ethAddress.toLowerCase();
  const chain = connected?.chainId;
  const runtimeScope = account && chain === profile.chainId
    ? JSON.stringify([account, chain, profile.directory.toLowerCase(), release.resource, release.digest]) : "";
  const scope = runtimeScope ? checkoutStorageScope(runtimeScope) : "";
  const [open, setOpen] = useState(false);
  const [chooseWallet, setChooseWallet] = useState(false);
  const [identity, setIdentity] = useState<ReadingKey | null>(null);
  const [candidate, setCandidate] = useState<ReadingKey | null>(null);
  const [savedKey, setSavedKey] = useState("");
  const [loadedScope, setLoadedScope] = useState("");
  const [storageIssue, setStorageIssue] = useState("");
  const [recovery, setRecovery] = useState(false);
  const [needsLookup, setNeedsLookup] = useState(false);
  const [order, setOrder] = useState<CheckoutOrder | null>(null);
  const [orders, setOrders] = useState<ReleaseOrder[]>([]);
  const [selected, setSelected] = useState<ReleaseOrder | null>(null);
  const [transaction, setTransaction] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [issue, setIssue] = useState<CheckoutIssue | null>(null);
  const [confirmation, setConfirmation] = useState("");
  const [download, setDownload] = useState<VerifiedDownload | null>(null);
  const confirm = useRef<((accepted: boolean) => void) | null>(null);
  const downloadUrl = useRef("");
  const contextGeneration = useRef(0);
  const interaction = useRef(0);
  const liveRequest = useRef("");
  const walletLookup = useRef<AbortController | null>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const keyId = useId();
  const keySavedHintId = useId();
  const transactionId = useId();
  const restoring = Boolean(scope && scope !== loadedScope);
  const paid = Boolean(scope && !restoring && identity && order?.publicKey === identity.publicKey && order.grantId);
  const key = candidate ?? identity;
  const hasSavedKey = Boolean(identity && identity.publicKey === savedKey);
  const awaitingKey = Boolean(order && order.publicKey !== identity?.publicKey);
  const knownTransaction = order?.transaction ?? order?.receipt?.transaction;
  const waiting = Boolean(!order?.grantId && knownTransaction && order?.status !== "reverted" && order?.status !== "rejected");

  useEffect(() => {
    if (status !== keySavedMessage) return;
    const timer = window.setTimeout(() => setStatus(current => current === keySavedMessage ? "" : current), 4_000);
    return () => window.clearTimeout(timer);
  }, [status]);

  function clearDownload() {
    if (downloadUrl.current) URL.revokeObjectURL(downloadUrl.current);
    downloadUrl.current = "";
    setDownload(null);
  }

  useLayoutEffect(() => {
    const generation = ++contextGeneration.current;
    confirm.current?.(false);
    setIdentity(null);
    setCandidate(null);
    setLoadedScope("");
    setSavedKey("");
    setOrder(null);
    setOrders([]);
    setSelected(null);
    setTransaction("");
    setIssue(null);
    setStatus("");
    setStorageIssue("");
    setNeedsLookup(false);
    setRecovery(false);
    clearDownload();
    if (scope) {
      const legacy = legacyKeySaved(readingKeyMarker(profile, release));
      void loadCheckoutRecord(scope).then(async (record) => {
        const validated = record.identity && await validateReadingKey(record.identity).catch(() => null);
        if (contextGeneration.current !== generation) return;
        setIdentity(validated || null);
        setSavedKey(validated?.publicKey ?? "");
        setOrder(record.order ? { ...record.order, buyer: account ?? "" } : null);
        if (record.identity && !validated) setStorageIssue("保存的密钥无法校验。请导入备份或签名恢复原订单。");
        if (!validated && (legacy || record.order)) {
          setNeedsLookup(true);
          setRecovery(true);
        } else if (validated && !record.order) {
          setNeedsLookup(record.requiresOrderLookup ?? legacy);
        }
      }).catch(() => {
        if (contextGeneration.current !== generation) return;
        setStorageIssue(storageMessage);
        setNeedsLookup(legacy);
        setRecovery(true);
      }).finally(() => {
        if (contextGeneration.current === generation) setLoadedScope(scope);
      });
    }
    return () => {
      contextGeneration.current++;
      walletLookup.current?.abort();
      confirm.current?.(false);
      if (downloadUrl.current) URL.revokeObjectURL(downloadUrl.current);
      downloadUrl.current = "";
    };
    // The stored scope is a digest of the runtime wallet, chain, directory and Release identifiers.
  }, [account, chain, provider, runtimeScope, scope, profile.directory, release.resource, release.digest]);

  function changeOpen(next: boolean) {
    if (!next) {
      interaction.current++;
      walletLookup.current?.abort();
      confirm.current?.(false);
      if (chooseWallet) cancelWalletConnect();
      setChooseWallet(false);
      setStatus("");
      setDownload(current => current && !current.redownload ? { ...current, redownload: true } : current);
    }
    setOpen(next);
  }

  async function run(action: (requestId: string, check: Check) => Promise<void>) {
    if (liveRequest.current || restoring) return;
    const id = crypto.randomUUID();
    if (activeOperation) {
      setIssue({ id, code: "CHECKOUT-BUSY", message: "此页面正在处理另一项付款操作。请等待原操作完成。" });
      return;
    }
    const token = {};
    const generation = contextGeneration.current;
    const opened = interaction.current;
    const isCurrent = () => generation === contextGeneration.current && opened === interaction.current;
    const check = () => {
      if (!isCurrent()) throw new ReleaseIssue("CHECKOUT-INTERRUPTED", "请重新打开付款窗口继续原订单。");
    };
    activeOperation = token;
    liveRequest.current = id;
    setBusy(true);
    setStatus("");
    setIssue(null);
    const timer = window.setTimeout(() => {
      if (isCurrent()) setIssue({ id, code: "CHECKOUT-WAITING",
        message: "请求耗时较长。请检查钱包是否有待确认请求，或稍后查询原交易。" });
    }, 75_000);
    try {
      await action(id, check);
      if (isCurrent()) setIssue(null);
    } catch (error) {
      if (!isCurrent()) return;
      const failure = error instanceof ReleaseIssue ? error : null;
      if (failure && /READ|PAYMENT_(AMOUNT_MISMATCH|EVENT_MISMATCH|TRANSACTION_CONFLICT)/.test(failure.code)) {
        setRecovery(true);
        if (failure.code.includes("READING_KEY_MISMATCH") || failure.code === "RELEASE-READ-ACCESS_DENIED") {
          setNeedsLookup(true);
          if (identity?.publicKey === savedKey) {
            void setCheckoutKeyLookup(scope, savedKey, true).catch(() => undefined);
          }
        }
      }
      setStatus("");
      setIssue({ id: failure?.requestId ?? id, code: failure?.code ?? "CHECKOUT-ERROR",
        message: failure?.message ?? "操作未完成。请用原钱包和读取密钥继续原订单。" });
    } finally {
      window.clearTimeout(timer);
      if (activeOperation === token) activeOperation = null;
      liveRequest.current = "";
      setBusy(false);
    }
  }

  function prepareKey(file?: File) {
    if (!scope) return;
    return run(async (_, check) => {
      const prepared = file ? await importReadingKey(file).catch(() => {
        throw new ReleaseIssue("KEY-INVALID", "读取密钥文件无效。请导入原订单的 JSON 备份，或签名查询原订单。");
      }) : await encryptionIdentity();
      check();
      const replacing = Boolean((identity && (order || savedKey) && identity.publicKey !== prepared.publicKey) ||
        (order && order.publicKey !== prepared.publicKey));
      if (replacing) {
        setCandidate(prepared);
        setRecovery(true);
      } else {
        clearDownload();
        setIdentity(prepared);
        setCandidate(null);
        if (file && !order) setNeedsLookup(true);
      }
      setOrders([]);
      setSelected(null);
      setTransaction("");
      setStatus(replacing ? "已载入候选密钥。确认原订单后即可使用。" : "读取密钥已载入。");
    });
  }

  function saveKey() {
    if (!scope || !identity) return;
    return run(async (_, check) => {
      try {
        await saveCheckoutKey(scope, identity, needsLookup);
      } catch {
        throw new ReleaseIssue("KEY-SAVE", storageMessage);
      }
      check();
      setSavedKey(identity.publicKey);
      setStorageIssue("");
      setStatus(keySavedMessage);
    });
  }

  async function rememberOrder(value: CheckoutOrder, usedKey: ReadingKey, replace: boolean, check: Check) {
    const scopedOrder = { ...value, publicKey: usedKey.publicKey };
    try {
      const record = await saveCheckoutOrder(scope, scopedOrder, replace ? usedKey : undefined);
      check();
      setSavedKey(record.identity?.publicKey ?? "");
    } catch {
      check();
      setStorageIssue(storageMessage);
    }
    check();
    if (replace) {
      clearDownload();
      setIdentity(usedKey);
      setCandidate(null);
    }
    setOrder(scopedOrder);
    setNeedsLookup(false);
  }

  function runWithWallet(identityForAction: ReadingKey | null, action: Action | "lookup", { replace = false } = {}) {
    if (!scope || !provider || !account || (action !== "lookup" && !identityForAction)) return;
    return run(async (id, checkInteraction) => {
      const mobile = connected?.id === WALLETCONNECT_ID;
      const lookup = mobile && action === "lookup" ? new AbortController() : null;
      walletLookup.current = lookup;
      let walletChange: ReleaseIssue | undefined;
      let releaseTransactionLock: (() => void) | undefined;
      const invalidateWallet = (message: string) => {
        if (walletChange) return;
        walletChange = new ReleaseIssue("WALLET-SESSION-CHANGED", message);
        lookup?.abort(walletChange);
        confirm.current?.(false);
      };
      const check = () => {
        checkInteraction();
        if (walletChange) throw walletChange;
        assertWalletAuthorizationCurrent(provider, account);
      };
      const unsubscribe = [
        listenWalletEvent(provider, "accountsChanged", (accounts) => {
          const current = Array.isArray(accounts) ? accounts[0] : undefined;
          if (typeof current !== "string" || current.toLowerCase() !== account) {
            invalidateWallet("钱包账户已变更。请切回原订单使用的账户后重试。");
          }
        }),
        listenWalletEvent(provider, "chainChanged", (value) => {
          const chainId = typeof value === "string" && /^(?:0x[0-9a-f]+|[0-9]+)$/i.test(value) ? Number(value) : value;
          if (chainId !== profile.chainId) invalidateWallet(`钱包网络已变更。请切回 Injective EVM 测试网（链 ${profile.chainId}）。`);
        }),
        listenWalletEvent(provider, "disconnect", () => invalidateWallet("钱包已断开。请重新连接原订单使用的钱包。")),
      ];
      try {
        await assertWalletAuthorized(provider, account);
        const requireSigningSession = () => {
          if (mobile && !walletConnectCanSign(provider, profile.chainId, account)) {
            throw new ReleaseIssue("WALLETCONNECT-SESSION", "当前 WalletConnect 会话未授权此账户在链 1439 签名。请重新连接原钱包。");
          }
        };
        requireSigningSession();
        const wallet = await releaseStep("WALLET-CONNECT", () => connectedReleaseSigner(profile, provider, account, check));
        const signMessage = wallet.signMessage;
        wallet.signMessage = async ({ message }) => {
          check();
          await assertWalletAuthorized(provider, account);
          requireSigningSession();
          if (!lookup) {
            const signature = await signMessage({ message });
            check();
            await assertWalletAuthorized(provider, account);
            return signature;
          }
          lookup.signal.throwIfAborted();
          setStatus("正在通过 WalletConnect 发送订单查询签名请求…");
          const stop = onWalletConnectSignatureSent(provider, profile.chainId, stringToHex(message), account, () => {
            if (!lookup.signal.aborted) setStatus("等待手机钱包响应。请打开钱包应用，用原账户确认订单查询签名。");
          });
          const signal = AbortSignal.any([lookup.signal, AbortSignal.timeout(60_000)]);
          let abort: () => void = () => {};
          try {
            const signature = await Promise.race([
              new Promise<never>((_, reject) => {
                abort = () => reject(walletChange ?? new ReleaseIssue("WALLETCONNECT-LOOKUP-TIMEOUT",
                  "未收到查单签名。请检查手机钱包中的待处理请求，或重新连接原钱包后再查一次。"));
                signal.addEventListener("abort", abort, { once: true });
              }),
              signMessage({ message }),
            ]);
            check();
            await assertWalletAuthorized(provider, account);
            setStatus("已收到签名，正在查询原订单…");
            return signature;
          } finally {
            signal.removeEventListener("abort", abort);
            stop();
          }
        };
        const sendTransaction = wallet.sendTransaction;
        wallet.sendTransaction = async (transaction) => {
          check();
          await assertWalletAuthorized(provider, account);
          releaseTransactionLock ??= await acquireWalletTransactionLock();
          check();
          await assertWalletAuthorized(provider, account);
          return sendTransaction(transaction);
        };
        const usedKey = identityForAction ?? await encryptionIdentity();
        check();
        const flow = createReleaseCheckout({
          profile, release, identity: usedKey, requestId: id,
          setStatus: (message) => {
            check();
            setStatus(lookup ? "正在获取订单查询的签名挑战…" : message);
          },
          showOrder: (value) => rememberOrder(value, usedKey, replace && Boolean(value.grantId), check),
          proofBase: new URL("/suite-v5-release/proof/", location.origin),
          confirmPayment: (message) => new Promise<boolean>((resolve) => {
            check();
            confirm.current = (accepted) => {
              confirm.current = null;
              setConfirmation("");
              resolve(accepted);
            };
            setConfirmation(message);
          }),
          onDownload: (payload, digest, automatic, files, sourceCommit) => {
            check();
            clearDownload();
            const blob = new Blob([payload], { type: "application/x-tar" });
            const url = URL.createObjectURL(blob);
            downloadUrl.current = url;
            setDownload({ blob, url, digest, size: blob.size, files, sourceCommit, redownload: false });
            setStatus("已验证归档和文件清单。");
            if (automatic) {
              const link = document.createElement("a");
              link.href = url;
              link.download = release.filename;
              link.click();
            }
          },
        });
        if (action === "lookup") {
          const found = await flow.listOrders(wallet, check);
          if (!identityForAction) {
            if (order) setCandidate(usedKey);
            else setIdentity(usedKey);
          }
          setOrders(found);
          setSelected(found[0] ?? null);
          setTransaction("");
          const matched = found.find(item => item.keyMatches && item.grantId) ?? found.find(item => item.keyMatches);
          if (matched) {
            await rememberOrder({ ...matched, buyer: account }, usedKey, usedKey !== identity, check);
          } else if (found.length) {
            setRecovery(true);
          } else {
            setNeedsLookup(false);
            if (usedKey.publicKey === savedKey) {
              void setCheckoutKeyLookup(scope, savedKey, false).catch(() => undefined);
            }
          }
          setStatus(matched ? "" : found.length
            ? "请选择原订单，使用备份密钥或签名恢复读取授权。"
            : "当前钱包没有此 Release 的订单，可以继续结账。");
        } else {
          await action(flow, wallet, check);
        }
      } finally {
        releaseTransactionLock?.();
        walletLookup.current = null;
        unsubscribe.forEach((remove) => remove());
      }
    });
  }

  function choosePaymentWallet() { setChooseWallet(true); }

  function reconnectPaymentWallet() {
    interaction.current++;
    walletLookup.current?.abort();
    setStatus("");
    setIssue(null);
    disconnect();
    choosePaymentWallet();
  }

  function read() {
    clearDownload();
    void runWithWallet(identity, (flow, wallet, check) => flow.readRelease(wallet, check));
  }

  function payOrResume() {
    if (!identity || needRecovery) return;
    void runWithWallet(identity, async (flow, wallet, check) => {
      if (waiting && order && knownTransaction) {
        await flow.verifyOriginalPayment(wallet, order, knownTransaction, check);
        await flow.readRelease(wallet, check, true);
      } else {
        await flow.checkout(wallet, check);
      }
    });
  }

  const selectedHash = selected?.transaction ?? selected?.receipt?.transaction;
  const originalHash = selected?.status !== "reverted" ? selectedHash : "";
  const manualHash = (originalHash || transaction).trim().toLowerCase();
  const needRecovery = !paid && (awaitingKey || needsLookup || (!order && orders.length > 0));
  const showKeyImport = Boolean(scope && !restoring && (!hasSavedKey || needRecovery || needsLookup || candidate));
  const showRecoveryActions = !paid || order?.keyMatches !== true || needsLookup || Boolean(candidate);
  const lookupBeforeCheckout = needRecovery && needsLookup && orders.length === 0;
  const orderSummary = order || selected;
  const summaryStatus = orderSummary?.grantId ? "settled" : orderSummary?.status ?? "pending";
  const summaryTransaction = orderSummary?.transaction ?? orderSummary?.receipt?.transaction;
  const summaryBlock = orderSummary?.receipt?.block;
  const walletLabel = connected ? connected.label + " · " + truncateAddress(connected.ethAddress) : "尚未连接钱包";

  const actions = (
    <Dialog open={open} disablePointerDismissal onOpenChange={(next, details) => {
      if (next || details.reason === "close-press") changeOpen(next);
      else details.cancel();
    }}>
      <DialogTrigger render={<Button size="lg" variant={download?.redownload ? "outline" : "default"}
        className={download?.redownload ? "suite-v5-release-button" : undefined} disabled={restoring} />}>
        {download?.redownload ? "付款详情" : paid ? "重新读取" : "购买并解锁"}
      </DialogTrigger>
      {download?.redownload && <ReleaseDownloadLink download={download} filename={release.filename} primary />}
      <DialogContent className="suite-v5-checkout-popup sm:max-w-xl" showCloseButton={false} initialFocus={closeButton}>
        <DialogHeader className="suite-v5-checkout-header">
          <DialogTitle className="text-lg leading-snug">{chooseWallet ? "选择付款钱包" : "Injective CypherOS Payment System"}</DialogTitle>
          <DialogDescription>Release · {releasePrice}</DialogDescription>
          <DialogClose className="suite-v5-dialog-close" render={<Button ref={closeButton} variant="ghost" size="icon-sm" aria-label="关闭付款弹窗" />}>×</DialogClose>
        </DialogHeader>
        <div className="suite-v5-checkout-body">
          {chooseWallet ? (
            <>
              <WalletOptions onConnected={() => setChooseWallet(false)} />
              <Button variant="ghost" onClick={() => { cancelWalletConnect(); setChooseWallet(false); }}>返回付款</Button>
            </>
          ) : (
            <>
              {connected ? (
                <div className="suite-v5-wallet-summary">
                  <WalletCards size={18} aria-hidden /><span>{walletLabel}</span>
                  {chain !== profile.chainId && <span className="text-muted-foreground">网络不匹配</span>}
                  {connected.id === WALLETCONNECT_ID && <Button variant="ghost" size="sm"
                    className="ms-auto" disabled={Boolean(download) || (busy && !walletLookup.current)}
                    onClick={reconnectPaymentWallet}>重新连接钱包</Button>}
                </div>
              ) : (
                <Button variant="outline" className="suite-v5-wallet-summary" onClick={choosePaymentWallet} disabled={busy || connecting}>
                  <WalletCards size={18} aria-hidden />{walletLabel}
                </Button>
              )}

              {issue && (
                <Alert variant="destructive">
                  <AlertTitle>{issue.message}</AlertTitle>
                  <AlertDescription className="wrap-anywhere">{issue.code} · Request ID {issue.id}</AlertDescription>
                </Alert>
              )}
              {storageIssue && <p className="suite-v5-help" role="status">{storageIssue}</p>}
              {status && <p className="m-0 text-sm" role="status">{status}</p>}
              {(busy || restoring) && !confirmation && <Progress value={null} aria-label="付款流程进行中" className="suite-v5-progress" />}
              {download && <DownloadArea download={download} filename={release.filename} receipt={
                paid && order?.receipt && <SuiteV5ReceiptButton key={order.id} files={download.files}
                  order={{ ...order, receipt: order.receipt }} amount={release.amount} currency={release.currency}
                  assetDecimals={release.assetDecimals} rpc={evmRpc}
                  chainId={profile.chainId} explorer={evmExplorer} />
              } />}

              {confirmation ? (
                <div className="grid gap-2">
                  <Alert role="status">
                    <AlertTitle>确认本次付款</AlertTitle>
                    <AlertDescription className="whitespace-pre-line">{confirmation}</AlertDescription>
                    {order?.recipient && <AlertDescription className="wrap-anywhere">CypherOS 私密收款地址 <code>{order.recipient}</code></AlertDescription>}
                  </Alert>
                  <Button size="lg" onClick={() => confirm.current?.(true)}>确认支付 {releasePrice}</Button>
                  <Button variant="ghost" onClick={() => confirm.current?.(false)}>取消本次付款</Button>
                </div>
              ) : !provider || !account ? (
                <Button size="lg" disabled={busy || connecting} onClick={choosePaymentWallet}>连接钱包</Button>
              ) : !scope ? (
                <Button size="lg" disabled={busy || connecting} onClick={() => void run(async (_, check) => {
                  await releaseStep("WALLET-NETWORK", () => ensureWalletChain(provider, loadConfig()));
                  check();
                })}>切换到链 1439</Button>
              ) : !restoring && (
                <>
                  {!identity && !needRecovery && <Button size="lg" disabled={busy} onClick={() => void prepareKey()}><KeyRound /> 生成读取密钥</Button>}
                  {paid && !download && <Button size="lg" disabled={busy} onClick={read}>重新读取</Button>}
                  {identity && !paid && !needRecovery && !download && (
                    <Button size="lg" disabled={busy || order?.status === "rejected"} onClick={payOrResume}>
                      {busy ? "正在处理…" : waiting ? "查询原交易" : order ? "继续原订单" : `继续结账 · ${releasePrice}`}
                    </Button>
                  )}
                  {lookupBeforeCheckout && (
                    <Button size="lg" disabled={busy} onClick={() => void runWithWallet(key, "lookup")}>
                      {busy ? "正在处理…" : "签名查询订单后继续"}
                    </Button>
                  )}
                  {needRecovery && <Button variant="outline" disabled={busy} onClick={() => setRecovery(true)}>导入密钥或恢复原订单</Button>}
                  {identity && !candidate && (
                    <div className="suite-v5-key-actions">
                      {paid && <span className="suite-v5-help">付款已核验</span>}
                      <div className="relative">
                        <Button variant="outline" className="peer w-full aria-disabled:opacity-50"
                          disabled={busy || hasSavedKey || awaitingKey} focusableWhenDisabled={hasSavedKey}
                          aria-describedby={hasSavedKey && status !== keySavedMessage ? keySavedHintId : undefined}
                          onClick={() => void saveKey()}>
                          在此浏览器保存读取密钥
                        </Button>
                        {hasSavedKey && status !== keySavedMessage && (
                          <span id={keySavedHintId} role="tooltip"
                            className="pointer-events-none invisible absolute bottom-full left-1/2 z-10 w-max max-w-full -translate-x-1/2 pb-1 peer-hover:visible peer-focus-visible:visible">
                            <span className="block rounded-md bg-foreground px-3 py-1.5 text-xs text-background">{keySavedMessage}</span>
                          </span>
                        )}
                      </div>
                      <Button variant="outline" disabled={busy} onClick={() => downloadJSON(identity, keyFilename)}>下载读取密钥</Button>
                    </div>
                  )}
                </>
              )}

              <Collapsible open={recovery} onOpenChange={setRecovery}>
                <CollapsibleTrigger render={<Button variant="ghost" className="w-full justify-between" />}>
                  订单详情与恢复 <ChevronDown />
                </CollapsibleTrigger>
                <CollapsibleContent className="suite-v5-recovery suite-v5-checkout-section">
                  {orderSummary && (
                    <>
                      <CheckoutDetailsTable title="订单信息">
                        <CheckoutDetailsRow label="订单号"><code>{orderSummary.id}</code></CheckoutDetailsRow>
                        <CheckoutDetailsRow label="状态">
                          <Badge variant={summaryStatus === "settled" ? "default" : "secondary"}
                            className="h-auto max-w-full whitespace-normal">
                            {orderStatus[summaryStatus]}
                          </Badge>
                        </CheckoutDetailsRow>
                        {order?.buyer && <CheckoutDetailsRow label="买家地址"><code>{order.buyer}</code></CheckoutDetailsRow>}
                        {order?.recipient && <CheckoutDetailsRow label="收款地址"><code>{order.recipient}</code></CheckoutDetailsRow>}
                      </CheckoutDetailsTable>
                      <Separator />
                      <CheckoutDetailsTable title="链上回执">
                        <CheckoutDetailsRow label="原交易">
                          {summaryTransaction ? (
                            <ReceiptLink href={`${evmExplorer}/tx/${encodeURIComponent(summaryTransaction)}`}>{summaryTransaction}</ReceiptLink>
                          ) : <span className="text-muted-foreground">待登记</span>}
                        </CheckoutDetailsRow>
                        {summaryBlock && (
                            <CheckoutDetailsRow label="最终确认区块">
                            <ReceiptLink href={`${evmExplorer}/block/${encodeURIComponent(summaryBlock)}`}>{String(summaryBlock)}</ReceiptLink>
                            </CheckoutDetailsRow>
                        )}
                        {orderSummary.paymentReceipt?.finalized === false && (
                          <CheckoutDetailsRow label="观察区块">
                            <code>{orderSummary.paymentReceipt.block}</code> · 最终区块 <code>{orderSummary.paymentReceipt.finalizedBlock ?? "未知"}</code>
                          </CheckoutDetailsRow>
                        )}
                      </CheckoutDetailsTable>
                    </>
                  )}
                  {showKeyImport && <Separator />}
                  <section className="suite-v5-checkout-section" hidden={!showKeyImport}>
                    <h3>读取密钥</h3>
                    <Label htmlFor={keyId}>导入读取密钥</Label>
                    <Input id={keyId} type="file" accept=".json,application/json" disabled={!scope || busy || restoring}
                      onChange={(event) => {
                        const file = event.target.files?.[0];
                        event.target.value = "";
                        if (file) void prepareKey(file);
                      }} />
                    {candidate && (
                      <div className="suite-v5-key-actions">
                        <p className="suite-v5-help">候选密钥会在授权恢复成功后替换当前密钥。</p>
                        <Button variant="outline" disabled={busy} onClick={() => downloadJSON(candidate, keyFilename)}>下载候选密钥</Button>
                        <Button variant="ghost" disabled={busy} onClick={() => { setCandidate(null); setOrders([]); setSelected(null); }}>放弃候选密钥</Button>
                      </div>
                    )}
                  </section>
                  {showRecoveryActions && <Separator />}
                  <section className="suite-v5-checkout-section" hidden={!showRecoveryActions}>
                    <h3>恢复操作</h3>
                    <div className="flex flex-wrap gap-2">
                      <Button variant="outline" disabled={!scope || busy || restoring} onClick={() => void runWithWallet(key, "lookup")}>签名查询原订单</Button>
                      {identity && <Button variant="outline" disabled={!scope || busy || restoring} onClick={() => void prepareKey()}>生成恢复密钥</Button>}
                      {hasSavedKey && !showKeyImport && (
                        <Button variant="ghost" disabled={!scope || busy || restoring}
                          onClick={() => document.getElementById(keyId)?.click()}>导入备份</Button>
                      )}
                    </div>
                    {orders.length > 0 && (
                      <fieldset className="suite-v5-checkout-section min-w-0 border-0 p-0" disabled={busy}>
                        <legend className="mb-2 text-sm font-medium">选择原订单</legend>
                        {orders.map((item) => (
                          <label key={item.id} className="flex items-start gap-2 wrap-anywhere">
                            <input type="radio" name={transactionId} checked={selected?.id === item.id}
                              onChange={() => { setSelected(item); setTransaction(""); }} />
                            <span>{orderStatus[item.status ?? "pending"]} · <code>{item.id}</code></span>
                          </label>
                        ))}
                        {selected && selected.status !== "rejected" && (
                          <>
                            {selected.status !== "settled" && (
                              <>
                                <Label htmlFor={transactionId}>原付款交易哈希</Label>
                                <Input id={transactionId} className="font-mono" value={originalHash || transaction} readOnly={Boolean(originalHash)}
                                  onChange={(event) => setTransaction(event.target.value)} spellCheck={false} autoComplete="off" placeholder="0x…" />
                              </>
                            )}
                            {key && selected.status === "settled" && selected.keyMatches === undefined && (
                              <Button variant="outline" onClick={() => void runWithWallet(key, async (flow, wallet, check) => {
                                await flow.readRelease(wallet, check);
                                await rememberOrder({ ...selected, buyer: wallet.address.toLowerCase() }, key, key !== identity, check);
                              })}>签名核对读取授权</Button>
                            )}
                            {!selected.keyMatches && (
                              <Button variant="outline" disabled={!key || (selected.status !== "settled" && !transactionHash.test(manualHash))}
                                onClick={() => void runWithWallet(key, async (flow, wallet, check) => {
                                  await flow.recoverKey(wallet, selected, manualHash, check);
                                  setOrders([]);
                                  setSelected(null);
                                  setStatus("已恢复原订单的读取授权。");
                                }, { replace: true })}>核验原订单并恢复密钥</Button>
                            )}
                          </>
                        )}
                      </fieldset>
                    )}
                  </section>
                </CollapsibleContent>
              </Collapsible>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
  return renderPage(actions, download, paid);
}
