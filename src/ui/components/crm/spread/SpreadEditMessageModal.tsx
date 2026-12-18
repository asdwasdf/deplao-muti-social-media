import React, { useState } from 'react';
import ipc from '@/lib/ipc';
import { useAppStore } from '@/store/app/appStore';
import { Button, Dialog, DialogBody, DialogClose, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui';
import { DEFAULT_OPT_OUT_LINE } from '../../../../shared/crm/spread/optOut';
import type { SpreadCampaign } from '../../../../models/spread';
import { tr } from '../../../../shared/i18n';
import SpreadMessageFields from './SpreadMessageFields';

interface Props {
  campaign: SpreadCampaign;
  onClose: () => void;
  onSaved: () => void;
}

/** Edits the message of a running / paused spread: applies to the people not sent yet, on every sender still in it. */
export default function SpreadEditMessageModal({ campaign, onClose, onSaved }: Props) {
  const showNotification = useAppStore(s => s.showNotification);
  const [message, setMessage] = useState(campaign.template_message);
  const [images, setImages] = useState<string[]>(campaign.images ?? []);
  const [optOutEnabled, setOptOutEnabled] = useState(campaign.opt_out_enabled);
  const [optOutLine, setOptOutLine] = useState(campaign.opt_out_line || DEFAULT_OPT_OUT_LINE);
  const [saving, setSaving] = useState(false);

  const dirty = message !== campaign.template_message || JSON.stringify(images) !== JSON.stringify(campaign.images ?? [])
    || optOutEnabled !== campaign.opt_out_enabled
    || optOutLine !== (campaign.opt_out_line || DEFAULT_OPT_OUT_LINE);

  const save = async () => {
    if (!message.trim() || saving) return;
    setSaving(true);
    try {
      const res = await ipc.crm?.spread?.updateMessage?.({
        id: campaign.id, template_message: message, images, opt_out_enabled: optOutEnabled, opt_out_line: optOutLine,
      });
      if (res?.success) {
        showNotification(tr('Đã lưu tin nhắn mới'), 'success');
        onSaved();
        onClose();
      } else {
        showNotification(res?.error || tr('Không lưu được tin nhắn'), 'error');
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }} size="lg" dirty={dirty}>
      <DialogHeader>
        <DialogTitle>{tr('Sửa tin nhắn')}</DialogTitle>
        <DialogClose />
      </DialogHeader>
      <DialogBody>
        <div className="space-y-4">
          <p className="text-xs text-muted-foreground">
            {tr('Tin mới dùng cho những người chưa được gửi. Người đã nhận tin cũ thì không bị gửi lại.')}
          </p>
          <SpreadMessageFields
            message={message} onMessage={setMessage}
            images={images} onImages={setImages}
            optOutEnabled={optOutEnabled} onOptOutEnabled={setOptOutEnabled}
            optOutLine={optOutLine} onOptOutLine={setOptOutLine}
          />
        </div>
      </DialogBody>
      <DialogFooter>
        <Button variant="secondary" onClick={onClose} className="flex-1">{tr('Hủy')}</Button>
        <Button onClick={save} loading={saving} disabled={!message.trim() || !dirty} className="flex-1">{tr('Lưu')}</Button>
      </DialogFooter>
    </Dialog>
  );
}
