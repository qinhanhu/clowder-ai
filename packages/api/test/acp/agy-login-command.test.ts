import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { prepareAgyAcpLoginHome } from '../../src/scripts/agy-acp-login.js';

test('ACP prepares credential storage inside its own home and refuses unsafe keychain setup before OAuth', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'agy-acp-home-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const homes: string[] = [];
  const home = await prepareAgyAcpLoginHome(base, async ({ profileHome }) => {
    homes.push(profileHome);
  });
  assert.equal(home, join(base, 'acp'));
  assert.deepEqual(homes, [home]);
  await assert.rejects(
    prepareAgyAcpLoginHome(base, async () => {
      throw new Error('non-private keychain');
    }),
    /non-private keychain/,
  );
});

test('ACP login reads the selected project template without requiring obsolete cat-config.json', () => {
  const root = fileURLToPath(new URL('../../../../', import.meta.url));
  const home = mkdtempSync(join(tmpdir(), 'agy-login-'));
  const script = fileURLToPath(new URL('../../src/scripts/agy-acp-login.ts', import.meta.url));
  const result = spawnSync(process.execPath, ['--import', 'tsx', script, '--cat', 'no-such-member'], {
    cwd: root,
    env: {
      HOME: home,
      PATH: process.env.PATH,
      CAT_CAFE_GLOBAL_CONFIG_ROOT: home,
      CAT_CAFE_CONFIG_ROOT: home,
      LOG_DIR: join(home, 'logs'),
    },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Save the member with AGY official ACP/);
});
