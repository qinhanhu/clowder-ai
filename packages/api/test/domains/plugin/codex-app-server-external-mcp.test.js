import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { loadCodexFixturePackage } from '../../helpers/declared-codex-exec.js';

test('bundled Codex waits for live HTTPS tools on the current thread and rechecks the other servers', async (t) => {
  const { packageRoot } = await loadCodexFixturePackage(t);
  const { projectNativeMcp, parseMcpPolicy, readMcpInventory } = await import(
    pathToFileURL(join(packageRoot, 'src/app-server/mcp-inventory.mjs')).href
  );
  const externalHttp = ['knowledge', 'docs'].map((name) => ({ name, url: `https://${name}.example.invalid/mcp` }));
  const projection = projectNativeMcp({
    legacy: false,
    definitions: externalHttp.map(({ name, url }) => ({ name, externalHttpsUrl: url })),
    externalHttp,
  });
  const policy = parseMcpPolicy([...projection.inventory, { name: 'cat-cafe', scopedGateway: true }]);
  const threadId = 'fixture-thread';
  const catalog = (name, runtimeStatus, prefix, count) => ({
    name,
    runtimeStatus,
    tools: Object.fromEntries(Array.from({ length: count }, (_, i) => [prefix + i, {}])),
    toolsError: null,
  });
  const page = (ready, docs) => ({
    data: [
      catalog('knowledge', ready ? 'connected' : 'starting', ready ? 'live' : 'cached', 26),
      catalog('docs', 'connected', docs, 40),
      catalog('cat-cafe', 'connected', 'gateway', 1),
    ],
    nextCursor: null,
  });
  const pages = [page(false, 'old'), page(false, 'old'), page(true, 'fresh')];
  const rpc = {
    async request(method, params) {
      assert.equal(method, 'mcpServerStatus/list');
      assert.equal(params.threadId, threadId);
      return pages.shift();
    },
  };
  const result = await readMcpInventory(rpc, threadId, policy, t.signal);
  assert.equal(result.attempts, 3, result.reason);
  assert.equal(result.tools.get('knowledge').size, 26);
  assert.equal(result.tools.get('knowledge').has('live0'), true);
  assert.equal(result.tools.get('knowledge').has('cached0'), false);
  assert.equal(result.tools.get('docs').size, 40);
  assert.equal(result.tools.get('docs').has('fresh0'), true);
  assert.deepEqual(result.tools.get('cat-cafe'), new Set(['gateway0']));
});
