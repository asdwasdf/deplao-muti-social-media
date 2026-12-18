/**
 * AutoCommentView.tsx
 * "Auto comment" tab of FB Service: flows run by the service with seeding accounts.
 *
 *  1. Worker line + "Tạo flow" (the tab's only primary action)
 *  2. Flow cards, split into "Tương tác 1 người" and "Rải comment group": groups, templates, schedule, the assigned nick's batch usage, enable switch, run/edit/menu.
 *     A flow without a seeding account (imported legacy flows, or its nick was removed) shows an inline
 *     "Chọn nick seeding" picker; it cannot be enabled or run until one is chosen.
 *  3. Tools (collapsed): preview a group's newest posts with a seeding account
 *
 * A "Buff 1 người" flow (target_user) likes and comments on one person's newest posts with built-in phrases and
 * its own schedule; the limits below do not apply to it.
 *
 * An ordinary flow is only comments + groups: posts per run and run interval are derived from the nick's comment limit
 * (autoSchedule) on save, so each batch's quota gets used up evenly. Limits are edited per nick in the
 * Nick seeding tab (column "Giới hạn").
 */

import React, { useState, useEffect, useCallback, useRef } from 'react';
import ipc from '@/lib/ipc';
import {
  Badge, Button, Dialog, DialogFooter, DialogHeader, DialogTitle, DialogDescription,
  DropdownMenu, DropdownMenuItem, DropdownMenuSeparator, Select, Switch,
} from '@/components/ui';
import { AlertIcon, ClockIcon, HeartIcon, MegaphoneIcon, MessageSquareIcon, MoreHorizontalIcon, PlusIcon } from '@/components/common/icons';
import { cn } from '@/lib/cn';
import { buildFacebookGroupPostUrl } from './postUrl';
import { parseGroupRef } from '../../../shared/facebook/groupRef';
import { autoSchedule, flowQuotaFit, limitStatus } from './limitView';
import type { AutoCommentLimitsDto } from '@/lib/ipc';
import { useFbServiceStore, useServiceRunning } from '../fbservice/fbServiceStore';
import {
  STOPPED_HINT, flowQuotaLine, healthBadge, jobBadge, toneVariant, type AutoCommentConfig,
} from '../fbservice/fbServiceHelpers';
import { NickAvatar } from '../fbservice/SeedingAccountsPanel';

interface TemplateAttachment {
  file_path: string;
  preview_url?: string;
}

interface AutoCommentJob {
  id: string;
  config_id: string;
  account_id: string;
  trigger: 'manual' | 'scheduled';
  status: 'pending' | 'running' | 'success' | 'failed' | 'cancelled';
  scheduled_at: number;
  started_at?: number | null;
  ended_at?: number | null;
  posts_targeted: number;
  comments_posted: number;
  error?: string;
}

interface AutoCommentLog {
  id: string;
  config_id: string;
  group_id: string;
  group_name: string;
  post_id: string;
  comments: string[];
  status: 'success' | 'failed' | 'skipped';
  error?: string;
  executed_at: number;
  job_id?: string | null;
}

interface WorkerStatus {
  enabled: boolean;
  lastTickAt: number;
  lastError: string;
  nextTickAt: number;
  runningCount: number;
  runningJobIds: string[];
  pendingCount: number;
  globalConcurrency: number;
}

type FacebookGroupFeedType = 'relevant' | 'recent_activity' | 'new_posts';

interface GroupPostVerification {
  groupId: string;
  fetchedAt: number;
  feedType: FacebookGroupFeedType;
  feedUrl: string;
  filePath: string;
  posts: Array<{ postId: string; groupId: string; groupName: string; timestamp: number; url: string }>;
}

const DEFAULT_COMMENTS = `Shopee mình nè: https://s.shopee.vn/7pu0VWbPVd
Nhóm chuyên săn sale ba mẹ yên tâm săn tại đây nha https://zalo.me/g/iu4snpgw7xhc7bp4stfm`;

// SVG Icons
const IconArrowLeft = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M19 12H5M12 19l-7-7 7-7"/>
  </svg>
);

const IconUser = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/>
    <circle cx="12" cy="7" r="4"/>
  </svg>
);

const IconMessage = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>
  </svg>
);

const IconUsers = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/>
    <circle cx="9" cy="7" r="4"/>
    <path d="M23 21v-2a4 4 0 0 0-3-3.87"/>
    <path d="M16 3.13a4 4 0 0 1 0 7.75"/>
  </svg>
);

const IconSettings = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="3"/>
    <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/>
  </svg>
);

const IconX = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <line x1="18" y1="6" x2="6" y2="18"/>
    <line x1="6" y1="6" x2="18" y2="18"/>
  </svg>
);

const IconPlus = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <line x1="12" y1="5" x2="12" y2="19"/>
    <line x1="5" y1="12" x2="19" y2="12"/>
  </svg>
);

const FLOW_SECTIONS = [
  {
    kind: 'person', title: 'Tương tác 1 người', Icon: HeartIcon, tint: 'bg-success/15 text-success',
    hint: 'Like và comment lại đều đặn vào bài mới của một người.',
  },
  {
    kind: 'anyone', title: 'Rải comment group', Icon: MegaphoneIcon, tint: 'bg-primary/15 text-primary',
    hint: 'Comment theo mẫu vào bài mới của bất kỳ ai trong group.',
  },
] as const;

const BUFF_DEFAULTS = { max_posts_per_run: 5, schedule_minutes: 30, target_max_age_days: 1 };

/** Whole number input: free typing, brought within min..max when left. */
const NumberField: React.FC<{ value: number; min: number; max: number; onChange: (v: number) => void }> = ({ value, min, max, onChange }) => {
  const [text, setText] = useState(String(value));
  useEffect(() => { setText(String(value)); }, [value]);
  const clamp = (raw: string) => Math.min(max, Math.max(min, parseInt(raw, 10) || min));
  return (
    <input
      type="number"
      min={min}
      max={max}
      className="w-24 h-11 px-4 rounded-lg border border-input bg-field text-foreground text-sm focus:outline-none focus:ring-2 focus:ring-ring focus:border-transparent transition-all"
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => { const v = clamp(text); setText(String(v)); onChange(v); }}
    />
  );
};

export const AutoCommentView: React.FC = () => {
  // Flows, seeding accounts and per-nick quotas live in the FB Service store (shared with the other tabs).
  const configs = useFbServiceStore((s) => s.flows);
  const accounts = useFbServiceStore((s) => s.accounts);
  const quotas = useFbServiceStore((s) => s.quotas);
  // Every autoComment call starts a stopped service (ensureRunning): actions are offered only while it runs.
  const running = useServiceRunning();
  const stoppedTitle = !running ? STOPPED_HINT : undefined;
  const jobTick = useFbServiceStore((s) => s.jobTick);
  const refreshFlows = useFbServiceStore((s) => s.refreshFlows);
  const saveFlow = useFbServiceStore((s) => s.saveFlow);

  const [selectedConfig, setSelectedConfig] = useState<AutoCommentConfig | null>(null);
  const [isEditing, setIsEditing] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Form state
  const [formAccountId, setFormAccountId] = useState('');
  const [formCommentTemplates, setFormCommentTemplates] = useState<string[]>(['']);
  const [formCommentAttachments, setFormCommentAttachments] = useState<Array<TemplateAttachment | null>>([null]);
  const [formCommentsPerPost, setFormCommentsPerPost] = useState(1);
  const [formPickMode, setFormPickMode] = useState<'sequential' | 'random'>('sequential');
  const [formGroupIds, setFormGroupIds] = useState<string[]>([]);
  const [formMaxPosts, setFormMaxPosts] = useState(10);
  const [formSchedule, setFormSchedule] = useState(60);
  const [formEnabled, setFormEnabled] = useState(true);
  // "Buff 1 người": like + comment on one person's newest posts, no templates, own schedule.
  const [formMode, setFormMode] = useState<'anyone' | 'person'>('anyone');
  const [formTargetUser, setFormTargetUser] = useState('');
  const [formMaxAgeDays, setFormMaxAgeDays] = useState(BUFF_DEFAULTS.target_max_age_days);
  const [formGroupInput, setFormGroupInput] = useState('');
  const [resolvingGroup, setResolvingGroup] = useState(false);
  /** Changes each time the form opens, so a slow group lookup never lands in another flow. */
  const formSession = useRef(0);
  const [formDocId, setFormDocId] = useState('');
  // Comment limits of the form's nick; the flow's schedule is derived from them on save.
  const [formLimits, setFormLimits] = useState<AutoCommentLimitsDto | null>(null);

  // Tools: preview a group's newest posts
  const [demoAccountId, setDemoAccountId] = useState('');
  const [demoGroupId, setDemoGroupId] = useState('');
  const [demoPostLimit, setDemoPostLimit] = useState(10);
  const [demoFeedType, setDemoFeedType] = useState<FacebookGroupFeedType>('new_posts');
  const [demoLoading, setDemoLoading] = useState(false);
  const [demoResult, setDemoResult] = useState<GroupPostVerification | null>(null);
  const [toolsOpen, setToolsOpen] = useState(false);

  // Worker status
  const [worker, setWorker] = useState<WorkerStatus | null>(null);
  // Jobs grouped by config_id
  const [jobsByConfig, setJobsByConfig] = useState<Record<string, AutoCommentJob[]>>({});
  // Flow whose job history is expanded
  const [activeConfigId, setActiveConfigId] = useState<string | null>(null);
  // Per-job logs modal
  const [jobLogs, setJobLogs] = useState<{ jobId: string; logs: AutoCommentLog[] } | null>(null);
  // Legacy logs modal (per-config, includes job_id = null rows)
  const [legacyLogs, setLegacyLogs] = useState<{ configId: string; logs: AutoCommentLog[] } | null>(null);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState<string | null>(null);
  // Flow ids with a save in flight (enable switch, nick picker)
  const [savingFlow, setSavingFlow] = useState<Record<string, true>>({});

  const refreshWorker = useCallback(async () => {
    try {
      const r = await ipc.autoComment.getWorkerStatus();
      if (r?.success && r.status) setWorker(r.status);
    } catch {}
  }, []);

  const refreshJobs = useCallback(async (cfgIds: string[]) => {
    const map: Record<string, AutoCommentJob[]> = {};
    await Promise.all(cfgIds.map(async (cid) => {
      try {
        const r = await ipc.autoComment.getJobs({ configId: cid, limit: 20 });
        if (r?.success) map[cid] = r.jobs || [];
      } catch {}
    }));
    setJobsByConfig((prev) => ({ ...prev, ...map }));
  }, []);

  // Every call reaches the service through ensureRunning, which would start a stopped service: poll only while running.
  useEffect(() => {
    if (!running) return;
    refreshWorker();
    const tick = setInterval(refreshWorker, 10_000);
    return () => clearInterval(tick);
  }, [running, refreshWorker]);

  const configIds = configs.map((c) => c.id).join(',');
  useEffect(() => {
    if (!running || !configIds) return;
    // Job events arrive in bursts (jobTick); reload once shortly after.
    const t = setTimeout(() => refreshJobs(configIds.split(',')), jobTick === 0 ? 0 : 800);
    return () => clearTimeout(t);
  }, [running, configIds, jobTick, refreshJobs]);

  useEffect(() => {
    if (!isEditing || !formAccountId || !running) { setFormLimits(null); return; }
    let alive = true;
    setFormLimits(null);
    ipc.autoComment.getQuota({ accountId: formAccountId })
      .then((r) => { if (alive && r?.success && r.quota) setFormLimits(r.quota.limits); })
      .catch(() => {});
    return () => { alive = false; };
  }, [isEditing, formAccountId, running]);

  useEffect(() => {
    setDemoAccountId((cur) => (cur && accounts.some((a) => a.id === cur) ? cur : accounts[0]?.id || ''));
  }, [accounts]);

  /** False (and shows why) when the service is not running. */
  const canCall = (): boolean => {
    if (running) return true;
    setError(STOPPED_HINT);
    return false;
  };

  const loadData = async () => {
    await refreshFlows();
  };

  const handleNewConfig = () => {
    formSession.current++;
    setResolvingGroup(false);
    setSelectedConfig(null);
    setFormAccountId(accounts[0]?.id || '');
    // Seed 2 mẫu mặc định từ DEFAULT_COMMENTS (split theo \n) — mỗi mẫu 1 textarea riêng.
    const templates = DEFAULT_COMMENTS.split('\n').map((s) => s.trim()).filter((s) => s);
    setFormCommentTemplates(templates);
    setFormCommentAttachments(templates.map(() => null));
    setFormCommentsPerPost(2);
    setFormPickMode('sequential');
    setFormGroupIds([]);
    setFormMaxPosts(BUFF_DEFAULTS.max_posts_per_run);
    setFormSchedule(BUFF_DEFAULTS.schedule_minutes);
    setFormMode('anyone');
    setFormTargetUser('');
    setFormMaxAgeDays(BUFF_DEFAULTS.target_max_age_days);
    setFormEnabled(true);
    setFormGroupInput('');
    setFormDocId('');
    setIsEditing(true);
    setError(null);
  };

  const handleEditConfig = (config: AutoCommentConfig) => {
    if (!canCall()) return;
    formSession.current++;
    setResolvingGroup(false);
    setSelectedConfig(config);
    // A flow whose nick was removed opens with an empty picker.
    setFormAccountId(accounts.some((a) => a.id === config.account_id) ? config.account_id : '');
    // Mỗi mẫu = 1 phần tử (giữ nguyên \n bên trong). Nếu config rỗng, show 1 ô trống để user nhập.
    const tpls = config.comments && config.comments.length > 0 ? [...config.comments] : [''];
    setFormCommentTemplates(tpls);
    const attachments = tpls.map((_, index) => config.comment_attachments?.[index] || null);
    setFormCommentAttachments(attachments);
    void Promise.all(attachments.map(async (attachment, index) => {
      if (!attachment) return;
      const preview = await ipc.autoComment.getTemplateImagePreview({ filePath: attachment.file_path });
      if (preview.success && preview.preview_url) {
        setFormCommentAttachments((current) => current.map((item, itemIndex) => (
          itemIndex === index && item?.file_path === attachment.file_path
            ? { ...item, preview_url: preview.preview_url }
            : item
        )));
      }
    }));
    // Legacy: thiếu comment_count_per_post → mặc định = tất cả mẫu (giữ behavior cũ).
    const perPost = typeof config.comment_count_per_post === 'number' && config.comment_count_per_post > 0
      ? config.comment_count_per_post
      : tpls.length;
    setFormCommentsPerPost(Math.max(1, Math.min(perPost, tpls.length)));
    setFormPickMode(config.comment_pick_mode === 'random' ? 'random' : 'sequential');
    setFormGroupIds(config.group_ids);
    // The two numbers are only shown for a person flow; switching an ordinary flow starts from the defaults.
    setFormMaxPosts(config.target_user ? config.max_posts_per_run : BUFF_DEFAULTS.max_posts_per_run);
    setFormSchedule(config.target_user ? config.schedule_minutes : BUFF_DEFAULTS.schedule_minutes);
    setFormMode(config.target_user ? 'person' : 'anyone');
    setFormTargetUser(config.target_user || '');
    setFormMaxAgeDays(config.target_max_age_days || BUFF_DEFAULTS.target_max_age_days);
    setFormEnabled(config.enabled);
    setFormGroupInput('');
    setFormDocId(config.doc_id_create_comment || '');
    setIsEditing(true);
    setError(null);
  };

  const handleSaveConfig = async () => {
    if (!canCall()) return;
    if (!formAccountId) { setError('Vui lòng chọn nick seeding'); return; }
    if (resolvingGroup) { setError('Đang tìm ID nhóm, vui lòng đợi xong rồi lưu'); return; }
    const buff = formMode === 'person';
    if (buff && !formTargetUser.trim()) { setError('Vui lòng nhập link Facebook hoặc UID của người cần buff'); return; }
    // Mỗi mẫu trim whitespace; nếu trim rỗng → reject (yêu cầu người dùng xoá ô đó).
    const trimmed = formCommentTemplates.map((s) => s.trim());
    if (!buff && trimmed.length === 0) { setError('Cần ít nhất 1 mẫu bình luận'); return; }
    const blankIndex = trimmed.findIndex((s) => s.length === 0);
    if (!buff && blankIndex >= 0) {
      setError(`Mẫu ${blankIndex + 1} đang trống (chỉ có khoảng trắng). Hãy nhập nội dung hoặc xoá mẫu.`);
      return;
    }
    if (!buff && formCommentsPerPost < 1) { setError('Số bình luận trên mỗi bài phải ≥ 1'); return; }
    if (!buff && formCommentsPerPost > trimmed.length) {
      setError(`Số bình luận trên mỗi bài (${formCommentsPerPost}) không thể lớn hơn số mẫu (${trimmed.length})`);
      return;
    }
    if (formGroupIds.length === 0) { setError('Vui lòng thêm ít nhất 1 Group ID'); return; }

    setLoading(true);
    setError(null);
    try {
      const configData = {
        id: selectedConfig?.id,
        account_id: formAccountId,
        // Lưu nguyên văn (chưa trim ở đây — đã validate bằng trimmed[] ở trên, nhưng giữ nội dung gốc để emoji/format không bị mất whitespace quan trọng).
        comments: buff ? [] : formCommentTemplates.map((s) => s),
        comment_attachments: buff ? [] : formCommentAttachments.map((attachment) => (
          attachment ? { file_path: attachment.file_path } : null
        )),
        group_ids: formGroupIds,
        // Derived from the nick's limits; falls back to the stored values if they failed to load.
        // A person flow keeps the two numbers from the form.
        ...(formLimits && !buff
          ? autoSchedule(formLimits, formCommentsPerPost)
          : buff || !selectedConfig
            ? { max_posts_per_run: formMaxPosts, schedule_minutes: formSchedule }
            : { max_posts_per_run: selectedConfig.max_posts_per_run, schedule_minutes: selectedConfig.schedule_minutes }),
        enabled: formEnabled,
        doc_id_create_comment: formDocId.trim() || null,
        comment_count_per_post: buff ? 1 : formCommentsPerPost,
        target_user: buff ? formTargetUser.trim() : '',
        target_max_age_days: formMaxAgeDays,
        comment_pick_mode: formPickMode,
      };
      const result = await ipc.autoComment.saveConfig(configData);
      if (result.success) { setIsEditing(false); await loadData(); }
      else setError(result.error || 'Lỗi lưu cấu hình');
    } catch (err: any) { setError(err.message); }
    finally { setLoading(false); }
  };

  const handleDeleteConfig = async (id: string) => {
    if (!canCall()) return;
    setLoading(true);
    try {
      const result = await ipc.autoComment.deleteConfig({ id });
      if (result.success) { await loadData(); setSelectedConfig(null); setIsEditing(false); }
      else setError(result.error || 'Lỗi xóa cấu hình');
    } catch (err: any) { setError(err.message); }
    finally { setLoading(false); setShowDeleteConfirm(null); }
  };

  // Re-derive a flow's schedule from its nick's current limits.
  const replanFlow = async (config: AutoCommentConfig, limits: AutoCommentLimitsDto) => {
    if (!canCall()) return;
    setError(null);
    const plan = autoSchedule(limits, config.comment_count_per_post || 1);
    if (plan.max_posts_per_run === config.max_posts_per_run && plan.schedule_minutes === config.schedule_minutes) return;
    await saveFlow({ ...config, ...plan });
  };

  // Inline saves from a flow card (enable switch, nick picker); errors are shown by the store.
  const saveFromCard = async (config: AutoCommentConfig) => {
    if (!canCall()) return;
    setSavingFlow((s) => ({ ...s, [config.id]: true }));
    try { await saveFlow(config); } finally {
      setSavingFlow(({ [config.id]: _, ...rest }) => rest);
    }
  };

  const handleRunNow = async (configId: string) => {
    if (!canCall()) return;
    setError(null);
    try {
      const r = await ipc.autoComment.runJob({ configId });
      if (!r.success) { setError(r.error || 'Không thể enqueue job'); return; }
      await refreshJobs([configId]);
    } catch (err: any) { setError(err.message); }
  };

  const handleFetchGroupPosts = async () => {
    if (!canCall()) return;
    if (!demoAccountId) { setError('Vui lòng chọn nick seeding'); return; }
    const groupId = parseGroupRef(demoGroupId);
    if (!groupId) { setError('Group ID không hợp lệ'); return; }

    setDemoLoading(true);
    setDemoResult(null);
    setError(null);
    try {
      const result = await ipc.autoComment.fetchGroupPosts({
        accountId: demoAccountId,
        groupId,
        limit: demoPostLimit,
        feedType: demoFeedType,
      });
      if (!result.success || !result.groupId || !result.fetchedAt || !result.feedType || !result.feedUrl || !result.filePath) {
        setError(result.error || 'Không cào được bài viết');
        return;
      }
      setDemoResult({
        groupId: result.groupId,
        fetchedAt: result.fetchedAt,
        feedType: result.feedType,
        feedUrl: result.feedUrl,
        filePath: result.filePath,
        posts: result.posts || [],
      });
    } catch (err: any) {
      setError(err.message);
    } finally {
      setDemoLoading(false);
    }
  };

  const handleStopFlow = async (configId: string) => {
    if (!canCall()) return;
    if (!confirm('Dừng flow này? Job đang chờ sẽ bị huỷ, job đang chạy sẽ được yêu cầu dừng an toàn. Lịch chạy tự động vẫn giữ.')) return;
    try {
      const r = await ipc.autoComment.stopFlow({ configId });
      if (!r.success) { setError(r.error || 'Lỗi dừng flow'); return; }
      await refreshJobs([configId]);
    } catch (err: any) { setError(err.message); }
  };

  const handleCancelJob = async (jobId: string, configId: string) => {
    if (!canCall()) return;
    try {
      const r = await ipc.autoComment.cancelJob({ jobId });
      if (!r.success) setError(r.error || 'Không thể huỷ job');
      await refreshJobs([configId]);
    } catch (err: any) { setError(err.message); }
  };

  const handleViewJobLogs = async (jobId: string) => {
    if (!canCall()) return;
    try {
      const r = await ipc.autoComment.getJobLogs({ jobId, limit: 200 });
      if (r.success) setJobLogs({ jobId, logs: r.logs || [] });
    } catch (err: any) { setError(err.message); }
  };

  const handleViewLegacyLogs = async (configId: string) => {
    if (!canCall()) return;
    try {
      const r = await ipc.autoComment.getLogs({ configId, limit: 50 });
      if (r.success) setLegacyLogs({ configId, logs: r.logs || [] });
    } catch (err: any) { setError(err.message); }
  };

  const addGroupId = async () => {
    if (resolvingGroup || !formGroupInput.trim()) return;
    const ref = parseGroupRef(formGroupInput);
    if (!ref) { setError('Group ID không hợp lệ. Vui lòng nhập ID số hoặc URL group.'); return; }
    let id = ref;
    if (!/^\d+$/.test(ref)) {
      // A custom address (facebook.com/groups/ten-nhom): the nick opens the group to read its numeric id.
      if (!canCall()) return;
      if (!formAccountId) { setError('Vui lòng chọn nick seeding trước khi thêm link nhóm dạng tên'); return; }
      const session = formSession.current;
      setError(null);
      setResolvingGroup(true);
      try {
        const r = await ipc.autoComment.resolveGroup({ accountId: formAccountId, group: ref });
        if (session !== formSession.current) return; // another flow was opened meanwhile
        if (!r.success || !r.groupId) { setError(r.error || 'Không tìm được ID của group'); return; }
        id = r.groupId;
      } catch (err: any) {
        if (session === formSession.current) setError(err.message);
        return;
      } finally {
        if (session === formSession.current) setResolvingGroup(false);
      }
    }
    setFormGroupIds((current) => (current.includes(id) ? current : [...current, id]));
    setFormGroupInput('');
  };

  const removeGroupId = (id: string) => setFormGroupIds(formGroupIds.filter(g => g !== id));

  // ─── Comment template form helpers ─────────────────────────────────────────
  // Đổi tổng số mẫu (N). Mỗi phần tử = 1 textarea riêng.
  const updateTemplate = (idx: number, val: string) => {
    setFormCommentTemplates((cur) => cur.map((t, i) => (i === idx ? val : t)));
  };

  const removeTemplate = (idx: number) => {
    if (formCommentTemplates.length <= 1) return;
    const template = formCommentTemplates[idx];
    if ((template && template.trim().length > 0) || formCommentAttachments[idx]) {
      const ok = confirm(`Xoá mẫu ${idx + 1} và ảnh đính kèm?\n\n"${template.slice(0, 80)}${template.length > 80 ? '…' : ''}"`);
      if (!ok) return;
    }
    const nextTemplates = formCommentTemplates.filter((_, index) => index !== idx);
    setFormCommentTemplates(nextTemplates);
    setFormCommentAttachments((current) => current.filter((_, index) => index !== idx));
    setFormCommentsPerPost((current) => Math.min(current, nextTemplates.length));
  };

  const addTemplate = () => {
    setFormCommentTemplates((current) => [...current, '']);
    setFormCommentAttachments((current) => [...current, null]);
  };

  const selectTemplateImage = async (idx: number) => {
    if (!canCall()) return;
    setError(null);
    try {
      const result = await ipc.autoComment.selectTemplateImage();
      if (result.canceled) return;
      if (!result.success || !result.attachment) {
        setError(result.error || 'Không chọn được ảnh');
        return;
      }
      setFormCommentAttachments((current) => current.map((attachment, index) => (
        index === idx ? result.attachment! : attachment
      )));
    } catch (err: any) {
      setError(err.message);
    }
  };

  const removeTemplateImage = (idx: number) => {
    setFormCommentAttachments((current) => current.map((attachment, index) => (
      index === idx ? null : attachment
    )));
  };

  // ─── EDIT MODE ────────────────────────────────────────────────────────────────
  if (isEditing) {
    return (
      <div className="text-foreground">
        <div className="max-w-[55rem] mx-auto pb-8">
          {/* Header */}
          <div className="mb-8">
            <button
              onClick={() => setIsEditing(false)}
              className="flex items-center gap-2 text-muted-foreground hover:text-foreground transition-colors mb-4"
            >
              <IconArrowLeft />
              <span className="text-sm font-medium">Quay lại</span>
            </button>
            <h1 className="text-2xl font-semibold text-foreground">
              {selectedConfig ? 'Chỉnh sửa Auto Comment' : 'Tạo Auto Comment mới'}
            </h1>
            <p className="text-muted-foreground mt-1">{formMode === 'person'
              ? 'Chỉ cần nhập người cần buff và group. Nick seeding tự like và hỏi mua: xin giá, còn hàng, phí ship…'
              : 'Chỉ cần nhập lời comment và group. Lịch chạy tự xếp theo giới hạn comment của nick seeding.'}</p>
          </div>

          {/* Error */}
          {error && (
            <div className="mb-6 p-4 bg-destructive/10 border border-destructive/30 rounded-xl text-destructive text-sm">
              {error}
            </div>
          )}

          <div className="space-y-5">
            {/* Section 1 - Account */}
            <div className="bg-card rounded-xl border border-border p-6">
              <div className="flex items-center gap-3 mb-4">
                <div className="w-9 h-9 rounded-lg bg-primary/10 flex items-center justify-center text-primary">
                  <IconUser />
                </div>
                <h2 className="text-base font-semibold text-foreground">Nick seeding</h2>
              </div>
              <Select
                controlSize="lg"
                aria-label="Nick seeding"
                placeholder="Chọn nick seeding…"
                value={formAccountId}
                onChange={(e) => setFormAccountId(e.target.value)}
              >
                {accounts.map((acc) => (
                  <option key={acc.id} value={acc.id}>{`${acc.name || acc.facebookId} · ${healthBadge(acc.health).label}`}</option>
                ))}
              </Select>
              {accounts.length === 0 && (
                <p className="mt-2 text-13 text-muted-foreground">Chưa có nick seeding. Thêm nick ở tab Nick seeding.</p>
              )}
            </div>

            {/* Section 2 - Target */}
            <div className="bg-card rounded-xl border border-border p-6">
              <div className="flex items-center gap-3 mb-4">
                <div className="w-9 h-9 rounded-lg bg-primary/10 flex items-center justify-center text-primary">
                  <IconUsers />
                </div>
                <h2 className="text-base font-semibold text-foreground">Đối tượng</h2>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {([
                  ['anyone', 'Rải comment group', 'Comment theo mẫu vào bài mới của bất kỳ ai.'],
                  ['person', 'Tương tác 1 người', 'Like và comment lại đều đặn vào bài mới của một người.'],
                ] as const).map(([mode, title, hint]) => (
                  <label
                    key={mode}
                    className={`flex items-start gap-2.5 px-3 py-2.5 rounded-lg border cursor-pointer transition-colors ${
                      formMode === mode ? 'border-primary bg-primary/10' : 'border-border bg-card hover:bg-muted'
                    }`}
                  >
                    <input
                      type="radio"
                      name="flowMode"
                      className="mt-0.5 accent-primary"
                      checked={formMode === mode}
                      onChange={() => setFormMode(mode)}
                    />
                    <span>
                      <span className="block text-sm font-medium text-foreground">{title}</span>
                      <span className="block text-xs text-muted-foreground mt-0.5">{hint}</span>
                    </span>
                  </label>
                ))}
              </div>
              {formMode === 'person' && (
                <div className="mt-4">
                  <label htmlFor="buff-target" className="block text-sm font-medium text-foreground mb-2">Người cần buff</label>
                  <input
                    id="buff-target"
                    type="text"
                    className="w-full h-11 px-4 rounded-lg border border-input bg-field text-foreground text-sm focus:outline-none focus:ring-2 focus:ring-ring focus:border-transparent transition-all"
                    placeholder="Link Facebook cá nhân hoặc UID"
                    value={formTargetUser}
                    onChange={(e) => setFormTargetUser(e.target.value)}
                  />
                </div>
              )}
            </div>

            {/* Section 3 - Comments (a person flow uses built-in phrases) */}
            {formMode === 'anyone' && <div className="bg-card rounded-xl border border-border p-6">
              <div className="flex items-center gap-3 mb-4">
                <div className="w-9 h-9 rounded-lg bg-primary/10 flex items-center justify-center text-primary">
                  <IconMessage />
                </div>
                <h2 className="text-base font-semibold text-foreground">Nội dung bình luận</h2>
                <span className="ml-auto text-sm text-muted-foreground">{formCommentTemplates.length} mẫu</span>
              </div>

              <div className="space-y-3">
                {formCommentTemplates.map((tpl, idx) => (
                  <div key={idx} className="border border-border rounded-lg p-3 bg-muted">
                    <div className="flex items-center gap-2 mb-2">
                      <span className="text-xs font-medium text-muted-foreground">
                        Mẫu {idx + 1}
                        {tpl.trim().length === 0 && (
                          <span className="ml-2 text-destructive font-normal">(trống — hãy nhập nội dung hoặc xoá)</span>
                        )}
                      </span>
                      <button
                        type="button"
                        onClick={() => removeTemplate(idx)}
                        disabled={formCommentTemplates.length <= 1}
                        className="ml-auto w-7 h-7 rounded-lg hover:bg-destructive/10 hover:text-destructive transition-colors flex items-center justify-center text-subtle-foreground disabled:opacity-30 disabled:cursor-not-allowed"
                        title={formCommentTemplates.length <= 1 ? 'Cần giữ ít nhất 1 mẫu' : 'Xoá mẫu này'}
                        aria-label={`Xoá mẫu ${idx + 1}`}
                      >
                        <IconX />
                      </button>
                    </div>
                    <textarea
                      className="w-full px-3 py-2 rounded-lg border border-input bg-field text-foreground text-sm leading-relaxed resize-none focus:outline-none focus:ring-2 focus:ring-ring focus:border-transparent transition-all"
                      style={{ minHeight: '88px' }}
                      placeholder="Nội dung mẫu — có thể gồm nhiều dòng, emoji, link…"
                      value={tpl}
                      onChange={(e) => updateTemplate(idx, e.target.value)}
                      aria-label={`Nội dung mẫu ${idx + 1}`}
                    />
                    <div className="mt-3 flex flex-wrap items-center gap-3">
                      {formCommentAttachments[idx]?.preview_url && (
                        <img
                          src={formCommentAttachments[idx]!.preview_url}
                          alt={`Ảnh mẫu ${idx + 1}`}
                          className="w-20 h-20 object-cover rounded-lg border border-border bg-card"
                        />
                      )}
                      <button
                        type="button"
                        onClick={() => selectTemplateImage(idx)}
                        disabled={!running}
                        title={stoppedTitle}
                        className="disabled:opacity-50 h-9 px-3 rounded-lg border border-input bg-field text-foreground text-sm font-medium hover:bg-muted"
                        aria-label={`${formCommentAttachments[idx] ? 'Đổi' : 'Chọn'} ảnh cho mẫu ${idx + 1}`}
                      >
                        {formCommentAttachments[idx] ? 'Đổi ảnh' : 'Chọn ảnh'}
                      </button>
                      {formCommentAttachments[idx] && (
                        <button
                          type="button"
                          onClick={() => removeTemplateImage(idx)}
                          className="h-9 px-3 rounded-lg text-destructive text-sm font-medium hover:bg-destructive/10"
                          aria-label={`Xóa ảnh mẫu ${idx + 1}`}
                        >
                          Xóa ảnh
                        </button>
                      )}
                      <span className="text-xs text-subtle-foreground">JPEG, PNG, GIF hoặc WebP · tối đa 25 MiB</span>
                    </div>
                  </div>
                ))}
                <button
                  type="button"
                  onClick={addTemplate}
                  className="h-10 w-full rounded-lg border border-dashed border-border-strong text-muted-foreground text-sm font-medium hover:bg-muted transition-colors flex items-center justify-center gap-2"
                  title="Thêm mẫu mới"
                >
                  <IconPlus />
                  <span>Thêm mẫu</span>
                </button>
              </div>

              {/* Only meaningful with 2+ templates: with one, every post gets that one comment */}
              {formCommentTemplates.length >= 2 && (
                <div className="mt-5 pt-5 border-t border-border space-y-4">
                  <div>
                    <label className="block text-sm font-medium text-foreground mb-2">Số bình luận trên mỗi bài</label>
                    <div className="flex items-center gap-2">
                      <input
                        type="number"
                        min={1}
                        max={formCommentTemplates.length}
                        className="w-24 h-11 px-4 rounded-lg border border-input bg-field text-foreground text-sm focus:outline-none focus:ring-2 focus:ring-ring focus:border-transparent transition-all"
                        value={formCommentsPerPost}
                        onChange={(e) => {
                          const v = Math.max(1, parseInt(e.target.value, 10) || 1);
                          setFormCommentsPerPost(Math.min(v, formCommentTemplates.length));
                        }}
                        aria-label="Số bình luận trên mỗi bài"
                      />
                      <span className="text-sm text-muted-foreground">/ {formCommentTemplates.length} mẫu</span>
                    </div>
                    <p className="text-xs text-subtle-foreground mt-2">Số comment đăng vào mỗi bài viết, mỗi comment dùng một mẫu khác nhau.</p>
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-foreground mb-2">Cách chọn mẫu</label>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <label
                        className={`flex items-start gap-2.5 px-3 py-2.5 rounded-lg border cursor-pointer transition-colors ${
                          formPickMode === 'sequential' ? 'border-primary bg-primary/10' : 'border-border bg-card hover:bg-muted'
                        }`}
                      >
                        <input
                          type="radio"
                          name="pickMode"
                          className="mt-0.5 accent-primary"
                          checked={formPickMode === 'sequential'}
                          onChange={() => setFormPickMode('sequential')}
                        />
                        <span>
                          <span className="block text-sm font-medium text-foreground">Theo thứ tự</span>
                          <span className="block text-xs text-muted-foreground mt-0.5">Mẫu 1 → 2 → … rồi quay lại từ đầu.</span>
                        </span>
                      </label>
                      <label
                        className={`flex items-start gap-2.5 px-3 py-2.5 rounded-lg border cursor-pointer transition-colors ${
                          formPickMode === 'random' ? 'border-primary bg-primary/10' : 'border-border bg-card hover:bg-muted'
                        }`}
                      >
                        <input
                          type="radio"
                          name="pickMode"
                          className="mt-0.5 accent-primary"
                          checked={formPickMode === 'random'}
                          onChange={() => setFormPickMode('random')}
                        />
                        <span>
                          <span className="block text-sm font-medium text-foreground">Ngẫu nhiên</span>
                          <span className="block text-xs text-muted-foreground mt-0.5">Chọn ngẫu nhiên, không trùng mẫu trong cùng một bài.</span>
                        </span>
                      </label>
                    </div>
                  </div>
                </div>
              )}
            </div>}

            {/* Section 4 - Groups */}
            <div className="bg-card rounded-xl border border-border p-6">
              <div className="flex items-center gap-3 mb-4">
                <div className="w-9 h-9 rounded-lg bg-primary/10 flex items-center justify-center text-primary">
                  <IconUsers />
                </div>
                <h2 className="text-base font-semibold text-foreground">Nhóm Facebook</h2>
                <span className="ml-auto text-sm text-muted-foreground">{formGroupIds.length} nhóm</span>
              </div>
              <div className="flex gap-2 mb-4">
                <input
                  type="text"
                  className="flex-1 h-11 px-4 rounded-lg border border-input bg-field text-foreground text-sm focus:outline-none focus:ring-2 focus:ring-ring focus:border-transparent transition-all"
                  placeholder="Nhập Group ID hoặc link nhóm (kể cả link dạng tên)..."
                  value={formGroupInput}
                  disabled={resolvingGroup}
                  onChange={(e) => setFormGroupInput(e.target.value)}
                  onKeyPress={(e) => e.key === 'Enter' && (e.preventDefault(), addGroupId())}
                />
                <button
                  onClick={addGroupId}
                  disabled={resolvingGroup}
                  className="h-11 px-5 rounded-lg bg-primary text-white text-sm font-medium hover:bg-primary-hover transition-colors flex items-center gap-2 disabled:opacity-50"
                >
                  <IconPlus />
                  <span>{resolvingGroup ? 'Đang tìm ID…' : 'Thêm'}</span>
                </button>
              </div>
              <div className="space-y-2">
                {formGroupIds.length === 0 && (
                  <p className="text-sm text-subtle-foreground py-3">Chưa có nhóm nào được thêm.</p>
                )}
                {formGroupIds.map(groupId => (
                  <div key={groupId} className="flex items-center justify-between p-3 bg-muted rounded-lg border border-border">
                    <span className="text-sm text-foreground truncate flex-1 mr-4">{groupId}</span>
                    <button
                      onClick={() => removeGroupId(groupId)}
                      className="w-8 h-8 rounded-lg hover:bg-destructive/10 hover:text-destructive transition-colors flex items-center justify-center text-subtle-foreground"
                    >
                      <IconX />
                    </button>
                  </div>
                ))}
              </div>
            </div>

            {/* Section 5 - Settings */}
            <div className="bg-card rounded-xl border border-border p-6">
              <div className="flex items-center gap-3 mb-6">
                <div className="w-9 h-9 rounded-lg bg-primary/10 flex items-center justify-center text-primary">
                  <IconSettings />
                </div>
                <h2 className="text-base font-semibold text-foreground">Lịch chạy (tự động)</h2>
              </div>
              {formMode === 'person' ? (
                <div className="space-y-3">
                  <div className="flex flex-wrap gap-6">
                    {([
                      ['Chạy mỗi', 'phút', formSchedule, setFormSchedule, 10, 1440],
                      ['Mỗi lần', 'bài mới nhất', formMaxPosts, setFormMaxPosts, 1, 20],
                      ['Bài trong vòng', 'ngày', formMaxAgeDays, setFormMaxAgeDays, 1, 30],
                    ] as const).map(([label, unit, value, set, min, max]) => (
                      <label key={label} className="flex items-center gap-2 text-sm text-foreground">
                        {label}
                        <NumberField value={value} min={min} max={max} onChange={set} />
                        {unit}
                      </label>
                    ))}
                  </div>
                  <p className="text-sm text-muted-foreground">
                    Với từng bài: chưa like thì like, rồi comment 1 câu hỏi mua mỗi bài.
                    Chế độ này không tính vào giới hạn comment của nick. Comment dày dễ bị Facebook khóa nick.
                  </p>
                </div>
              ) : formLimits ? (() => {
                const plan = autoSchedule(formLimits, formCommentsPerPost);
                const perBatch = flowQuotaFit(formLimits, { ...plan, comment_count_per_post: formCommentsPerPost }).perBatch;
                return (
                  <div className="text-sm text-foreground/80 space-y-1">
                    <p>
                      Cứ <b>{plan.schedule_minutes} phút</b> chạy một lần, mỗi lần comment <b>{plan.max_posts_per_run} bài</b> mới
                      {formCommentsPerPost > 1 && <> × {formCommentsPerPost} comment</>}.
                    </p>
                    <p className="text-muted-foreground">
                      Dùng ~{Math.min(perBatch, formLimits.batchLimit)}/{formLimits.batchLimit} comment mỗi đợt {formLimits.batchHours} tiếng.
                      Đổi giới hạn ở tab Nick seeding (cột Giới hạn).
                    </p>
                  </div>
                );
              })() : (
                <p className="text-sm text-subtle-foreground">{formAccountId ? 'Đang tải giới hạn comment của nick…' : 'Chọn nick seeding để xếp lịch.'}</p>
              )}
            </div>

            {/* Enable Toggle */}
            <div className="bg-card rounded-xl border border-border p-6">
              <Switch
                checked={formEnabled}
                onCheckedChange={setFormEnabled}
                label="Bật Auto Comment"
                description="Bot sẽ tự động chạy theo lịch trình."
              />
            </div>

            {/* Footer Actions */}
            <div className="flex items-center gap-3 pt-4">
              <button
                onClick={() => setIsEditing(false)}
                className="h-11 px-6 rounded-lg border border-border text-muted-foreground text-sm font-medium hover:bg-muted transition-colors"
              >
                Hủy
              </button>
              <button
                onClick={handleSaveConfig}
                title={stoppedTitle}
                className="disabled:opacity-50 h-11 px-6 rounded-lg bg-primary text-white text-sm font-medium hover:bg-primary-hover transition-colors flex-1 md:flex-none md:min-w-[160px] justify-center"
                disabled={loading || !running}
              >
                {loading ? (
                  <span className="inline-block w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                ) : (
                  selectedConfig ? 'Lưu thay đổi' : 'Tạo Auto Comment'
                )}
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // ─── LIST MODE ────────────────────────────────────────────────────────────────
  const accountMap = new Map(accounts.map((a) => [a.id, a]));
  const deleteTarget = showDeleteConfirm ? configs.find((c) => c.id === showDeleteConfirm) : null;

  const nickOptions = accounts.map((a) => (
    <option key={a.id} value={a.id}>{`${a.name || a.facebookId} · ${healthBadge(a.health).label}`}</option>
  ));

  return (
    <div className="mx-auto max-w-[75rem] text-foreground">
      {/* Worker line + primary action */}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span
            className={cn(
              'size-2 shrink-0 rounded-full',
              !running || !worker ? 'bg-subtle-foreground' : !worker.enabled ? 'bg-subtle-foreground' : worker.lastError ? 'bg-destructive' : 'bg-success',
            )}
            aria-hidden="true"
          />
          <span className="font-medium text-foreground">
            {!running || !worker
              ? 'Worker chưa sẵn sàng'
              : !worker.enabled
                ? 'Worker đã dừng'
                : worker.lastError ? `Worker lỗi: ${worker.lastError}` : 'Worker sẵn sàng'}
          </span>
          {running && worker?.enabled && (
            <>
              <span className="text-muted-foreground" aria-hidden="true">·</span>
              <span className="text-muted-foreground tabular-nums">{worker.runningCount}/{worker.globalConcurrency} job đang chạy</span>
              {worker.pendingCount > 0 && (
                <>
                  <span className="text-muted-foreground" aria-hidden="true">·</span>
                  <span className="text-muted-foreground tabular-nums">{worker.pendingCount} đang chờ slot</span>
                </>
              )}
            </>
          )}
          {running && worker && (
            <Button
              size="sm"
              variant="ghost"
              className="ml-1"
              disabled={!running}
              title={stoppedTitle}
              onClick={async () => {
                if (!canCall()) return;
                await (worker.enabled ? ipc.autoComment.stopWorker() : ipc.autoComment.startWorker());
                await refreshWorker();
              }}
            >
              {worker.enabled ? 'Dừng worker' : 'Bật worker'}
            </Button>
          )}
        </div>
        <Button size="sm" leftIcon={<PlusIcon className="size-4" />} disabled={!running} onClick={handleNewConfig}>
          Tạo flow
        </Button>
      </div>

      {/* Error */}
      {error && (
        <div className="mb-4 flex items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive">
          <span>{error}</span>
          <button onClick={() => setError(null)} className="text-destructive/70 hover:text-destructive" aria-label="Đóng thông báo lỗi">
            <IconX />
          </button>
        </div>
      )}

      {/* Empty state */}
      {configs.length === 0 && (
        <div className="rounded-xl border border-border bg-card p-12 text-center shadow-card">
          <p className="mb-1 text-base font-medium text-foreground">Chưa có flow nào</p>
          <p className="mb-4 text-sm text-muted-foreground">
            {accounts.length === 0
              ? 'Thêm nick seeding ở tab Nick seeding, rồi tạo flow để bắt đầu auto comment.'
              : 'Tạo flow để bắt đầu auto comment bằng nick seeding.'}
          </p>
          <Button size="sm" disabled={!running} onClick={handleNewConfig}>Tạo flow</Button>
        </div>
      )}

      {/* Flow cards, one section per kind. Flow numbers count across both, as in the service's messages. */}
      {FLOW_SECTIONS.map((section) => {
        const flows = configs
          .map((config, flowIndex) => ({ config, flowIndex }))
          .filter(({ config }) => Boolean(config.target_user) === (section.kind === 'person'));
        if (flows.length === 0) return null;
        return (
        <section key={section.kind} aria-labelledby={`flows-${section.kind}`} className="mb-6 flex flex-col gap-3">
          <div className="flex items-center gap-3">
            <span className={cn('flex size-9 shrink-0 items-center justify-center rounded-lg', section.tint)}>
              <section.Icon className="size-4" />
            </span>
            <div className="min-w-0">
              <h2 id={`flows-${section.kind}`} className="flex items-center gap-2 text-base font-semibold text-foreground">
                {section.title}
                <Badge size="sm">{flows.length} flow</Badge>
              </h2>
              <p className="text-13 text-muted-foreground">{section.hint}</p>
            </div>
          </div>
          {flows.map(({ config, flowIndex }) => {
            const account = accountMap.get(config.account_id);
            const needsNick = !account;
            const quota = account ? quotas[account.id] : undefined;
            const isActive = activeConfigId === config.id;
            const jobs = jobsByConfig[config.id] || [];
            const latestJob = jobs[0];
            const hasActiveJob = jobs.some((j) => j.status === 'running' || j.status === 'pending');
            const fit = quota ? flowQuotaFit(quota.limits, config) : null;
            const planned = quota ? autoSchedule(quota.limits, config.comment_count_per_post || 1) : null;
            // Only offer a re-plan when it would change something.
            // A person flow has its own schedule, never the automatic one.
            const offPlan = Boolean(!config.target_user && planned && (planned.max_posts_per_run !== config.max_posts_per_run || planned.schedule_minutes !== config.schedule_minutes));
            const saving = !!savingFlow[config.id];
            const hb = account ? healthBadge(account.health) : null;
            return (
              <div key={config.id} className="overflow-hidden rounded-xl border border-border bg-card shadow-card">
                <div className="flex flex-wrap items-center gap-4 p-4">
                  {/* Summary */}
                  <div className="flex min-w-[16rem] flex-1 flex-col gap-1.5">
                    <div className="flex min-w-0 items-center gap-2">
                      <h3 className="truncate text-sm font-semibold text-foreground" title={config.target_user ? `UID ${config.target_user}` : undefined}>
                        {config.target_user ? config.target_name || `UID ${config.target_user}` : `Flow ${flowIndex + 1}`}
                      </h3>
                      {config.target_user && <span className="shrink-0 text-xs text-subtle-foreground">Flow {flowIndex + 1}</span>}
                      {config.group_ids[0] && <Badge size="sm" className="max-w-[12rem] truncate" title={config.group_ids.join(', ')}>Nhóm {config.group_ids[0]}</Badge>}
                      {config.group_ids.length > 1 && <Badge size="sm">+{config.group_ids.length - 1}</Badge>}
                    </div>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                      <span className="flex items-center gap-1.5"><MessageSquareIcon className="size-3.5" />{config.target_user ? 'Like + comment hỏi mua' : `${config.comments.length} mẫu comment`}</span>
                      <span aria-hidden="true">·</span>
                      <span className="flex items-center gap-1.5"><ClockIcon className="size-3.5" />Mỗi {config.schedule_minutes} phút · {config.max_posts_per_run} bài/lần{config.target_user ? ` · bài trong ${config.target_max_age_days || 1} ngày` : ''}</span>
                      {quota && !config.target_user && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="tabular-nums" title={limitStatus(quota).text}>{flowQuotaLine(quota)}</span>
                        </>
                      )}
                      {needsNick && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="text-warning">Cần chọn nick để bật</span>
                        </>
                      )}
                    </div>
                  </div>

                  <div className="ml-auto flex shrink-0 items-center gap-4">
                    {/* Nick: chip, or inline picker when missing */}
                    {account && hb ? (
                      <div className="flex w-44 items-center gap-2 rounded-lg border border-border bg-accent/30 px-2.5 py-1.5">
                        <NickAvatar account={account} className="size-6" />
                        <div className="flex min-w-0 flex-1 flex-col">
                          <span className="truncate text-sm font-medium leading-tight">{account.name || account.facebookId}</span>
                          <span className={cn(
                            'flex items-center gap-1 text-11 leading-tight',
                            hb.tone === 'green' ? 'text-success' : hb.tone === 'red' ? 'text-destructive' : hb.tone === 'amber' ? 'text-warning' : 'text-muted-foreground',
                          )}>
                            <span className="size-1.5 rounded-full bg-current" aria-hidden="true" />{hb.label}
                          </span>
                        </div>
                      </div>
                    ) : (
                      <Select
                        controlSize="sm"
                        aria-label={`Chọn nick seeding cho Flow ${flowIndex + 1}`}
                        placeholder="Chọn nick seeding"
                        value=""
                        disabled={!running || saving || accounts.length === 0}
                        title={stoppedTitle}
                        wrapperClassName="w-44"
                        className="border-warning/40 bg-warning/10 text-warning hover:bg-warning/20"
                        onChange={(e) => { if (e.target.value) void saveFromCard({ ...config, account_id: e.target.value }); }}
                      >
                        {nickOptions}
                      </Select>
                    )}

                    <span title={!running ? STOPPED_HINT : needsNick ? 'Cần chọn nick để bật' : undefined}>
                      <Switch
                        checked={config.enabled && !needsNick}
                        disabled={!running || needsNick || saving}
                        aria-label={config.enabled ? `Tắt Flow ${flowIndex + 1}` : `Bật Flow ${flowIndex + 1}`}
                        onCheckedChange={(next) => void saveFromCard({ ...config, enabled: next })}
                      />
                    </span>

                    <div className="flex items-center gap-1 border-l border-border pl-4">
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={!running || needsNick || hasActiveJob}
                        title={!running ? STOPPED_HINT : needsNick ? 'Cần chọn nick để bật' : hasActiveJob ? 'Đã có job đang chạy/đang chờ' : 'Chạy ngay bây giờ'}
                        onClick={() => handleRunNow(config.id)}
                      >
                        Chạy ngay
                      </Button>
                      <Button size="sm" variant="ghost" disabled={!running} title={stoppedTitle} onClick={() => handleEditConfig(config)}>Sửa</Button>
                      <DropdownMenu
                        align="end"
                        trigger={
                          <Button size="icon-sm" variant="ghost" aria-label={`Thao tác khác cho Flow ${flowIndex + 1}`}>
                            <MoreHorizontalIcon className="size-4" />
                          </Button>
                        }
                      >
                        <DropdownMenuItem onSelect={() => setActiveConfigId(isActive ? null : config.id)}>
                          {isActive ? 'Ẩn lịch sử job' : 'Lịch sử job'}
                        </DropdownMenuItem>
                        <DropdownMenuItem disabled={!running || !hasActiveJob} onSelect={() => handleStopFlow(config.id)}>Dừng job đang chạy</DropdownMenuItem>
                        <DropdownMenuItem disabled={!running || !quota || !offPlan} onSelect={() => quota && replanFlow(config, quota.limits)}>
                          Tự xếp lại lịch
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem destructive disabled={!running} onSelect={() => setShowDeleteConfirm(config.id)}>Xóa flow</DropdownMenuItem>
                      </DropdownMenu>
                    </div>
                  </div>
                </div>

                {config.enabled && !needsNick && offPlan && fit && quota && (
                  <div className="mx-4 mb-3 flex flex-wrap items-center gap-3 rounded-lg bg-warning/10 px-3 py-2 text-xs text-warning">
                    <AlertIcon className="size-3.5 shrink-0" />
                    <span className="min-w-[15rem] flex-1">
                      {fit.binding
                        ? <>Lịch này lệch với giới hạn: cần ~{fit.perBatch} comment/đợt, giới hạn {quota.limits.batchLimit}. Job sẽ dồn comment đầu đợt rồi đứng chờ.</>
                        : <>Lịch này chưa dùng hết giới hạn hiện tại ({quota.limits.batchLimit}/đợt).</>}
                    </span>
                    <Button size="sm" variant="ghost" className="h-7 bg-warning/15 text-warning hover:bg-warning/25 hover:text-warning" disabled={!running} title={stoppedTitle} onClick={() => replanFlow(config, quota.limits)}>
                      Tự xếp lại lịch
                    </Button>
                  </div>
                )}

                {latestJob && (
                  <div className="mx-4 mb-3 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                    <span>Job gần nhất:</span>
                    {(() => {
                      const b = jobBadge(latestJob.status);
                      return <Badge size="sm" variant={latestJob.status === 'running' ? 'info' : toneVariant(b.tone)}>{b.label}</Badge>;
                    })()}
                    <span>· {new Date(latestJob.scheduled_at).toLocaleString('vi-VN')}</span>
                    {latestJob.error && (
                      <span className={cn('truncate', latestJob.status !== 'success' && 'text-destructive')} title={latestJob.error}>— {latestJob.error.slice(0, 80)}</span>
                    )}
                  </div>
                )}

                {/* Inline jobs table */}
                {isActive && (
                  <div className="border-t border-border bg-muted/40">
                    <div className="p-4">
                      <div className="mb-2 flex items-center justify-between">
                        <p className="text-sm font-medium text-foreground">Lịch sử job (5 gần nhất)</p>
                        <button
                          onClick={() => handleViewLegacyLogs(config.id)}
                          disabled={!running}
                          className="disabled:pointer-events-none disabled:opacity-50 text-xs text-muted-foreground hover:text-primary hover:underline"
                          title="Log ghi trước khi có lịch sử theo job"
                        >
                          Log cũ
                        </button>
                      </div>
                      {jobs.length === 0 ? (
                        <p className="text-xs text-subtle-foreground">Chưa chạy job nào cho flow này.</p>
                      ) : (
                        <table className="w-full text-xs">
                          <thead>
                            <tr className="text-left text-subtle-foreground">
                              <th className="py-2 pr-2">Bắt đầu</th>
                              <th className="py-2 pr-2">Trạng thái</th>
                              <th className="py-2 pr-2">Trigger</th>
                              <th className="py-2 pr-2">Bài</th>
                              <th className="py-2 pr-2">Comment</th>
                              <th className="py-2 pr-2">Lỗi</th>
                              <th className="py-2 pr-2"></th>
                            </tr>
                          </thead>
                          <tbody>
                            {jobs.slice(0, 5).map((j) => {
                              const b = jobBadge(j.status);
                              return (
                                <tr key={j.id} className="border-t border-border">
                                  <td className="whitespace-nowrap py-2 pr-2 text-foreground">
                                    {new Date(j.started_at || j.scheduled_at).toLocaleString('vi-VN')}
                                  </td>
                                  <td className="py-2 pr-2">
                                    <Badge size="sm" variant={j.status === 'running' ? 'info' : toneVariant(b.tone)}>{b.label}</Badge>
                                  </td>
                                  <td className="py-2 pr-2 text-muted-foreground">{j.trigger === 'manual' ? 'Thủ công' : 'Tự động'}</td>
                                  <td className="py-2 pr-2 text-foreground">{j.posts_targeted}</td>
                                  <td className="py-2 pr-2 text-foreground">{j.comments_posted}</td>
                                  <td className={cn('max-w-[11rem] truncate py-2 pr-2', j.status !== 'success' && 'text-destructive')} title={j.error || ''}>
                                    {j.error || '—'}
                                  </td>
                                  <td className="flex items-center gap-2 py-2 pr-2">
                                    {(j.status === 'pending' || j.status === 'running') && (
                                      <button onClick={() => handleCancelJob(j.id, config.id)} disabled={!running} title={stoppedTitle} className="disabled:opacity-50 whitespace-nowrap text-destructive hover:underline">
                                        Huỷ
                                      </button>
                                    )}
                                    <button onClick={() => handleViewJobLogs(j.id)} disabled={!running} title={stoppedTitle} className="disabled:opacity-50 whitespace-nowrap text-primary hover:underline">
                                      Logs
                                    </button>
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </section>
        );
      })}

      {/* Tools: preview a group's newest posts (does not change any flow) */}
      {accounts.length > 0 && running && (
        <section className="mt-6 rounded-xl border border-border bg-card shadow-card">
          <button
            onClick={() => setToolsOpen((v) => !v)}
            className="flex w-full items-center justify-between px-5 py-4 text-left"
            aria-expanded={toolsOpen}
          >
            <div>
              <h2 className="text-base font-semibold text-foreground">Xem thử bài mới trong group</h2>
              <p className="mt-0.5 text-sm text-muted-foreground">Công cụ kiểm tra bằng một nick seeding. Không thay đổi flow nào.</p>
            </div>
            <span className="text-sm text-primary">{toolsOpen ? 'Thu gọn' : 'Mở ▾'}</span>
          </button>

          {toolsOpen && (
            <div className="border-t border-border px-5 pb-5 pt-4">
              <div className="grid grid-cols-1 gap-3 md:grid-cols-[12rem_1fr_11rem_7rem_auto]">
                <Select
                  controlSize="sm"
                  aria-label="Nick seeding để xem thử"
                  value={demoAccountId}
                  onChange={(e) => setDemoAccountId(e.target.value)}
                >
                  {nickOptions}
                </Select>
                <input
                  value={demoGroupId}
                  onChange={(event) => setDemoGroupId(event.target.value)}
                  onKeyDown={(event) => event.key === 'Enter' && handleFetchGroupPosts()}
                  placeholder="Group ID hoặc URL group"
                  className="h-9 rounded-lg border border-input bg-field px-3 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                  aria-label="Group ID cần xem thử"
                />
                <Select
                  controlSize="sm"
                  aria-label="Loại feed Facebook"
                  value={demoFeedType}
                  onChange={(event) => setDemoFeedType(event.target.value as FacebookGroupFeedType)}
                >
                  <option value="relevant">Phù hợp nhất</option>
                  <option value="recent_activity">Hoạt động gần đây</option>
                  <option value="new_posts">Bài viết mới</option>
                </Select>
                <label className="flex items-center gap-2 text-sm text-muted-foreground">
                  <input
                    type="number"
                    min={1}
                    max={100}
                    value={demoPostLimit}
                    onChange={(event) => setDemoPostLimit(Math.min(100, Math.max(1, parseInt(event.target.value, 10) || 1)))}
                    className="h-9 w-16 rounded-lg border border-input bg-field px-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                    aria-label="Số bài xem thử"
                  />
                  bài
                </label>
                <Button size="sm" variant="outline" loading={demoLoading} disabled={!running || !demoAccountId} onClick={handleFetchGroupPosts}>
                  Xem thử
                </Button>
              </div>

              {demoResult && (
                <div className="mt-4">
                  <div className="mb-2 flex items-center justify-between gap-3">
                    <p className="truncate text-xs text-muted-foreground">
                      {demoResult.posts.length} bài · {demoResult.feedType === 'relevant' ? 'Phù hợp nhất' : demoResult.feedType === 'recent_activity' ? 'Hoạt động gần đây' : 'Bài viết mới'} · lúc {new Date(demoResult.fetchedAt).toLocaleTimeString('vi-VN')}
                    </p>
                    <button
                      onClick={() => window.electronAPI.shell.openPath(demoResult.filePath)}
                      className="shrink-0 text-xs text-primary hover:underline"
                      title={demoResult.filePath}
                    >
                      Mở file JSON
                    </button>
                  </div>
                  {demoResult.posts.length === 0 ? (
                    <p className="rounded-lg bg-warning/10 p-3 text-sm text-warning">Không tìm thấy bài. Kiểm tra quyền xem group và phiên đăng nhập của nick.</p>
                  ) : (
                    <div className="max-h-72 overflow-auto rounded-lg border border-border">
                      <table className="w-full text-sm">
                        <thead className="sticky top-0 bg-muted text-left text-xs text-muted-foreground">
                          <tr><th className="px-3 py-2">#</th><th className="px-3 py-2">Post ID</th><th className="px-3 py-2">Thời gian</th><th className="px-3 py-2" /></tr>
                        </thead>
                        <tbody>
                          {demoResult.posts.map((post, index) => (
                            <tr key={post.postId} className="border-t border-border">
                              <td className="px-3 py-2 text-xs text-muted-foreground">{index + 1}</td>
                              <td className="px-3 py-2 font-mono text-xs text-foreground">{post.postId}</td>
                              <td className="px-3 py-2 text-xs text-muted-foreground">{post.timestamp ? new Date(post.timestamp).toLocaleString('vi-VN') : '—'}</td>
                              <td className="px-3 py-2 text-right">
                                <button
                                  onClick={() => window.electronAPI.shell.openExternal(post.url)}
                                  className="text-xs text-primary hover:underline"
                                  title="Mở bằng trình duyệt hệ thống"
                                >
                                  Mở bài
                                </button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </section>
      )}

      <Dialog open={!!deleteTarget} onOpenChange={(v) => { if (!v) setShowDeleteConfirm(null); }} size="sm">
        <DialogHeader>
          <div>
            <DialogTitle>Xóa Flow {deleteTarget ? configs.indexOf(deleteTarget) + 1 : ''}?</DialogTitle>
            <DialogDescription>Flow và lịch chạy của nó bị xóa khỏi FB Service.</DialogDescription>
          </div>
        </DialogHeader>
        <DialogFooter>
          <Button variant="secondary" onClick={() => setShowDeleteConfirm(null)}>Hủy</Button>
          <Button variant="destructive" loading={loading} disabled={!running} title={stoppedTitle} onClick={() => deleteTarget && handleDeleteConfig(deleteTarget.id)}>Xóa</Button>
        </DialogFooter>
      </Dialog>

        {/* Job logs modal */}
        {jobLogs && (
          <div className="fixed inset-0 z-[9999] flex items-center justify-center p-4 bg-black/60">
            <div className="bg-card rounded-xl w-full max-w-4xl max-h-[80vh] overflow-hidden flex flex-col">
              <div className="p-6 border-b border-border flex items-center justify-between">
                <h3 className="text-lg font-semibold text-foreground">Logs của job {jobLogs.jobId.slice(0, 8)}</h3>
                <button onClick={() => setJobLogs(null)} className="text-muted-foreground hover:text-foreground"><IconX /></button>
              </div>
              <div className="overflow-auto p-4 flex-1">
                {jobLogs.logs.length === 0 ? (
                  <p className="text-center py-12 text-muted-foreground">Job này chưa ghi log post-level.</p>
                ) : (
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="text-left text-xs text-subtle-foreground uppercase">
                        <th className="py-2 px-2">Thời gian</th>
                        <th className="py-2 px-2">Nhóm</th>
                        <th className="py-2 px-2">Post</th>
                        <th className="py-2 px-2">Comments</th>
                        <th className="py-2 px-2">Trạng thái</th>
                      </tr>
                    </thead>
                    <tbody>
                      {jobLogs.logs.map((l) => (
                        <tr key={l.id} className={`border-t border-border ${l.status === 'failed' ? 'bg-destructive/10' : ''}`}>
                          <td className="py-2 px-2 text-foreground whitespace-nowrap">{new Date(l.executed_at).toLocaleString('vi-VN')}</td>
                          <td className="py-2 px-2 text-foreground">{l.group_name || l.group_id}</td>
                          <td className="py-2 px-2 text-xs max-w-[320px]">
                            <a
                              href={buildFacebookGroupPostUrl(l.group_id, l.post_id)}
                              onClick={(event) => {
                                event.preventDefault();
                                window.electronAPI.shell.openExternal(buildFacebookGroupPostUrl(l.group_id, l.post_id));
                              }}
                              className="text-primary hover:underline break-all"
                              title="Mở bằng browser hệ thống; cần đăng nhập đúng tài khoản Facebook"
                            >
                              {buildFacebookGroupPostUrl(l.group_id, l.post_id)}
                            </a>
                          </td>
                          <td className="py-2 px-2 max-w-[280px]">
                            {l.comments.map((c, i) => (
                              <p key={i} className="text-xs text-muted-foreground truncate">{i + 1}. {c}</p>
                            ))}
                          </td>
                          <td className="py-2 px-2">
                            <span className={`inline-flex px-2 py-0.5 rounded-full text-xs font-medium ${l.status === 'success' ? 'bg-success/15 text-success' : 'bg-destructive/15 text-destructive'}`}>
                              {l.status === 'success' ? 'OK' : 'Lỗi'}
                            </span>
                            {l.error && <p className="text-xs text-destructive mt-1 truncate" title={l.error}>{l.error}</p>}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
              <div className="p-4 border-t border-border flex justify-end">
                <button
                  onClick={() => setJobLogs(null)}
                  className="h-10 px-5 rounded-lg border border-border text-muted-foreground text-sm font-medium hover:bg-muted transition-colors"
                >
                  Đóng
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Legacy logs modal */}
        {legacyLogs && (
          <div className="fixed inset-0 z-[9999] flex items-center justify-center p-4 bg-black/60">
            <div className="bg-card rounded-xl w-full max-w-4xl max-h-[80vh] overflow-hidden flex flex-col">
              <div className="p-6 border-b border-border flex items-center justify-between">
                <h3 className="text-lg font-semibold text-foreground">Logs (legacy) — flow {legacyLogs.configId.slice(0, 8)}</h3>
                <button onClick={() => setLegacyLogs(null)} className="text-muted-foreground hover:text-foreground"><IconX /></button>
              </div>
              <div className="overflow-auto p-4 flex-1">
                {legacyLogs.logs.length === 0 ? (
                  <p className="text-center py-12 text-muted-foreground">Chưa có log legacy nào.</p>
                ) : (
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="text-left text-xs text-subtle-foreground uppercase">
                        <th className="py-2 px-2">Thời gian</th>
                        <th className="py-2 px-2">Nhóm</th>
                        <th className="py-2 px-2">Post</th>
                        <th className="py-2 px-2">Job</th>
                        <th className="py-2 px-2">Trạng thái</th>
                      </tr>
                    </thead>
                    <tbody>
                      {legacyLogs.logs.map((l) => (
                        <tr key={l.id} className={`border-t border-border ${l.status === 'failed' ? 'bg-destructive/10' : ''}`}>
                          <td className="py-2 px-2 text-foreground whitespace-nowrap">{new Date(l.executed_at).toLocaleString('vi-VN')}</td>
                          <td className="py-2 px-2 text-foreground">{l.group_name || l.group_id}</td>
                          <td className="py-2 px-2 text-xs max-w-[320px]">
                            <a
                              href={buildFacebookGroupPostUrl(l.group_id, l.post_id)}
                              onClick={(event) => {
                                event.preventDefault();
                                window.electronAPI.shell.openExternal(buildFacebookGroupPostUrl(l.group_id, l.post_id));
                              }}
                              className="text-primary hover:underline break-all"
                              title="Mở bằng browser hệ thống; cần đăng nhập đúng tài khoản Facebook"
                            >
                              {buildFacebookGroupPostUrl(l.group_id, l.post_id)}
                            </a>
                          </td>
                          <td className="py-2 px-2 text-muted-foreground text-xs">{l.job_id ? l.job_id.slice(0, 8) : '(legacy)'}</td>
                          <td className="py-2 px-2">
                            <span className={`inline-flex px-2 py-0.5 rounded-full text-xs font-medium ${l.status === 'success' ? 'bg-success/15 text-success' : 'bg-destructive/15 text-destructive'}`}>
                              {l.status === 'success' ? 'OK' : 'Lỗi'}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
              <div className="p-4 border-t border-border flex justify-end">
                <button
                  onClick={() => setLegacyLogs(null)}
                  className="h-10 px-5 rounded-lg border border-border text-muted-foreground text-sm font-medium hover:bg-muted transition-colors"
                >
                  Đóng
                </button>
              </div>
            </div>
          </div>
        )}
    </div>
  );
};

export default AutoCommentView;
