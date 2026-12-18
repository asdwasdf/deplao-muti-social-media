/**
 * Bulk Zalo lookup by phone number from an Excel/CSV file: reads the file, normalises the numbers, and builds the result
 * sheet (the original rows + the Zalo columns). Pure helpers: the `xlsx` module is passed in, so the renderer loads it lazily.
 */
import { tr } from '../../../shared/i18n';
import { normalizeVnPhone, localDay, type PhoneLookupItemRow } from '../../../shared/crm/phoneLookupRules';

export { normalizeVnPhone };

type XlsxModule = typeof import('xlsx');
type Cell = string | number | boolean | Date | null | undefined;

export type PhoneLookupStatus = 'found' | 'saved' | 'not_found' | 'error' | 'pending';

export interface PhoneLookupResult {
  phone: string;
  status: PhoneLookupStatus;
  uid?: string;
  name?: string;
  avatar?: string;
  /** 0 = male, 1 = female */
  gender?: number | null;
  birthday?: string | null;
  /** Name of the Zalo account that made the lookup */
  account?: string;
  error?: string;
}

export interface PhoneSheet {
  headers: string[];
  /** Data rows (without the header row) */
  rows: Cell[][];
  phoneCol: number;
}

export interface ReadPhoneSheet extends PhoneSheet {
  /** Unique valid phone numbers, in file order */
  phones: string[];
}

const PHONE_HEADER = /(sđt|sdt|số đt|so dt|điện thoại|dien thoai|phone|mobile|di động|di dong|tel)/i;

/** Column holding the phone numbers: a header that names it, else the column with the most valid numbers. */
export function detectPhoneColumn(rows: Cell[][]): { col: number; hasHeader: boolean } | null {
  if (rows.length === 0) return null;
  const width = Math.max(...rows.map(r => r.length));
  const first = rows[0] || [];
  const firstIsHeader = first.every(c => normalizeVnPhone(c) === null);
  if (firstIsHeader) {
    for (let c = 0; c < width; c++) {
      if (typeof first[c] === 'string' && PHONE_HEADER.test(first[c] as string)) return { col: c, hasHeader: true };
    }
  }
  let best = -1;
  let bestCount = 0;
  for (let c = 0; c < width; c++) {
    let count = 0;
    for (const row of rows) if (normalizeVnPhone(row[c]) !== null) count++;
    if (count > bestCount) { best = c; bestCount = count; }
  }
  return best < 0 ? null : { col: best, hasHeader: firstIsHeader };
}

/** First sheet of an .xlsx / .xls / .csv file → its rows and the phone numbers. Throws when no column holds a phone number. */
export function readPhoneSheet(XLSX: XlsxModule, data: ArrayBuffer): ReadPhoneSheet {
  const book = XLSX.read(data, { type: 'array' });
  const sheet = book.Sheets[book.SheetNames[0]];
  if (!sheet) throw new Error(tr('File không có trang tính nào'));
  const all = (XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, blankrows: false, defval: '' }) as Cell[][])
    .filter(r => r.some(c => String(c ?? '').trim() !== ''));
  const found = detectPhoneColumn(all);
  if (!found) throw new Error(tr('Không tìm thấy cột số điện thoại trong file'));
  const width = Math.max(...all.map(r => r.length));
  const headers = found.hasHeader
    ? Array.from({ length: width }, (_, i) => String(all[0][i] ?? '').trim() || tr('Cột {{v1}}', { v1: i + 1 }))
    : Array.from({ length: width }, (_, i) => (i === found.col ? tr('SĐT') : tr('Cột {{v1}}', { v1: i + 1 })));
  const rows = found.hasHeader ? all.slice(1) : all;
  const phones: string[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const p = normalizeVnPhone(row[found.col]);
    if (p && !seen.has(p)) { seen.add(p); phones.push(p); }
  }
  return { headers, rows, phoneCol: found.col, phones };
}

function statusLabel(status: PhoneLookupStatus | 'invalid'): string {
  switch (status) {
    case 'found': return tr('Tìm thấy');
    case 'saved': return tr('Có sẵn trong CRM');
    case 'not_found': return tr('Không có Zalo / ẩn tìm kiếm');
    case 'error': return tr('Lỗi');
    case 'invalid': return tr('SĐT không hợp lệ');
    default: return tr('Chưa tra');
  }
}

function lookupColumns(r: PhoneLookupResult | undefined, status: PhoneLookupStatus | 'invalid'): Record<string, string> {
  return {
    [tr('Kết quả tra Zalo')]: statusLabel(status),
    [tr('Tên Zalo')]: r?.name || '',
    [tr('Zalo UID')]: r?.uid || '',
    [tr('Giới tính')]: r?.gender === 0 ? tr('Nam') : r?.gender === 1 ? tr('Nữ') : '',
    [tr('Ngày sinh')]: r?.birthday || '',
    [tr('Ảnh đại diện')]: r?.avatar || '',
    [tr('Tra bằng tài khoản')]: r?.account || '',
    [tr('Ghi chú')]: r?.error || '',
  };
}

/** Rows of the result sheet: the original rows with the Zalo columns appended, or one row per phone without a file. */
export function buildLookupExportRows(results: PhoneLookupResult[], sheet: PhoneSheet | null): Record<string, unknown>[] {
  const byPhone = new Map(results.map(r => [r.phone, r]));
  if (!sheet) {
    return results.map(r => ({ [tr('SĐT')]: r.phone, ...lookupColumns(r, r.status) }));
  }
  return sheet.rows.map(row => {
    const original: Record<string, unknown> = {};
    sheet.headers.forEach((h, i) => { original[h] = row[i] ?? ''; });
    const phone = normalizeVnPhone(row[sheet.phoneCol]);
    // Keep the phone as text with its leading 0 (Excel number cells drop it)
    if (phone) original[sheet.headers[sheet.phoneCol]] = phone;
    const r = phone ? byPhone.get(phone) : undefined;
    return { ...original, ...lookupColumns(r, phone ? (r?.status ?? 'pending') : 'invalid') };
  });
}

/** localStorage key of how many Zalo phone lookups an account made on a (local) day. */
export function lookupDayKey(accountId: string, now = new Date()): string {
  return `deplao.zaloPhoneLookups.${accountId}.${localDay(now)}`;
}

export function getLookupsToday(accountId: string): number {
  try { return Number(localStorage.getItem(lookupDayKey(accountId))) || 0; } catch { return 0; }
}

export function addLookupToday(accountId: string): number {
  const next = getLookupsToday(accountId) + 1;
  try { localStorage.setItem(lookupDayKey(accountId), String(next)); } catch { /* storage full or blocked: count is best-effort */ }
  return next;
}

/** Saved rows of a background job (CRM → Tra SĐT) → the result sheet rows, like a lookup done in the modal. */
export function jobExportRows(
  data: { headers: string[]; phoneCol: number; items: PhoneLookupItemRow[] },
  accountName: (zaloId: string) => string,
): Record<string, unknown>[] {
  const results = new Map<string, PhoneLookupResult>();
  for (const it of data.items) {
    if (!it.phone || it.status === 'invalid' || results.has(it.phone)) continue;
    results.set(it.phone, {
      phone: it.phone,
      status: it.status,
      uid: it.uid || undefined,
      name: it.name || undefined,
      avatar: it.avatar || undefined,
      gender: it.gender,
      birthday: it.birthday || null,
      account: it.owner_zalo_id ? accountName(it.owner_zalo_id) : undefined,
      error: it.status === 'pending' && it.error ? tr('Lần trước lỗi: {{v1}}', { v1: it.error }) : it.error || undefined,
    });
  }
  const rows = data.items.map(it => { try { const r = JSON.parse(it.row_json); return Array.isArray(r) ? r : []; } catch { return []; } });
  const width = Math.max(data.headers.length, ...rows.map(r => r.length));
  const headers = Array.from({ length: width }, (_, i) => data.headers[i] || tr('Cột {{v1}}', { v1: i + 1 }));
  return buildLookupExportRows([...results.values()], { headers, rows, phoneCol: data.phoneCol });
}

/** Downloads rows as an .xlsx file. */
export function downloadXlsx(XLSX: XlsxModule, rows: Record<string, unknown>[], sheetName: string, fileName: string): void {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.json_to_sheet(rows), sheetName.slice(0, 31));
  const buffer = XLSX.write(book, { bookType: 'xlsx', type: 'array' });
  const url = URL.createObjectURL(new Blob([buffer], { type: 'application/octet-stream' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
