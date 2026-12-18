import type { CapabilitiesConfig, CapabilityEntry } from '@cat-cafe/shared';

// Keep all discovery fields together. A command without its carrier policy is not
// an equivalent MCP definition. Project access and overrides are separate.
export function mcpDefinition(entry: CapabilityEntry) {
  const enabled = entry.globalEnabled ?? entry.enabled ?? true;
  return {
    source: entry.source,
    pluginId: entry.pluginId,
    mcpServer: entry.mcpServer,
    discoveredFrom: entry.discoveredFrom,
    discoveredFromAliases: entry.discoveredFromAliases,
    sourceVariants: entry.sourceVariants,
    allowCrossCarrier: entry.allowCrossCarrier,
    enabled,
    globalEnabled: enabled,
  };
}

// Store only ownership and inherited restrictions, never credentials. Existing
// project blocks are kept separate so re-enabling a tool cannot clear them.
type Inherited = { id: string; blocked: string[]; local: string[] };
type SyncState = NonNullable<CapabilitiesConfig['mcpSync']> & { inheritedMcp?: Inherited[] };

export function inheritedPolicy(project: CapabilitiesConfig) {
  const state: SyncState | undefined = project.mcpSync;
  return new Map((state?.inheritedMcp ?? []).map((entry) => [entry.id, entry]));
}

export function projectMcpEntry(
  global: CapabilityEntry,
  local: CapabilityEntry | undefined,
  previous: ReturnType<typeof inheritedPolicy>,
  wasCascaded = false,
) {
  const prior = previous.get(global.id);
  const localBlocks = local?.blockedCats ?? prior?.local ?? [];
  const retained =
    wasCascaded && !prior ? [] : localBlocks.filter((id) => !prior?.blocked.includes(id) || prior.local.includes(id));
  const blocked = global.blockedCats ?? [];
  const definition = mcpDefinition(global);
  // In project scope even an empty blockedCats overrides the master switch.
  const blockedCats = definition.globalEnabled ? [...new Set([...blocked, ...retained])] : undefined;
  const entry: CapabilityEntry = { type: 'mcp', id: global.id, ...definition, blockedCats };
  previous.set(global.id, { id: global.id, blocked, local: retained });
  return entry;
}

export function inheritedState(entries: CapabilityEntry[], previous: ReturnType<typeof inheritedPolicy>) {
  const ids = new Set(entries.map((entry) => entry.id));
  return { inheritedMcp: [...previous.values()].filter((entry) => ids.has(entry.id)) };
}
