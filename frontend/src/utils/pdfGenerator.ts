import { getMalaysiaDateStr } from '../utils/date';
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';

const numberToWords = (num: number): string => {
  if (!num || num === 0) return "ZERO";
  const a = ["", "ONE ", "TWO ", "THREE ", "FOUR ", "FIVE ", "SIX ", "SEVEN ", "EIGHT ", "NINE ", "TEN ", "ELEVEN ", "TWELVE ", "THIRTEEN ", "FOURTEEN ", "FIFTEEN ", "SIXTEEN ", "SEVENTEEN ", "EIGHTEEN ", "NINETEEN "];
  const b = ["", "", "TWENTY ", "THIRTY ", "FORTY ", "FIFTY ", "SIXTY ", "SEVENTY ", "EIGHTY ", "NINETY "];
  const convertWhole = (n: number): string => {
    if (n < 20) return a[n];
    if (n < 100) return b[Math.floor(n / 10)] + (n % 10 !== 0 ? a[n % 10] : "");
    if (n < 1000) return a[Math.floor(n / 100)] + "HUNDRED " + (n % 100 !== 0 ? convertWhole(n % 100) : "");
    if (n < 1000000) return convertWhole(Math.floor(n / 1000)) + "THOUSAND " + (n % 1000 !== 0 ? convertWhole(n % 1000) : "");
    return n.toString();
  };
  const whole = Math.floor(num);
  const fraction = Math.round((num - whole) * 100);
  let res = convertWhole(whole);
  if (fraction > 0) res += "AND CENTS " + convertWhole(fraction);
  return res.trim();
};

export const generateNativePdf = (sale: any, settings: any): string => {
  const doc = new jsPDF();
  
  // Header
  doc.setFontSize(14);
  doc.setFont("helvetica", "bold");
  const companyName = settings?.shopName || 'MY SHOP';
  const companyNumber = settings?.companyNumber ? ` (${settings.companyNumber})` : '';
  doc.text(`${companyName}${companyNumber}`, 105, 15, { align: 'center' });
  
  doc.setFontSize(9);
  doc.setFont("helvetica", "normal");
  let headerY = 21;
  if (settings?.shopAddress) {
    const addressLines = doc.splitTextToSize(settings.shopAddress, 180);
    doc.text(addressLines, 105, headerY, { align: 'center' });
    headerY += addressLines.length * 4 + 1;
  }
  if (settings?.phone) {
    doc.text(`Tel : ${settings.phone}`, 105, headerY, { align: 'center' });
    headerY += 4;
  }
  const offset = Math.max(0, headerY - 30);
  
  // Invoice Title
  doc.setLineWidth(0.5);
  doc.line(14, 30 + offset, 196, 30 + offset);
  doc.setFontSize(12);
  doc.setFont("helvetica", "bold");
  doc.text('INVOICE', 105, 37 + offset, { align: 'center' });
  doc.line(14, 42 + offset, 196, 42 + offset);
  
  // Bill To & Info
  doc.setFontSize(9);
  doc.text('Bill To:', 14, 50 + offset);
  doc.text(sale?.customer?.id ? `CUST-${sale.customer.id}` : '', 35, 50 + offset);
  doc.text(sale?.customer?.name || 'Cash Customer', 35, 55 + offset);
  if (sale?.customer?.address) {
    const splitAddress = doc.splitTextToSize(sale.customer.address, 70);
    doc.text(splitAddress, 35, 60 + offset);
  }
  
  doc.text(`TEL: ${sale?.customer?.phone || ''}`, 14, 75 + offset);
  doc.text('FAX:', 65, 75 + offset);
  doc.text('Attn:', 14, 80 + offset);
  
  doc.text('NO.', 120, 50 + offset); doc.text(':', 140, 50 + offset); doc.text(sale.invoiceNo, 145, 50 + offset);
  doc.text('DATE', 120, 55 + offset); doc.text(':', 140, 55 + offset); doc.text(getMalaysiaDateStr(sale.date), 145, 55 + offset);
  doc.text('PAY TYPE', 120, 60 + offset); doc.text(':', 140, 60 + offset); doc.text(sale?.paymentMode?.name || 'Cash', 145, 60 + offset);
  doc.text('PAGE', 120, 65 + offset); doc.text(':', 140, 65 + offset); doc.text('1 of 1', 145, 65 + offset);
  
  // Table (Nasa has Birds column)
  const tableData = (sale.items || []).map((item: any) => [
    item.product?.code || '',
    item.product?.name || '',
    Number(item.noOfBirds) || '-',
    Number(item.quantity).toFixed(4),
    item.product?.unit?.name || item.product?.unit?.shortCode || 'Nos',
    Number(item.rate || 0).toFixed(2),
    Number(item.amount || item.total || 0).toFixed(2)
  ]);
  
  autoTable(doc, {
    startY: 85 + offset,
    head: [['CODE', 'DESCRIPTION', 'BIRDS', 'QTY', 'UOM', 'U.PRICE', 'AMOUNT']],
    body: tableData,
    theme: 'plain',
    styles: { fontSize: 9, font: 'helvetica', fontStyle: 'bold', cellPadding: { top: 2, bottom: 2, left: 1, right: 1 } },
    headStyles: { fillColor: false, textColor: 0, fontStyle: 'bold', lineWidth: { top: 0.5, bottom: 0.5 }, lineColor: 0 },
    columnStyles: {
      0: { cellWidth: 25 },
      1: { cellWidth: 65 },
      2: { cellWidth: 15, halign: 'center' },
      3: { cellWidth: 15, halign: 'right' },
      4: { cellWidth: 15, halign: 'center' },
      5: { cellWidth: 20, halign: 'right' },
      6: { cellWidth: 25, halign: 'right' }
    },
    margin: { left: 14, right: 14 }
  });
  
  // Footer pushed to bottom
  const finalY = 230; // Push to bottom of A4 roughly (A4 is 297mm)
  
  doc.setFontSize(10);
  doc.setFont("helvetica", "bold");
  doc.text(`RINGGIT MALAYSIA ${numberToWords(sale.grandTotal)} ONLY`, 14, finalY);
  
  // Notes
  const rawNotes = settings?.invoiceNotes || '';
  const notesText = rawNotes
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (notesText) {
    doc.setFontSize(8);
    doc.setFont("helvetica", "normal");
    const splitNotes = doc.splitTextToSize(notesText, 110);
    doc.text(splitNotes, 14, finalY + 10);
  }
  
  // Totals
  const totalBirds = sale.items?.reduce((sum: number, item: any) => sum + (Number(item.noOfBirds) || 0), 0) || 0;
  
  doc.setFontSize(10);
  doc.setFont("helvetica", "bold");
  
  let currentTotalY = finalY + 12;
  
  if (totalBirds > 0) {
    doc.text('TOTAL BIRDS :', 130, currentTotalY);
    doc.text(totalBirds.toString(), 196, currentTotalY, { align: 'right' });
    currentTotalY += 6;
  }
  
  doc.text('TOTAL : RM', 130, currentTotalY);
  doc.text(Number(sale.grandTotal).toFixed(2), 196, currentTotalY, { align: 'right' });
  doc.line(160, currentTotalY + 2, 196, currentTotalY + 2);
  
  // Box
  doc.setLineWidth(0.5);
  doc.rect(130, currentTotalY + 6, 66, 8);
  doc.text('PENDING AMT : RM', 132, currentTotalY + 12);
  doc.text(Number(sale.pendingAmount || 0).toFixed(2), 194, currentTotalY + 12, { align: 'right' });
  
  return doc.output('datauristring');
};

export const generateBillByBillPdf = (companyName: string, entityName: string, entityType: 'Customer' | 'Supplier', bills: any[], totals: any, reportTitle: string = 'PENDING BALANCE BILL BY BILL') => {
  const doc = new jsPDF('p', 'mm', 'a4');
  
  // Header
  doc.setFontSize(16);
  doc.setFont("helvetica", "bold");
  doc.text(companyName, 105, 15, { align: 'center' });

  doc.setFontSize(14);
  doc.setFont("helvetica", "bold");
  doc.text(reportTitle, 105, 22, { align: 'center' });
  
  doc.setFontSize(11);
  doc.setFont("helvetica", "bold");
  doc.text(`${entityType.toUpperCase()}: ${entityName}`, 14, 32);
  doc.setFontSize(10);
  doc.setFont("helvetica", "normal");
  doc.text(`Date: ${new Date().toLocaleDateString()}`, 14, 37);
  
  const head = [['Type', 'Invoice No.', 'Date', 'Reference No.', 'Amount', 'Outstanding']];
  const typeStr = entityType === 'Customer' ? 'INV' : 'PUR';
  
  const body = bills.map(b => [
    typeStr,
    b.entryNo || '',
    getMalaysiaDateStr(b.date),
    '-',
    Number(b.total).toFixed(2),
    Number(b.pending).toFixed(2)
  ]);
  
  body.push([
    '',
    'TOTAL',
    '',
    '',
    Number(totals.total).toFixed(2),
    Number(totals.pending).toFixed(2)
  ]);

  autoTable(doc, {
    startY: 42,
    head: head,
    body: body,
    theme: 'grid',
    headStyles: { fillColor: [248, 250, 252], textColor: 0, fontStyle: 'bold' },
    styles: { fontSize: 10, cellPadding: 3 },
    columnStyles: {
      0: { fontStyle: 'bold' },
      1: { fontStyle: 'bold' },
      4: { halign: 'right' },
      5: { halign: 'right', fontStyle: 'bold' }
    },
    didParseCell: function (data) {
      if (data.section === 'body') {
        if (data.row.index === body.length - 1) { // Total row
          data.cell.styles.fontStyle = 'bold';
          data.cell.styles.fillColor = [226, 232, 240]; // Slate 200 for highlight
          data.cell.styles.textColor = [0, 0, 0]; // Explicitly black
        } else {
          // Color Type (INV/PUR)
          if (data.column.index === 0) {
            data.cell.styles.textColor = [59, 130, 246]; // Blue-500
          }
          // Color Outstanding
          if (data.column.index === 5) {
            if (entityType === 'Customer') {
              data.cell.styles.textColor = [5, 150, 105]; // Emerald-600
            } else {
              data.cell.styles.textColor = [225, 29, 72]; // Rose-600
            }
          }
        }
      }
      if (data.section === 'head') {
        if (data.column.index === 5) {
          if (entityType === 'Customer') {
            data.cell.styles.textColor = [5, 150, 105]; // Emerald-600
          } else {
            data.cell.styles.textColor = [225, 29, 72]; // Rose-600
          }
        }
      }
    }
  });

  return doc.output('bloburl');
};
