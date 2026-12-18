import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createWin32PrivateDirectory } from '../../../dist/config/win32-fs-security.js';
import { BUNDLED_PACKAGE_ARCHIVES } from '../../../dist/domains/plugin/bundled-package-index.js';
import { preflightPluginArchive } from '../../../dist/domains/plugin/external-runtime/archive-preflight.js';

const run = promisify(execFile);
const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'));

// Run the shipped helper, observing the exact directories passed to its CLI child.
async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agy-native-resources-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { archivePath } = BUNDLED_PACKAGE_ARCHIVES['official.agent-agy'];
  const archive = fileURLToPath(
    new URL(`../../../dist/domains/plugin/bundled-packages/${archivePath}`, import.meta.url),
  );
  const member = 'package/dist/native-helper.mjs';
  const files = await preflightPluginArchive(archive, t.signal, (path) => path === member);
  const helper = join(root, 'native-helper.mjs');
  await writeFile(helper, files.get(member));
  const workspace = join(root, 'workspace');
  const profileHome = join(root, 'profiles', 'gemini');
  const skillRoot = join(root, 'skill source');
  const runs = join(profileHome, '.cat-cafe-native-runs');
  for (const dir of [workspace, runs, join(skillRoot, 'sample')]) await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(skillRoot, 'sample', 'SKILL.md'), 'sample skill');
  for (const account of ['one', 'two']) {
    const home = join(root, account);
    const data = join(home, '.gemini', 'antigravity-cli');
    for (const dir of [home, join(home, '.gemini'), data]) {
      if (process.platform === 'win32') createWin32PrivateDirectory(dir);
      else await mkdir(dir, { mode: 0o700 });
    }
    await writeFile(
      join(data, 'antigravity-oauth-token'),
      JSON.stringify({ auth_method: 'consumer', token: { access_token: account, expiry: '2099-01-01T00:00:00Z' } }),
      { mode: 0o600 },
    );
  }
  const cli = join(root, 'cli.mjs');
  await writeFile(
    cli,
    `
    const flag = (name) => process.argv.find(arg => arg.startsWith('--' + name + '=')).slice(name.length + 3);
    const resume = process.argv.indexOf('--conversation');
    const id = resume > 0 ? process.argv[resume + 1] : crypto.randomUUID();
    console.log(JSON.stringify({ event: 'init', conversation_id: id }));
    for await (const chunk of process.stdin) {}
    console.log(JSON.stringify({ event: 'probe', id, home: process.env.HOME, config: flag('gemini_dir'), data: flag('app_data_dir') }));
  `,
  );
  return async ({
    account = 'one',
    instructions = 'original rules',
    skills = true,
    readOnly = false,
    nativeSessionId,
  } = {}) => {
    const runHome = await mkdtemp(join(runs, 'agent-launch-'));
    const input = {
      command: process.execPath,
      args: [cli],
      role: 'gemini',
      model: 'gemini-4-neon-high',
      brand: { displayName: 'Test' },
      workspace,
      profileHome,
      runHome,
      hostHome: root,
      effectGuard: 'fixture',
      instructions,
      readOnly,
      executionPreferences: { clientId: 'google' },
      fileAccount: { directory: join(root, account) },
      nativeSessionId,
      profileSettings: {
        'agyProfile.enabled': true,
        'agyProfile.carrier': 'native',
        'agyProfile.model': 'gemini-4-neon-high',
        'agyProfile.autoApprove': true,
      },
      skillMounts: skills ? [skillRoot] : [],
    };
    const file = join(runHome, 'input.json');
    await writeFile(file, JSON.stringify(input), { mode: 0o600 });
    const result = run(process.execPath, [helper, 'turn'], {
      cwd: workspace,
      env: { ...process.env, HOME: root, AGENT_ADAPTER_INPUT_FILE: file },
      signal: t.signal,
    });
    result.child.stdin.end('{}\n');
    const { stdout } = await result;
    const probe = JSON.parse(stdout.trim().split('\n').at(-1));
    assert.equal(probe.event, 'probe');
    assert.equal(probe.home, runHome);
    const config = join(probe.config, 'config');
    const resources = async (kind) => {
      const manifest = await readJson(join(config, `${kind}.json`));
      return manifest.entries.map(({ path }) => resolve(config, path));
    };
    return {
      id: probe.id,
      config,
      data: resolve(probe.config, probe.data),
      skills: await resources('skills'),
      rules: await resources('rules'),
    };
  };
}

test('successive CLI launches see stable Skills and Rules and private per-launch controls', async (t) => {
  const launch = await fixture(t);
  const a = await launch();
  const b = await launch({ nativeSessionId: a.id });
  assert.equal(a.id, b.id);
  assert.notEqual(a.config, b.config);
  assert.deepEqual(a.skills, b.skills);
  assert.deepEqual(a.rules, b.rules);
  assert.equal(await readFile(join(b.skills[0], 'sample', 'SKILL.md'), 'utf8'), 'sample skill');
  const [rule] = await readdir(b.rules[0]);
  assert.match(await readFile(join(b.rules[0], rule), 'utf8'), /original rules/);
  for (const { config } of [a, b]) {
    const entries = await readdir(config);
    assert.ok(entries.includes('hooks.json') && entries.includes('mcp_config.json'));
    assert.ok(!entries.includes('skills') && !entries.includes('rules'), 'avoid duplicate auto-discovery');
  }
});

test('concurrent launches keep account credentials and resource manifests isolated, even for one profile', async (t) => {
  const launch = await fixture(t);
  const first = await launch();
  const [a, b] = await Promise.all([launch(), launch({ account: 'two' })]);
  assert.deepEqual(first.skills, a.skills);
  assert.notDeepEqual(a.skills, b.skills);
  assert.notDeepEqual(a.rules, b.rules);
  assert.notEqual(a.data, b.data);
  assert.equal((await readJson(join(a.data, 'antigravity-oauth-token'))).token.access_token, 'one');
  assert.equal((await readJson(join(b.data, 'antigravity-oauth-token'))).token.access_token, 'two');
});

test('changed instructions, revoked skills and read-only rules never overwrite an in-flight view', async (t) => {
  const launch = await fixture(t);
  const a = await launch();
  const [b, c, d] = await Promise.all([
    launch({ instructions: 'new rules' }),
    launch({ instructions: 'new rules' }),
    launch({ readOnly: true, skills: false }),
  ]);
  assert.deepEqual(a.skills, b.skills);
  assert.deepEqual(b.rules, c.rules);
  assert.notDeepEqual(a.rules, b.rules);
  assert.notDeepEqual(b.rules, d.rules);
  assert.deepEqual(d.skills, []);
  for (const [view, pattern] of [
    [a, /original rules/],
    [b, /new rules/],
    [d, /read_only/],
  ]) {
    const [rule] = await readdir(view.rules[0]);
    assert.match(await readFile(join(view.rules[0], rule), 'utf8'), pattern);
  }
});

test('a modified private rules snapshot prevents launch and cannot be silently reused', async (t) => {
  const launch = await fixture(t);
  const view = await launch();
  const [rule] = await readdir(view.rules[0]);
  await writeFile(join(view.rules[0], rule), 'tampered');
  await assert.rejects(launch(), (error) => error.code === 1 && /launch_failed/.test(error.stdout));
});

test('a rules file with widened permissions cannot be reused', { skip: process.platform === 'win32' }, async (t) => {
  const launch = await fixture(t);
  const view = await launch();
  const [rule] = await readdir(view.rules[0]);
  await chmod(join(view.rules[0], rule), 0o644);
  await assert.rejects(launch(), (error) => error.code === 1 && /launch_failed/.test(error.stdout));
});
