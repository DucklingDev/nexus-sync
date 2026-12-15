import type { PluginDistributionManager, PluginReconcileSummary } from "../plugins/manager";
import type { SyncStateStore } from "../storage/sync-state-store";
import type { SyncEngine } from "../sync/engine";

export interface FullRestoreReport {
  filesPulled: number;
  pluginSummary: PluginReconcileSummary;
}

export class FullVaultRecovery {
  constructor(
    private readonly vaultId: string,
    private readonly store: SyncStateStore,
    private readonly syncEngine: SyncEngine,
    private readonly pluginManager: PluginDistributionManager
  ) {}

  /**
   * Restores a complete Obsidian workspace on a fresh or reset device:
   * 1) Resets cursor to 0 and pulls all notes, attachments, and global + platform-matched configs.
   * 2) Reconciles and auto-installs/enables all signed private plugins for this platform.
   */
  async restoreCompleteEnvironment(): Promise<FullRestoreReport> {
    await this.store.setLastSeq(this.vaultId, 0);
    const filesPulled = await this.syncEngine.pullChanges();
    const pluginSummary = await this.pluginManager.reconcile();
    return {
      filesPulled,
      pluginSummary
    };
  }
}
