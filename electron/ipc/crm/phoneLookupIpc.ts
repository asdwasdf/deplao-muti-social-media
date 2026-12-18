import { ipcMain } from 'electron';
import WorkspaceManager from '../../../src/utils/app/WorkspaceManager';
import PhoneLookupJobService, { type CreatePhoneLookupJob } from '../../../src/services/crm/PhoneLookupJobService';
import { tr } from '../../../src/shared/i18n';
import type { PhoneLookupJobStatus } from '../../../src/shared/crm/phoneLookupRules';

const fail = (e: any) => ({ success: false, error: e?.message || String(e) });

/** The jobs run on the Boss machine's own Zalo connections: an employee workspace has none. */
function employeeRefusal() {
    try {
        if (WorkspaceManager.getInstance().getActiveWorkspace()?.type === 'remote') {
            return { success: false, error: tr('Tra SĐT chạy nền chỉ dùng được trên máy Boss') };
        }
    } catch { /* no workspace manager: local */ }
    return null;
}

export function registerPhoneLookupIpc(): void {
    const svc = () => PhoneLookupJobService.getInstance();

    ipcMain.handle('phoneLookup:create', async (_e, p: CreatePhoneLookupJob) => {
        const refused = employeeRefusal(); if (refused) return refused;
        try { return { success: true, data: { id: svc().createJob(p) } }; } catch (e) { return fail(e); }
    });

    ipcMain.handle('phoneLookup:list', async () => {
        const refused = employeeRefusal(); if (refused) return refused;
        try { return { success: true, data: svc().listJobs() }; } catch (e) { return fail(e); }
    });

    ipcMain.handle('phoneLookup:accountStates', async (_e, { zaloIds }: { zaloIds: string[] }) => {
        const refused = employeeRefusal(); if (refused) return refused;
        try { return { success: true, data: svc().accountStates(zaloIds || []) }; } catch (e) { return fail(e); }
    });

    ipcMain.handle('phoneLookup:update', async (_e, { id, ...p }: { id: number; status?: PhoneLookupJobStatus; accountIds?: string[]; dailyCap?: number; delaySec?: number }) => {
        const refused = employeeRefusal(); if (refused) return refused;
        try { svc().updateJob(Number(id), p); return { success: true }; } catch (e) { return fail(e); }
    });

    ipcMain.handle('phoneLookup:retryErrors', async (_e, { id }: { id: number }) => {
        const refused = employeeRefusal(); if (refused) return refused;
        try { return { success: true, data: { count: svc().retryErrors(Number(id)) } }; } catch (e) { return fail(e); }
    });

    ipcMain.handle('phoneLookup:export', async (_e, { id }: { id: number }) => {
        const refused = employeeRefusal(); if (refused) return refused;
        try {
            const data = svc().getJobExport(Number(id));
            return data ? { success: true, data } : { success: false, error: tr('Không tìm thấy job tra SĐT') };
        } catch (e) { return fail(e); }
    });

    ipcMain.handle('phoneLookup:delete', async (_e, { id }: { id: number }) => {
        const refused = employeeRefusal(); if (refused) return refused;
        try { svc().deleteJob(Number(id)); return { success: true }; } catch (e) { return fail(e); }
    });
}
