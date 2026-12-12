import { lstatSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { pathsEqual } from '../../utils/project-path.js';
import {
  ensureCoreManagedMcps,
  readCapabilitiesConfigState,
  withCapabilityLock,
  writeCapabilitiesConfig,
} from './capability-orchestrator.js';
import { allowsImplicitCapabilityWrites } from './startup-cli-config.js';

// An isolated Desktop launch owns its newly created registry even when the
// binaries come from a linked checkout. This grants no migration or CLI writes.
function ownsIsolatedDesktopRegistry(projectRoot: string, binaryRoot: string, env: NodeJS.ProcessEnv) {
  const instance = env.CAT_CAFE_DESKTOP_INSTANCE_ROOT;
  if (!instance || !isAbsolute(instance) || env.CAT_CAFE_DEPLOYMENT_ID?.trim()) return false;
  const project = join(instance, 'project');
  if (
    !env.CAT_CAFE_RUNTIME_ROOT ||
    !pathsEqual(resolve(binaryRoot), resolve(env.CAT_CAFE_RUNTIME_ROOT)) ||
    ![projectRoot, env.CAT_CAFE_CONFIG_ROOT, env.CAT_CAFE_WORKSPACE_ROOT].every(
      (root) => root && isAbsolute(root) && pathsEqual(resolve(root), project),
    )
  )
    return false;
  try {
    // ServiceManager creates these directories before launching the API.
    const registry = join(project, '.cat-cafe');
    return (
      [instance, project, registry].every((dir) => lstatSync(dir).isDirectory()) &&
      !lstatSync(join(registry, 'capabilities.json'), { throwIfNoEntry: false })?.isSymbolicLink()
    );
  } catch {
    return false;
  }
}

/** Bootstrap the host-owned registry before plugins can create a sparse file.
 * Existing files remain authority, including empty, disabled or unreadable
 * configurations. This does not discover/import or rewrite native CLI configs.
 */
export async function initializeFirstRunCapabilities(
  projectRoot: string,
  binaryRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ status: 'initialized' | 'preserved' | 'read_only' | 'unreadable' }> {
  if (!allowsImplicitCapabilityWrites(env, binaryRoot) && !ownsIsolatedDesktopRegistry(projectRoot, binaryRoot, env))
    return { status: 'read_only' };
  return withCapabilityLock(projectRoot, async () => {
    const state = await readCapabilitiesConfigState(projectRoot);
    if (state.kind === 'present') return { status: 'preserved' };
    if (state.kind === 'unreadable') return { status: 'unreadable' };
    const { config } = ensureCoreManagedMcps({ version: 2, capabilities: [] }, { catCafeRepoRoot: binaryRoot });
    await writeCapabilitiesConfig(projectRoot, config);
    return { status: 'initialized' };
  });
}

/** Automatic plugin migration must not turn unknown or explicit empty state
 * into a new default registry. Existing settings remain the repair authority.
 */
export async function readImplicitStartupCapabilities(
  projectRoot: string,
  binaryRoot: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  if (!allowsImplicitCapabilityWrites(env, binaryRoot)) return null;
  const state = await readCapabilitiesConfigState(projectRoot);
  return state.kind === 'present' && state.config.capabilities.length > 0 ? state.config : null;
}
