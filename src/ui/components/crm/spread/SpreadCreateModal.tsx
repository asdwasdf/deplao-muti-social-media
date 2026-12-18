import React, { useEffect, useMemo, useState } from 'react';
import ipc from '@/lib/ipc';
import { useAccountStore } from '@/store/accounts/accountStore';
import { useAppStore } from '@/store/app/appStore';
import {
  Button, Checkbox, Dialog, DialogBody, DialogClose, DialogFooter, DialogHeader, DialogTitle,
  FormField, Input, MultiSelect, NumberInput, Select,
} from '@/components/ui';
import { DEFAULT_OPT_OUT_LINE } from '../../../../shared/crm/spread/optOut';
import type { AudienceList } from '../../../../models/spread';
import { tr } from '../../../../shared/i18n';
import { trx } from '@/lib/i18n/trx';
import { supportsSpread } from './spreadAccounts';
import SpreadMessageFields from './SpreadMessageFields';

interface Props {
  lists: AudienceList[];
  onClose: () => void;
  onCreated: (id: number) => void;
}

export default function SpreadCreateModal({ lists, onClose, onCreated }: Props) {
  const accounts = useAccountStore(s => s.accounts);
  const showNotification = useAppStore(s => s.showNotification);
  const zaloAccounts = useMemo(() => accounts.filter(supportsSpread), [accounts]);

  const [name, setName] = useState('');
  const [listId, setListId] = useState<number>(lists[0]?.id ?? 0);
  const [message, setMessage] = useState('');
  const [images, setImages] = useState<string[]>([]);
  const [optOutEnabled, setOptOutEnabled] = useState(true);
  const [optOutLine, setOptOutLine] = useState(DEFAULT_OPT_OUT_LINE);
  const [dailyLimit, setDailyLimit] = useState('20');
  // Delay + start time: same defaults as the ordinary campaign form (CampaignCreateModal).
  const [delayMin, setDelayMin] = useState('110');
  const [delayMax, setDelayMax] = useState('130');
  const [startTime, setStartTime] = useState('08:00');
  const [skipAlreadySent, setSkipAlreadySent] = useState(true);
  const [senderIds, setSenderIds] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);

  const list = lists.find(l => l.id === listId);
  // Senders default to every Zalo account except the list's source; the source can still be picked.
  useEffect(() => {
    setSenderIds(zaloAccounts.filter(a => a.zalo_id !== list?.source_zalo_id).slice(0, 3).map(a => a.zalo_id));
  }, [listId]); // eslint-disable-line react-hooks/exhaustive-deps

  const valid = !!name.trim() && !!list && !!message.trim() && senderIds.length > 0 && Number(dailyLimit) > 0;

  const submit = async () => {
    if (!valid || saving) return;
    setSaving(true);
    try {
      const dMin = Math.max(1, Number(delayMin) || 110);
      const dMax = Math.max(dMin, Number(delayMax) || dMin);
      const res = await ipc.crm?.spread?.create?.({
        campaign: {
          name: name.trim(),
          list_id: listId,
          template_message: message,
          images,
          opt_out_enabled: optOutEnabled,
          opt_out_line: optOutLine,
          daily_limit: Number(dailyLimit),
          delay_min: dMin,
          delay_max: dMax,
          daily_start_time: startTime,
          skip_already_sent: skipAlreadySent,
        },
        senderZaloIds: senderIds,
      });
      if (res?.success && res.data) {
        showNotification(tr('Đã tạo chiến dịch rải'), 'success');
        onCreated(res.data.id);
        onClose();
      } else {
        showNotification(res?.error || tr('Không tạo được chiến dịch rải'), 'error');
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }} size="lg" dirty={!!name || !!message}>
      <DialogHeader>
        <DialogTitle>{tr('Tạo chiến dịch rải')}</DialogTitle>
        <DialogClose />
      </DialogHeader>
      <DialogBody>
        <div className="space-y-4">
          <FormField label={tr('Tên chiến dịch')}>
            <Input value={name} onChange={e => setName(e.target.value)} placeholder={tr('Nhập tên chiến dịch...')} />
          </FormField>

          <FormField label={tr('Danh sách người nhận')}>
            <Select value={String(listId || '')} onChange={e => setListId(Number(e.target.value))} placeholder={tr('Chọn danh sách...')}>
              {lists.map(l => <option key={l.id} value={l.id}>{l.name} ({l.member_count})</option>)}
            </Select>
          </FormField>

          <SpreadMessageFields
            message={message} onMessage={setMessage}
            images={images} onImages={setImages}
            optOutEnabled={optOutEnabled} onOptOutEnabled={setOptOutEnabled}
            optOutLine={optOutLine} onOptOutLine={setOptOutLine}
          />

          <FormField label={tr('Tài khoản gửi')}>
            <MultiSelect
              items={zaloAccounts.map(a => ({
                value: a.zalo_id,
                label: a.full_name || a.zalo_id,
                description: a.zalo_id === list?.source_zalo_id ? tr('Tài khoản nguồn') : undefined,
              }))}
              value={senderIds}
              onChange={setSenderIds}
              placeholder={tr('Chọn tài khoản...')}
            />
          </FormField>

          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <FormField label={tr('Tối đa / ngày / acc')}>
              <NumberInput value={dailyLimit} onChange={setDailyLimit} group={false} />
            </FormField>
            <FormField label={tr('Giãn cách tối thiểu (giây)')}>
              <NumberInput value={delayMin} onChange={setDelayMin} group={false} />
            </FormField>
            <FormField label={tr('Giãn cách tối đa (giây)')}>
              <NumberInput value={delayMax} onChange={setDelayMax} group={false} />
            </FormField>
            <FormField label={tr('Bắt đầu mỗi ngày lúc')}>
              <Input type="time" value={startTime} onChange={e => setStartTime(e.target.value)} />
            </FormField>
          </div>

          <Checkbox checked={skipAlreadySent} onCheckedChange={setSkipAlreadySent}
            label={tr('Bỏ qua người đã được nhắn ở chiến dịch rải trước')} />
          {list && <p className="text-11 text-muted-foreground">{trx('{{count}} người nhận trong danh sách', { count: list.member_count })}</p>}
        </div>
      </DialogBody>
      <DialogFooter>
        <Button variant="secondary" onClick={onClose} className="flex-1">{tr('Hủy')}</Button>
        <Button onClick={submit} loading={saving} disabled={!valid} className="flex-1">{tr('Tạo chiến dịch')}</Button>
      </DialogFooter>
    </Dialog>
  );
}
