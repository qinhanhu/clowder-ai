/**
 * MCP Sync Engine — F249: syncMcpProject reconciles project MCP config with global.
 *
 * Unlike skill sync (which manages symlinks), MCP sync is pure config-level:
 * copies MCP entries from global → project capabilities.json, respecting
 * blockedCats and mcpServerOverride.
 */

import { createHash } from 'node:crypto';
import type { CapabilitiesConfig, CapabilityEntry } from '@cat-cafe/shared';
import { withCapabilityLock, writeCapabilitiesConfig } from '../config/capabilities/capability-orchestrator.js';
import {
  inheritedPolicy,
  inheritedState,
  mcpDefinition,
  projectMcpEntry,
} from '../config/capabilities/mcp-inheritance.js';
import { readMcpSyncConfig } from './mcp-config-state.js';

// ── Types ────────────────────────────────────────────────────────────────────

export interface SyncMcpProjectOptions {
  /** Global MCP entries (pre-read by caller to avoid redundant I/O in syncAll). */
  globalMcpEntries?: CapabilityEntry[];
  /** MCP IDs that should be cascade-disabled (including future members). */
  cascadeDisabledMcps?: ReadonlySet<string>;
}

export interface SyncMcpProjectResult {
  /** MCP IDs newly added to the project. */
  added: string[];
  /** MCP IDs removed from the project (orphans). */
  removed: string[];
  /** MCP IDs whose config was updated (global changed, no override). */
  updated: string[];
  /** MCP IDs skipped because project has mcpServerOverride. */
  skipped: string[];
  /** Hash of global MCP config at sync time. */
  syncedHash: string;
}

// ── Canonical JSON ──────────────────────────────────────────────────────────

/**
 * JSON.stringify with sorted keys (recursive) for deterministic hashing.
 * Avoids false config-mismatch when object key order differs.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, val) => {
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      return Object.keys(val)
        .sort()
        .reduce<Record<string, unknown>>((sorted, k) => {
          sorted[k] = (val as Record<string, unknown>)[k];
          return sorted;
        }, {});
    }
    return val;
  });
}

// ── Hash ─────────────────────────────────────────────────────────────────────

/**
 * Compute a hash over the global MCP config for drift detection.
 * Deterministic: sorts entries by id, hashes id + mcpServer fields.
 */
export function computeGlobalMcpHash(globalMcpEntries: CapabilityEntry[]): string {
  const hash = createHash('sha256');
  const sorted = [...globalMcpEntries].sort((a, b) => a.id.localeCompare(b.id));
  for (const entry of sorted) {
    hash.update(entry.id);
    hash.update(canonicalJson(mcpDefinition(entry)));
    hash.update(canonicalJson(entry.blockedCats ?? []));
  }
  return hash.digest('hex').slice(0, 16);
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Extract MCP-type entries from a capabilities config. */
export function extractMcpEntries(config: CapabilitiesConfig | null): CapabilityEntry[] {
  return config?.capabilities.filter((cap) => cap.type === 'mcp') ?? [];
}

// ── syncMcpProject ───────────────────────────────────────────────────────────

/**
 * Sync MCP config from global to a single project.
 *
 * Flow (spec §9.1):
 *   1. withCapabilityLock(projectRoot) for mutual exclusion
 *   2. Read global + project capabilities.json
 *   3. Diff: new / removed / config-updated entries
 *   4. Skip entries with mcpServerOverride (project customization)
 *   5. Write updated project capabilities.json
 *   6. Update mcpSync state
 */
export function syncMcpProject(
  projectRoot: string,
  catCafeRoot: string,
  opts?: SyncMcpProjectOptions,
): Promise<SyncMcpProjectResult> {
  return withCapabilityLock(projectRoot, () => syncMcpProjectUnlocked(projectRoot, catCafeRoot, opts));
}

async function syncMcpProjectUnlocked(
  projectRoot: string,
  catCafeRoot: string,
  opts?: SyncMcpProjectOptions,
): Promise<SyncMcpProjectResult> {
  const added: string[] = [];
  const removed: string[] = [];
  const updated: string[] = [];
  const skipped: string[] = [];

  // 1. Read global MCP entries (from caller or fresh read)
  const globalMcpEntries = opts?.globalMcpEntries ?? extractMcpEntries(await readMcpSyncConfig(catCafeRoot, 'global'));
  const globalMcpMap = new Map(globalMcpEntries.map((e) => [e.id, e]));
  const syncedHash = computeGlobalMcpHash(globalMcpEntries);

  // 2. Read project config (create minimal if missing)
  const projectConfig = await readMcpSyncConfig(projectRoot, 'project');

  const projectMcpMap = new Map<string, CapabilityEntry>();
  for (const cap of projectConfig.capabilities) {
    if (cap.type === 'mcp') projectMcpMap.set(cap.id, cap);
  }

  const inherited = inheritedPolicy(projectConfig);
  const prevCascade = new Set(projectConfig.mcpSync?.cascadeDisabledMcps ?? []);

  // 4. Process: add new, update changed, track skipped
  for (const [mcpId, globalEntry] of globalMcpMap) {
    const projectEntry = projectMcpMap.get(mcpId);

    if (projectEntry?.mcpServerOverride) {
      skipped.push(mcpId);
      continue;
    }
    const source = opts?.cascadeDisabledMcps?.has(mcpId) ? { ...globalEntry, globalEnabled: false } : globalEntry;
    const next = projectMcpEntry(source, projectEntry, inherited, prevCascade.has(mcpId));
    if (!projectEntry) {
      added.push(mcpId);
      projectConfig.capabilities.push(next);
    } else {
      const before = canonicalJson(projectEntry);
      Object.assign(projectEntry, next);
      if (before !== canonicalJson(projectEntry)) updated.push(mcpId);
    }
  }

  for (const [mcpId, projectEntry] of projectMcpMap) {
    if (
      !globalMcpMap.has(mcpId) &&
      !projectEntry.mcpServerOverride &&
      (projectEntry.source !== 'external' || inherited.has(mcpId))
    ) {
      removed.push(mcpId);
      projectConfig.capabilities = projectConfig.capabilities.filter(
        (cap) => !(cap.type === 'mcp' && cap.id === mcpId),
      );
    }
  }

  // 6. Update mcpSync state
  projectConfig.mcpSync = {
    sourceConfigHash: syncedHash,
    lastSyncedAt: new Date().toISOString(),
    ...inheritedState(globalMcpEntries, inherited),
  };

  // 7. Write
  await writeCapabilitiesConfig(projectRoot, projectConfig);

  return { added, removed, updated, skipped, syncedHash };
}
