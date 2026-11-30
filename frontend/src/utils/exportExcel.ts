import * as XLSX from 'xlsx';

export const exportToExcel = (
  data: any[],
  filename: string,
  options?: { sheetName?: string; shopName?: string; title?: string; totalCount?: number | string }
) => {
  if (!data || data.length === 0) {
    return;
  }

  const wb = XLSX.utils.book_new();
  const colCount = Object.keys(data[0]).length;

  // Build header rows: shopName left, title center (via merge), totalCount left
  const headerAoa: any[][] = [];
  if (options?.shopName) headerAoa.push([options.shopName]);
  if (options?.title)    headerAoa.push([options.title]);
  if (options?.totalCount !== undefined) headerAoa.push([`Total Records: ${options.totalCount}`]);
  if (headerAoa.length > 0) headerAoa.push([]); // blank spacer row

  const dataStartRow = headerAoa.length + 1;
  const origin = headerAoa.length > 0 ? `A${dataStartRow}` : 'A1';

  const ws = XLSX.utils.json_to_sheet(data, { origin } as any);

  if (headerAoa.length > 0) {
    XLSX.utils.sheet_add_aoa(ws, headerAoa, { origin: 'A1' });
  }

  // Merge cells so the title row spans all columns (centered appearance)
  if (options?.title) {
    const titleRow = options?.shopName ? 2 : 1;
    const endCol = XLSX.utils.encode_col(colCount - 1);
    if (!ws['!merges']) ws['!merges'] = [];
    ws['!merges'].push(
      XLSX.utils.decode_range(`A${titleRow}:${endCol}${titleRow}`)
    );
  }

  // Auto-size columns
  const colWidths = Object.keys(data[0]).map(key => ({ wch: Math.max(key.length, 10) }));
  data.forEach(row => {
    Object.keys(row).forEach((key, index) => {
      const val = row[key];
      const valLen = val !== null && val !== undefined ? val.toString().length : 0;
      if (valLen > colWidths[index].wch) {
        colWidths[index].wch = Math.min(valLen + 2, 50);
      }
    });
  });
  ws['!cols'] = colWidths;

  XLSX.utils.book_append_sheet(wb, ws, options?.sheetName || 'Sheet 1');
  XLSX.writeFile(wb, `${filename}.xlsx`);
};
