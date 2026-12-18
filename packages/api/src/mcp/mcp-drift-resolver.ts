/**
 * MCP Drift Resolver — F249
 *
 * Resolves drift issues found by mcp-drift-detector.
 * Applies sync operations: add new, remove orphans, update mismatched configs.
 *
 * Unlike skill drift resolver (which manages symlink backups), MCP drift
 * resolver is pure config-level: reads/writes capabilities.json entries.
 */

import type { CapabilitiesConfig, CapabilityEntry } from '@cat-cafe/shared';
import { withCapabilityLock, writeCapabilitiesConfig } from '../config/capabilities/capability-orchestrator.js';
import { inheritedPolicy, inheritedState, projectMcpEntry } from '../config/capabilities/mcp-inheritance.js';
import { readMcpSyncConfig } from './mcp-config-state.js';
import type { McpDriftResult, McpIssue } from './mcp-drift-detector.js';
import { computeGlobalMcpHash, extractMcpEntries } from './mcp-sync-engine.js';

// ── Types ────────────────────────────────────────────────────────────────────

/** Valid decision values for MCP drift resolution — the resolver contract. */
export const VALID_MCP_DRIFT_DECISIONS = new Set(['use-global', 'keep-project'] as const);

export interface McpDriftResolution {
  mcpId: string;
  /** use-global: overwrite with global config. keep-project: skip (user wants to keep). */
  decision: 'use-global' | 'keep-project';
}

export interface McpDriftSyncReport {
  /** MCP IDs added to project (from global-new issues). */
  added: string[];
  /** MCP IDs removed from project (from project-orphan issues). */
  removed: string[];
  /** MCP IDs whose config was updated (from config-mismatch with use-global). */
  updated: string[];
  /** MCP IDs user chose to keep (from config-mismatch with keep-project). */
  skipped: string[];
  /** New hash after resolution. */
  syncedHash: string;
}

// ── syncMcpDrift ─────────────────────────────────────────────────────────────

/**
 * Resolve MCP drift for a project (spec §6.4).
 *
 * @param projectRoot - project directory
 * @param catCafeRoot - main project (global config) directory
 * @param drift - drift result from checkMcpProject
 * @param resolutions - per-issue decisions (for config-mismatch); defaults to conflictPolicy
 * @param conflictPolicy - default decision for config-mismatch issues without explicit resolution.
 *   'use-global' (default): overwrite project config with global.
 *   'keep-project': keep project config as-is.
 *   Per-issue resolutions always take precedence over conflictPolicy.
 */
export function syncMcpDrift(
  projectRoot: string,
  catCafeRoot: string,
  drift: McpDriftResult,
  resolutions?: McpDriftResolution[],
  conflictPolicy?: 'use-global' | 'keep-project',
): Promise<McpDriftSyncReport> {
  return withCapabilityLock(projectRoot, () =>
    syncMcpDriftUnlocked(projectRoot, catCafeRoot, drift, resolutions, conflictPolicy),
  );
}

async function syncMcpDriftUnlocked(
  projectRoot: string,
  catCafeRoot: string,
  drift: McpDriftResult,
  resolutions?: McpDriftResolution[],
  conflictPolicy?: 'use-global' | 'keep-project',
): Promise<McpDriftSyncReport> {
  const added: string[] = [];
  const removed: string[] = [];
  const updated: string[] = [];
  const skipped: string[] = [];

  const resolutionMap = new Map((resolutions ?? []).map((r) => [r.mcpId, r.decision]));

  // Read configs
  const globalConfig = await readMcpSyncConfig(catCafeRoot, 'global');
  const globalMcpMap = new Map(extractMcpEntries(globalConfig).map((e) => [e.id, e]));

  const projectConfig = await readMcpSyncConfig(projectRoot, 'project');

  const inherited = inheritedPolicy(projectConfig);
  // Process each issue
  for (const issue of drift.issues) {
    switch (issue.type) {
      case 'global-new':
        resolveGlobalNew(issue, globalMcpMap, projectConfig, added, inherited);
        break;
      case 'project-orphan':
        resolveProjectOrphan(issue, projectConfig, removed);
        break;
      case 'config-mismatch':
        resolveConfigMismatch(
          issue,
          globalMcpMap,
          projectConfig,
          resolutionMap,
          updated,
          skipped,
          inherited,
          conflictPolicy,
        );
        break;
    }
  }

  // Update mcpSync state
  const globalMcpEntries = extractMcpEntries(globalConfig);
  const syncedHash = computeGlobalMcpHash(globalMcpEntries);

  projectConfig.mcpSync = {
    sourceConfigHash: syncedHash,
    lastSyncedAt: new Date().toISOString(),
    ...inheritedState(globalMcpEntries, inherited),
  };

  await writeCapabilitiesConfig(projectRoot, projectConfig);

  return { added, removed, updated, skipped, syncedHash };
}

// ── Resolvers per issue type ─────────────────────────────────────────────────

/**
 * global-new → add the global definition with its access restrictions.
 */
function resolveGlobalNew(
  issue: McpIssue,
  globalMcpMap: Map<string, CapabilityEntry>,
  projectConfig: CapabilitiesConfig,
  added: string[],
  inherited: ReturnType<typeof inheritedPolicy>,
): void {
  const globalEntry = globalMcpMap.get(issue.mcpId);
  if (!globalEntry) return;

  projectConfig.capabilities.push(projectMcpEntry(globalEntry, undefined, inherited));
  added.push(issue.mcpId);
}

/**
 * project-orphan → remove MCP entry from project.
 */
function resolveProjectOrphan(issue: McpIssue, projectConfig: CapabilitiesConfig, removed: string[]): void {
  projectConfig.capabilities = projectConfig.capabilities.filter(
    (cap) => !(cap.type === 'mcp' && cap.id === issue.mcpId),
  );
  removed.push(issue.mcpId);
}

/**
 * config-mismatch → use global or keep project based on resolution.
 * Priority: per-issue resolution > conflictPolicy > 'use-global' (hardcoded default).
 */
function resolveConfigMismatch(
  issue: McpIssue,
  globalMcpMap: Map<string, CapabilityEntry>,
  projectConfig: CapabilitiesConfig,
  resolutionMap: Map<string, 'use-global' | 'keep-project'>,
  updatedList: string[],
  skippedList: string[],
  inherited: ReturnType<typeof inheritedPolicy>,
  conflictPolicy?: 'use-global' | 'keep-project',
): void {
  const decision = resolutionMap.get(issue.mcpId) ?? conflictPolicy ?? 'use-global';

  if (decision === 'keep-project') {
    skippedList.push(issue.mcpId);
    return;
  }

  // use-global: overwrite mcpServer + clear mcpServerOverride
  const globalEntry = globalMcpMap.get(issue.mcpId);
  if (!globalEntry) return;

  const projectEntry = projectConfig.capabilities.find((cap) => cap.type === 'mcp' && cap.id === issue.mcpId);
  if (!projectEntry) return;

  const cascaded = projectConfig.mcpSync?.cascadeDisabledMcps?.includes(issue.mcpId);
  Object.assign(projectEntry, projectMcpEntry(globalEntry, projectEntry, inherited, cascaded));
  delete projectEntry.mcpServerOverride;

  updatedList.push(issue.mcpId);
}
