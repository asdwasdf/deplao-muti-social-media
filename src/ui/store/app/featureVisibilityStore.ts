import { create } from 'zustand';

export type FeatureVisibilityKey =
  | 'dashboard'
  | 'chat'
  | 'crm'
  | 'workflow'
  | 'integration'
  | 'analytics'
  | 'erp'
  | 'plugins'
  | 'settings'
  | 'fbservice';

const STORAGE_KEY = 'deplao:sidebar-feature-visibility';

const DEFAULT_VISIBILITY: Record<FeatureVisibilityKey, boolean> = {
  dashboard: true,
  chat: true,
  crm: true,
  workflow: true,
  integration: true,
  analytics: true,
  erp: true,
  plugins: true,
  settings: true,
  fbservice: true,
};

function loadVisibility(): Record<FeatureVisibilityKey, boolean> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_VISIBILITY };
    const parsed = JSON.parse(raw) as Partial<Record<FeatureVisibilityKey | 'autocomment', boolean>>;
    // 'autocomment' was renamed to 'fbservice' (Auto Comment now lives in FB Service): keep a stored choice.
    if (parsed.fbservice === undefined && typeof parsed.autocomment === 'boolean') parsed.fbservice = parsed.autocomment;
    delete parsed.autocomment;
    // Dashboard and Chat are core navigation and are intentionally not toggleable.
    return { ...DEFAULT_VISIBILITY, ...parsed, dashboard: true, chat: true };
  } catch {
    return { ...DEFAULT_VISIBILITY };
  }
}

function persistVisibility(value: Record<FeatureVisibilityKey, boolean>) {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(value)); } catch { /* storage may be unavailable */ }
}

interface FeatureVisibilityStore {
  enabled: Record<FeatureVisibilityKey, boolean>;
  setEnabled: (feature: FeatureVisibilityKey, enabled: boolean) => void;
  toggle: (feature: FeatureVisibilityKey) => void;
  reset: () => void;
}

export const useFeatureVisibilityStore = create<FeatureVisibilityStore>((set) => ({
  enabled: loadVisibility(),
  setEnabled: (feature, enabled) => set((state) => {
    if (feature === 'dashboard' || feature === 'chat') return state;
    const next = { ...state.enabled, [feature]: enabled };
    persistVisibility(next);
    return { enabled: next };
  }),
  toggle: (feature) => set((state) => {
    if (feature === 'dashboard' || feature === 'chat') return state;
    const next = { ...state.enabled, [feature]: !state.enabled[feature] };
    persistVisibility(next);
    return { enabled: next };
  }),
  reset: () => {
    const next = { ...DEFAULT_VISIBILITY };
    persistVisibility(next);
    set({ enabled: next });
  },
}));
