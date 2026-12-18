import { ipcMain } from 'electron';
import DatabaseService from '../../../src/services/database/DatabaseService';
import CRMQueueService from '../../../src/services/crm/CRMQueueService';
import EventBroadcaster from '../../../src/services/event/EventBroadcaster';
import { AudienceListService } from '../../../src/services/crm/spread/AudienceListService';
import { tr } from '../../../src/shared/i18n';

// Same defaults as the ordinary campaign create modal
const DEFAULT_DELAY_MIN = 110;
const DEFAULT_DELAY_MAX = 130;
const DEFAULT_START_TIME = '08:00';
const DEFAULT_DAILY_LIMIT = 20;

const fail = (e: any) => ({ success: false, error: e?.message || String(e) });

function startQueues(owners: string[]): void {
    for (const o of new Set(owners)) CRMQueueService.getInstance().startForAccount(o);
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
            const dailyLimit = campaign?.daily_limit == null ? DEFAULT_DAILY_LIMIT : Number(campaign.daily_limit);
            if (!(dailyLimit >= 1)) return { success: false, error: tr('Giới hạn mỗi ngày phải từ 1 trở lên') };
            const delayMin = Number(campaign?.delay_min) || DEFAULT_DELAY_MIN;
            const delayMax = Math.max(delayMin, Number(campaign?.delay_max) || DEFAULT_DELAY_MAX);
            const id = db.createSpreadCampaign({
                name: String(campaign?.name || list.name),
                list_id: list.id,
                template_message: String(campaign.template_message),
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
                sentToday: db.getDailySentCountForCampaign(c.id),
                dailyLimit: c.daily_send_limit,
                status: c.status,
                autoStopReason: c.auto_stop_reason,
            }));
            return { success: true, data: { campaign, counts: db.getSpreadCounts(id), senders, targets: db.getSpreadTargets(id) } };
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
            if (!db.getSpreadCampaign(id)) return { success: false, error: tr('Không tìm thấy chiến dịch') };
            const campaignId = db.addSpreadChild(id, zaloId);
            if (!campaignId) return { success: false, error: tr('Không thêm được tài khoản gửi') };
            db.save();
            startQueues([zaloId]);
            return { success: true, data: { campaignId } };
        } catch (e: any) { return fail(e); }
    });

    ipcMain.handle('spread:removeSender', async (_e, { id, zaloId }: { id: number; zaloId: string }) => {
        try {
            const db = DatabaseService.getInstance();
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
