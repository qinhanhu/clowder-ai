import { createHash } from 'node:crypto';
import type { McpServerDescriptor } from '@cat-cafe/shared';

const EXTERNAL_NAME_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
const RESERVED_NAMES = new Set([
  'cat-cafe',
  'codex_app',
  'codex_apps',
  'cua_repl',
  'magpie-artifacts',
  'magpie-memory',
  'node_repl',
]);
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0', '::', '[::]']);

export interface NativeExternalHttpDefinition {
  readonly name: string;
  readonly externalHttpsUrl?: string;
  readonly nativeDisabled?: true;
}

export interface AdmittedExternalHttpServer {
  readonly name: string;
  readonly url: string;
}

export function isValidExternalHttpsServerName(name: string): boolean {
  return (
    EXTERNAL_NAME_PATTERN.test(name) &&
    !RESERVED_NAMES.has(name) &&
    !name.startsWith('cat-cafe-') &&
    !name.startsWith('plugin__')
  );
}

/**
 * Normalize and validate an external HTTPS MCP endpoint.
 * Rejects non-HTTPS, credentials, fragments, loopback/unspecified hosts, and the Host API origin.
 */
export function normalizeExternalHttpsUrl(raw: unknown, forbiddenOrigin?: string): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash) return undefined;
  const host = parsed.hostname.toLowerCase();
  if (!host || LOOPBACK_HOSTS.has(host) || host.endsWith('.localhost')) return undefined;
  if (forbiddenOrigin) {
    try {
      if (parsed.origin === new URL(forbiddenOrigin).origin) return undefined;
    } catch {
      // Ignore invalid forbiddenOrigin; loopback check still holds.
    }
  }
  return parsed.href;
}

function matchExternalHttpServer<
  T extends McpServerDescriptor & { readonly catCafe?: boolean; readonly plugin?: boolean },
>(
  server: T,
  nativeByName: ReadonlyMap<string, NativeExternalHttpDefinition>,
  forbiddenOrigin?: string,
): AdmittedExternalHttpServer | undefined {
  if (
    !server.enabled ||
    server.source !== 'external' ||
    server.catCafe ||
    server.plugin ||
    server.transport !== 'streamableHttp' ||
    !isValidExternalHttpsServerName(server.name) ||
    server.command ||
    (server.args && server.args.length > 0) ||
    server.env !== undefined ||
    server.resolver !== undefined ||
    server.workingDir !== undefined ||
    (server.headers !== undefined && Object.keys(server.headers).length > 0)
  )
    return undefined;

  const url = normalizeExternalHttpsUrl(server.url, forbiddenOrigin);
  if (!url) return undefined;

  const native = nativeByName.get(server.name);
  if (!native || native.nativeDisabled || !native.externalHttpsUrl) return undefined;
  const nativeUrl = normalizeExternalHttpsUrl(native.externalHttpsUrl, forbiddenOrigin);
  if (!nativeUrl || nativeUrl !== url) return undefined;

  return { name: server.name, url };
}

function externalHttpFingerprint(admitted: readonly AdmittedExternalHttpServer[], cwd: string): string {
  const canonical = [...admitted].sort((a, b) => a.name.localeCompare(b.name)).map(({ name, url }) => [name, url]);
  return createHash('sha256')
    .update(JSON.stringify([process.platform === 'darwin' ? cwd : cwd.toLowerCase(), canonical]))
    .digest('hex');
}

/**
 * Admit only external HTTPS MCP servers that are explicitly enabled in Clowder AI and match
 * an identical, credential-free HTTPS entry in the user's native Codex config.
 * Unmatched or malformed external entries stay in `remainingServers` so Host gateway validation fails closed.
 */
export function admitCodexExternalHttpServers<
  T extends McpServerDescriptor & { readonly catCafe?: boolean; readonly plugin?: boolean },
>(
  servers: readonly T[],
  nativeDefinitions: readonly NativeExternalHttpDefinition[],
  cwd: string,
  forbiddenOrigin?: string,
) {
  const nativeByName = new Map(nativeDefinitions.map((def) => [def.name, def]));
  const admitted: AdmittedExternalHttpServer[] = [];
  const remainingServers: T[] = [];
  const seenNames = new Set<string>();

  for (const server of servers) {
    const matched = matchExternalHttpServer(server, nativeByName, forbiddenOrigin);
    if (matched && !seenNames.has(matched.name)) {
      seenNames.add(matched.name);
      admitted.push(matched);
    } else {
      remainingServers.push(server);
    }
  }

  if (admitted.length === 0) {
    return {
      admitted: [] as readonly AdmittedExternalHttpServer[],
      remainingServers,
      grant: undefined,
    };
  }

  const fingerprint = externalHttpFingerprint(admitted, cwd);
  return {
    admitted: admitted as readonly AdmittedExternalHttpServer[],
    remainingServers,
    grant: {
      admitted: admitted as readonly AdmittedExternalHttpServer[],
      fingerprint,
      isCurrent(currentServers: readonly T[], currentDefinitions: readonly NativeExternalHttpDefinition[]): boolean {
        const currentNative = new Map(currentDefinitions.map((def) => [def.name, def]));
        const currentAdmitted: AdmittedExternalHttpServer[] = [];
        for (const server of currentServers) {
          const matched = matchExternalHttpServer(server, currentNative, forbiddenOrigin);
          if (matched) currentAdmitted.push(matched);
        }
        return (
          currentAdmitted.length === admitted.length && externalHttpFingerprint(currentAdmitted, cwd) === fingerprint
        );
      },
    },
  };
}
