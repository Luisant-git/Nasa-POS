import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';

export type PdfColumn = { header: string; dataKey: string };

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

/**
 * Calculates optimal cell padding so the report fits on a single A4 landscape page.
 * Font size is kept at minimum 9pt for readability; only padding is reduced.
 */
function calcFitParams(rowCount: number, startY: number): { fontSize: number; cellPadding: number } {
  const availableHeight = 210 - startY - 8;
  const headerRowHeight = 9;
  const usableForBody = availableHeight - headerRowHeight - 7;

  const candidates = [
    { fontSize: 9, cellPadding: 3 },
    { fontSize: 9, cellPadding: 2 },
    { fontSize: 9, cellPadding: 1.5 },
    { fontSize: 9, cellPadding: 1 },
    { fontSize: 9, cellPadding: 0.8 },
  ];

  for (const c of candidates) {
    const rowHeightMm = c.fontSize * 0.353 + 2 * c.cellPadding;
    if (rowHeightMm * rowCount <= usableForBody) {
      return c;
    }
  }
  return { fontSize: 9, cellPadding: 0.8 };
}

export const exportTableToPdf = (
  columns: PdfColumn[],
  rows: Record<string, any>[],
  filename: string,
  title?: string,
  shopName?: string,
  totalCount?: number | string,
  options?: { footerBold?: boolean; fromDate?: string; toDate?: string }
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
      !lastRow.__isSubtotal &&
      Object.values(lastRow).some(
        (val) => typeof val === 'string' && /^total\b/i.test(val.trim())
      )
    );

    const bodyRows = hasFooter ? rows.slice(0, -1) : rows;
    const footRows = hasFooter && lastRow ? [lastRow] : undefined;

    const { fontSize, cellPadding } = calcFitParams(bodyRows.length, currentY);

    autoTable(doc, {
      columns,
      body: bodyRows,
      ...(footRows ? { foot: footRows, showFoot: 'lastPage' } : {}),
      startY: currentY,
      styles: {
        fontSize,
        cellPadding,
        lineColor: [203, 213, 225],
        lineWidth: 0.2,
        overflow: 'linebreak',
        fontStyle: 'normal',
        textColor: [30, 30, 30],
      },
      headStyles: {
        fillColor: [15, 23, 42],
        textColor: 255,
        fontStyle: 'bold',
        fontSize: 9,
        cellPadding: Math.max(cellPadding - 0.5, 0.8),
      },
      alternateRowStyles: {
        fillColor: [248, 250, 252],
      },
      didParseCell: ({ cell, row }) => {
        const rawRow = row.raw as Record<string, any> | HTMLTableRowElement | undefined;
        const isSubtotal = !!(
          rawRow &&
          typeof rawRow === 'object' &&
          '__isSubtotal' in rawRow &&
          (rawRow as Record<string, any>).__isSubtotal
        );
        if (isSubtotal) {
          cell.styles.fontStyle = 'bold';
          cell.styles.textColor = [0, 0, 0];
          cell.styles.fillColor = [241, 245, 249];
        }
      },
      footStyles: {
        fillColor: [15, 23, 42],
        textColor: 255,
        fontStyle: 'bold',
        fontSize: 9,
        cellPadding: Math.max(cellPadding - 0.5, 0.8),
      },
      didDrawPage: () => {
        const pageCount = (doc as any).internal.getNumberOfPages();
        doc.setFontSize(7);
        doc.setTextColor(120);
        doc.text(
          `Page ${(doc as any).internal.getCurrentPageInfo().pageNumber} of ${pageCount}`,
          287,
          205,
          { align: 'right' }
        );
        doc.setTextColor(0);
      },
      margin: { top: 8, left: 8, right: 8, bottom: 8 },
    });

    doc.save(`${filename}.pdf`);
  } catch (e: any) {
    alert('Export PDF Error: ' + (e?.message || JSON.stringify(e)));
    console.error(e);
  }
};
