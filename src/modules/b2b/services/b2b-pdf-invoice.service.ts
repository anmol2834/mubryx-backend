import { Injectable } from '@nestjs/common';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import PDFDocument from 'pdfkit';
import {
  B2bInvoice,
  B2bInvoiceLine,
  B2bInvoiceLineType,
  B2bInvoiceStatus,
} from '../../../generated/prisma/client';

export type PrintableB2bInvoice = B2bInvoice & {
  lines: B2bInvoiceLine[];
};

const ONES = [
  '',
  'One',
  'Two',
  'Three',
  'Four',
  'Five',
  'Six',
  'Seven',
  'Eight',
  'Nine',
  'Ten',
  'Eleven',
  'Twelve',
  'Thirteen',
  'Fourteen',
  'Fifteen',
  'Sixteen',
  'Seventeen',
  'Eighteen',
  'Nineteen',
];
const TENS = [
  '',
  '',
  'Twenty',
  'Thirty',
  'Forty',
  'Fifty',
  'Sixty',
  'Seventy',
  'Eighty',
  'Ninety',
];

function twoDigits(n: number): string {
  if (n < 20) return ONES[n] ?? '';
  return `${TENS[Math.floor(n / 10)]}${n % 10 ? ` ${ONES[n % 10]}` : ''}`;
}

function threeDigits(n: number): string {
  const hundreds = Math.floor(n / 100);
  const rem = n % 100;
  if (!hundreds) return twoDigits(rem);
  return `${ONES[hundreds]} Hundred${rem ? ` ${twoDigits(rem)}` : ''}`;
}

function indianIntegerToWords(n: number): string {
  if (n <= 0) return 'Zero';
  let rem = Math.floor(n);
  const parts: string[] = [];
  const crore = Math.floor(rem / 10_000_000);
  rem %= 10_000_000;
  const lakh = Math.floor(rem / 100_000);
  rem %= 100_000;
  const thousand = Math.floor(rem / 1000);
  rem %= 1000;

  if (crore > 0) {
    parts.push(`${crore >= 1000 ? indianIntegerToWords(crore) : threeDigits(crore)} Crore`);
  }
  if (lakh > 0) parts.push(`${twoDigits(lakh)} Lakh`);
  if (thousand > 0) parts.push(`${twoDigits(thousand)} Thousand`);
  if (rem > 0) parts.push(threeDigits(rem));
  return parts.join(' ');
}

export function paiseToINRWords(paise: number): string {
  const safe = Math.max(0, Math.round(paise));
  if (safe === 0) return 'Indian Rupees Zero Only';
  const rupees = Math.floor(safe / 100);
  const remPaise = safe % 100;

  const rupeeStr = rupees > 0 ? indianIntegerToWords(rupees) : 'Zero';
  if (remPaise > 0) {
    return `Indian Rupees ${rupeeStr} and ${twoDigits(remPaise)} Paise Only`;
  }
  return `Indian Rupees ${rupeeStr} Only`;
}

/**
 * PDFKit's core Helvetica fonts use WinAnsi (CP1252). Sanitize non-CP1252
 * characters (e.g. `₹`, arrows, emojis) cleanly so user-supplied names/notes
 * never render garbled glyphs or miscalculate text wrapping heights.
 */
export function sanitizePdfText(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw
    .replace(/\u20B9/g, 'Rs. ')
    .replace(/[\u2192\u2794]/g, '->')
    .replace(/[\u2190]/g, '<-')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\u2026/g, '...')
    .replace(/[^\x09\x0A\x0D\x20-\x7E\xA0-\xFF\u2013\u2014\u2022]/g, '');
}

function formatMoneyFromPaise(paise: number): string {
  const rupees = paise / 100;
  return `Rs. ${rupees.toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function formatQuantity(qty: number, unit: string): string {
  const qStr = Number.isInteger(qty)
    ? String(qty)
    : Number(qty.toFixed(3)).toString();
  return sanitizePdfText(`${qStr} ${unit}`);
}

function formatDate(d: Date | string | null | undefined): string {
  if (!d) return '-';
  const dt = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(dt.getTime())) return '-';
  return dt.toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'Asia/Kolkata',
  });
}

function paymentTermsLabel(issuedAt: Date, dueDate: Date): string {
  const days = Math.round(
    (dueDate.getTime() - issuedAt.getTime()) / (24 * 60 * 60 * 1000),
  );
  if (days <= 0) return `Due on receipt (${formatDate(dueDate)})`;
  return `Net ${days} ${days === 1 ? 'Day' : 'Days'} (Due ${formatDate(dueDate)})`;
}

function lineTypeBadge(t: B2bInvoiceLineType): {
  label: string;
  bg: string;
  fg: string;
} {
  switch (t) {
    case 'SERVICE':
      return { label: 'SERVICE', bg: '#EFF6FF', fg: '#1D4ED8' };
    case 'SPARE_PART':
      return { label: 'SPARE PART', bg: '#FEF3C7', fg: '#B45309' };
    case 'OTHER_FEE':
      return { label: 'OTHER FEE', bg: '#F1F5F9', fg: '#475569' };
  }
}

function statusPillStyle(
  status: B2bInvoiceStatus,
  revisionNumber = 1,
): {
  label: string;
  bg: string;
  fg: string;
  border: string;
} {
  switch (status) {
    case 'SETTLED':
      return {
        label: 'PAID / SETTLED',
        bg: '#ECFDF5',
        fg: '#047857',
        border: '#A7F3D0',
      };
    case 'ACCEPTED':
      return {
        label: 'ACCEPTED · LOCKED',
        bg: '#ECFDF5',
        fg: '#047857',
        border: '#6EE7B7',
      };
    case 'DISPUTED':
      return {
        label: 'REVISION REQUESTED',
        bg: '#FEF2F2',
        fg: '#B91C1C',
        border: '#FCA5A5',
      };
    case 'CANCELLED':
      return {
        label: 'CANCELLED',
        bg: '#FEF2F2',
        fg: '#B91C1C',
        border: '#FECACA',
      };
    default:
      return {
        label: revisionNumber > 1 ? `REVISED (REV ${revisionNumber})` : 'ISSUED',
        bg: '#EFF6FF',
        fg: '#1D4ED8',
        border: '#BFDBFE',
      };
  }
}

const PALETTE = {
  ink: '#0F172A',
  inkMid: '#334155',
  muted: '#64748B',
  softMuted: '#94A3B8',
  primary: '#2563EB',
  surface: '#F8FAFC',
  border: '#E2E8F0',
  white: '#FFFFFF',
  rowAlt: '#F8FAFC',
};

const PAGE_W = 595.28;
const PAGE_H = 841.89;
const MARGIN = 36;
const CONTENT_W = PAGE_W - MARGIN * 2; // 523.28pt
const BOTTOM_SAFE_Y = PAGE_H - 54;

let cachedLetterLogoBuffer: Buffer | null | undefined;
function loadOfficialMubryxLetterLogo(): Buffer | null {
  if (cachedLetterLogoBuffer !== undefined) return cachedLetterLogoBuffer;
  const candidates = [
    join(process.cwd(), 'assets', 'logo', 'Mubryx-Letter-Logo-Dark.jpeg'),
    join(__dirname, '..', '..', '..', '..', 'assets', 'logo', 'Mubryx-Letter-Logo-Dark.jpeg'),
  ];
  for (const p of candidates) {
    if (existsSync(p)) {
      cachedLetterLogoBuffer = readFileSync(p);
      return cachedLetterLogoBuffer;
    }
  }
  cachedLetterLogoBuffer = null;
  return null;
}

// Table column geometry across 523.28pt (generous width for UNIT RATE & AMOUNT up to ₹99,99,999.99)
const COL = {
  idxX: MARGIN + 8,
  idxW: 20,
  descX: MARGIN + 28,
  descW: 176,
  catX: MARGIN + 208,
  catW: 60,
  hsnX: MARGIN + 272,
  hsnW: 44,
  qtyX: MARGIN + 318,
  qtyW: 54,
  rateX: MARGIN + 374,
  rateW: 70,
  amtX: MARGIN + 446,
  amtW: 70,
};

@Injectable()
export class B2bPdfInvoiceService {
  /**
   * Generates an executive A4 Tax Invoice with the official Mubryx letterhead.
   * Handles multi-page tables, large INR amounts, and long descriptions/notes
   * without text overlap or trailing blank pages.
   */
  async generateTaxInvoicePdf(
    invoice: PrintableB2bInvoice,
  ): Promise<Buffer> {
    return new Promise<Buffer>((resolve, reject) => {
      const doc = new PDFDocument({
        size: 'A4',
        margin: MARGIN,
        bufferPages: true,
        info: {
          Title: `${invoice.invoiceNumber} — Mubryx B2B Tax Invoice`,
          Author: 'MSMQ Technologies Pvt. Ltd. (Mubryx)',
          Subject: sanitizePdfText(
            `B2B Service Invoice for ${invoice.organizationName} (${invoice.branchName})`,
          ),
        },
      });

      const chunks: Buffer[] = [];
      doc.on('data', (c: Buffer) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      // ── 1. Letterhead Band & Company Masthead ────────────────────────────
      this.drawTopAccent(doc);
      let y = 24;
      y = this.drawMastheadAndMeta(doc, invoice, y);

      doc
        .strokeColor(PALETTE.border)
        .lineWidth(1)
        .moveTo(MARGIN, y)
        .lineTo(MARGIN + CONTENT_W, y)
        .stroke();
      y += 12;

      // ── 2. Bill-To & Service Execution Two-Column Cards ──────────────────
      y = this.drawContextCards(doc, invoice, y);

      if (invoice.workSummary || invoice.resolution) {
        y = this.drawFieldWorkStrip(doc, invoice, y);
      }

      // ── 3. Charge Breakdown Table ────────────────────────────────────────
      y = this.drawLineItemsTable(doc, invoice, y);

      // ── 4. Amount in Words / Verification (Left) & Totals / GST (Right) ─
      this.drawFinancialSummaryAndFooter(doc, invoice, y);

      // ── 5. Page Footers Across All Buffered Pages ────────────────────────
      const range = doc.bufferedPageRange();
      for (let i = 0; i < range.count; i++) {
        doc.switchToPage(i);
        this.drawPageFooter(doc, invoice, i + 1, range.count);
      }

      doc.end();
    });
  }

  private drawTopAccent(doc: PDFKit.PDFDocument): void {
    doc.rect(0, 0, PAGE_W, 5).fill(PALETTE.ink);
    doc.rect(0, 5, PAGE_W, 2).fill(PALETTE.primary);
  }

  private drawMastheadAndMeta(
    doc: PDFKit.PDFDocument,
    invoice: PrintableB2bInvoice,
    startY: number,
  ): number {
    const badgeX = MARGIN;
    const badgeY = startY;
    const badgeSize = 40;
    const logoBuffer = loadOfficialMubryxLetterLogo();

    if (logoBuffer) {
      doc.save();
      doc.roundedRect(badgeX, badgeY, badgeSize, badgeSize, 8).clip();
      doc.rect(badgeX, badgeY, badgeSize, badgeSize).fill('#000000');
      doc.image(logoBuffer, badgeX, badgeY, {
        width: badgeSize,
        height: badgeSize,
      });
      doc.restore();
    } else {
      doc.roundedRect(badgeX, badgeY, badgeSize, badgeSize, 8).fill(PALETTE.ink);
      doc.save();
      doc.translate(badgeX + 7.5, badgeY + 10.5);
      doc.scale(0.69, 0.69);
      doc
        .path(
          'M2.5 25.5L8.2 3.5H14.4L18.4 16.2L26.8 3.5H33.5L27.8 25.5H22.1L25.5 12.1L17.9 23.6H14.3L11.2 12.1L7.8 25.5H2.5Z',
        )
        .fill(PALETTE.white);
      doc.restore();
    }

    const textX = badgeX + 50;
    doc
      .fillColor(PALETTE.ink)
      .font('Helvetica-Bold')
      .fontSize(16)
      .text('MUBRYX', textX, startY - 1, { lineBreak: false });
    const brandW = doc.font('Helvetica-Bold').fontSize(16).widthOfString('MUBRYX');
    const tagText = 'ENTERPRISE B2B';
    const tagW = doc.font('Helvetica-Bold').fontSize(6.8).widthOfString(tagText) + 12;
    doc.roundedRect(textX + brandW + 8, startY + 2, tagW, 13, 3.5).fill('#EFF6FF');
    doc
      .fillColor(PALETTE.primary)
      .font('Helvetica-Bold')
      .fontSize(6.8)
      .text(tagText, textX + brandW + 8, startY + 5, {
        width: tagW,
        align: 'center',
        lineBreak: false,
      });

    doc
      .fillColor(PALETTE.inkMid)
      .font('Helvetica-Bold')
      .fontSize(8.5)
      .text('MSMQ TECHNOLOGIES PVT. LTD.', textX, startY + 20);

    doc
      .fillColor(PALETTE.muted)
      .font('Helvetica')
      .fontSize(7.5)
      .text(
        'Survey No 248/2, Plot 160, Silver Space, Opp. Satyam Villa Bunglows,\nGota, Ahmedabad, Gujarat 382481, India',
        textX,
        startY + 32,
        { width: 255, lineGap: 1.5 },
      );

    doc
      .fillColor(PALETTE.inkMid)
      .font('Helvetica')
      .fontSize(7.5)
      .text(
        'info@mubryx.com  |  +91 93277 01171  |  SAC: 998719',
        textX,
        startY + 55,
      );

    const rightX = MARGIN + CONTENT_W - 190;
    doc
      .fillColor(PALETTE.ink)
      .font('Helvetica-Bold')
      .fontSize(18)
      .text('TAX INVOICE', rightX, startY - 2, {
        width: 190,
        align: 'right',
      });

    const pill = statusPillStyle(invoice.status, invoice.revisionNumber ?? 1);
    const pillW =
      doc.font('Helvetica-Bold').fontSize(7.5).widthOfString(pill.label) + 16;
    const pillX = MARGIN + CONTENT_W - pillW;
    const pillY = startY + 21;
    doc
      .roundedRect(pillX, pillY, pillW, 15, 4)
      .fillAndStroke(pill.bg, pill.border);
    doc
      .fillColor(pill.fg)
      .font('Helvetica-Bold')
      .fontSize(7.5)
      .text(pill.label, pillX, pillY + 3.8, { width: pillW, align: 'center' });

    const metaRows: [string, string][] = [
      [
        'Invoice No:',
        (invoice.revisionNumber ?? 1) > 1
          ? `${invoice.invoiceNumber} (Rev ${invoice.revisionNumber})`
          : invoice.invoiceNumber,
      ],
      ['Work Order:', invoice.requestNumber],
      ['Issued Date:', formatDate(invoice.issuedAt)],
      ['Due Date:', formatDate(invoice.dueDate)],
    ];
    let my = startY + 42;
    for (const [k, v] of metaRows) {
      doc
        .fillColor(PALETTE.muted)
        .font('Helvetica')
        .fontSize(7.8)
        .text(k, rightX, my, { width: 70, align: 'left' });
      doc
        .fillColor(PALETTE.ink)
        .font('Helvetica-Bold')
        .fontSize(7.8)
        .text(sanitizePdfText(v), rightX + 70, my, {
          width: 120,
          align: 'right',
        });
      my += 11.5;
    }

    return Math.max(startY + 72, my + 4);
  }

  private drawContextCards(
    doc: PDFKit.PDFDocument,
    invoice: PrintableB2bInvoice,
    startY: number,
  ): number {
    const gap = 14;
    const cardW = (CONTENT_W - gap) / 2;
    const leftX = MARGIN;
    const rightX = MARGIN + cardW + gap;
    const innerW = cardW - 24;

    const orgLegal = sanitizePdfText(
      invoice.organizationLegalName || invoice.organizationName,
    );
    const orgSub = sanitizePdfText(
      `${invoice.organizationName} (${invoice.organizationCode})`,
    );
    const branchAddr = sanitizePdfText(
      `${invoice.branchAddress}, ${invoice.branchCity}, ${invoice.branchState} - ${invoice.branchPinCode}`,
    );
    const gstText = sanitizePdfText(
      `GSTIN: ${invoice.organizationGstin || 'Unregistered / Not Provided'}  |  POS: ${invoice.placeOfSupply}`,
    );
    const branchTitle = sanitizePdfText(
      `${invoice.branchName} (${invoice.branchCode})`,
    );
    const svcRows: [string, string][] = [
      [
        'Service:',
        sanitizePdfText(`${invoice.serviceTitle} (${invoice.categoryName})`),
      ],
      [
        'Technician:',
        sanitizePdfText(invoice.technicianName || 'Mubryx Certified Engineer'),
      ],
      ['Completed:', formatDate(invoice.completedAt || invoice.serviceDate)],
      [
        'Tax Mode:',
        invoice.isInterState
          ? 'IGST 18% (Inter-State)'
          : 'CGST 9% + SGST 9% (Intra-State)',
      ],
    ];

    // Measure every line accurately before rendering card boxes
    doc.font('Helvetica-Bold').fontSize(9.8);
    const legalH = doc.heightOfString(orgLegal, { width: innerW });
    doc.font('Helvetica').fontSize(7.8);
    const orgSubH = doc.heightOfString(orgSub, { width: innerW });
    doc.font('Helvetica').fontSize(7.6);
    const addrH = doc.heightOfString(branchAddr, { width: innerW, lineGap: 1 });
    doc.font('Helvetica').fontSize(7.5);
    const gstH = doc.heightOfString(gstText, { width: innerW });
    const leftNeedH = 22 + legalH + 3 + orgSubH + 4 + addrH + 6 + gstH + 10;

    doc.font('Helvetica-Bold').fontSize(9.5);
    const branchTitleH = doc.heightOfString(branchTitle, { width: innerW });
    doc.font('Helvetica-Bold').fontSize(7.5);
    const rowsH = svcRows.reduce((sum, [, v]) => {
      const vh = doc.heightOfString(v, { width: cardW - 82 });
      return sum + Math.max(12.5, vh + 3.5);
    }, 0);
    const rightNeedH = 22 + branchTitleH + 5 + rowsH + 10;

    const cardH = Math.max(96, leftNeedH, rightNeedH);

    doc
      .roundedRect(leftX, startY, cardW, cardH, 6)
      .fillAndStroke(PALETTE.surface, PALETTE.border);
    doc
      .roundedRect(rightX, startY, cardW, cardH, 6)
      .fillAndStroke(PALETTE.surface, PALETTE.border);

    let ly = startY + 10;
    doc
      .fillColor(PALETTE.primary)
      .font('Helvetica-Bold')
      .fontSize(7.2)
      .text('BILLED TO (CLIENT ORGANIZATION)', leftX + 12, ly);
    ly += 12;

    doc
      .fillColor(PALETTE.ink)
      .font('Helvetica-Bold')
      .fontSize(9.8)
      .text(orgLegal, leftX + 12, ly, { width: innerW });
    ly += legalH + 3;

    doc
      .fillColor(PALETTE.inkMid)
      .font('Helvetica')
      .fontSize(7.8)
      .text(orgSub, leftX + 12, ly, { width: innerW });
    ly += orgSubH + 4;

    doc
      .fillColor(PALETTE.muted)
      .font('Helvetica')
      .fontSize(7.6)
      .text(branchAddr, leftX + 12, ly, { width: innerW, lineGap: 1 });
    ly += addrH + 6;

    doc
      .fillColor(PALETTE.inkMid)
      .font('Helvetica')
      .fontSize(7.5)
      .text(gstText, leftX + 12, ly, { width: innerW });

    let ry = startY + 10;
    doc
      .fillColor(PALETTE.primary)
      .font('Helvetica-Bold')
      .fontSize(7.2)
      .text('SERVICE BRANCH & WORK SUMMARY', rightX + 12, ry);
    ry += 12;

    doc
      .fillColor(PALETTE.ink)
      .font('Helvetica-Bold')
      .fontSize(9.5)
      .text(branchTitle, rightX + 12, ry, { width: innerW });
    ry += branchTitleH + 5;

    for (const [k, v] of svcRows) {
      doc
        .fillColor(PALETTE.muted)
        .font('Helvetica')
        .fontSize(7.5)
        .text(k, rightX + 12, ry, { width: 58 });
      doc
        .fillColor(PALETTE.inkMid)
        .font('Helvetica-Bold')
        .fontSize(7.5)
        .text(v, rightX + 70, ry, { width: cardW - 82 });
      const vh = doc.heightOfString(v, { width: cardW - 82 });
      ry += Math.max(12.5, vh + 3.5);
    }

    return startY + cardH + 12;
  }

  private drawFieldWorkStrip(
    doc: PDFKit.PDFDocument,
    invoice: PrintableB2bInvoice,
    startY: number,
  ): number {
    const summaryText = sanitizePdfText(
      [
        invoice.resolution
          ? `Outcome: ${invoice.resolution.replace(/_/g, ' ')}`
          : null,
        invoice.issueCause
          ? `Fault: ${invoice.issueCause.replace(/_/g, ' ')}`
          : null,
        invoice.workSummary
          ? invoice.workSummary.length > 500
            ? `${invoice.workSummary.slice(0, 497)}...`
            : invoice.workSummary
          : null,
      ]
        .filter(Boolean)
        .join('  •  '),
    );

    const textW = CONTENT_W - 22;
    doc.font('Helvetica').fontSize(7.8);
    const textH = doc.heightOfString(summaryText, { width: textW });
    const boxH = textH + 14;

    let y = startY;
    if (y + boxH > BOTTOM_SAFE_Y) {
      doc.addPage();
      this.drawTopAccent(doc);
      y = 28;
    }

    doc
      .roundedRect(MARGIN, y, CONTENT_W, boxH, 5)
      .fillAndStroke('#F1F5F9', PALETTE.border);
    doc.rect(MARGIN, y, 3, boxH).fill(PALETTE.primary);
    doc
      .fillColor(PALETTE.inkMid)
      .font('Helvetica')
      .fontSize(7.8)
      .text(summaryText, MARGIN + 12, y + 7, { width: textW });

    return y + boxH + 12;
  }

  private drawTableHeader(doc: PDFKit.PDFDocument, y: number): number {
    doc.roundedRect(MARGIN, y, CONTENT_W, 24, 4).fill(PALETTE.ink);
    doc.fillColor(PALETTE.white).font('Helvetica-Bold').fontSize(7.2);

    doc.text('#', COL.idxX, y + 8, { width: COL.idxW });
    doc.text('ITEM & DESCRIPTION', COL.descX, y + 8, { width: COL.descW });
    doc.text('CATEGORY', COL.catX, y + 8, { width: COL.catW });
    doc.text('SAC/HSN', COL.hsnX, y + 8, { width: COL.hsnW });
    doc.text('QTY', COL.qtyX, y + 8, { width: COL.qtyW, align: 'right' });
    doc.text('UNIT RATE', COL.rateX, y + 8, { width: COL.rateW, align: 'right' });
    doc.text('AMOUNT', COL.amtX, y + 8, { width: COL.amtW, align: 'right' });
    return y + 26;
  }

  private drawLineItemsTable(
    doc: PDFKit.PDFDocument,
    invoice: PrintableB2bInvoice,
    startY: number,
  ): number {
    let y = this.drawTableHeader(doc, startY);

    invoice.lines.forEach((line, idx) => {
      const descText = sanitizePdfText(line.description);
      const partText = line.partCode
        ? sanitizePdfText(`Part Code: ${line.partCode}`)
        : null;
      const qtyText = formatQuantity(line.quantity, line.unit);
      const rateText = formatMoneyFromPaise(line.unitPricePaise);
      const amtText = formatMoneyFromPaise(line.totalPaise);

      // Measure using exact rendering fonts & column widths
      doc.font('Helvetica-Bold').fontSize(8);
      const mainDescH = doc.heightOfString(descText, { width: COL.descW });
      const partH = partText
        ? doc.font('Helvetica').fontSize(7).heightOfString(partText, { width: COL.descW }) + 2
        : 0;
      const qtyH = doc
        .font('Helvetica')
        .fontSize(7.5)
        .heightOfString(qtyText, { width: COL.qtyW });
      const rateH = doc
        .font('Helvetica')
        .fontSize(7.6)
        .heightOfString(rateText, { width: COL.rateW });
      const amtH = doc
        .font('Helvetica-Bold')
        .fontSize(7.8)
        .heightOfString(amtText, { width: COL.amtW });

      const rowH = Math.max(24, mainDescH + partH + 12, qtyH + 12, rateH + 12, amtH + 12);

      if (y + rowH > BOTTOM_SAFE_Y) {
        doc.addPage();
        this.drawTopAccent(doc);
        doc
          .fillColor(PALETTE.muted)
          .font('Helvetica-Bold')
          .fontSize(8)
          .text(
            sanitizePdfText(
              `${invoice.invoiceNumber} — Continuation (${invoice.organizationName})`,
            ),
            MARGIN,
            20,
          );
        y = this.drawTableHeader(doc, 36);
      }

      if (idx % 2 === 1) {
        doc.rect(MARGIN, y, CONTENT_W, rowH).fill(PALETTE.rowAlt);
      }

      const textY = y + 6;
      doc
        .fillColor(PALETTE.muted)
        .font('Helvetica')
        .fontSize(7.8)
        .text(String(idx + 1), COL.idxX, textY, { width: COL.idxW });

      doc
        .fillColor(PALETTE.ink)
        .font('Helvetica-Bold')
        .fontSize(8)
        .text(descText, COL.descX, textY, { width: COL.descW });
      if (partText) {
        doc
          .fillColor(PALETTE.muted)
          .font('Helvetica')
          .fontSize(7)
          .text(partText, COL.descX, textY + mainDescH + 1, { width: COL.descW });
      }

      const badge = lineTypeBadge(line.lineType);
      doc.roundedRect(COL.catX, textY - 1, COL.catW - 2, 13, 3).fill(badge.bg);
      doc
        .fillColor(badge.fg)
        .font('Helvetica-Bold')
        .fontSize(6.3)
        .text(badge.label, COL.catX, textY + 2.5, {
          width: COL.catW - 2,
          align: 'center',
        });

      doc
        .fillColor(PALETTE.inkMid)
        .font('Helvetica')
        .fontSize(7.5)
        .text(sanitizePdfText(line.hsnSacCode || '998719'), COL.hsnX, textY, {
          width: COL.hsnW,
        });

      doc
        .fillColor(PALETTE.inkMid)
        .font('Helvetica')
        .fontSize(7.5)
        .text(qtyText, COL.qtyX, textY, { width: COL.qtyW, align: 'right' });

      doc
        .fillColor(PALETTE.inkMid)
        .font('Helvetica')
        .fontSize(7.6)
        .text(rateText, COL.rateX, textY, { width: COL.rateW, align: 'right' });

      doc
        .fillColor(PALETTE.ink)
        .font('Helvetica-Bold')
        .fontSize(7.8)
        .text(amtText, COL.amtX, textY, { width: COL.amtW, align: 'right' });

      doc
        .strokeColor(PALETTE.border)
        .lineWidth(0.5)
        .moveTo(MARGIN, y + rowH)
        .lineTo(MARGIN + CONTENT_W, y + rowH)
        .stroke();

      y += rowH;
    });

    return y + 14;
  }

  private drawFinancialSummaryAndFooter(
    doc: PDFKit.PDFDocument,
    invoice: PrintableB2bInvoice,
    startY: number,
  ): void {
    const leftW = 264;
    const rightW = 244;
    const rightX = MARGIN + CONTENT_W - rightW;

    const words = paiseToINRWords(invoice.totalPaise);
    doc.font('Helvetica-Bold').fontSize(8);
    const wordsH = doc.heightOfString(words, { width: leftW - 20 });
    const wordsBoxH = wordsH + 26;

    const infoLines = [
      sanitizePdfText(`Verified & Issued By: ${invoice.issuedByAdminName}`),
      (invoice.revisionNumber ?? 1) > 1
        ? sanitizePdfText(
            `Revision: Rev ${invoice.revisionNumber}${invoice.reissueNote ? ` — ${invoice.reissueNote}` : ''}`,
          )
        : null,
      invoice.acceptedAt
        ? sanitizePdfText(
            `Owner Approval: Accepted & Locked on ${formatDate(invoice.acceptedAt)}${invoice.acceptedByMemberName ? ` by ${invoice.acceptedByMemberName}` : ''}`,
          )
        : null,
      invoice.status === 'DISPUTED' && invoice.rejectionReason
        ? sanitizePdfText(`Revision Requested: ${invoice.rejectionReason}`)
        : null,
      invoice.settledAt
        ? sanitizePdfText(
            `Settlement Status: Settled on ${formatDate(invoice.settledAt)}${invoice.settledReference ? ` (Ref: ${invoice.settledReference})` : ''}`,
          )
        : `Payment Terms: ${paymentTermsLabel(invoice.issuedAt, invoice.dueDate)}`,
      invoice.notes
        ? sanitizePdfText(
            `Admin Notes: ${invoice.notes.length > 600 ? `${invoice.notes.slice(0, 597)}...` : invoice.notes}`,
          )
        : null,
    ].filter((v): v is string => Boolean(v));

    doc.font('Helvetica').fontSize(7.5);
    const infoTotalH = infoLines.reduce(
      (sum, line) => sum + doc.heightOfString(line, { width: leftW }) + 4,
      14,
    );
    const leftTotalH = wordsBoxH + 10 + infoTotalH;

    const summaryRows: { label: string; value: string }[] = [
      {
        label: 'Service Charges',
        value: formatMoneyFromPaise(invoice.serviceChargePaise),
      },
      {
        label: 'Spare Part Charges',
        value: formatMoneyFromPaise(invoice.sparePartsPaise),
      },
    ];
    if (invoice.otherFeesPaise > 0) {
      summaryRows.push({
        label: 'Other Charges / Fees',
        value: formatMoneyFromPaise(invoice.otherFeesPaise),
      });
    }

    const taxRows: { label: string; value: string }[] = invoice.isInterState
      ? [
          {
            label: `IGST @ ${invoice.gstRatePercent}%`,
            value: formatMoneyFromPaise(invoice.igstPaise),
          },
        ]
      : [
          { label: 'CGST @ 9%', value: formatMoneyFromPaise(invoice.cgstPaise) },
          { label: 'SGST @ 9%', value: formatMoneyFromPaise(invoice.sgstPaise) },
        ];

    const rowsHeight =
      14 + summaryRows.length * 16 + 10 + 16 + taxRows.length * 16 + 12;
    const totalBandH = 34;
    const boxTotalH = rowsHeight + totalBandH;

    const neededH = Math.max(leftTotalH, boxTotalH) + 38;
    let y = startY;
    if (y + neededH > BOTTOM_SAFE_Y) {
      doc.addPage();
      this.drawTopAccent(doc);
      y = 32;
    }

    // ── Left Column ──────────────────────────────────────────────────────
    let ly = y;
    doc
      .roundedRect(MARGIN, ly, leftW, wordsBoxH, 6)
      .fillAndStroke(PALETTE.surface, PALETTE.border);
    doc
      .fillColor(PALETTE.primary)
      .font('Helvetica-Bold')
      .fontSize(7)
      .text('TOTAL INVOICE AMOUNT IN WORDS', MARGIN + 10, ly + 8);
    doc
      .fillColor(PALETTE.ink)
      .font('Helvetica-Bold')
      .fontSize(8)
      .text(words, MARGIN + 10, ly + 19, { width: leftW - 20 });
    ly += wordsBoxH + 10;

    doc
      .fillColor(PALETTE.muted)
      .font('Helvetica-Bold')
      .fontSize(7.2)
      .text('VERIFICATION & SETTLEMENT DETAILS', MARGIN, ly);
    ly += 11;

    doc.fillColor(PALETTE.inkMid).font('Helvetica').fontSize(7.5);
    for (const line of infoLines) {
      const h = doc.heightOfString(line, { width: leftW });
      doc.text(line, MARGIN, ly, { width: leftW });
      ly += h + 4;
    }

    // ── Right Column: Categorized Subtotal + 18% GST + Grand Total ───────
    const boxTop = y;
    doc
      .roundedRect(rightX, boxTop, rightW, boxTotalH, 6)
      .fillAndStroke(PALETTE.white, PALETTE.border);

    let sy = boxTop + 12;
    for (const row of summaryRows) {
      doc
        .fillColor(PALETTE.muted)
        .font('Helvetica')
        .fontSize(8)
        .text(row.label, rightX + 12, sy, { width: 120 });
      doc
        .fillColor(PALETTE.ink)
        .font('Helvetica-Bold')
        .fontSize(8)
        .text(row.value, rightX + 124, sy, { width: rightW - 136, align: 'right' });
      sy += 16;
    }

    doc
      .strokeColor(PALETTE.border)
      .lineWidth(0.75)
      .moveTo(rightX + 10, sy)
      .lineTo(rightX + rightW - 10, sy)
      .stroke();
    sy += 8;

    doc
      .fillColor(PALETTE.ink)
      .font('Helvetica-Bold')
      .fontSize(8.2)
      .text('Taxable Subtotal', rightX + 12, sy, { width: 120 });
    doc
      .fillColor(PALETTE.ink)
      .font('Helvetica-Bold')
      .fontSize(8.2)
      .text(formatMoneyFromPaise(invoice.subtotalPaise), rightX + 124, sy, {
        width: rightW - 136,
        align: 'right',
      });
    sy += 16;

    for (const tr of taxRows) {
      doc
        .fillColor(PALETTE.muted)
        .font('Helvetica')
        .fontSize(8)
        .text(tr.label, rightX + 12, sy, { width: 120 });
      doc
        .fillColor(PALETTE.inkMid)
        .font('Helvetica-Bold')
        .fontSize(8)
        .text(tr.value, rightX + 124, sy, { width: rightW - 136, align: 'right' });
      sy += 16;
    }

    const totalBandY = boxTop + rowsHeight;
    doc.save();
    doc.roundedRect(rightX, totalBandY, rightW, totalBandH, 6).clip();
    doc.rect(rightX, totalBandY, rightW, totalBandH).fill(PALETTE.ink);
    doc.restore();
    doc.rect(rightX, totalBandY, rightW, 6).fill(PALETTE.ink);

    const grandTotalText = formatMoneyFromPaise(invoice.totalPaise);
    const totalFontSize = grandTotalText.length > 14 ? 9.2 : 10.8;

    doc
      .fillColor('#CBD5E1')
      .font('Helvetica-Bold')
      .fontSize(7.2)
      .text('GRAND TOTAL (INCL. 18% GST)', rightX + 12, totalBandY + 12, {
        width: 118,
      });
    doc
      .fillColor(PALETTE.white)
      .font('Helvetica-Bold')
      .fontSize(totalFontSize)
      .text(grandTotalText, rightX + 130, totalBandY + 10.5, {
        width: rightW - 142,
        align: 'right',
      });

    let sigY = Math.max(ly + 8, boxTop + boxTotalH + 14);
    if (sigY + 28 > BOTTOM_SAFE_Y) {
      doc.addPage();
      this.drawTopAccent(doc);
      sigY = 36;
    }
    doc
      .fillColor(PALETTE.inkMid)
      .font('Helvetica-Bold')
      .fontSize(7.8)
      .text('For MSMQ TECHNOLOGIES PVT. LTD. (Mubryx)', rightX, sigY, {
        width: rightW,
        align: 'right',
      });
    doc
      .fillColor(PALETTE.muted)
      .font('Helvetica')
      .fontSize(7)
      .text('Authorized Digital Signatory  •  SAC 998719', rightX, sigY + 12, {
        width: rightW,
        align: 'right',
      });
  }

  private drawPageFooter(
    doc: PDFKit.PDFDocument,
    invoice: PrintableB2bInvoice,
    pageNum: number,
    totalPages: number,
  ): void {
    const footerY = PAGE_H - 30;
    const prevBottomMargin = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;

    doc
      .strokeColor(PALETTE.border)
      .lineWidth(0.5)
      .moveTo(MARGIN, footerY - 8)
      .lineTo(MARGIN + CONTENT_W, footerY - 8)
      .stroke();

    doc
      .fillColor(PALETTE.softMuted)
      .font('Helvetica')
      .fontSize(7)
      .text(
        `MSMQ Technologies Pvt. Ltd. (Mubryx)  |  Official B2B Tax Invoice ${invoice.invoiceNumber}  |  Digitally generated GST tax invoice.`,
        MARGIN,
        footerY,
        { width: CONTENT_W - 70, lineBreak: false },
      );

    doc
      .fillColor(PALETTE.muted)
      .font('Helvetica-Bold')
      .fontSize(7.2)
      .text(`Page ${pageNum} of ${totalPages}`, MARGIN + CONTENT_W - 65, footerY, {
        width: 65,
        align: 'right',
        lineBreak: false,
      });

    doc.page.margins.bottom = prevBottomMargin;
  }
}
