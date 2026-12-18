import { lstat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

type ExtractedTree = {
  readonly directories: readonly string[];
  readonly files: readonly { readonly path: string }[];
};

/** Pre-admission only. No readers, leases or entrypoints exist yet. A macOS
 * scanner can still tag a freshly extracted file. Require a quiet interval
 * before the normal, single byte proof and strict seal, never after either. */
export async function prepareStaticContent(root: string, tree: ExtractedTree, signal?: AbortSignal): Promise<void> {
  const entries: [string, boolean][] = [['', true]];
  for (const path of tree.directories) entries.push([path, true]);
  for (const file of tree.files) entries.push([file.path, false]);
  const original: string[] = [];
  const inspect = async () => {
    const changes: bigint[] = [];
    for (const [index, [path, directory]] of entries.entries()) {
      signal?.throwIfAborted();
      const s = await lstat(resolve(root, path), { bigint: true });
      if (directory ? !s.isDirectory() : !s.isFile() || s.nlink !== 1n) throw new Error('invalid static entry');
      const stamp = [
        s.dev,
        s.ino,
        s.mode,
        s.uid,
        s.gid,
        s.nlink,
        s.size,
        s.mtimeNs,
        s.birthtimeNs,
        directory ? s.ctimeNs : '',
      ].join(':');
      original[index] ??= stamp;
      if (original[index] !== stamp) throw new Error('static entry replaced or modified during preparation');
      changes.push(s.ctimeNs);
    }
    return changes;
  };
  await inspect();
  await delay(1_100, undefined, { signal });
  let previous = await inspect();
  for (let attempt = 0; attempt < 3; attempt++) {
    await delay(400, undefined, { signal });
    const current = await inspect();
    if (current.every((stamp, i) => stamp === previous[i])) return;
    previous = current;
  }
  throw new Error('static assets did not settle before admission');
}
