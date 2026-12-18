import { ipcMain } from 'electron';
import DatabaseService from '../../../src/services/database/DatabaseService';
import CRMQueueService from '../../../src/services/crm/CRMQueueService';
import EventBroadcaster from '../../../src/services/event/EventBroadcaster';
import { AudienceListService } from '../../../src/services/crm/spread/AudienceListService';
import { tr } from '../../../src/shared/i18n';
import { looksLikeJsonBlocks } from '../../../src/shared/crm/spread/spreadRules';
import { channelSupports, isKnownChannel, normalizeChannel } from '../../../src/configs/channels/channelConfig';

// Same defaults as the ordinary campaign create modal
const DEFAULT_DELAY_MIN = 110;
const DEFAULT_DELAY_MAX = 130;
const DEFAULT_START_TIME = '08:00';
const DEFAULT_DAILY_LIMIT = 20;

const cleanImages = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((p): p is string => typeof p === 'string' && p.length > 0) : [];

const fail = (e: any) => ({ success: false, error: e?.message || String(e) });

function startQueues(owners: string[]): void {
    for (const o of new Set(owners)) CRMQueueService.getInstance().startForAccount(o);
}

/** A known account of a channel that supports spread campaigns (no channel stored = legacy Zalo). */
function isSpreadSenderAccount(db: DatabaseService, zaloId: string): boolean {
    const a: any = db.getAccounts().find(x => String(x.zalo_id) === zaloId);
    if (!a) return false;
    if (a.channel && !isKnownChannel(a.channel)) return false;
    return channelSupports(normalizeChannel(a.channel), 'supportsSpreadCampaigns');
}

export function registerSpreadIpc(): void {
    ipcMain.handle('spread:buildList', async (_e, p: { sourceZaloId: string; groupIds: string[]; name: string; excludeAdmins: boolean; listId?: number }) => {
        try {
            const data = await AudienceListService.buildFromGroups(p, (done, total) => {
                EventBroadcaster.emit('spread:buildProgress', { done, total });
            });
            return { success: true, data };
        } catch (e: any) { return fail(e); }
    });

    ipcMain.handle('spread:getLists', async () => {
        try { return { success: true, data: DatabaseService.getInstance().getAudienceLists() }; }
        catch (e: any) { return fail(e); }
    });

    ipcMain.handle('spread:getListMembers', async (_e, { listId }: { listId: number }) => {
        try { return { success: true, data: DatabaseService.getInstance().getAudienceMembers(listId) }; }
        catch (e: any) { return fail(e); }
    });

    ipcMain.handle('spread:deleteList', async (_e, { listId }: { listId: number }) => {
        try { DatabaseService.getInstance().deleteAudienceList(listId); return { success: true }; }
        catch (e: any) { return fail(e); }
    });

    ipcMain.handle('spread:create', async (_e, { campaign, senderZaloIds }: { campaign: any; senderZaloIds: string[] }) => {
        try {
            const db = DatabaseService.getInstance();
            const senders = Array.from(new Set((senderZaloIds || []).map(String).filter(Boolean)));
            if (!senders.length) return { success: false, error: tr('Chọn ít nhất một tài khoản gửi') };
            const list = db.getAudienceLists().find(l => l.id === Number(campaign?.list_id));
            if (!list || db.getAudienceMembers(list.id).length === 0) return { success: false, error: tr('Danh sách đối tượng không tồn tại hoặc không có thành viên') };
            if (!String(campaign?.template_message ?? '').trim()) return { success: false, error: tr('Nội dung tin nhắn không được để trống') };
            // One plain message for everybody: no multi-block / random content (content variation is out of scope by design)
            if (looksLikeJsonBlocks(campaign?.template_message)) return { success: false, error: tr('Chiến dịch rải chỉ gửi một nội dung tin nhắn dạng chữ') };
            const dailyLimit = campaign?.daily_limit == null ? DEFAULT_DAILY_LIMIT : Number(campaign.daily_limit);
            if (!(dailyLimit >= 1)) return { success: false, error: tr('Giới hạn mỗi ngày phải từ 1 trở lên') };
            const delayMin = Number(campaign?.delay_min) || DEFAULT_DELAY_MIN;
            const delayMax = Math.max(delayMin, Number(campaign?.delay_max) || DEFAULT_DELAY_MAX);
            const id = db.createSpreadCampaign({
                name: String(campaign?.name || list.name),
                list_id: list.id,
                template_message: String(campaign.template_message),
                images: cleanImages(campaign?.images),
                opt_out_enabled: !!campaign?.opt_out_enabled,
                opt_out_line: String(campaign?.opt_out_line ?? ''),
                daily_limit: Math.floor(dailyLimit),
                delay_min: delayMin,
                delay_max: delayMax,
                daily_start_time: String(campaign?.daily_start_time || DEFAULT_START_TIME),
                skip_already_sent: !!campaign?.skip_already_sent,
            }, senders);
            if (!id) return { success: false, error: tr('Không tạo được chiến dịch rải') };
            db.save();
            startQueues(senders);
            return { success: true, data: { id } };
        } catch (e: any) { return fail(e); }
    });

    ipcMain.handle('spread:getAll', async () => {
        try { return { success: true, data: DatabaseService.getInstance().getSpreadCampaigns() }; }
        catch (e: any) { return fail(e); }
    });

    ipcMain.handle('spread:getDetail', async (_e, { id }: { id: number }) => {
        try {
            const db = DatabaseService.getInstance();
            const campaign = db.getSpreadCampaign(id);
            if (!campaign) return { success: false, error: tr('Không tìm thấy chiến dịch') };
            const senders = db.getSpreadChildren(id).map(c => ({
                zaloId: c.owner_zalo_id,
                campaignId: c.id,
                // Same count the claim cap uses: today's attempts (sent + failed) of the account across its spread children
                sentToday: db.getTodaySpreadAttemptsForAccount(c.owner_zalo_id),
                dailyLimit: c.daily_send_limit,
                status: c.status,
                autoStopReason: c.auto_stop_reason,
            }));
            return { success: true, data: { campaign, counts: db.getSpreadCounts(id), senders, targets: db.getSpreadTargets(id) } };
        } catch (e: any) { return fail(e); }
    });

    ipcMain.handle('spread:updateMessage', async (_e, p: { id: number; template_message: string; images?: string[]; opt_out_enabled: boolean; opt_out_line: string }) => {
        try {
            const db = DatabaseService.getInstance();
            const spread = db.getSpreadCampaign(Number(p?.id));
            if (!spread) return { success: false, error: tr('Không tìm thấy chiến dịch') };
            if (spread.status === 'done') return { success: false, error: tr('Chiến dịch đã hoàn thành, không sửa được tin nhắn') };
            const template = String(p?.template_message ?? '');
            if (!template.trim()) return { success: false, error: tr('Nội dung tin nhắn không được để trống') };
            // Same rule as create: one plain message for everybody, no multi-block / random content
            if (looksLikeJsonBlocks(template)) return { success: false, error: tr('Chiến dịch rải chỉ gửi một nội dung tin nhắn dạng chữ') };
            if (!db.updateSpreadMessage(spread.id, template, !!p?.opt_out_enabled, String(p?.opt_out_line ?? ''), cleanImages(p?.images))) {
                return { success: false, error: tr('Không lưu được tin nhắn') };
            }
            db.save();
            EventBroadcaster.emit('crm:campaignChanged', { action: 'message', spreadId: spread.id });
            return { success: true };
        } catch (e: any) { return fail(e); }
    });

    ipcMain.handle('spread:updateSettings', async (_e, p: { id: number; daily_limit: number; delay_min: number; delay_max: number; daily_start_time: string }) => {
        try {
            const db = DatabaseService.getInstance();
            const spread = db.getSpreadCampaign(Number(p?.id));
            if (!spread) return { success: false, error: tr('Không tìm thấy chiến dịch') };
            if (spread.status === 'done') return { success: false, error: tr('Chiến dịch đã kết thúc') };
            const dailyLimit = Math.floor(Number(p?.daily_limit));
            if (!(dailyLimit >= 1)) return { success: false, error: tr('Giới hạn mỗi ngày phải từ 1 trở lên') };
            const delayMin = Math.max(1, Number(p?.delay_min) || DEFAULT_DELAY_MIN);
            const delayMax = Math.max(delayMin, Number(p?.delay_max) || delayMin);
            const startTime = /^\d{2}:\d{2}$/.test(String(p?.daily_start_time)) ? String(p.daily_start_time) : spread.daily_start_time;
            if (!db.updateSpreadSettings(spread.id, { daily_limit: dailyLimit, delay_min: delayMin, delay_max: delayMax, daily_start_time: startTime })) {
                return { success: false, error: tr('Không lưu được cài đặt') };
            }
            db.save();
            // A sender that stopped on "Hết lượt hôm nay" (daily limit reached) picks up again when the limit was raised
            if (spread.status === 'active') {
                startQueues(db.getSpreadChildren(spread.id).filter(c => c.status === 'active').map(c => c.owner_zalo_id));
            }
            EventBroadcaster.emit('crm:campaignChanged', { action: 'settings', spreadId: spread.id });
            return { success: true };
        } catch (e: any) { return fail(e); }
    });

    ipcMain.handle('spread:setStatus', async (_e, { id, status }: { id: number; status: 'active' | 'paused' | 'done' }) => {
        try {
            const db = DatabaseService.getInstance();
            if (!db.getSpreadCampaign(id)) return { success: false, error: tr('Không tìm thấy chiến dịch') };
            const owners = db.setSpreadStatus(id, status);
            if (status === 'paused') db.releaseSpreadClaims(id);
            db.save();
            if (status === 'active') startQueues(owners);
            else for (const c of db.getSpreadChildren(id)) CRMQueueService.getInstance().checkAndStopIfIdle(c.owner_zalo_id);
            EventBroadcaster.emit('crm:campaignChanged', { action: 'status', spreadId: id, status });
            return { success: true };
        } catch (e: any) { return fail(e); }
    });

    ipcMain.handle('spread:addSender', async (_e, { id, zaloId }: { id: number; zaloId: string }) => {
        try {
            const db = DatabaseService.getInstance();
            const spread = db.getSpreadCampaign(id);
            if (!spread) return { success: false, error: tr('Không tìm thấy chiến dịch') };
            if (spread.status === 'done') return { success: false, error: tr('Chiến dịch đã kết thúc') };
            const sender = String(zaloId || '');
            if (!isSpreadSenderAccount(db, sender)) return { success: false, error: tr('Không tìm thấy tài khoản Zalo') };
            const children = db.getSpreadChildren(id).filter(c => c.owner_zalo_id === sender);
            // A removed sender (only 'done' children) stays out, as in the UI
            if (children.length && children.every(c => c.status === 'done')) return { success: false, error: tr('Tài khoản này đã bị gỡ khỏi chiến dịch') };
            // Paused spread: the new / re-opened child waits paused and its queue is not started
            const paused = spread.status === 'paused';
            const campaignId = db.addSpreadChild(id, sender, paused ? 'paused' : 'active');
            if (!campaignId) return { success: false, error: tr('Không thêm được tài khoản gửi') };
            db.save();
            if (!paused) startQueues([sender]);
            EventBroadcaster.emit('crm:campaignChanged', { action: 'status', spreadId: id, status: spread.status });
            return { success: true, data: { campaignId } };
        } catch (e: any) { return fail(e); }
    });

    ipcMain.handle('spread:removeSender', async (_e, { id, zaloId }: { id: number; zaloId: string }) => {
        try {
            const db = DatabaseService.getInstance();
            const spread = db.getSpreadCampaign(id);
            if (!spread) return { success: false, error: tr('Không tìm thấy chiến dịch') };
            if (spread.status === 'done') return { success: false, error: tr('Chiến dịch đã kết thúc') };
            const open = db.getSpreadChildren(id).filter(c => c.status !== 'done');
            if (!open.some(c => c.owner_zalo_id === zaloId)) {
                // Already out: just make sure none of its claims linger
                if (db.releaseSpreadClaims(id, zaloId)) db.save();
                return { success: true };
            }
            if (!open.some(c => c.owner_zalo_id !== zaloId)) return { success: false, error: tr('Chiến dịch phải còn ít nhất 1 tài khoản gửi') };
            db.closeSpreadChild(id, zaloId);
            db.releaseSpreadClaims(id, zaloId);
            db.save();
            CRMQueueService.getInstance().checkAndStopIfIdle(zaloId);
            return { success: true };
        } catch (e: any) { return fail(e); }
    });

    ipcMain.handle('spread:removeOptOut', async (_e, { globalId }: { globalId: string }) => {
        try { DatabaseService.getInstance().removeOptOut(globalId); return { success: true }; }
        catch (e: any) { return fail(e); }
    });
}
