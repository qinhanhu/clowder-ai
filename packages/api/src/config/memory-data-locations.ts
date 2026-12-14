import { lstat, opendir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export interface MemoryDataLocations {
  readonly dataDir: string;
  readonly eventDbPath: string;
  readonly globalDbPath: string;
  readonly globalKnowledge?: {
    readonly ownerUserId: string;
    readonly skillsRoot: string;
    readonly memoryRoot: string;
  };
  readonly tasteProjectRoot?: string;
  readonly tasteOwnerUserId?: string;
  readonly diaryOwnerUserId?: string;
  readonly tastePublisherName?: string;
  readonly projectIndex?: {
    readonly homeProjectPath?: string;
    readonly docsRoot: string;
    readonly displayName?: string;
    readonly ownerUserId: string;
    readonly publishedRoot?: string;
    readonly transcriptDataDir?: string;
    readonly excludes?: string[];
  };
}

export function resolveMemoryDataLocations(config: {
  sqlitePath?: string;
  dataDir?: string;
  globalDbPath?: string;
}): MemoryDataLocations {
  const dataDir = resolve(config.dataDir ?? join(homedir(), '.cat-cafe'));
  const sqlitePath = config.sqlitePath ?? 'evidence.sqlite';
  const eventPath =
    process.env.EVENT_MEMORY_DB ??
    (sqlitePath === ':memory:' ? ':memory:' : join(dirname(resolve(sqlitePath)), 'event-memory.sqlite'));
  const globalPath = config.globalDbPath ?? process.env.GLOBAL_KNOWLEDGE_DB ?? join(dataDir, 'global_knowledge.sqlite');
  return {
    dataDir,
    eventDbPath: eventPath === ':memory:' ? eventPath : resolve(eventPath),
    globalDbPath: globalPath === ':memory:' ? globalPath : resolve(globalPath),
  };
}

// The memory worker creates empty projection directories on first run, but opens
// a global database only if it already exists. Preserve errors and existing data.
async function hasProjectionInput(path: string, ignoreEmptyDirectory = false): Promise<boolean> {
  try {
    const entry = await lstat(path);
    if (!ignoreEmptyDirectory || !entry.isDirectory()) return true;
    const directory = await opendir(path);
    try {
      return (await directory.read()) !== null;
    } finally {
      await directory.close();
    }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

/** Don't request the optional global rebuild for a new, project-only installation. */
export async function activeMemoryDataLocations(
  data: MemoryDataLocations | undefined,
  pluginDataPath: string,
): Promise<MemoryDataLocations | undefined> {
  if (!data?.globalKnowledge || data.globalDbPath !== join(data.dataDir, 'global_knowledge.sqlite')) return data;
  const { globalKnowledge, ...projectData } = data;
  if (await hasProjectionInput(data.globalDbPath)) return data;
  const inputs = await Promise.all([
    hasProjectionInput(join(pluginDataPath, 'global_knowledge.sqlite')),
    hasProjectionInput(globalKnowledge.skillsRoot),
    hasProjectionInput(globalKnowledge.memoryRoot),
    ...[data.dataDir, pluginDataPath].flatMap((base) => [
      hasProjectionInput(join(base, 'distilled-truths'), true),
      hasProjectionInput(join(base, 'library', 'domain-personal-memory'), true),
    ]),
  ]);
  return inputs.some(Boolean) ? data : projectData;
}
