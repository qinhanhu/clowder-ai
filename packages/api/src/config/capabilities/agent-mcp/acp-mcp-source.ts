import type { AcpMcpServer } from '../../../domains/cats/services/agents/providers/acp/types.js';
import { resolveBinaryRoot, resolveClientIdForCat } from '../capability-orchestrator.js';
import { isMcpCommandCompatibleWithProvider } from '../codex-bundled-mcp.js';
import { assertMappedCapabilitySource, resolveInvokeCapabilityRoot } from '../invoke-capability-root.js';
import { readInvocationMcpConfig } from '../invoke-mcp-config.js';
import { isRetiredHostMcpDescriptor } from '../mcp-constants.js';
import { captureSessionMcpServers } from './acp-mcp-materialization.js';
import { resolveAcpMcpServers, resolveDisabledServerIds, resolveUserProjectMcpServers } from './acp-mcp-resolver.js';

/** Share source admission between normal turns and the definition-only check. */
export async function captureAcpMcpSources(input: {
  projectRoot: string;
  catId: string;
  mcpSupport: boolean;
  mcpWhitelist: readonly string[] | null;
  userProjectRoot?: string;
  legacyServers?: AcpMcpServer[];
}) {
  const { projectRoot, catId, mcpSupport, mcpWhitelist, userProjectRoot } = input;
  const binaryRoot = resolveBinaryRoot(projectRoot);
  const clientId = resolveClientIdForCat(catId);
  let servers: AcpMcpServer[];
  if (!mcpSupport) servers = [];
  else if (mcpWhitelist !== null) {
    const capabilitiesRoot = await resolveInvokeCapabilityRoot(binaryRoot);
    const { config, configSourceRoot, accessScope } = readInvocationMcpConfig(capabilitiesRoot, userProjectRoot);
    assertMappedCapabilitySource(config !== null, binaryRoot, capabilitiesRoot);
    const disabled = resolveDisabledServerIds(projectRoot, catId, config, { accessScope });
    servers = await resolveAcpMcpServers(projectRoot, [...mcpWhitelist], {
      mcpSupport,
      disabledServerIds: disabled,
      catId,
      capabilitiesConfig: config,
      configSourceRoot,
      accessScope,
    });
  } else {
    servers = (input.legacyServers ?? []).filter((server) => {
      if (!('command' in server)) return true;
      const env = Object.fromEntries(server.env.map(({ name, value }) => [name, value]));
      return isMcpCommandCompatibleWithProvider({ ...server, env }, clientId, { projectRoot });
    });
  }
  if (mcpSupport && userProjectRoot && userProjectRoot !== projectRoot) {
    const names = new Set(servers.map((server) => server.name));
    servers = [...servers, ...resolveUserProjectMcpServers(userProjectRoot, names, clientId)];
  }
  return captureSessionMcpServers(
    servers.filter((server) => !('command' in server && isRetiredHostMcpDescriptor(server.name, server, binaryRoot))),
  );
}
