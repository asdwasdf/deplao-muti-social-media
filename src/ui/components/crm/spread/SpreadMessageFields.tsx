import React from 'react';
import TemplateVarHelp from '@/components/crm/campaigns/TemplateVarHelp';
import { Checkbox, Input, Textarea } from '@/components/ui';
import { tr } from '../../../../shared/i18n';

/** Personalization is {name} only: one plain message for everybody (content variation is out of scope by design). */
const TEMPLATE_VARS = ['{name}'];

interface Props {
  message: string;
  onMessage: (v: string) => void;
  optOutEnabled: boolean;
  onOptOutEnabled: (v: boolean) => void;
  optOutLine: string;
  onOptOutLine: (v: string) => void;
}

/** Message + opt-out line of a spread campaign, shared by the create and the edit dialogs. */
export default function SpreadMessageFields({ message, onMessage, optOutEnabled, onOptOutEnabled, optOutLine, onOptOutLine }: Props) {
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

      <div className="space-y-2">
        <Checkbox checked={optOutEnabled} onCheckedChange={onOptOutEnabled} label={tr('Thêm câu từ chối')} />
        {optOutEnabled && <Input value={optOutLine} onChange={e => onOptOutLine(e.target.value)} />}
      </div>
    </>
  );
}
