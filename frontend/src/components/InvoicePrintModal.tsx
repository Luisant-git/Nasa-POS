import { getMalaysiaDateStr } from '../utils/date';
import { useEffect, useState, useCallback, useRef } from 'react';
import { createPortal } from 'react-dom';
import { X, Printer, Share2, Loader2 } from 'lucide-react';
import { useSettings } from '../contexts/SettingsContext';
import { useQuery } from '@tanstack/react-query';
import api from '../services/api';
import toast from 'react-hot-toast';
import html2canvas from 'html2canvas';
import { jsPDF } from 'jspdf';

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
  const wholePart = Math.floor(Number(num));
  const cents = Math.round((Number(num) - wholePart) * 100);
  let res = convertWhole(wholePart) || "";
  if (cents > 0) res += `AND CENTS ${convertWhole(cents) || ""}`;
  return res ? res.trim() : "";
};

interface InvoicePrintModalProps {
  isOpen: boolean;
  onClose: () => void;
  sale: any;
  hiddenRenderer?: boolean;
  autoShare?: boolean;
}

const InvoicePrintModal = ({ isOpen, onClose, sale: initialSale, hiddenRenderer = false, autoShare = false }: InvoicePrintModalProps) => {
  const { settings } = useSettings();
  const [isSharing, setIsSharing] = useState(false);
  const autoShareTriggered = useRef(false);

  const { data: fullSale, isLoading } = useQuery({
    queryKey: ['invoice-print', initialSale?.id],
    queryFn: async () => (await api.get(`/sales/${initialSale.id}`)).data,
    enabled: isOpen && !!initialSale?.id,
    staleTime: 0,
    gcTime: 0,
  });

  const sale = fullSale || initialSale;

  const { data: customerBalance } = useQuery({
    queryKey: ['customerBalance', sale?.customer?.id],
    queryFn: async () => (await api.get(`/customer-receipts/balance/${sale.customer.id}`)).data,
    enabled: isOpen && !!sale?.customer?.id,
    staleTime: 0,
    gcTime: 0,
  });

  const pendingAmount = customerBalance?.balance !== undefined
    ? customerBalance.balance
    : (Number(sale?.customer?.openingBalance || 0));

  const invoiceNo = sale?.invoiceNo || '';
  const date = sale?.date ? getMalaysiaDateStr(sale.date) : '';
  const customerName = sale?.customer?.name || 'CASH A/C\nCounter Sale';
  const items = sale?.items || [];
  const grandTotal = sale?.grandTotal || 0;
  const totalBirds = items.reduce((sum: number, item: any) => sum + (Number(item.noOfBirds) || 0), 0);

  const [pregeneratedBlob, setPregeneratedBlob] = useState<Blob | null>(null);

  const generatePdf = async (): Promise<Blob> => {
    const element = document.getElementById('printable-invoice');
    if (!element) throw new Error('Invoice element not found');

    // Clone into body with no parent constraints — avoids all fixed/flex/overflow issues
    const clone = element.cloneNode(true) as HTMLElement;
    clone.style.cssText = [
      'position:absolute',
      'top:0',
      'left:0',
      'width:794px',
      'min-height:1100px',
      'height:auto',
      'overflow:visible',
      'background:#ffffff',
      'z-index:-9999',
      'visibility:visible',
      'opacity:1',
      'pointer-events:none',
    ].join(';');
    document.body.appendChild(clone);

    // Wait for reflow
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

    try {
      const canvas = await html2canvas(clone, {
        scale: 2,
        useCORS: true,
        logging: false,
        scrollX: 0,
        scrollY: 0,
        windowWidth: 794,
        width: 794,
        x: 0,
        y: 0,
        backgroundColor: '#ffffff',
      });
      const imgData = canvas.toDataURL('image/jpeg', 0.98);
      const pdf = new jsPDF({ unit: 'mm', format: 'a4', orientation: 'portrait' });
      const pdfW = pdf.internal.pageSize.getWidth();
      const pdfH = (canvas.height * pdfW) / canvas.width;
      pdf.addImage(imgData, 'JPEG', 0, 0, pdfW, pdfH);
      return pdf.output('blob');
    } finally {
      document.body.removeChild(clone);
    }
  };

  // No pre-generation - generate on demand when user clicks Share

  const handleShare = useCallback(async () => {
    const performShare = async (blob: Blob) => {
      const file = new File([blob], `Invoice_${invoiceNo}.pdf`, { type: 'application/pdf' });
      if (navigator.share) {
        try {
          await navigator.share({ files: [file], title: `Invoice ${invoiceNo}` });
        } catch (err: any) {
          if (err.name !== 'AbortError') {
            console.error('Share with file error:', err);
            downloadFallback(blob);
          }
        }
      } else {
        toast.error('Native share not supported (requires HTTPS or modern browser).');
        downloadFallback(blob);
      }
    };

    const downloadFallback = (blob: Blob) => {
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `Invoice_${invoiceNo}.pdf`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
      toast.success('Invoice PDF saved.');
    };

    if (pregeneratedBlob) {
      await performShare(pregeneratedBlob);
      return;
    }

    setIsSharing(true);
    try {
      const blob = await generatePdf();
      await performShare(blob);
    } catch (err) {
      toast.error(`Failed to generate invoice PDF: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setIsSharing(false);
    }
  }, [invoiceNo, pregeneratedBlob]);

  // Auto-trigger share once data is loaded
  useEffect(() => {
    if (autoShare && !isLoading && fullSale && !autoShareTriggered.current) {
      autoShareTriggered.current = true;
      setTimeout(() => handleShare(), 300);
    }
  }, [autoShare, isLoading, fullSale, handleShare]);

  useEffect(() => {
    if (isOpen) {
      document.body.classList.add('printing-modal');
    } else {
      document.body.classList.remove('printing-modal');
      autoShareTriggered.current = false;
      setPregeneratedBlob(null);
    }
    return () => document.body.classList.remove('printing-modal');
  }, [isOpen]);

  if (!isOpen) return null;

  if ((isLoading || !fullSale || customerBalance === undefined) && !hiddenRenderer) {
    return createPortal(
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60">
        <div className="bg-[#FFFFFF] p-6 rounded-md shadow-lg font-bold text-blue-900 flex items-center gap-3">
          <Loader2 className="animate-spin" size={20} /> Loading invoice...
        </div>
      </div>,
      document.body
    );
  }

  const handlePrint = () => {
    const prev = document.title;
    document.title = `Invoice_${invoiceNo}`;
    window.print();
    document.title = prev;
  };

  const modalContent = (
    <div className={hiddenRenderer ? "fixed top-0 left-0 w-[794px] -z-50 opacity-0 pointer-events-none print:block print:absolute print:top-0 print:left-0 print:bg-transparent print:m-0 print:p-0 print-invoice-container" : "fixed inset-0 z-50 flex items-center justify-center bg-black/60 print:absolute print:top-0 print:left-0 print:block print:bg-transparent print:m-0 print:p-0 print-invoice-container"}>
      {isSharing && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60">
          <div className="bg-[#FFFFFF] p-6 rounded-md shadow-lg font-bold text-blue-900 flex items-center gap-3">
            <Loader2 className="animate-spin" size={24} /> Preparing Share...
          </div>
        </div>
      )}
        <div className={`bg-[#FFFFFF] flex flex-col relative print:w-full print:shadow-none print:h-auto ${hiddenRenderer ? 'w-[794px] h-[1123px]' : 'w-[210mm] h-[97vh] rounded-md shadow-2xl'}`}>
        
        {/* Header - Screen Only */}
          {!hiddenRenderer && (
            <div className="flex justify-between items-center bg-[#111827] text-white p-3 rounded-t-md print:hidden">
          <div className="flex items-center gap-2 font-bold text-sm">
            <Printer size={16} />
            <span>Invoice - {invoiceNo}</span>
          </div>
          <div className="flex items-center gap-3">
            <button type="button" onClick={handleShare} disabled={isSharing} className="bg-[#25D366] hover:bg-[#1EBE55] disabled:opacity-70 text-white px-3 py-1 rounded flex items-center gap-1 text-[12px] font-bold transition-colors">
              {isSharing ? <Loader2 size={14} className="animate-spin" /> : <Share2 size={14} />}
              {isSharing ? 'Sharing...' : 'Share Invoice'}
            </button>
            <button type="button" onClick={handlePrint} className="bg-blue-600 hover:bg-blue-700 text-white px-3 py-1 rounded flex items-center gap-1 text-[12px] font-bold transition-colors">
              <Printer size={14} /> Print
            </button>
            <button type="button" onClick={onClose} className="hover:text-red-400 transition-colors ml-2">
              <X size={20} />
            </button>
            </div>
          </div>
          )}

          {/* Printable Area */}
        <div id={hiddenRenderer ? "hidden-printable-invoice" : "printable-invoice"} className={`flex-1 flex flex-col p-8 font-sans text-[#000000] print:p-6 bg-[#FFFFFF] ${hiddenRenderer ? 'overflow-visible' : 'overflow-auto'}`}>
          <div className="w-full flex flex-col items-center justify-center mb-3 print:pt-4 text-center">
            <div className="text-lg font-bold uppercase">NASA FRESH MART <span className="text-xs font-normal">(001634825-A)</span></div>
            <p className="mt-1 text-[12px]">NO 8G, JLN 3/2 PANDAN JAYA, 55100 KUALA LUMPUR.</p>
            <p className="text-[12px]">Tel : {settings?.phone || '0392856786'}</p>
          </div>
          
          <div className="w-full border-t border-b border-[#000000] py-2 mb-4 flex justify-center text-center font-bold text-base uppercase tracking-wider">
            INVOICE
          </div>
          
          <div className="flex justify-between mb-6 text-[12px]">
            <div className="w-1/2 pr-4">
               <div className="flex">
                 <span className="w-16 font-bold">Bill To:</span>
                 <div>
                   <p className="font-bold">{sale?.customer?.id ? `CUST-${sale.customer.id}` : ''}</p>
                   <p className="font-bold">{customerName}</p>
                   <p>{sale?.customer?.address || ''}</p>
                 </div>
               </div>
               <div className="mt-4 flex gap-4">
                 <span className="font-bold">TEL: {sale?.customer?.phone || ''}</span>
                 <span className="font-bold">FAX: </span>
               </div>
               <p className="font-bold">Attn:</p>
            </div>
            
            <div className="w-1/2 pl-12 text-[12px]">
               <div className="grid grid-cols-[100px_10px_1fr] gap-y-1">
                 <span className="font-bold">NO.</span><span className="font-bold">:</span><span className="font-bold">{invoiceNo}</span>
                 <span className="font-bold">DATE</span><span className="font-bold">:</span><span className="font-bold">{date}</span>
                 <span className="font-bold">PAY TYPE</span><span className="font-bold">:</span><span>{sale?.paymentMode?.name || 'Cash'}</span>
                 <span className="font-bold">PAGE</span><span className="font-bold">:</span><span className="font-bold">1 of 1</span>
               </div>
            </div>
          </div>
          
          <table className="w-full text-left border-y border-[#000000] mb-4 text-[12px]">
            <thead>
              <tr className="border-b border-[#000000] uppercase">
                <th className="py-2 w-[13%] font-bold">Code</th>
                <th className="py-2 w-[32%] font-bold">Description</th>
                <th className="py-2 w-[10%] font-bold"><div className="flex justify-center w-full">Birds</div></th>
                <th className="py-2 w-[10%] font-bold"><div className="flex justify-end w-full">Qty</div></th>
                <th className="py-2 w-[10%] font-bold"><div className="flex justify-center w-full">UOM</div></th>
                <th className="py-2 w-[12%] font-bold"><div className="flex justify-end w-full">U.Price</div></th>
                <th className="py-2 w-[13%] font-bold"><div className="flex justify-end w-full">Amount</div></th>
              </tr>
            </thead>
            <tbody className="align-top">
              {items.map((item: any, idx: number) => (
                <tr key={idx}>
                  <td className="py-1 font-bold">{item.product?.code || ''}</td>
                  <td className="py-1 font-bold">{item.product?.name || ''}</td>
                  <td className="py-1 font-bold"><div className="flex justify-center w-full">{Number(item.noOfBirds) || '-'}</div></td>
                  <td className="py-1 font-bold"><div className="flex justify-end w-full">{Number(Number(item.quantity).toFixed(4))}</div></td>
                  <td className="py-1 font-bold"><div className="flex justify-center w-full">{item.product?.unit?.name || item.product?.unit?.shortCode || 'Nos'}</div></td>
                  <td className="py-1 font-bold"><div className="flex justify-end w-full">{Number(item.rate || 0).toFixed(2)}</div></td>
                  <td className="py-1 font-bold"><div className="flex justify-end w-full">{Number(item.amount || item.total || 0).toFixed(2)}</div></td>
                </tr>
              ))}
            </tbody>
          </table>
          
                  <div className="flex-1 invoice-spacer"></div>
          <div className="mb-8 invoice-bottom-section">
            <p className="uppercase mb-4 text-[13px] font-bold">RINGGIT MALAYSIA {numberToWords(grandTotal)} ONLY</p>
            
            <div className="flex justify-between items-start border-t border-[#000000] pt-2 gap-4">
              <div 
                className="flex-1 text-[11px] text-[#000000] pr-4 html-content leading-tight"
                dangerouslySetInnerHTML={{ __html: settings?.invoiceNotes || `Note:<br/>All Cheques should be crossed and made payable to NASA WORLD SDN BHD<br/>ACCOUNT DETAILS:<br/>&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;NASA FRESH MART<br/>&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;ACCOUNT NO- 21419200030833, BANK NAME:   RHB bank<br/>Goods sold are neither returnable nor refundable. Otherwise a cancellation fee of 20% on the purchase price will be imposed` }}
              />
              <div className="flex-none flex flex-col items-end gap-2 font-bold text-sm whitespace-nowrap">
                {totalBirds > 0 && (
                  <div className="flex justify-between items-center w-[250px] mb-2">
                    <span>TOTAL BIRDS :</span>
                    <span className="w-[100px] text-center inline-block">{totalBirds}</span>
                  </div>
                )}
                <div className="flex justify-between items-center w-[250px] mb-2">
                  <span>TOTAL : RM</span>
                  <span className="border-b-2 border-[#000000] w-[100px] text-center inline-block pb-1">{Number(grandTotal).toFixed(2)}</span>
                </div>
                <div className="flex justify-between items-center border-2 border-[#000000] px-2.5 py-1 w-[250px] rounded-sm bg-[#F9FAFB] print:bg-transparent">
                  <span>PENDING AMT : RM</span>
                  <span className="w-[100px] text-center inline-block font-bold">{Number(pendingAmount).toFixed(2)}</span>
                </div>
              </div>
            </div>
            
            {/* <div className="flex justify-end mt-24">
              <div className="text-center w-64 border-t border-[#000000] pt-2 relative">
                {settings?.signatureImage && (
                  <img 
                    src={settings.signatureImage} 
                    alt="Authorised Signature" 
                    className="absolute bottom-6 left-1/2 -translate-x-1/2 h-16 object-contain"
                  />
                )}
                <span className="text-xs">Authorised Signature</span>
              </div>
            </div> */}

          </div>
        </div>

        {/* Footer Actions - Screen Only */}
          {!hiddenRenderer && (
            <div className="flex justify-between items-center p-4 bg-[#F9FAFB] border-t border-[#E5E7EB] rounded-b-md print:hidden">
          <button 
            type="button"
            onClick={handleShare}
            disabled={isSharing}
            className="flex items-center gap-2 bg-[#25D366] hover:bg-[#1DA851] disabled:opacity-70 text-white font-bold py-2 px-4 rounded transition-colors shadow-sm"
          >
            {isSharing ? <Loader2 size={16} className="animate-spin" /> : <Share2 size={16} />}
            {isSharing ? 'Sharing...' : 'Share Invoice'}
          </button>
          
          <div className="flex gap-2">
            <button 
              type="button"
              onClick={handlePrint}
              className="flex items-center gap-2 bg-[#1E3A8A] hover:bg-[#1E40AF] text-white font-bold py-2 px-4 rounded transition-colors shadow-sm"
            >
              <Printer size={16} />
              Print / Save PDF
            </button>
            <button 
              type="button"
              onClick={onClose}
              className="bg-gray-200 hover:bg-gray-300 text-gray-800 font-bold py-2 px-4 rounded transition-colors shadow-sm"
            >
              Close
            </button>
          </div>
        </div>

        )}

      </div>
    </div>
  );

  return createPortal(modalContent, document.body);
};

export default InvoicePrintModal;

