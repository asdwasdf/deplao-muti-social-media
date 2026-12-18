import { useEffect, useState } from 'react';
import ipc from '@/lib/ipc';

/** id → name of every spread campaign, for the "Thuộc chiến dịch rải {name}" label on child campaigns. */
export function useSpreadNames(enabled: boolean = true): Record<number, string> {
  const [names, setNames] = useState<Record<number, string>>({});
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    ipc.crm?.spread?.getAll?.().then(res => {
      if (!alive || !res?.success) return;
      const map: Record<number, string> = {};
      for (const s of res.data || []) map[s.id] = s.name;
      setNames(map);
    }).catch(() => {});
    return () => { alive = false; };
  }, [enabled]);
  return names;
}
