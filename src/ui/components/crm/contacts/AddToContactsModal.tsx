import React, { useEffect, useMemo, useState, useRef, useCallback } from 'react';
import DataAccessor, { isReadFailure } from '@/lib/data/DataAccessor';
import ipc, { buildZaloAuth } from '@/lib/ipc';
import { useAccountStore } from '@/store/accounts/accountStore';
import { useCRMStore } from '@/store/crm/crmStore';
import { useAppStore, LabelData } from '@/store/app/appStore';
import { useEmployeeResync } from '@/hooks/accounts/useEmployeeResync';
import { readOutcome } from '@/lib/crm/loadFailure';
import ZaloLabelBadge from '../tags/ZaloLabelBadge';
import LoadFailedNotice from '../LoadFailedNotice';
import type { LocalLabelItem } from '@/components/common/inputs/LocalLabelSelector';
import { extractUserProfile } from '../../../../utils/zalo/profileUtils';
import { CloudIcon, CloseIcon, HardDriveIcon, SearchIcon } from '@/components/common/icons';
import { Button, Dialog, DialogTitle } from '@/components/ui';
import { CHANNEL } from '@/lib/channels/channelHelper';
import { waIpc } from '@/lib/whatsapp/waIpc';
import {
  WHATSAPP_CHECK_BATCH, displayCampaignPhone, isValidCampaignPhone, splitWhatsAppChecks, waPhoneDigits,
} from '../../../../shared/crm/campaignPhones';
import { tr } from '../../../../shared/i18n';
import { trx } from '@/lib/i18n/trx';
import { Textarea } from '@/components/ui';
import {
  normalizeVnPhone, readPhoneSheet, buildLookupExportRows, getLookupsToday, addLookupToday,
  type PhoneLookupResult, type PhoneSheet,
} from '@/lib/crm/zaloPhoneLookupFile';

/** Default cap of Zalo phone lookups per account per day (the app's own safe range is 100-200). */
const DEFAULT_DAILY_CAP = 100;
/** Consecutive Zalo errors after which an account is left out of this run (likely out of lookups). */
const MAX_ACCOUNT_ERRORS = 3;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// ─── Types ────────────────────────────────────────────────────────────────────

export interface ContactToAdd {
  contactId: string;
  displayName: string;
  avatar: string;
  phone?: string;
  /** Zalo account that looked the number up. A Zalo uid is only valid for the account that sees it, so the contact is
   *  saved in that account's CRM; unset = the modal's account. */
  ownerId?: string;
}

type InputMode = 'list' | 'phones';
type TagTab = 'none' | 'local' | 'zalo';

interface AddToContactsModalProps {
  /** Contacts to add (from group members, etc.); if null, use the phone-number entry mode */
  contacts?: ContactToAdd[];
  /** Account override (if not passed, use activeAccountId) */
  zaloId?: string;
  onClose: () => void;
  /** Callback after adding is finished */
  onDone?: (addedCount: number) => void;
}

const SpinIcon = (
  <svg className="animate-spin" width="0.875rem" height="0.875rem" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
    <path d="M21 12a9 9 0 1 1-6.219-8.56"/>
  </svg>
);

// ─── Main Component ───────────────────────────────────────────────────────────

export default function AddToContactsModal({ contacts, zaloId: overrideZaloId, onClose, onDone }: AddToContactsModalProps) {
  const activeAccountId = useAccountStore(s => s.activeAccountId);
  const getActiveAccount = useAccountStore(s => s.getActiveAccount);
  const isZaloAccount = useAccountStore(s => s.accounts.find(a => a.zalo_id === s.activeAccountId)?.channel === CHANNEL.ZALO);
  const isWhatsApp = useAccountStore(s => s.accounts.find(a => a.zalo_id === (overrideZaloId || s.activeAccountId))?.channel === 'whatsapp');
  const showNotification = useAppStore(s => s.showNotification);
  const allLabelsMap = useAppStore(s => s.labels);
  const accountId = overrideZaloId || activeAccountId || '';

  // ── Input mode state ─────────────────────────────────────────────────────
  const inputMode: InputMode = contacts && contacts.length > 0 ? 'list' : 'phones';
  const [phoneInput, setPhoneInput] = useState('');
  const [resolvedContacts, setResolvedContacts] = useState<ContactToAdd[]>([]);
  const [resolving, setResolving] = useState(false);
  // WhatsApp: numbers the lookup answered "no" for (shown, never added)
  const [notOnWhatsApp, setNotOnWhatsApp] = useState<string[]>([]);
  const [resolveProgress, setResolveProgress] = useState<{ current: number; total: number } | null>(null);
  const stopRef = useRef(false);

  // ── Zalo bulk lookup: source file, results, accounts used, daily cap ─────
  const [sourceSheet, setSourceSheet] = useState<(PhoneSheet & { fileName: string; phoneCount: number }) | null>(null);
  const [lookupResults, setLookupResults] = useState<PhoneLookupResult[]>([]);
  const allAccounts = useAccountStore(s => s.accounts);
  const zaloAccounts = useMemo(
    () => allAccounts.filter(a => a.channel === CHANNEL.ZALO && a.isConnected !== false),
    [allAccounts],
  );
  const [selectedAccountIds, setSelectedAccountIds] = useState<string[]>([]);
  const [dailyCap, setDailyCap] = useState(DEFAULT_DAILY_CAP);
  const fileInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    setSelectedAccountIds(prev => {
      const still = prev.filter(id => zaloAccounts.some(a => a.zalo_id === id));
      if (still.length > 0) return still;
      const own = zaloAccounts.find(a => a.zalo_id === accountId) || zaloAccounts[0];
      return own ? [own.zalo_id] : [];
    });
  }, [zaloAccounts, accountId]);

  // ── Tag options ──────────────────────────────────────────────────────────
  const [tagTab, setTagTab] = useState<TagTab>('none');
  const [selectedLocalLabelIds, setSelectedLocalLabelIds] = useState<number[]>([]);
  const [selectedZaloLabelIds, setSelectedZaloLabelIds] = useState<number[]>([]);

  // ── Labels data ──────────────────────────────────────────────────────────
  const [localLabels, setLocalLabels] = useState<LocalLabelItem[]>([]);
  const zaloLabels: LabelData[] = allLabelsMap[accountId] || [];
  // The last Local label load failed (employee: lost connection to BOSS): keep the labels on screen, show "Không tải được - Thử lại" (Failed to load - Retry)
  const [localLabelsFailed, setLocalLabelsFailed] = useState(false);
  const [localLabelsLoading, setLocalLabelsLoading] = useState(false);
  /** Account of the `localLabels` on screen: an error only keeps the old labels when they belong to this account. */
  const localLabelsOwnerRef = useRef<string | null>(null);
  const localLabelsSeqRef = useRef(0);

  // ── Processing state ─────────────────────────────────────────────────
  const [processing, setProcessing] = useState(false);
  const [processProgress, setProcessProgress] = useState<{ current: number; total: number } | null>(null);


  // ── Load local labels ────────────────────────────────────────────────────
  const loadLocalLabels = useCallback(async () => {
    if (!accountId) return;
    const owner = accountId;
    const seq = ++localLabelsSeqRef.current;
    setLocalLabelsLoading(true);
    let res: any;
    try {
      res = await DataAccessor.getLocalLabels({ zaloId: owner });
    } catch (err: any) {
      res = { success: false, error: err?.message };
    }
    if (seq !== localLabelsSeqRef.current) return; // a newer load has already finished
    setLocalLabelsLoading(false);
    const changedOwner = localLabelsOwnerRef.current !== null && localLabelsOwnerRef.current !== owner;
    if (isReadFailure(res)) {
      // Error → keep the labels of the exact account; labels of another account are dropped (including the selected ones)
      if (readOutcome(true, localLabelsOwnerRef.current, owner) === 'clear') {
        localLabelsOwnerRef.current = owner;
        setLocalLabels([]);
        if (changedOwner) setSelectedLocalLabelIds([]);
      }
      setLocalLabelsFailed(true);
      return;
    }
    if (res?.labels) {
      localLabelsOwnerRef.current = owner;
      setLocalLabels(res.labels);
      if (changedOwner) setSelectedLocalLabelIds([]);
    }
    setLocalLabelsFailed(false);
  }, [accountId]);

  useEffect(() => { loadLocalLabels(); }, [loadLocalLabels]);

  // Employee mode: BOSS connection restored → reload the Local labels
  useEmployeeResync(loadLocalLabels);

  // ── Contact list to process ──────────────────────────────────────────────
  const finalContacts = inputMode === 'list' ? (contacts || []) : resolvedContacts;

  // ── Parse phone numbers ──────────────────────────────────────────────────
  const parsePhones = useCallback((): string[] => {
    const lines = phoneInput.split(/[\n,;]+/).map(s => s.trim().replace(/\s+/g, ''));
    // WhatsApp: international digits with the country code, never rewritten to the Vietnamese local form
    if (isWhatsApp) return [...new Set(lines.map(waPhoneDigits).filter(s => isValidCampaignPhone(s, 'whatsapp')))];
    return [...new Set(lines.map(normalizeVnPhone).filter((s): s is string => !!s))];
  }, [phoneInput, isWhatsApp]);

  // ── WhatsApp: check the numbers on WhatsApp in batches (isOnWhatsApp), keep the ones that have an account ──
  const handleCheckWhatsApp = useCallback(async () => {
    const phones = parsePhones();
    if (phones.length === 0) {
      showNotification(tr('Không tìm thấy SĐT hợp lệ nào'), 'info');
      return;
    }
    setResolving(true);
    setResolveProgress({ current: 0, total: phones.length });
    stopRef.current = false;
    const found: ContactToAdd[] = [];
    const missing: string[] = [];
    let failure = '';
    for (let i = 0; i < phones.length && !stopRef.current; i += WHATSAPP_CHECK_BATCH) {
      const batch = phones.slice(i, i + WHATSAPP_CHECK_BATCH);
      let res: any;
      try { res = await waIpc.isOnWhatsApp({ accountId, phones: batch }); } catch (err: any) { res = { success: false, error: err?.message }; }
      if (!res?.success) { failure = res?.error || tr('Không kiểm tra được WhatsApp'); break; }
      const { onWhatsApp, missing: no } = splitWhatsAppChecks(batch, res.results || []);
      onWhatsApp.forEach((row, phone) => {
        const id = String(row.jid || row.lid || '');
        if (id) found.push({ contactId: id, displayName: row.verifiedName || displayCampaignPhone(phone, 'whatsapp'), avatar: '', phone });
      });
      missing.push(...no);
      setResolveProgress({ current: Math.min(i + WHATSAPP_CHECK_BATCH, phones.length), total: phones.length });
    }
    setResolvedContacts(found);
    setNotOnWhatsApp(missing);
    setResolving(false);
    setResolveProgress(null);
    if (failure) showNotification(failure, 'error');
    else if (found.length === 0) showNotification(tr('Không có số nào dùng WhatsApp'), 'info');
  }, [parsePhones, accountId, showNotification]);

  // ── Resolve phone numbers → user info: CRM first (free), then Zalo spread over the chosen accounts ──
  const handleResolvePhones = useCallback(async () => {
    if (isWhatsApp) { await handleCheckWhatsApp(); return; }
    const phones = parsePhones();
    if (phones.length === 0) {
      showNotification(tr('Không tìm thấy SĐT hợp lệ nào'), 'info');
      return;
    }
    // Accounts to look up with; without a connected Zalo account in the list, fall back to the active account as before
    let accounts = zaloAccounts.filter(a => selectedAccountIds.includes(a.zalo_id));
    if (accounts.length === 0) {
      const active = getActiveAccount();
      if (zaloAccounts.length > 0 || !active) {
        showNotification(tr('Chọn ít nhất 1 tài khoản Zalo để tra cứu'), 'info');
        return;
      }
      accounts = [active];
    }
    const cap = Math.max(1, dailyCap || DEFAULT_DAILY_CAP);
    const errors = new Map<string, number>(accounts.map(a => [a.zalo_id, 0]));
    const usable = (id: string) => (errors.get(id) || 0) < MAX_ACCOUNT_ERRORS && getLookupsToday(id) < cap;
    let turn = 0;
    /** Next usable account, round robin, other than `skip` (an account that just failed this number). */
    const pickAccount = (skip?: string) => {
      for (let k = 0; k < accounts.length; k++) {
        const a = accounts[(turn + k) % accounts.length];
        if (a.zalo_id !== skip && usable(a.zalo_id)) { turn = (turn + k + 1) % accounts.length; return a; }
      }
      return null;
    };

    setResolving(true);
    setResolveProgress({ current: 0, total: phones.length });
    stopRef.current = false;
    const results = new Map<string, PhoneLookupResult>(phones.map(p => [p, { phone: p, status: 'pending' as const }]));
    const found: ContactToAdd[] = [];
    let outOfLookups = false;

    for (let i = 0; i < phones.length; i++) {
      if (stopRef.current) break;
      const phone = phones[i];
      setResolveProgress({ current: i + 1, total: phones.length });

      // 1. Already in CRM: no Zalo lookup spent (the DB also matches on the last 7 digits, so check the whole number)
      try {
        const db: any = await DataAccessor.searchContactByPhone({ zaloId: accountId, phone });
        const c = db?.contact;
        if (c?.contact_id && normalizeVnPhone(c.phone) === phone) {
          results.set(phone, {
            phone, status: 'saved', uid: String(c.contact_id), name: c.display_name || '', avatar: c.avatar_url || '',
            gender: c.gender ?? null, birthday: c.birthday || null,
            account: zaloAccounts.find(a => a.zalo_id === accountId)?.full_name || accountId,
          });
          found.push({ contactId: String(c.contact_id), displayName: c.display_name || String(c.contact_id), avatar: c.avatar_url || '', phone });
          continue;
        }
      } catch { /* CRM read failed: look it up on Zalo */ }

      // 2. Zalo: one try, and a second one on another account when the first fails
      let failedOn: string | undefined;
      let lastError = '';
      let done = false;
      for (let attempt = 0; attempt < 2 && !done; attempt++) {
        const acc = pickAccount(failedOn);
        if (!acc) break;
        const auth = buildZaloAuth(acc, acc.zalo_id);
        addLookupToday(acc.zalo_id);
        let res: any;
        try { res = await ipc.zalo?.findUser({ auth, phone }); } catch (err: any) { res = { success: false, error: err?.message }; }
        if (!res?.success) {
          errors.set(acc.zalo_id, (errors.get(acc.zalo_id) || 0) + 1);
          failedOn = acc.zalo_id;
          lastError = res?.error || tr('Không rõ');
          await sleep(500);
          continue;
        }
        errors.set(acc.zalo_id, 0);
        done = true;
        const user = res.response;
        const accountName = acc.full_name || acc.zalo_id;
        if (!user?.uid) {
          results.set(phone, { phone, status: 'not_found', account: accountName });
          break;
        }
        let profile: any = null;
        try {
          const infoRes = await ipc.zalo?.getUserInfo({ auth, userId: user.uid });
          profile = infoRes?.response?.changed_profiles?.[user.uid] || null;
        } catch { /* profile is best-effort */ }
        const extracted = profile ? extractUserProfile(profile) : null;
        const name = extracted?.displayName || user.display_name || user.zalo_name || String(user.uid);
        const avatar = extracted?.avatar || user.avatar || '';
        results.set(phone, {
          phone, status: 'found', uid: String(user.uid), name, avatar,
          gender: extracted?.gender ?? null, birthday: extracted?.birthday ?? null, account: accountName,
        });
        found.push({ contactId: String(user.uid), displayName: name, avatar, phone, ownerId: acc.zalo_id });
        // Pre-save gender/birthday so they appear in CRM right away (in the CRM of the account that found the number)
        if (extracted && (extracted.gender !== null || extracted.birthday)) {
          DataAccessor.updateContactProfile({
            zaloId: acc.zalo_id, contactId: String(user.uid), displayName: name, avatarUrl: avatar, phone,
            gender: extracted.gender, birthday: extracted.birthday,
          }).catch(() => {});
        }
      }
      if (!done && lastError) results.set(phone, { phone, status: 'error', error: lastError });
      if (!done && !accounts.some(a => usable(a.zalo_id))) { outOfLookups = true; break; }
      // Delay to avoid rate limiting
      if (i < phones.length - 1) await sleep(500);
    }

    const list = [...results.values()];
    setLookupResults(list);
    setResolvedContacts(found);
    setResolving(false);
    setResolveProgress(null);
    const pending = list.filter(r => r.status === 'pending').length;
    if (outOfLookups) {
      showNotification(tr('Các tài khoản đã hết lượt tra hôm nay hoặc bị Zalo chặn. Còn {{count}} số chưa tra: xuất Excel để tra tiếp sau.', { count: pending }), 'error');
    } else if (found.length === 0) {
      showNotification(tr('Không tìm thấy người dùng nào từ danh sách SĐT'), 'info');
    }
  }, [parsePhones, getActiveAccount, showNotification, isWhatsApp, handleCheckWhatsApp, zaloAccounts, selectedAccountIds, dailyCap, accountId]);

  // ── Excel / CSV file → phone list ────────────────────────────────────────
  const handlePickFile = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const XLSX = await import('xlsx');
      const sheet = readPhoneSheet(XLSX, await file.arrayBuffer());
      setSourceSheet({ headers: sheet.headers, rows: sheet.rows, phoneCol: sheet.phoneCol, fileName: file.name, phoneCount: sheet.phones.length });
      setPhoneInput(sheet.phones.join('\n'));
    } catch (err: any) {
      showNotification(tr('Không đọc được file: {{v1}}', { v1: err?.message || tr('Không rõ') }), 'error');
    }
  }, [showNotification]);

  // ── Results → Excel (the original rows + the Zalo columns) ───────────────
  const handleExportResults = useCallback(async () => {
    try {
      const XLSX = await import('xlsx');
      const sheet = XLSX.utils.json_to_sheet(buildLookupExportRows(lookupResults, sourceSheet));
      const book = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(book, sheet, tr('Tra cứu Zalo'));
      const buffer = XLSX.write(book, { bookType: 'xlsx', type: 'array' });
      const url = URL.createObjectURL(new Blob([buffer], { type: 'application/octet-stream' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = `tra_cuu_zalo_${new Date().toISOString().slice(0, 10)}.xlsx`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err: any) {
      showNotification(tr('Lỗi: {{v1}}', { v1: err?.message || tr('Không rõ') }), 'error');
    }
  }, [lookupResults, sourceSheet, showNotification]);

  const lookupSummary = useMemo(() => {
    const count = (st: PhoneLookupResult['status']) => lookupResults.filter(r => r.status === st).length;
    return { found: count('found'), saved: count('saved'), notFound: count('not_found'), error: count('error'), pending: count('pending') };
  }, [lookupResults]);
  const hasLookup = lookupResults.length > 0 || resolvedContacts.length > 0;

  // ── Remove a resolved contact ────────────────────────────────────────────
  const removeResolved = (contactId: string) => {
    setResolvedContacts(prev => prev.filter(c => c.contactId !== contactId));
  };

  // ── Add contacts to DB + assign tags ─────────────────────────────────────
  const handleSubmit = useCallback(async () => {
    if (finalContacts.length === 0 || !accountId) return;
    setProcessing(true);
    setProcessProgress({ current: 0, total: finalContacts.length });

    try {
      // 1. Save contacts to DB (updateContactProfile upserts)
      for (let i = 0; i < finalContacts.length; i++) {
        setProcessProgress({ current: i + 1, total: finalContacts.length });
        const c = finalContacts[i];
        await DataAccessor.updateContactProfile({
          zaloId: c.ownerId || accountId,
          contactId: c.contactId,
          displayName: c.displayName || c.contactId,
          avatarUrl: c.avatar || '',
          phone: c.phone || '',
          contactType: 'user',
        });
      }

      // Labels belong to the modal's account: only its own contacts get them (a uid of another account means nothing here)
      const ownContacts = finalContacts.filter(c => !c.ownerId || c.ownerId === accountId);

      // 2. Assign local labels if selected (bulk transaction)
      if (tagTab === 'local' && selectedLocalLabelIds.length > 0 && ownContacts.length > 0) {
        await DataAccessor.bulkAssignLocalLabelToThread({
          zaloId: accountId,
          labelIds: selectedLocalLabelIds,
          threadIds: ownContacts.map(c => c.contactId),
        });
        window.dispatchEvent(new CustomEvent('local-labels-changed', { detail: { zaloId: accountId } }));
      }

      // 3. Assign Zalo labels if selected — batch in chunks to avoid API limit
      if (tagTab === CHANNEL.ZALO && selectedZaloLabelIds.length > 0 && ownContacts.length > 0) {
        try {
          const acc = getActiveAccount();
          if (acc) {
            const auth = buildZaloAuth(acc, accountId);
            const BATCH_SIZE = 50;
            const contactIds = ownContacts.map(c => c.contactId);

            // Process in batches to avoid Zalo API limit
            for (let i = 0; i < contactIds.length; i += BATCH_SIZE) {
              const batch = contactIds.slice(i, i + BATCH_SIZE);

              // Fetch fresh labels each batch (version changes after each update)
              const freshRes = await ipc.zalo?.getLabels({ auth });
              const freshLabels: LabelData[] = freshRes?.response?.labelData || [];
              const version: number = freshRes?.response?.version || 0;

              if (freshLabels.length === 0) break;

              const updated = freshLabels.map(label => {
                if (!selectedZaloLabelIds.includes(label.id)) return label;
                const existing = new Set(label.conversations || []);
                batch.forEach(id => existing.add(id));
                return { ...label, conversations: [...existing] };
              });

              const res = await ipc.zalo?.updateLabels({ auth, labelData: updated, version });
              if (!res?.success) {
                console.warn(`[AddToContacts] Zalo label batch ${i / BATCH_SIZE + 1} failed:`, res?.error);
              }

              // Small delay between batches to avoid rate limiting
              if (i + BATCH_SIZE < contactIds.length) {
                await new Promise(r => setTimeout(r, 300));
              }
            }

            // Final sync: fetch and save latest labels
            const finalRes = await ipc.zalo?.getLabels({ auth });
            if (finalRes?.response?.labelData) {
              const { setLabels } = useAppStore.getState();
              setLabels(accountId, finalRes.response.labelData);
            }
          }
        } catch (err: any) {
          showNotification(tr('Cảnh báo: Gán nhãn Zalo thất bại - {{v1}}', { v1: (err?.message || '') }), 'error');
        }
      }

      // Note: Workflow events are emitted by backend (databaseIpc.ts and zaloIpc.ts) to avoid duplicates

      showNotification(tr('Đã thêm {{count}} liên hệ vào CRM', { count: finalContacts.length }), 'success');
      // Trigger contacts list refresh in CRMPage
      for (const owner of new Set(finalContacts.map(c => c.ownerId || accountId))) {
        window.dispatchEvent(new CustomEvent('crm-contacts-changed', { detail: { zaloId: owner } }));
      }
      onDone?.(finalContacts.length);
      onClose();
    } catch (err: any) {
      showNotification(tr('Lỗi: {{v1}}', { v1: (err?.message || tr('Không rõ')) }), 'error');
    } finally {
      setProcessing(false);
      setProcessProgress(null);
    }
  }, [finalContacts, accountId, tagTab, selectedLocalLabelIds, selectedZaloLabelIds, zaloLabels, localLabels, getActiveAccount, showNotification, onClose, onDone]);

  const phoneCount = parsePhones().length;

  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }} size="md"
      dirty={phoneCount > 0 || selectedLocalLabelIds.length > 0 || selectedZaloLabelIds.length > 0}
      className="max-h-[85vh] max-w-[32.5rem]">
        {/* ── Header ─────────────────────────────────────────────────────────── */}
        <div className="px-6 pt-5 pb-3 border-b border-border flex-shrink-0">
          <div className="flex items-center gap-3 mb-1">
            <div className="w-9 h-9 rounded-xl bg-green-500/15 border border-green-500/30 flex items-center justify-center flex-shrink-0">
              <svg width="1rem" height="1rem" viewBox="0 0 24 24" fill="none" stroke="#4ade80" strokeWidth="2.5">
                <path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="8.5" cy="7" r="4"/>
                <line x1="20" y1="8" x2="20" y2="14"/><line x1="23" y1="11" x2="17" y2="11"/>
              </svg>
            </div>
            <div className="min-w-0 flex-1">
              <DialogTitle className="font-semibold text-sm">{tr('Thêm vào Liên hệ CRM')}</DialogTitle>
              <p className="text-xs text-muted-foreground mt-0.5">
                {inputMode === 'list'
                  ? tr('{{count}} liên hệ đã chọn', { count: finalContacts.length })
                  : tr('Nhập danh sách SĐT để tra cứu & thêm vào liên hệ')}
              </p>
            </div>
          </div>
        </div>

        {/* ── Body ───────────────────────────────────────────────────────────── */}
        <div className="flex-1 overflow-y-auto px-6 py-4 space-y-4">

          {/* ── Phone input mode ───────────────────────────────────────────── */}
          {inputMode === 'phones' && !hasLookup && (
            <div>
              {isWhatsApp
                ? <div className="text-muted-foreground text-xs">{tr('Nhập số có mã nước, ví dụ 84901234567. Số nào không dùng WhatsApp sẽ được báo và không thêm vào.')}</div>
                : <div className="text-red-400 text-xs">{tr('Zalo hạn chế bạn tìm kiếm SĐT theo ngày để tránh trục lợi từ tính năng tìm kiếm, nên nhập tối đa 30 số 1 giờ và không quá 100-200 số 1 ngày để hoạt động an toàn.')}</div>}
              {!isWhatsApp && isZaloAccount && (
                <p className="mt-2 text-xs text-muted-foreground">
                  {tr('Danh sách lớn, cần tra trong nhiều ngày?')}{' '}
                  <button className="text-primary hover:underline" disabled={resolving}
                    onClick={() => { useCRMStore.getState().setTab('lookup'); onClose(); }}>
                    {tr('Chạy nền ở tab Tra SĐT →')}
                  </button>
                </p>
              )}
              {!isWhatsApp && (
                <div className="mt-3 space-y-3">
                  <div className="flex items-center gap-2">
                    <input ref={fileInputRef} type="file" accept=".xlsx,.xls,.csv" className="hidden" onChange={handlePickFile} />
                    <Button variant="secondary" size="sm" disabled={resolving} onClick={() => fileInputRef.current?.click()}>
                      {tr('Tải file Excel / CSV')}
                    </Button>
                    {sourceSheet && (
                      <span className="text-xs text-muted-foreground truncate flex-1 min-w-0">
                        {tr('{{file}}: {{rows}} dòng, {{phones}} SĐT (cột "{{col}}")', {
                          file: sourceSheet.fileName, rows: sourceSheet.rows.length, phones: sourceSheet.phoneCount,
                          col: sourceSheet.headers[sourceSheet.phoneCol],
                        })}
                        <button onClick={() => { setSourceSheet(null); setPhoneInput(''); }}
                          className="ml-1.5 text-muted-foreground hover:text-red-400" disabled={resolving}>×</button>
                      </span>
                    )}
                  </div>
                  {zaloAccounts.length > 0 && (
                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <span className="text-xs text-muted-foreground">{tr('Tra bằng tài khoản Zalo (chia đều các số)')}</span>
                        <label className="text-xs text-muted-foreground flex items-center gap-1">
                          {tr('Tối đa / tài khoản / ngày')}
                          <input type="number" min={1} value={dailyCap} disabled={resolving}
                            onChange={e => setDailyCap(Math.max(1, Number(e.target.value) || 1))}
                            className="w-16 rounded-md border border-border bg-transparent px-1.5 py-0.5 text-xs text-foreground" />
                        </label>
                      </div>
                      <div className="max-h-28 overflow-y-auto border border-border rounded-xl divide-y divide-border/50">
                        {zaloAccounts.map(a => {
                          const used = getLookupsToday(a.zalo_id);
                          const checked = selectedAccountIds.includes(a.zalo_id);
                          return (
                            <label key={a.zalo_id} className="flex items-center gap-2 px-3 py-1.5 text-sm cursor-pointer hover:bg-muted">
                              <input type="checkbox" checked={checked} disabled={resolving}
                                onChange={() => setSelectedAccountIds(prev => checked ? prev.filter(x => x !== a.zalo_id) : [...prev, a.zalo_id])} />
                              <span className="flex-1 truncate text-foreground">{a.full_name || a.display_name || a.zalo_id}</span>
                              <span className={`text-11 ${used >= dailyCap ? 'text-red-400' : 'text-muted-foreground'}`}>
                                {tr('Hôm nay {{used}}/{{cap}}', { used, cap: dailyCap })}
                              </span>
                            </label>
                          );
                        })}
                      </div>
                      {selectedAccountIds.length > 0 && phoneCount > 0 && (
                        <p className="text-11 text-muted-foreground mt-1">
                          {tr('Còn tra được khoảng {{left}} số hôm nay (số đã có trong CRM không tốn lượt).', {
                            left: zaloAccounts.filter(a => selectedAccountIds.includes(a.zalo_id))
                              .reduce((sum, a) => sum + Math.max(0, dailyCap - getLookupsToday(a.zalo_id)), 0),
                          })}
                        </p>
                      )}
                    </div>
                  )}
                </div>
              )}
              <label className="text-xs text-muted-foreground mb-1.5 block mt-2">
                {trx('Nhập danh sách SĐT <0>(mỗi dòng 1 số, hoặc cách nhau bởi dấu phẩy)</0>', { 0: <span className="text-muted-foreground" /> })}
              </label>
              <Textarea
                value={phoneInput}
                onChange={e => setPhoneInput(e.target.value)}
                placeholder={isWhatsApp ? "84901234567\n+14155550123" : "0901234567\n0912345678\n+84987654321"}
                rows={6}
                disabled={resolving}
                className="w-full resize-none font-mono"
              />
              {phoneInput.trim() && (
                <p className="text-xs text-muted-foreground mt-1.5">
                  {trx('Phát hiện <0>{{phoneCount}}</0> SĐT hợp lệ', { 0: <span className="text-green-400 font-medium" />, phoneCount })}
                </p>
              )}

              {/* Resolve progress */}
              {resolveProgress && (
                <div className="mt-3">
                  <div className="flex items-center justify-between text-xs text-muted-foreground mb-1.5">
                    <span className="flex items-center gap-1.5">
                      {SpinIcon}
                      <span>{trx('Đang tra cứu: <0>{{current}}</0>/{{total}}', { 0: <span className="text-foreground font-medium" />, current: resolveProgress.current, total: resolveProgress.total })}</span>
                    </span>
                    <span className="text-green-400 font-medium">
                      {Math.round((resolveProgress.current / resolveProgress.total) * 100)}%
                    </span>
                  </div>
                  <div className="h-1.5 bg-muted rounded-full overflow-hidden">
                    <div className="h-full bg-green-500 rounded-full transition-[width] duration-200"
                      style={{ width: `${(resolveProgress.current / resolveProgress.total) * 100}%` }} />
                  </div>
                  <button onClick={() => { stopRef.current = true; }}
                    className="mt-2 text-xs text-red-400 hover:text-red-300 transition-colors">
                    {tr('Dừng tra cứu')}
                  </button>
                </div>
              )}
            </div>
          )}

          {/* ── Resolved contacts preview ──────────────────────────────────── */}
          {inputMode === 'phones' && hasLookup && (
            <div>
              {!isWhatsApp && lookupResults.length > 0 && (
                <div className="mb-3 rounded-xl border border-border bg-muted/40 px-3 py-2 text-xs space-y-1.5">
                  <div className="flex flex-wrap gap-x-3 gap-y-1 text-muted-foreground">
                    <span>{trx('Tìm thấy <0>{{v1}}</0>', { 0: <span className="text-green-400 font-medium" />, v1: lookupSummary.found })}</span>
                    <span>{trx('Có sẵn CRM <0>{{v1}}</0>', { 0: <span className="text-foreground font-medium" />, v1: lookupSummary.saved })}</span>
                    <span>{trx('Không có Zalo / ẩn <0>{{v1}}</0>', { 0: <span className="text-foreground font-medium" />, v1: lookupSummary.notFound })}</span>
                    {lookupSummary.error > 0 && <span>{trx('Lỗi <0>{{v1}}</0>', { 0: <span className="text-red-400 font-medium" />, v1: lookupSummary.error })}</span>}
                    {lookupSummary.pending > 0 && <span>{trx('Chưa tra <0>{{v1}}</0>', { 0: <span className="text-amber-400 font-medium" />, v1: lookupSummary.pending })}</span>}
                  </div>
                  <Button variant="secondary" size="sm" onClick={handleExportResults}>
                    {sourceSheet ? tr('Xuất Excel (file gốc + thông tin Zalo)') : tr('Xuất Excel kết quả')}
                  </Button>
                </div>
              )}
              <div className="flex items-center justify-between mb-2">
                <span className="text-xs text-muted-foreground">
                  {trx('Tìm thấy <0>{{count}}</0> người dùng', { 0: <span className="text-green-400 font-medium" />, count: resolvedContacts.length })}
                </span>
                <button
                  onClick={() => { setResolvedContacts([]); setNotOnWhatsApp([]); setLookupResults([]); }}
                  className="text-xs text-muted-foreground hover:text-foreground/80 transition-colors">
                  {tr('← Nhập lại')}
                </button>
              </div>
              <div className="max-h-48 overflow-y-auto border border-border rounded-xl divide-y divide-border/50">
                {resolvedContacts.map(c => (
                  <div key={c.contactId} className="flex items-center gap-2.5 px-3 py-2">
                    {c.avatar
                      ? <img src={c.avatar} alt="" className="w-8 h-8 rounded-full object-cover flex-shrink-0" />
                      : <div className="w-8 h-8 rounded-full bg-blue-600 flex items-center justify-center text-white text-xs font-bold flex-shrink-0">{(c.displayName || '?').charAt(0).toUpperCase()}</div>}
                    <div className="flex-1 min-w-0">
                      <p className="text-sm text-foreground truncate">{c.displayName}</p>
                      {c.phone && <p className="text-11 text-muted-foreground">{isWhatsApp ? displayCampaignPhone(c.phone, 'whatsapp') : c.phone}
                        {c.ownerId && c.ownerId !== accountId && (
                          <> · {tr('lưu vào CRM của {{v1}}', { v1: zaloAccounts.find(a => a.zalo_id === c.ownerId)?.full_name || c.ownerId })}</>
                        )}</p>}
                    </div>
                    <button onClick={() => removeResolved(c.contactId)}
                      className="text-muted-foreground hover:text-red-400 transition-colors flex-shrink-0 p-0.5">
                      <svg width="0.75rem" height="0.75rem" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                        <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
                      </svg>
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* ── WhatsApp: numbers without a WhatsApp account (not added) ─────── */}
          {inputMode === 'phones' && isWhatsApp && notOnWhatsApp.length > 0 && (
            <div className="rounded-xl border border-red-500/30 bg-red-500/5 px-3 py-2">
              <p className="text-xs font-medium text-red-400">{trx('{{count}} số không dùng WhatsApp (không thêm)', { count: notOnWhatsApp.length })}</p>
              <p className="mt-1 max-h-24 overflow-y-auto break-all font-mono text-11 text-muted-foreground">
                {notOnWhatsApp.map(phone => displayCampaignPhone(phone, 'whatsapp')).join(', ')}
              </p>
            </div>
          )}

          {/* ── List mode: preview contacts ────────────────────────────────── */}
          {inputMode === 'list' && finalContacts.length > 0 && (
            <div>
              <span className="text-xs text-muted-foreground mb-1.5 block">{tr('Danh sách liên hệ')}</span>
              <div className="max-h-40 overflow-y-auto border border-border rounded-xl divide-y divide-border/50">
                {finalContacts.slice(0, 50).map(c => (
                  <div key={c.contactId} className="flex items-center gap-2.5 px-3 py-2">
                    {c.avatar
                      ? <img src={c.avatar} alt="" className="w-8 h-8 rounded-full object-cover flex-shrink-0" />
                      : <div className="w-8 h-8 rounded-full bg-blue-600 flex items-center justify-center text-white text-xs font-bold flex-shrink-0">{(c.displayName || '?').charAt(0).toUpperCase()}</div>}
                    <div className="flex-1 min-w-0">
                      <p className="text-sm text-foreground truncate">{c.displayName}</p>
                      {c.phone && <p className="text-11 text-muted-foreground">{c.phone}</p>}
                    </div>
                  </div>
                ))}
                {finalContacts.length > 50 && (
                  <p className="text-xs text-muted-foreground px-3 py-2 text-center">
                    {trx('... và {{v1}} liên hệ khác', { v1: finalContacts.length - 50 })}
                  </p>
                )}
              </div>
            </div>
          )}

          {/* ── Tag assignment section ─────────────────────────────────────── */}
          {(inputMode === 'list' || resolvedContacts.length > 0) && (
            <div className="border border-border rounded-xl overflow-hidden">
              <div className="px-4 py-2.5 bg-muted border-b border-border">
                <p className="text-xs text-foreground/80 font-medium">{trx('Gắn nhãn <0>(tuỳ chọn)</0>', { 0: <span className="text-muted-foreground" /> })}</p>
              </div>

              {/* Tag mode tabs */}
              <div className="px-3 pt-3 pb-2">
                <div className="flex bg-muted/60 rounded-lg p-0.5 gap-0.5">
                  <button onClick={() => setTagTab('none')}
                    className={`flex-1 px-2.5 py-1 rounded-md text-xs font-medium transition-colors ${tagTab === 'none' ? 'bg-accent text-foreground' : 'text-muted-foreground hover:text-foreground'} press`}>
                    {trx('<0/> Không gắn', { 0: <CloseIcon className="w-4 h-4 inline" /> })}
                  </button>
                  <button onClick={() => setTagTab('local')}
                    className={`flex-1 px-2.5 py-1 rounded-md text-xs font-medium transition-colors ${tagTab === 'local' ? 'bg-blue-600 text-white' : 'text-muted-foreground hover:text-foreground'} press`}>{trx('<0/> Nhãn Local', { 0: <HardDriveIcon className="w-4 h-4 inline" /> })}
                  </button>
                  {isZaloAccount && (
                    <button onClick={() => setTagTab('zalo')}
                      className={`flex-1 px-2.5 py-1 rounded-md text-xs font-medium transition-colors ${tagTab === CHANNEL.ZALO ? 'bg-blue-600 text-white' : 'text-muted-foreground hover:text-foreground'} press`}>
                      {trx('<0/> Nhãn Zalo', { 0: <CloudIcon className="w-4 h-4 inline" /> })}
                    </button>
                  )}
                </div>
              </div>

              {/* Local labels list */}
              {tagTab === 'local' && (
                <div className="px-3 pb-3 max-h-36 overflow-y-auto">
                  {localLabels.length === 0 && localLabelsFailed ? (
                    <LoadFailedNotice text={tr('Không tải được Nhãn Local')} onRetry={loadLocalLabels} busy={localLabelsLoading} />
                  ) : localLabels.length === 0 ? (
                    <p className="text-xs text-muted-foreground py-2 text-center">{tr('Chưa có Nhãn Local nào')}</p>
                  ) : (
                    <div className="space-y-1">
                      {localLabels.map(label => {
                        const isSelected = selectedLocalLabelIds.includes(label.id);
                        return (
                          <button key={label.id}
                            onClick={() => setSelectedLocalLabelIds(prev =>
                              isSelected ? prev.filter(x => x !== label.id) : [...prev, label.id]
                            )}
                            className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg hover:bg-muted transition-colors text-left">
                            <span className={`w-4 h-4 rounded border flex-shrink-0 flex items-center justify-center text-xs ${
                              isSelected ? 'bg-blue-600 border-blue-600 text-white' : 'border-border-strong'
                            }`}>
                              {isSelected && '✓'}
                            </span>
                            <span className="w-3 h-3 rounded-full flex-shrink-0" style={{ backgroundColor: label.color || '#3b82f6' }} />
                            {label.emoji && <span className="text-xs">{label.emoji}</span>}
                            <span className="text-sm text-foreground truncate">{label.name}</span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* Zalo labels list */}
              {tagTab === CHANNEL.ZALO && (
                <div className="px-3 pb-3 max-h-36 overflow-y-auto">
                  <p className="text-10 text-muted-foreground mb-1.5">{tr('Zalo chỉ cho phép 1 nhãn / hội thoại')}</p>
                  {zaloLabels.length === 0 ? (
                    <p className="text-xs text-muted-foreground py-2 text-center">{tr('Chưa có nhãn Zalo nào')}</p>
                  ) : (
                    <div className="space-y-1">
                      {zaloLabels.map(label => {
                        const isSelected = selectedZaloLabelIds.includes(label.id);
                        return (
                          <button key={label.id}
                            onClick={() => setSelectedZaloLabelIds(
                              isSelected ? [] : [label.id]
                            )}
                            className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg hover:bg-muted transition-colors text-left">
                            <span className={`w-4 h-4 rounded-full border flex-shrink-0 flex items-center justify-center text-xs ${
                              isSelected ? 'bg-blue-600 border-blue-600 text-white' : 'border-border-strong'
                            }`}>
                              {isSelected && '●'}
                            </span>
                            <ZaloLabelBadge label={label} size="xs" />
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

            </div>
          )}

          {/* ── Processing progress ───────────────────────────────────────── */}
          {processProgress && (
            <div>
              <div className="flex items-center justify-between text-xs text-muted-foreground mb-1.5">
                <span className="flex items-center gap-1.5">
                  {SpinIcon}
                  <span>{trx('Đang thêm liên hệ: <0>{{current}}</0>/{{total}}', { 0: <span className="text-foreground font-medium" />, current: processProgress.current, total: processProgress.total })}</span>
                </span>
                <span className="text-green-400 font-medium">
                  {Math.round((processProgress.current / processProgress.total) * 100)}%
                </span>
              </div>
              <div className="h-1.5 bg-muted rounded-full overflow-hidden">
                <div className="h-full bg-green-500 rounded-full transition-[width] duration-200"
                  style={{ width: `${(processProgress.current / processProgress.total) * 100}%` }} />
              </div>
            </div>
          )}
        </div>

        {/* ── Footer ─────────────────────────────────────────────────────────── */}
        <div className="px-6 py-4 border-t border-border flex gap-2 flex-shrink-0">
          <Button variant="secondary" onClick={onClose} disabled={processing} className="flex-1">
            {tr('Hủy')}
          </Button>

          {/* Phone mode: "Tra cứu" (Look up) button */}
          {inputMode === 'phones' && !hasLookup && (
            <Button
              onClick={handleResolvePhones}
              disabled={resolving || phoneCount === 0}
              className="flex-1 gap-1.5">
              {resolving ? <>{trx('{{SpinIcon}} Đang tra cứu...', { SpinIcon })}</> : <>{trx('<0/> Tra cứu {{v1}}', { 0: <SearchIcon className="w-4 h-4 inline" />, v1: phoneCount > 0 ? tr('{{v1}} SĐT', { v1: (phoneCount) }) : '' })}</>}
            </Button>
          )}

          {/* Submit button */}
          {(inputMode === 'list' || resolvedContacts.length > 0) && (
            <Button
              onClick={handleSubmit}
              disabled={processing || finalContacts.length === 0}
              className="flex-1 gap-1.5">
              {processing
                ? <>{trx('{{SpinIcon}} Đang xử lý...', { SpinIcon })}</>
                : <>
                    <svg width="0.875rem" height="0.875rem" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                      <path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="8.5" cy="7" r="4"/>
                      <line x1="20" y1="8" x2="20" y2="14"/><line x1="23" y1="11" x2="17" y2="11"/>
                    </svg>
                    {trx('Thêm {{count}} liên hệ', { count: finalContacts.length })}
                  </>
              }
            </Button>
          )}
        </div>
    </Dialog>
  );
}
