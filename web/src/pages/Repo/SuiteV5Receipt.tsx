import { useEffect, useId, useRef, useState } from "react";
import { Download, Printer } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { createPublicClient, formatUnits, http, isHash, sha256, toBytes } from "viem";
import "@fontsource-variable/jetbrains-mono";
import { Button, buttonVariants } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import type { CheckoutOrder, VerifiedArchiveFile } from "../../../../contracts/evm-v5-cypheros/web/experiments/suite-v5/release-checkout.mjs";
import { cssPixelsPerMm, downloadReceiptPdf, receiptA4, receiptA4ContentHeight } from "./suite-v5-receipt-pdf";
import "./suite-v5-receipt.css";

const mascot = new URL("../../assets/suite-v5-receipt/igit-mascot.png", import.meta.url).href;
const memeCount = 54n;
const paperWidths = [80, 58, 30];
const receiptTime = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "UTC", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit",
});
const weiPerDisplayUnit = 10n ** 13n; // 18 wei decimals minus 5 display decimals.

export function archiveFileFormat(path: string) {
  return /[^.]\.([^.]+)$/.exec(path.split("/").at(-1) ?? "")?.[1]?.toUpperCase();
}

type PaymentMetadata = { paidAt?: number; feeWei?: bigint };
type ReceiptOrder = CheckoutOrder & { receipt: NonNullable<CheckoutOrder["receipt"]> };
type ReceiptFile = Pick<VerifiedArchiveFile, "path" | "size" | "sha256">;

const sampleFiles: ReceiptFile[] = [
  { path: "README.md", size: 12, sha256: "6efc69068ddda454eab2c51a65e83782b07dfb8f59ba17934965cf40e987334a" },
  { path: "examples/hello-injective.txt", size: 17, sha256: "7597d8e975f5015288ad0e3fe8f4240e6e46f8feeda48769b4652d24d35c31a5" },
  { path: "LICENSE", size: 23, sha256: "2fd7dd47cb89ca196ed41188cafd72d1aa4ca83293548d3569f9942880f1f18b" },
];
const sampleOrder: ReceiptOrder = {
  id: "SAMPLE-001",
  buyer: "0x0e9b38aa10a60d34a30e3cebbe3ce62b30a5c2d7",
  receipt: { transaction: "0xa7785616cb918c26b5389076d070849ce9584475e3fd44aaadafe0b9e8338d2f", block: "152562097" },
};
const samplePayment: PaymentMetadata = { paidAt: Date.parse("2026-12-10T11:03:01Z"), feeWei: 735360160000000n };

function formatReceiptInj(wei: bigint) {
  const units = (wei + weiPerDisplayUnit / 2n) / weiPerDisplayUnit;
  const digits = units.toString().padStart(6, "0");
  return digits.slice(0, -5) + "." + digits.slice(-5);
}

function ReceiptTimestamp({ timestamp }: { timestamp: number }) {
  const [day, clock] = receiptTime.format(timestamp).split(" ");
  return <time dateTime={new Date(timestamp).toISOString()}>
    <span>{day}</span> <span>{clock}</span> <small>UTC+0</small>
  </time>;
}

function readPaymentMetadata(rpc: string, chainId: number, receipt: ReceiptOrder["receipt"]) {
  const client = createPublicClient({ transport: http(rpc, { timeout: 5_000, retryCount: 0 }) });
  const hash = receipt.transaction;
  if (!isHash(hash)) return Promise.resolve({});
  return Promise.all([
    client.getChainId(), client.getTransactionReceipt({ hash }),
  ]).then(async ([actualChain, transaction]): Promise<PaymentMetadata> => {
    if (actualChain !== chainId || transaction.status !== "success" || transaction.transactionHash !== hash ||
        transaction.blockNumber.toString() !== receipt.block ||
        (receipt.blockHash && transaction.blockHash !== receipt.blockHash)) return {};

    const block = await client.getBlock({ blockHash: transaction.blockHash }).catch(() => undefined);
    return {
      paidAt: block ? Number(block.timestamp) * 1_000 : undefined,
      feeWei: typeof transaction.gasUsed === "bigint" && typeof transaction.effectiveGasPrice === "bigint"
        ? transaction.gasUsed * transaction.effectiveGasPrice : undefined,
    };
  });
}

function SuiteV5ReceiptSheet({ sheetRef, width, a4, files, order, explorer, amount, currency, assetDecimals, payment, meme, sample }: {
  sheetRef?: React.Ref<HTMLElement>;
  width: number;
  a4: boolean;
  files: ReceiptFile[];
  order: ReceiptOrder;
  explorer: string;
  amount: bigint;
  currency: string;
  assetDecimals: number;
  payment: PaymentMetadata;
  meme: string;
  sample: boolean;
}) {
  const { transaction, block } = order.receipt;
  const transactionUrl = explorer + "/tx/" + transaction;
  const blockUrl = explorer + "/block/" + block;
  const createdAt = order.createdAt !== undefined && Number.isFinite(new Date(order.createdAt).getTime()) ? order.createdAt : undefined;
  const date = createdAt ?? payment.paidAt;
  const fee = payment.feeWei;
  return (
    <article ref={sheetRef} className="suite-receipt" style={{
      width: `${width - (a4 ? 2 * receiptA4.margin : 0)}mm`,
      minHeight: a4 ? receiptA4ContentHeight : undefined,
    }} data-a4={a4} data-compact={width < 65} data-narrow={width < 48} lang="en" aria-label="iGit payment receipt">
      <header className="suite-receipt-hero" data-receipt-block>
        <div className="suite-receipt-mascot"><img src={mascot} alt="" /></div>
        <h2>iGit = <span>Injective + git</span></h2>
        <p className="suite-receipt-website">Website: igit.xyz</p>
      </header>
      <div className="suite-receipt-body">
        <section className="suite-receipt-section">
          <div data-receipt-block>
            <h3 className="suite-receipt-invoice">Injective CypherOS Invoice</h3>
            {sample && <p className="suite-receipt-note">Sample invoice · Sample file list</p>}
            <dl className="suite-receipt-meta">
              <div>
                <dt>{createdAt === undefined ? "Paid at" : "Ordered at"}</dt>
                <dd>{date !== undefined ? <ReceiptTimestamp timestamp={date} /> : "Unavailable"}</dd>
              </div>
              <div className="suite-receipt-block-number">
                <dt>Block</dt><dd><a href={blockUrl}>#{block}</a></dd>
              </div>
              {createdAt !== undefined && payment.paidAt !== undefined && <div>
                <dt>Paid at</dt><dd><ReceiptTimestamp timestamp={payment.paidAt} /></dd>
              </div>}
            </dl>
          </div>
        </section>

        <section className="suite-receipt-section">
          <div data-receipt-block>
            <h3>Package files <span>({files.length})</span></h3>
            {width >= 65 && files.length > 0 && <div className="suite-receipt-file-head" aria-hidden="true">
              <span>File path</span><span>Format</span><span>Size</span><span>SHA-256</span>
            </div>}
          </div>
          {files.map(file => (
            <dl className="suite-receipt-file" key={file.path} data-receipt-block>
              <div><dt>File path</dt><dd>{file.path}</dd></div>
              <div><dt>Format</dt><dd>{archiveFileFormat(file.path) ?? "None"}</dd></div>
              <div><dt>Size</dt><dd>{file.size.toLocaleString("en-US")} B</dd></div>
              <div><dt>SHA-256</dt><dd><code>{file.sha256.slice(0, 8)}…{file.sha256.slice(-6)}</code></dd></div>
            </dl>
          ))}
        </section>

        <section className="suite-receipt-section" aria-label="Payment amounts">
          <div data-receipt-block>
            <div className="suite-receipt-payment">
              <img src={meme} alt="" />
              <dl className="suite-receipt-amounts">
                <div><dt>Transfer amount</dt><dd>{formatUnits(amount, assetDecimals)} {currency}</dd></div>
                <div><dt>INJ network fee</dt><dd>{fee === undefined ? "Unavailable" : <>{formatReceiptInj(fee)} <small>INJ</small></>}</dd></div>
                {currency === "WINJ" && assetDecimals === 18 && <div className="suite-receipt-total">
                  <dt>Total</dt>
                  <dd>{fee === undefined ? "Unavailable" : <>{formatReceiptInj(amount + fee)} <small>INJ</small></>}</dd>
                  {!a4 && <dd className="suite-receipt-conversion">1 WINJ = 1 INJ</dd>}
                </div>}
              </dl>
            </div>
            {a4 && currency === "WINJ" && assetDecimals === 18 && <p className="suite-receipt-note">1 WINJ = 1 INJ</p>}
          </div>
        </section>

        <section className="suite-receipt-section">
          <div data-receipt-block>
            <h3>Order details</h3>
            <dl className="suite-receipt-details">
              <div><dt>Order ID</dt><dd><code>{order.id}</code></dd></div>
              <div><dt>Status</dt><dd><strong>{sample ? "Sample order" : "Payment verified"}</strong></dd></div>
              <div><dt>Buyer address</dt><dd><code>{order.buyer}</code></dd></div>
            </dl>
          </div>
        </section>

        <section className="suite-receipt-section">
          <div data-receipt-block>
            <h3>On-chain receipt</h3>
            <div className="suite-receipt-proof">
              <dl className="suite-receipt-details">
                <div><dt>Original transaction</dt><dd><a href={transactionUrl} target="_blank" rel="noreferrer"><code>{transaction}</code></a></dd></div>
              </dl>
              <a className="suite-receipt-qr" href={transactionUrl} target="_blank" rel="noreferrer">
                <QRCodeSVG value={transactionUrl} size={144} level="M" marginSize={4} title="Transaction QR code" />
                <span>Scan transaction</span>
              </a>
            </div>
          </div>
        </section>
      </div>
      <footer className="suite-receipt-footer" data-receipt-block>
        <strong><span>Make Injective</span> <span>Great Again!!!</span></strong>
      </footer>
    </article>
  );
}

export function SuiteV5SampleReceiptButton({ amount, currency, assetDecimals, explorer }: {
  amount: string; currency: string; assetDecimals: number; explorer: string;
}) {
  return <SuiteV5ReceiptButton files={sampleFiles} order={sampleOrder} amount={amount} explorer={explorer}
    currency={currency} assetDecimals={assetDecimals} sampleMetadata={samplePayment} />;
}

export function SuiteV5ReceiptButton({ files, order, amount, currency, assetDecimals, rpc, chainId, explorer, sampleMetadata }: {
  files: ReceiptFile[];
  order: ReceiptOrder;
  amount: string;
  currency: string;
  assetDecimals: number;
  explorer: string;
} & ({ rpc: string; chainId: number; sampleMetadata?: never } | { sampleMetadata: PaymentMetadata; rpc?: never; chainId?: never })) {
  const [open, setOpen] = useState(false);
  const [paper, setPaper] = useState("80");
  const [customWidth, setCustomWidth] = useState("50");
  const [chainPayment, setChainPayment] = useState<PaymentMetadata | undefined>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [frameWidth, setFrameWidth] = useState(0);
  const titleId = useId();
  const sheet = useRef<HTMLElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const a4 = paper === "a4";
  const requestedWidth = a4 ? receiptA4.width : Number(paper === "custom" ? customWidth : paper);
  const valid = requestedWidth >= 30 && requestedWidth <= 210;
  const width = valid ? requestedWidth : 80;
  const zoom = frameWidth ? Math.min(width < 48 ? 1.4 : 1, frameWidth / (width * cssPixelsPerMm)) : 1;
  const payment = sampleMetadata ?? chainPayment;
  const sample = sampleMetadata !== undefined;
  const label = sample ? "打印小票（样票）" : "打印小票";
  const memeHash = sha256(toBytes(`${order.receipt.block}:${order.id.toLowerCase()}`));
  const memeNumber = (BigInt(memeHash) % memeCount + 1n).toString().padStart(2, "0");
  const meme = `/injective-ninja/injminininja-${memeNumber}.png`;

  useEffect(() => {
    if (!open || !frame.current) return;
    const observer = new ResizeObserver(([entry]) => setFrameWidth(entry.contentRect.width));
    observer.observe(frame.current);
    return () => observer.disconnect();
  }, [open]);

  useEffect(() => {
    if (!open || rpc === undefined || chainId === undefined) return;
    let live = true;
    void readPaymentMetadata(rpc, chainId, order.receipt).catch(() => ({})).then(value => {
      if (live) setChainPayment(value);
    });
    return () => { live = false; };
  }, [open, rpc, chainId, order.receipt]);

  async function download() {
    if (!sheet.current || !valid || busy || !payment) return;
    setBusy(true);
    setError("");
    try {
      await downloadReceiptPdf(sheet.current, { width, a4 }, sample ? "igit-receipt-sample.pdf" : `igit-receipt-${order.id}.pdf`);
    } catch {
      setError("PDF 生成失败，请重试。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={next => {
      if (busy) return;
      if (next) {
        setChainPayment(undefined);
        setError("");
      }
      setOpen(next);
    }}>
      <DialogTrigger className={buttonVariants({ variant: "outline", size: "lg" })}><Printer aria-hidden /> {label}</DialogTrigger>
      <DialogContent className="suite-receipt-dialog sm:max-w-3xl" aria-labelledby={titleId} showCloseButton={false}>
        <DialogHeader>
          <DialogTitle id={titleId}>{label}</DialogTitle>
          <DialogDescription>选择纸张后生成对应尺寸的 PDF。打印时请使用实际大小。</DialogDescription>
        </DialogHeader>
        <DialogClose className="suite-v5-dialog-close" disabled={busy}
          render={<Button variant="ghost" size="icon-sm" aria-label="关闭小票预览" />}>
          ×
        </DialogClose>
        <div>
          <div className="suite-receipt-controls">
            <label>纸张
              <select value={paper} onChange={event => setPaper(event.target.value)} disabled={busy}>
                {paperWidths.map(value => <option key={value} value={value}>{value} mm 卷纸</option>)}
                <option value="a4">A4 · 210 × 297 mm</option>
                <option value="custom">自定义卷纸</option>
              </select>
            </label>
            {paper === "custom" && <label>宽度 (mm)
              <input type="number" value={customWidth} min={30} max={210} step="any" disabled={busy}
                onChange={event => setCustomWidth(event.target.value)} aria-invalid={!valid} />
            </label>}
            <Button onClick={() => void download()} disabled={!valid || busy || !payment}>
              <Download aria-hidden /> {busy ? "正在生成…" : "下载 PDF"}
            </Button>
          </div>
          {!valid && <p role="alert">卷纸宽度需在 30–210 mm 之间。</p>}
          {!payment && <p role="status">正在查询链上手续费…</p>}
          {error && <p role="alert">{error}</p>}
        </div>
        <div className="suite-receipt-frame" ref={frame}>
          <div className="suite-receipt-paper" style={{
            width: `${width}mm`,
            minHeight: a4 ? `${receiptA4.height}mm` : undefined,
            paddingBlock: a4 ? `${receiptA4.margin}mm` : undefined,
            zoom,
          }}>
            <SuiteV5ReceiptSheet sheetRef={sheet} {...{ width, a4, files, order, explorer, meme, sample, currency, assetDecimals }}
              amount={BigInt(amount)} payment={payment ?? {}} />
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
