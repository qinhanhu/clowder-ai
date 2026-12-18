import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, appendFile, chmod, lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { MessageStore } from '../../../src/domains/cats/services/stores/ports/MessageStore.js';
import { OfficialPluginPackageInstaller } from '../../../src/domains/plugin/official-package-installer.js';
import { createDormantPluginRuntimeComposition } from '../../../src/domains/plugin/runtime-composition.js';
import { staticEditorFixture, staticEditorManifest } from '../../plugin-static-editor.fixture.js';

const mac = { skip: process.platform !== 'darwin' };

async function label(file: string, value: string) {
  await promisify(execFile)('/usr/bin/xattr', ['-w', 'org.clowder.test.static', value, file]);
}

async function activate(t: TestContext, mutate: (file: string) => Promise<void>) {
  const fixture = await staticEditorFixture(staticEditorManifest());
  const host = createDormantPluginRuntimeComposition({
    projectRoot: fixture.root,
    messageStore: new MessageStore(),
    editorParentOrigin: 'http://localhost:4179',
  });
  t.after(async () => {
    await host.shutdown();
    await fixture.cleanup();
  });
  const packagesRoot = host.paths.packagesRoot;
  const installer = new OfficialPluginPackageInstaller({
    inventory: host.inventory,
    packagesRoot,
    catalog: [fixture.entry],
    fetchArchive: async () => fixture.bytes,
  });
  const { pluginInstanceId: id } = await installer.install(fixture.entry.catalogId, fixture.entry);
  const prepared = await host.lifecycle.prepare(id, 1);
  const initial = new Set(await readdir(packagesRoot));
  const inject = async () => {
    for (let attempt = 0; attempt < 500; attempt++) {
      const stages = (await readdir(packagesRoot)).filter((n) => n.startsWith('.runtime-stage-') && !initial.has(n));
      if (stages.length === 1) {
        const asset = join(packagesRoot, stages[0], 'ready', 'renderer', 'index.html');
        if (
          await access(asset).then(
            () => true,
            () => false,
          )
        ) {
          await delay(350);
          await mutate(asset);
          return asset;
        }
      }
      await delay(10);
    }
    throw new Error('test editor did not reach its private staging directory');
  };
  const [enabled, injection] = await Promise.allSettled([
    host.lifecycle.enable(id, prepared.lifecycleRevision),
    inject(),
  ]);
  if (injection.status === 'rejected') throw injection.reason;
  const editors = host.contentEditors;
  assert.ok(editors);
  return { enabled, file: injection.value, resolve: () => editors.resolve(id, 'docx') };
}

test('a pending macOS tag can settle before admission, but a later tag invalidates a live editor', mac, async (t) => {
  const f = await activate(t, (file) => label(file, 'first'));
  assert.equal(f.enabled.status, 'fulfilled');
  assert.ok(await f.resolve());
  await label(f.file, 'second');
  assert.equal(await f.resolve(), undefined);
});

test('an editor cannot start after staging permissions change', mac, async (t) => {
  const f = await activate(t, async (file) => {
    const before = await lstat(file);
    await chmod(file, before.mode & 0o200 ? 0o400 : 0o600);
    assert.notEqual((await lstat(file)).mode, before.mode);
  });
  assert.equal(f.enabled.status, 'rejected');
  assert.equal(await f.resolve(), undefined);
});

test('an editor cannot start after a staged asset changes bytes', mac, async (t) => {
  const f = await activate(t, (file) => appendFile(file, 'changed'));
  assert.equal(f.enabled.status, 'rejected');
  assert.equal(await f.resolve(), undefined);
});
