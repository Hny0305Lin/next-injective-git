export const cssPixelsPerMm = 96 / 25.4;
export const receiptA4 = { width: 210, height: 297, margin: 8 };
export const receiptA4ContentHeight = Math.floor((receiptA4.height - 2 * receiptA4.margin) * cssPixelsPerMm);

type Paper = { width: number; a4: boolean };

export async function downloadReceiptPdf(sheet: HTMLElement, paper: Paper, filename: string) {
  const [{ default: html2canvas }, { jsPDF }] = await Promise.all([import("html2canvas"), import("jspdf")]);
  // Measure at the paper's physical size, outside the scaled and scrolling preview.
  const source = sheet.cloneNode(true) as HTMLElement;
  const mount = document.createElement("div");
  mount.style.cssText = "position:fixed;top:0;left:-2000px;pointer-events:none";
  mount.setAttribute("aria-hidden", "true");
  mount.inert = true;
  mount.append(source);
  document.body.append(mount);

  try {
    await Promise.all([document.fonts.ready, ...Array.from(source.querySelectorAll("img"), image => image.decode())]);
    const bounds = source.getBoundingClientRect();
    const height = Math.ceil(bounds.height);
    const margin = paper.a4 ? receiptA4.margin : 0;
    // Bound each canvas even for unusually large manifests. Ordinary roll receipts are one page.
    const maxSlice = paper.a4 ? receiptA4ContentHeight : Math.floor(500 * cssPixelsPerMm);
    const breaks = Array.from(source.querySelectorAll("[data-receipt-block]"), element =>
      Math.floor(element.getBoundingClientRect().top - bounds.top)).reverse();
    const links = Array.from(source.querySelectorAll<HTMLAnchorElement>("a[href]"), anchor =>
      Array.from(anchor.getClientRects(), rect => ({ href: anchor.href, rect }))).flat();
    const contentWidth = paper.width - 2 * margin;
    const mm = (px: number) => px / cssPixelsPerMm;
    let pdf: InstanceType<typeof jsPDF> | undefined;

    for (let start = 0; start < height;) {
      const limit = Math.min(height, start + maxSlice);
      const end = limit === height ? height : breaks.find(point => point > start && point <= limit) ?? limit;
      const sliceHeight = mm(end - start);
      const pageHeight = paper.a4 ? receiptA4.height : sliceHeight;
      const orientation = paper.width > pageHeight ? "landscape" : "portrait";
      const format = [paper.width, pageHeight];
      if (!pdf) {
        pdf = new jsPDF({ orientation, unit: "mm", format, compress: true });
        pdf.setProperties({ title: "iGit · Injective CypherOS Invoice" });
      } else {
        pdf.addPage(format, orientation);
      }
      const canvas = await html2canvas(source, {
        width: Math.ceil(bounds.width), y: start, height: end - start,
        backgroundColor: "#ffffff", scale: 300 / 96, logging: false,
      });
      pdf.addImage(canvas, "PNG", margin, margin, contentWidth, sliceHeight, undefined, "FAST");
      canvas.width = canvas.height = 0;

      for (const { href, rect } of links) {
        const top = Math.max(start, rect.top - bounds.top);
        const bottom = Math.min(end, rect.bottom - bounds.top);
        if (bottom > top) {
          pdf.link(margin + mm(rect.left - bounds.left), margin + mm(top - start), mm(rect.width), mm(bottom - top), { url: href });
        }
      }
      start = end;
    }

    if (!pdf) throw new Error("Receipt is empty");
    const url = URL.createObjectURL(pdf.output("blob"));
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
  } finally {
    mount.remove();
  }
}
