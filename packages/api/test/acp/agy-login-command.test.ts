import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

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
