/**
 * Centralized path resolution for the Coremail installation.
 *
 * An installation record takes precedence. Unregistered installs default to ~/.zymail.
 * No script in this project uses resolve("data/...") or process.cwd() for data paths.
 *
 * Usage:
 *   import { paths } from "./paths.js";
 *   // paths.data     → ~/.zymail/data
 *   // paths.db       → ~/.zymail/data/mail.db
 *   // paths.config   → ~/.zymail/config.toml
 */
import { resolve } from "node:path";
import { mkdirSync } from "node:fs";
import { resolveProcessStoreHome } from "./install/store-location.js";

const ZYMAIL_HOME = resolveProcessStoreHome(process.env.ZYMAIL_HOME);

export const ZYMAIL_HOME_DIR = ZYMAIL_HOME;

export const paths = {
  home:          ZYMAIL_HOME,
  config:        resolve(ZYMAIL_HOME, "config.toml"),
  browserData:   resolve(ZYMAIL_HOME, "browser-data"),
  db:            resolve(ZYMAIL_HOME, "data", "mail.db"),
  data:          resolve(ZYMAIL_HOME, "data"),
  mailTemplates: resolve(ZYMAIL_HOME, "data", "mail-templates"),
  session:       resolve(ZYMAIL_HOME, "data", "api-session.json"),
  priorityRules: resolve(ZYMAIL_HOME, "data", "priority-rules.json"),
  patrolState:   resolve(ZYMAIL_HOME, "data", "patrol-state.json"),
  patrolBrief:   resolve(ZYMAIL_HOME, "data", "patrol-briefing.json"),
  agentBrief:    resolve(ZYMAIL_HOME, "data", "agent-briefing.json"),
  patrolCard:    resolve(ZYMAIL_HOME, "data", "patrol-card.json"),
  actionItems:   resolve(ZYMAIL_HOME, "data", "action-items.json"),
  agentAnalysis: resolve(ZYMAIL_HOME, "data", "agent-analysis.json"),
  analysisInput: resolve(ZYMAIL_HOME, "data", "agent-analysis-input.json"),
  analysisScaffold: resolve(ZYMAIL_HOME, "data", "agent-analysis-scaffold.json"),
  analysisContext: resolve(ZYMAIL_HOME, 'data', 'agent-analysis-context.json'),
  analysisContextPages: resolve(ZYMAIL_HOME, 'data', 'agent-analysis-context-pages.json'),
  analysisEvidence: resolve(ZYMAIL_HOME, 'data', 'agent-analysis-evidence.json'),
  knowledgeTrustPolicy:resolve(ZYMAIL_HOME,'data','knowledge-trust-policy.json'),
  hindsightSyncState: resolve(ZYMAIL_HOME, 'data', 'hindsight-sync-state.json'),
  artifactManifest: resolve(ZYMAIL_HOME, "data", "agent-artifact-manifest.json"),
  approvalStore: resolve(ZYMAIL_HOME, "data", "approval-tokens.json"),
  automationReminder: resolve(ZYMAIL_HOME, "data", "automation-reminder.json"),
  migrationBackups: resolve(ZYMAIL_HOME, "data", "migration-backups"),
  // The activation marker lives beside the data, not inside a migration work
  // directory: every process that opens the app database has to find it without
  // knowing where the operator chose to run the migration from.
  migration:        resolve(ZYMAIL_HOME, "data", "migration"),
  migrationMarker:  resolve(ZYMAIL_HOME, "data", "migration", "activation-marker.json"),
  migrationSnapshots: resolve(ZYMAIL_HOME, "data", "migration", "snapshots"),
  entityUpdates: resolve(ZYMAIL_HOME, "data", "entity-updates.json"),
  contacts:      resolve(ZYMAIL_HOME, "data", "contacts.json"),
  backfillState: resolve(ZYMAIL_HOME, "data", "backfill-state.json"),
  feishuCard:    resolve(ZYMAIL_HOME, "data", "feishu-card.json"),
  feishuPending: resolve(ZYMAIL_HOME, "data", "feishu-pending.txt"),
  deployState:   resolve(ZYMAIL_HOME, "data", "deploy-state.json"),
  attAnalysis:   resolve(ZYMAIL_HOME, "data", "attachment-analysis.json"),
  attachments:   resolve(ZYMAIL_HOME, "data", "attachments"),
  attachmentLocks: resolve(ZYMAIL_HOME, "data", "attachment-locks"),
  attParsed:     resolve(ZYMAIL_HOME, "data", "attachments", "parsed"),
  obsidianOut:   resolve(ZYMAIL_HOME, "data", "obsidian-output"),
  obsidianArchive: resolve(ZYMAIL_HOME, "data", "obsidian-archive"),
  downloads:     resolve(ZYMAIL_HOME, "data", "downloads"),
  workspace:     resolve(ZYMAIL_HOME, "data", "workspace"),
  workspaceObjects: resolve(ZYMAIL_HOME, "data", "workspace", "objects"),
  workspaceCache: resolve(ZYMAIL_HOME, "data", "workspace", "cache"),
  workspaceExports: resolve(ZYMAIL_HOME, "data", "workspace", "exports"),
  workspaceQuarantine: resolve(ZYMAIL_HOME, "data", "workspace", "quarantine"),
  workspaceTrash: resolve(ZYMAIL_HOME, "data", "workspace", "trash"),
  workspaceTmp: resolve(ZYMAIL_HOME, "data", "workspace", "tmp"),
  searchIndexLock: resolve(ZYMAIL_HOME, "data", "search-index.lock"),
  policyRoot:     resolve(ZYMAIL_HOME, "policies"),
  policyCurrent:  resolve(ZYMAIL_HOME, "policies", "recipient-policy.json"),
  policyPointer:  resolve(ZYMAIL_HOME, "policies", "current.json"),
  profileCurrent: resolve(ZYMAIL_HOME, "policies", "product-profile.json"),
  policyVersions: resolve(ZYMAIL_HOME, "policies", "versions"),
  policyLock:     resolve(ZYMAIL_HOME, "policies", "install.lock"),

  /** Ensure all required directories exist. */
  ensure() {
    const dirs = [
      this.data,
      this.attachments,
      this.attachmentLocks,
      this.attParsed,
      this.obsidianOut,
      this.obsidianArchive,
      this.downloads,
      this.policyRoot,
      this.policyVersions,
      this.migration,
      this.migrationSnapshots,
    ];
    for (const d of dirs) mkdirSync(d, { recursive: true });
  },

  /** Create only the controlled workspace directories; never touches a Vault. */
  ensureWorkspace() {
    const dirs = [
      this.workspace,
      this.workspaceObjects,
      this.workspaceCache,
      this.workspaceExports,
      this.workspaceQuarantine,
      this.workspaceTrash,
      this.workspaceTmp,
    ];
    for (const d of dirs) mkdirSync(d, { recursive: true });
  },

  /** Publicly safe root directory descriptors for read-only agent diagnostics. */
  publicDataRoots() {
    return {
      data_root: this.data,
      attachments_root: this.attachments,
    };
  },
};
