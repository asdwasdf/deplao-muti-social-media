/** FB Service status pill (top right of every FB Service tab): state, version, "Khởi động lại" and "Dừng". */
import React, { useState } from 'react';
import { Button } from '@/components/ui';
import { cn } from '@/lib/cn';
import { useFbServiceStore } from './fbServiceStore';
import { statusBadge, type Tone } from './fbServiceHelpers';

const DOT: Record<Tone, string> = {
  green: 'bg-success',
  amber: 'bg-warning',
  red: 'bg-destructive',
  gray: 'bg-subtle-foreground',
};
const TEXT: Record<Tone, string> = {
  green: 'text-success',
  amber: 'text-warning',
  red: 'text-destructive',
  gray: 'text-muted-foreground',
};

export function StatusDot({ tone, pulse }: { tone: Tone; pulse?: boolean }) {
  return (
    <span className="relative inline-flex size-2 shrink-0" aria-hidden="true">
      {pulse && <span className={cn('absolute inset-0 animate-ping rounded-full opacity-60', DOT[tone])} />}
      <span className={cn('relative inline-flex size-2 rounded-full', DOT[tone])} />
    </span>
  );
}

export default function ServiceStatusBar() {
  const status = useFbServiceStore((s) => s.status);
  const stop = useFbServiceStore((s) => s.stop);
  const restart = useFbServiceStore((s) => s.restart);
  const [busy, setBusy] = useState<'stop' | 'restart' | null>(null);
  const badge = statusBadge(status);
  const stopped = status.state === 'stopped';

  const run = async (kind: 'stop' | 'restart') => {
    setBusy(kind);
    try { await (kind === 'stop' ? stop() : restart()); } finally { setBusy(null); }
  };

  return (
    <div className="flex items-center gap-3 rounded-xl border border-border bg-card p-2 shadow-card">
      <div className="flex min-w-0 items-center gap-2 px-2" title={status.error || undefined}>
        <StatusDot tone={badge.tone} pulse={badge.tone === 'green'} />
        <span className={cn('text-sm font-medium', TEXT[badge.tone])}>{badge.label}</span>
        {status.version && (
          <span className="ml-1 border-l border-border pl-2 text-xs text-muted-foreground tabular-nums">v{status.version}</span>
        )}
      </div>
      <div className="h-6 w-px bg-border" aria-hidden="true" />
      <Button
        size="sm"
        variant="secondary"
        loading={busy === 'restart'}
        disabled={busy !== null || status.state === 'starting'}
        onClick={() => run('restart')}
      >
        {stopped ? 'Khởi động' : 'Khởi động lại'}
      </Button>
      <Button
        size="sm"
        variant="ghost"
        className="text-destructive hover:bg-destructive/10 hover:text-destructive"
        loading={busy === 'stop'}
        disabled={busy !== null || stopped}
        onClick={() => run('stop')}
      >
        Dừng
      </Button>
    </div>
  );
}
