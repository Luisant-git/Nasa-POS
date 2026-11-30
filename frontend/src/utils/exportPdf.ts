import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';

export type PdfColumn = { header: string; dataKey: string };

const FIT_CANDIDATES = [
  { fontSize: 9, cellPadding: 2.2 },
  { fontSize: 9, cellPadding: 1.6 },
  { fontSize: 9, cellPadding: 1.2 },
  { fontSize: 9, cellPadding: 0.9 },
  { fontSize: 8.5, cellPadding: 0.8 },
  { fontSize: 8, cellPadding: 0.7 },
  { fontSize: 7.5, cellPadding: 0.6 },
];

const DEFAULT_ROWS_PER_PAGE = 25;

const formatReportDate = (val: string): string => {
  const m = val.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return `${m[3]}/${m[2]}/${m[1]}`;
  const d = new Date(val);
  if (!isNaN(d.getTime())) {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kuala_Lumpur',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    }).format(d);
  }
  return val;
};

const formatGeneratedTimestamp = (): string => {
  const now = new Date();
  const datePart = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kuala_Lumpur',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).format(now);
  const timePart = now.toLocaleTimeString('en-US', {
    timeZone: 'Asia/Kuala_Lumpur',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
  return `${datePart}, ${timePart}`;
};

export const exportTableToPdf = (
  columns: PdfColumn[],
  rows: Record<string, any>[],
  filename: string,
  title?: string,
  shopName?: string,
  totalCount?: number | string,
  options?: { footerBold?: boolean; fitSinglePage?: boolean; fromDate?: string; toDate?: string; rowsPerPage?: number }
) => {
  try {
    const doc = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });

    let currentY = 9;

    // ── Line 1: Shop name LEFT  |  Generated timestamp RIGHT ──
    if (shopName) {
      doc.setFontSize(13);
      doc.setFont('helvetica', 'bold');
      doc.setTextColor(15, 23, 42);
      doc.text(shopName, 8, currentY);
    }
    doc.setFontSize(8);
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(100);
    doc.text(`Generated: ${formatGeneratedTimestamp()}`, 289, currentY, { align: 'right' });
    doc.setTextColor(0);
    currentY += 6;

    // ── Line 2: Report title CENTERED ──
    if (title) {
      doc.setFontSize(11.5);
      doc.setFont('helvetica', 'bold');
      doc.setTextColor(15, 23, 42);
      doc.text(title.toUpperCase(), 148.5, currentY, { align: 'center' });
      currentY += 2.5;
    }

    // Subtle divider line across table width (8mm to 289mm)
    doc.setDrawColor(203, 213, 225);
    doc.setLineWidth(0.3);
    doc.line(8, currentY, 289, currentY);
    currentY += 4.5;

    // ── Line 3: Total records LEFT  |  Date range RIGHT ──
    const _fromDate = options?.fromDate ? formatReportDate(options.fromDate) : '';
    const _toDate   = options?.toDate ? formatReportDate(options.toDate) : '';
    const hasMeta = totalCount !== undefined || _fromDate || _toDate;

    if (totalCount !== undefined) {
      doc.setFontSize(8.5);
      doc.setFont('helvetica', 'bold');
      doc.setTextColor(30, 41, 59);
      doc.text(`Total Records: ${totalCount}`, 8, currentY);
    }
    if (_fromDate || _toDate) {
      const dateRangeStr = _fromDate && _toDate
        ? `From: ${_fromDate}   To: ${_toDate}`
        : _fromDate
        ? `From: ${_fromDate}`
        : `To: ${_toDate}`;
      doc.setFontSize(8.5);
      doc.setFont('helvetica', 'bold');
      doc.setTextColor(30, 41, 59);
      doc.text(dateRangeStr, 289, currentY, { align: 'right' });
    }
    doc.setTextColor(0);
    if (hasMeta) currentY += 3.5;

    const lastRow = rows.length > 0 ? rows[rows.length - 1] : null;
    const hasFooter = !!(
      lastRow &&
      !lastRow.isSubtotal &&
      !lastRow.__isSubtotal &&
      Object.values(lastRow).some(
        (val) => typeof val === 'string' && /^total\b/i.test(val.trim())
      )
    );

    const bodyRows = hasFooter ? rows.slice(0, -1) : rows;
    const footRows = hasFooter && lastRow ? [lastRow] : undefined;

    const buildTableConfig = (
      bodyChunk: Record<string, any>[],
      footChunk: Record<string, any>[] | undefined,
      startY: number,
      fontSize: number,
      cellPadding: number
    ) => ({
      columns,
      body: bodyChunk,
      ...(footChunk ? { foot: footChunk, showFoot: 'lastPage' as const } : {}),
      startY,
      styles: {
        fontSize,
        cellPadding,
        lineColor: [203, 213, 225] as [number, number, number],
        lineWidth: 0.2,
        overflow: 'linebreak' as const,
        fontStyle: 'normal' as const,
        textColor: [30, 30, 30] as [number, number, number],
      },
      headStyles: {
        fillColor: [15, 23, 42] as [number, number, number],
        textColor: 255,
        fontStyle: 'bold' as const,
        fontSize: Math.min(9, fontSize + 0.5),
        cellPadding: Math.max(cellPadding - 0.3, 0.7),
      },
      alternateRowStyles: {
        fillColor: [248, 250, 252] as [number, number, number],
      },
      didParseCell: (data: any) => {
        const raw = data.row?.raw || {};
        if (raw.isSubtotal || raw.__isSubtotal) {
          data.cell.styles.fontStyle = 'bold';
          data.cell.styles.textColor = [0, 0, 0];
          data.cell.styles.fillColor = [241, 245, 249];
        }
      },
      footStyles: {
        fillColor: [15, 23, 42] as [number, number, number],
        textColor: 255,
        fontStyle: (options?.footerBold === false ? 'normal' : 'bold') as 'normal' | 'bold',
        fontSize: Math.min(9, fontSize + 0.5),
        cellPadding: Math.max(cellPadding - 0.3, 0.7),
      },
      margin: { top: 8, left: 8, right: 8, bottom: 10 },
    });

    const fitsOnOnePage = (
      bodyChunk: Record<string, any>[],
      footChunk: Record<string, any>[] | undefined,
      startY: number,
      fontSize: number,
      cellPadding: number
    ): boolean => {
      const probe = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
      autoTable(probe, buildTableConfig(bodyChunk, footChunk, startY, fontSize, cellPadding));
      return (probe as any).internal.getNumberOfPages() === 1;
    };

    const pickFitForChunk = (
      bodyChunk: Record<string, any>[],
      footChunk: Record<string, any>[] | undefined,
      startY: number,
      candidates = FIT_CANDIDATES
    ) => {
      for (const c of candidates) {
        if (fitsOnOnePage(bodyChunk, footChunk, startY, c.fontSize, c.cellPadding)) {
          return c;
        }
      }
      return null;
    };

    // 1. Try fitting entire report onto 1 single page (accurate layout probe)
    const singlePageFit =
      bodyRows.length <= 45 ? pickFitForChunk(bodyRows, footRows, currentY) : null;

    if (singlePageFit) {
      autoTable(
        doc,
        buildTableConfig(bodyRows, footRows, currentY, singlePageFit.fontSize, singlePageFit.cellPadding)
      );
    } else {
      // 2. Multi-page mode: enforce clean per-page row limit so pages stay balanced
      const perPage = Math.max(10, options?.rowsPerPage ?? DEFAULT_ROWS_PER_PAGE);
      const chunks: Record<string, any>[][] = [];
      for (let i = 0; i < bodyRows.length; i += perPage) {
        chunks.push(bodyRows.slice(i, i + perPage));
      }
      if (chunks.length === 0) chunks.push([]);

      const multiCandidates = FIT_CANDIDATES.slice(1); // start at compact 9pt (1.6mm) for 25 rows/page
      chunks.forEach((chunk, idx) => {
        if (idx > 0) doc.addPage();
        const pageStartY = idx === 0 ? currentY : 8;
        const isLast = idx === chunks.length - 1;
        const chunkFoot = isLast ? footRows : undefined;
        const fit =
          pickFitForChunk(chunk, chunkFoot, pageStartY, multiCandidates) ??
          FIT_CANDIDATES[FIT_CANDIDATES.length - 1];
        autoTable(doc, buildTableConfig(chunk, chunkFoot, pageStartY, fit.fontSize, fit.cellPadding));
      });
    }

    // Draw accurate "Page X of Y" after all pages are finalized
    const totalPages = (doc as any).internal.getNumberOfPages();
    for (let p = 1; p <= totalPages; p++) {
      doc.setPage(p);
      doc.setFontSize(7.5);
      doc.setFont('helvetica', 'normal');
      doc.setTextColor(120);
      doc.text(`Page ${p} of ${totalPages}`, 289, 206, { align: 'right' });
    }
    doc.setTextColor(0);

    doc.save(`${filename}.pdf`);
  } catch (e: any) {
    alert('Export PDF Error: ' + (e?.message || JSON.stringify(e)));
    console.error(e);
  }
};
