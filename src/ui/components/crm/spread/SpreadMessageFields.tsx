import React from 'react';
import ipc from '@/lib/ipc';
import { toLocalMediaUrl } from '@/lib/media/localMedia';
import TemplateVarHelp from '@/components/crm/campaigns/TemplateVarHelp';
import { Checkbox, Input, Textarea } from '@/components/ui';
import { tr } from '../../../../shared/i18n';

/** Personalization is {name} only: one plain message for everybody (content variation is out of scope by design). */
const TEMPLATE_VARS = ['{name}'];

interface Props {
  message: string;
  onMessage: (v: string) => void;
  images: string[];
  onImages: (v: string[]) => void;
  optOutEnabled: boolean;
  onOptOutEnabled: (v: boolean) => void;
  optOutLine: string;
  onOptOutLine: (v: string) => void;
}

/** Message + opt-out line of a spread campaign, shared by the create and the edit dialogs. */
export default function SpreadMessageFields({ message, onMessage, images, onImages, optOutEnabled, onOptOutEnabled, optOutLine, onOptOutLine }: Props) {
  const pickImages = async () => {
    const r = await ipc.file?.openDialog({
      filters: [{ name: tr('Hình ảnh'), extensions: ['jpg', 'jpeg', 'png', 'gif', 'webp'] }],
      properties: ['openFile', 'multiSelections'],
    });
    if (r?.filePaths?.length) onImages([...images, ...r.filePaths.filter((p: string) => !images.includes(p))]);
  };

  return (
    <>
      <div>
        <div className="mb-1.5 flex items-center justify-between">
          <label className="text-xs font-medium text-muted-foreground">{tr('Nội dung tin nhắn')}</label>
          <div className="flex items-center gap-1">
            {TEMPLATE_VARS.map(v => (
              <button key={v} type="button" onClick={() => onMessage(message + v)}
                className="text-11 px-2 py-0.5 rounded-full border border-blue-500/30 text-blue-400 hover:bg-blue-500/15 font-mono transition-colors press">
                {v}
              </button>
            ))}
            <TemplateVarHelp channel="zalo" />
          </div>
        </div>
        <Textarea rows={5} value={message} onChange={e => onMessage(e.target.value)}
          placeholder={tr('Xin chào {name}, ...')} />
      </div>

      <div>
        {images.length > 0 && (
          <div className="mb-2 flex flex-wrap gap-1.5">
            {images.map((p, i) => (
              <div key={`${p}-${i}`} className="relative group/img h-14 w-14 flex-shrink-0 overflow-hidden rounded-lg border border-input">
                <img src={toLocalMediaUrl(p)} alt="" className="h-full w-full object-cover"
                  onError={e => { (e.target as HTMLImageElement).style.opacity = '0.3'; }} />
                <button type="button" title={tr('Bỏ đính kèm')} onClick={() => onImages(images.filter((_, j) => j !== i))}
                  className="absolute inset-0 flex items-center justify-center bg-black/60 text-red-400 opacity-0 transition-opacity group-hover/img:opacity-100">
                  <svg width="0.875rem" height="0.875rem" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                    <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
                  </svg>
                </button>
              </div>
            ))}
          </div>
        )}
        <button type="button" onClick={pickImages}
          className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed border-input py-1.5 text-xs text-muted-foreground transition-colors hover:border-blue-500/50 hover:text-blue-400">
          <svg width="0.75rem" height="0.75rem" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <rect x="3" y="3" width="18" height="18" rx="2" /><circle cx="8.5" cy="8.5" r="1.5" /><polyline points="21 15 16 10 5 21" />
          </svg>
          {images.length > 0 ? tr('{{count}} ảnh · thêm tiếp', { count: images.length }) : tr('Đính kèm ảnh (tuỳ chọn)')}
        </button>
      </div>

      <div className="space-y-2">
        <Checkbox checked={optOutEnabled} onCheckedChange={onOptOutEnabled} label={tr('Thêm câu từ chối')} />
        {optOutEnabled && <Input value={optOutLine} onChange={e => onOptOutLine(e.target.value)} />}
      </div>
    </>
  );
}
