import * as path from 'path';
import DatabaseService from '../../src/services/database/DatabaseService';
import FileStorageService from '../../src/services/file/FileStorageService';
import WorkspaceManager from '../../src/utils/app/WorkspaceManager';
import { runInRuntimeScope } from '../../src/services/database/dbScope';
import Logger from '../../src/utils/Logger';
import { FbServiceManager } from './FbServiceManager';
import { runLegacyImportOnce } from './legacyBundle';

let chain: Promise<void> = Promise.resolve();

/**
 * Imports the running local workspace's legacy auto-comment flows into the FB Service (once per workspace).
 * Called after the service is up at startup and after a workspace switch completes; calls are serialized.
 * Kept out of FbServiceManager so the manager stays workspace-independent.
 */
export function triggerLegacyImport(): Promise<void> {
  chain = chain.then(async () => {
    try {
      const client = await FbServiceManager.getInstance().ensureRunning();
      await runInRuntimeScope(async () => {
        const workspace = WorkspaceManager.getInstance().getRuntimeWorkspace();
        if (workspace.type === 'remote') return; // employee workspaces hold no legacy local data
        const workspaceId = workspace.id;
        const imageDir = path.join(FileStorageService.getBaseDir(), 'auto-comment-images');
        const result = await runLegacyImportOnce(DatabaseService.getInstance(), workspaceId, imageDir, client);
        if (result === 'done') Logger.log(`[FbService] Imported legacy auto-comment flows of workspace ${workspaceId}`);
      });
    } catch (err: any) {
      Logger.warn(`[FbService] Legacy auto-comment import failed (will retry next time): ${err?.message || err}`);
    }
  });
  return chain;
}
