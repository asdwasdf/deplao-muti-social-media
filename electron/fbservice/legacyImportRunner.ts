import * as path from 'path';
import Logger from '../../src/utils/Logger';
import { FbServiceManager } from './FbServiceManager';
import { LEGACY_IMPORTED_SETTING, runLegacyImportOnce } from './legacyBundle';
import type { SqlStore } from '../../src/fbservice/db/ServiceDatabase';

interface ClientLike { call<T = any>(method: string, params?: any, timeoutMs?: number): Promise<T> }

export interface ImportManagerLike {
  status(): { state: string };
  client(): ClientLike | null;
  on(event: 'status', cb: (status: { state: string }) => void): unknown;
}

/** The running local workspace as seen right now (null: a remote/employee workspace, which holds no legacy data). */
export interface RuntimeWorkspace {
  id: string;
  db: SqlStore;
  dbPath: string;
  imageDir: string;
}

export interface LegacyImportRunnerDeps {
  manager: ImportManagerLike;
  /** Resolved once per run, in the runtime scope. */
  runtime: () => RuntimeWorkspace | null;
  /** True while the runtime workspace is still `id` on `dbPath` (checked right before the flag is written). */
  isCurrent: (id: string, dbPath: string) => boolean;
  /** Wraps a run (production: runInRuntimeScope). */
  scope?: <T>(fn: () => Promise<T>) => Promise<T>;
}

/**
 * Imports the running local workspace's legacy auto-comment flows into the FB Service (once per workspace).
 * Never starts the service: it imports only while the service is already running and otherwise waits for it to
 * be started (by the user or at startup). Calls are serialized. Kept out of FbServiceManager so the manager stays
 * workspace-independent.
 */
export function createLegacyImportRunner(deps: LegacyImportRunnerDeps): () => Promise<void> {
  let chain: Promise<void> = Promise.resolve();
  let deferred = false;
  const scope = deps.scope ?? (<T>(fn: () => Promise<T>) => fn());

  const trigger = (): Promise<void> => {
    chain = chain.then(() => scope(async () => {
      try {
        const ws = deps.runtime();
        if (!ws) return;
        if (ws.db.getSetting(LEGACY_IMPORTED_SETTING) === '1') return;
        const client = deps.manager.status().state === 'running' ? deps.manager.client() : null;
        if (!client) {
          deferred = true; // the user stopped it (or it is starting): import once it runs again
          return;
        }
        deferred = false;
        const result = await runLegacyImportOnce(ws.db, ws.id, ws.imageDir, client, {
          stillCurrent: () => deps.isCurrent(ws.id, ws.dbPath),
        });
        if (result === 'done') Logger.log(`[FbService] Imported legacy auto-comment flows of workspace ${ws.id}`);
        if (result === 'aborted') {
          Logger.warn(`[FbService] Workspace changed during the legacy import of ${ws.id}; it will run again for that workspace`);
        }
      } catch (err: any) {
        Logger.warn(`[FbService] Legacy auto-comment import failed (will retry next time): ${err?.message || err}`);
      }
    }));
    return chain;
  };

  deps.manager.on('status', (s) => {
    if (s?.state === 'running' && deferred) void trigger();
  });
  return trigger;
}

let defaultTrigger: (() => Promise<void>) | null = null;

function productionRunner(): () => Promise<void> {
  /* eslint-disable @typescript-eslint/no-var-requires */
  const DatabaseService = require('../../src/services/database/DatabaseService').default;
  const FileStorageService = require('../../src/services/file/FileStorageService').default;
  const WorkspaceManager = require('../../src/utils/app/WorkspaceManager').default;
  const { runInRuntimeScope } = require('../../src/services/database/dbScope');
  /* eslint-enable @typescript-eslint/no-var-requires */
  const samePath = (a: string, b: string) => {
    const ra = path.resolve(a);
    const rb = path.resolve(b);
    return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
  };
  return createLegacyImportRunner({
    manager: FbServiceManager.getInstance() as unknown as ImportManagerLike,
    scope: (fn) => runInRuntimeScope(fn),
    runtime: () => {
      const workspace = WorkspaceManager.getInstance().getRuntimeWorkspace();
      if (workspace.type === 'remote') return null; // employee workspaces hold no legacy local data
      const db = DatabaseService.getInstance();
      return {
        id: workspace.id,
        db,
        dbPath: db.getDbPath(),
        imageDir: path.join(FileStorageService.getBaseDir(), 'auto-comment-images'),
      };
    },
    // A workspace switch while the RPCs were awaited would make DatabaseService write the flag into the new workspace's DB
    isCurrent: (id, dbPath) =>
      WorkspaceManager.getInstance().getRuntimeWorkspace().id === id && samePath(DatabaseService.getInstance().getDbPath(), dbPath),
  });
}

/** Called after the service is up at startup and after a workspace switch completes. */
export function triggerLegacyImport(): Promise<void> {
  if (!defaultTrigger) defaultTrigger = productionRunner();
  return defaultTrigger();
}
