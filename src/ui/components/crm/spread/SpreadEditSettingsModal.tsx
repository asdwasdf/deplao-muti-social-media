import React, { useState } from 'react';
import ipc from '@/lib/ipc';
import { useAppStore } from '@/store/app/appStore';
import { Button, Dialog, DialogBody, DialogClose, DialogFooter, DialogHeader, DialogTitle, FormField, Input, NumberInput } from '@/components/ui';
import type { SpreadCampaign } from '../../../../models/spread';
import { tr } from '../../../../shared/i18n';

interface Props {
  campaign: SpreadCampaign;
  onClose: () => void;
  onSaved: () => void;
}

/** Edits the sending limits of a running / paused spread: applies from the next send, on every sender still in it. */
export default function SpreadEditSettingsModal({ campaign, onClose, onSaved }: Props) {
  const showNotification = useAppStore(s => s.showNotification);
  const [dailyLimit, setDailyLimit] = useState(String(campaign.daily_limit));
  const [delayMin, setDelayMin] = useState(String(campaign.delay_min));
  const [delayMax, setDelayMax] = useState(String(campaign.delay_max));
  const [startTime, setStartTime] = useState(campaign.daily_start_time);
  const [saving, setSaving] = useState(false);

  const dirty = dailyLimit !== String(campaign.daily_limit) || delayMin !== String(campaign.delay_min)
    || delayMax !== String(campaign.delay_max) || startTime !== campaign.daily_start_time;
  const valid = Number(dailyLimit) >= 1 && Number(delayMin) >= 1;

  const save = async () => {
    if (!valid || saving) return;
    setSaving(true);
    try {
      const dMin = Math.max(1, Number(delayMin) || 1);
      const dMax = Math.max(dMin, Number(delayMax) || dMin);
      const res = await ipc.crm?.spread?.updateSettings?.({
        id: campaign.id, daily_limit: Number(dailyLimit), delay_min: dMin, delay_max: dMax, daily_start_time: startTime,
      });
      if (res?.success) {
        showNotification(tr('Đã lưu cài đặt'), 'success');
        onSaved();
        onClose();
      } else {
        showNotification(res?.error || tr('Không lưu được cài đặt'), 'error');
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }} size="md" dirty={dirty}>
      <DialogHeader>
        <DialogTitle>{tr('Sửa giới hạn gửi')}</DialogTitle>
        <DialogClose />
      </DialogHeader>
      <DialogBody>
        <div className="space-y-4">
          <p className="text-xs text-muted-foreground">
            {tr('Áp dụng cho mọi tài khoản gửi từ lần gửi tiếp theo. Tăng giới hạn thì tài khoản đã "Hết lượt hôm nay" gửi tiếp ngay.')}
          </p>
          <div className="grid grid-cols-2 gap-3">
            <FormField label={tr('Tối đa / ngày / acc')}>
              <NumberInput value={dailyLimit} onChange={setDailyLimit} group={false} />
            </FormField>
            <FormField label={tr('Bắt đầu mỗi ngày lúc')}>
              <Input type="time" value={startTime} onChange={e => setStartTime(e.target.value)} />
            </FormField>
            <FormField label={tr('Giãn cách tối thiểu (giây)')}>
              <NumberInput value={delayMin} onChange={setDelayMin} group={false} />
            </FormField>
            <FormField label={tr('Giãn cách tối đa (giây)')}>
              <NumberInput value={delayMax} onChange={setDelayMax} group={false} />
            </FormField>
          </div>
        </div>
      </DialogBody>
      <DialogFooter>
        <Button variant="secondary" onClick={onClose} className="flex-1">{tr('Hủy')}</Button>
        <Button onClick={save} loading={saving} disabled={!valid || !dirty} className="flex-1">{tr('Lưu')}</Button>
      </DialogFooter>
    </Dialog>
  );
}
