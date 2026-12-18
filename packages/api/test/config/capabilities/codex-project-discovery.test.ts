import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync as saveFile } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { resolveMemberMcp } from '../../../src/config/capabilities/agent-mcp/resolved-member-mcp.js';
import {
  captureInvocationMcpSources,
  readInvocationMcpConfig,
} from '../../../src/config/capabilities/invoke-mcp-config.js';

import { checkMcpProject } from '../../../src/mcp/mcp-drift-detector.js';
import { syncMcpDrift } from '../../../src/mcp/mcp-drift-resolver.js';
import { syncMcpAll } from '../../../src/mcp/mcp-sync-all.js';
import { syncMcpProject } from '../../../src/mcp/mcp-sync-engine.js';

test('Codex sync replaces stale copies, preserves project restrictions and requires trusted discovery', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'repl-discovery-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  const catId = 'repl-test';
  catRegistry.register(catId, { clientId: 'openai' } as Parameters<typeof catRegistry.register>[1]);
  const server = { command: '/fixture/node_repl', args: [], env: { TEST: 'frozen' } };
  const copy = { type: 'mcp', id: 'node_repl', source: 'external', enabled: true, mcpServer: server };
  const globalEntry = { ...copy, discoveredFrom: 'codex' };
  function save(dir: string, ...capabilities: unknown[]) {
    mkdirSync(join(dir, '.cat-cafe'), { recursive: true });
    saveFile(
      join(dir, '.cat-cafe/capabilities.json'),
      JSON.stringify({ version: 2, capabilities, mcpSync: { sourceConfigHash: 'old' } }),
    );
  }
  async function resolve() {
    const result = await resolveMemberMcp({ binaryRoot: root, workingDirectory: project, catId });
    assert.equal(result.resolved, true);
    return result.servers.find((s) => s.name === 'node_repl' && s.enabled);
  }
  save(root, globalEntry);
  save(project, { ...copy, blockedCats: [] });
  const snapshot = await captureInvocationMcpSources(resolve);
  assert.equal(snapshot.value?.enabled, true);
  assert.equal(snapshot.value?.legacyCodexDiscovery, true);
  assert.equal(snapshot.isCurrent(), true);
  save(root, copy);
  assert.equal(snapshot.isCurrent(), false);
  assert.equal((await resolve())?.legacyCodexDiscovery, undefined);
  save(root, globalEntry);
  save(project, { ...copy, mcpServer: { ...server, args: ['stale'] } });
  assert.equal((await resolve())?.legacyCodexDiscovery, undefined);
  assert.equal((await resolve())?.args[0], 'stale');
  await syncMcpProject(project, root);
  assert.deepEqual((await resolve())?.args, []);
  assert.equal((await resolve())?.legacyCodexDiscovery, true);
  save(project, { ...copy, mcpServerOverride: server });
  await syncMcpProject(project, root);
  assert.equal((await resolve())?.legacyCodexDiscovery, undefined);
  save(project, { ...copy, blockedCats: [catId] });
  await syncMcpProject(project, root);
  assert.equal(await resolve(), undefined);
  save(project);
  save(root, { ...globalEntry, globalEnabled: false });
  await syncMcpProject(project, root);
  assert.equal(await resolve(), undefined);
  save(root, { ...globalEntry, blockedCats: [catId] });
  await syncMcpProject(project, root);
  assert.equal(await resolve(), undefined);
});

test('sync and drift repair carry the complete global source policy and preserve local tools and skills', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-inherit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'workspace');
  const file = (base: string) => join(base, '.cat-cafe/capabilities.json');
  for (const base of [root, project]) mkdirSync(join(base, '.cat-cafe'), { recursive: true });
  const save = (base: string, capabilities: unknown[]) =>
    saveFile(file(base), JSON.stringify({ version: 2, capabilities }));
  const server = { command: 'tool', args: [] };
  const globalEntry = {
    type: 'mcp',
    id: 'tool',
    enabled: true,
    source: 'external',
    mcpServer: server,
    discoveredFrom: 'codex',
    discoveredFromAliases: ['claude'],
    sourceVariants: [{ discoveredFrom: 'codex', enabled: false, mcpServer: server }],
  };
  const local = { type: 'mcp', id: 'local', enabled: true, globalEnabled: true, source: 'external', mcpServer: server };
  const skill = { type: 'skill', id: 'skill', enabled: true, globalEnabled: true, source: 'external' };
  save(root, [globalEntry]);
  save(project, [skill, local]);
  const effective = () => readInvocationMcpConfig(root, project).config?.capabilities ?? [];
  await syncMcpProject(project, root);
  assert.equal(effective().find((c) => c.id === 'tool')?.discoveredFrom, 'codex');
  const disk = () => JSON.parse(readFileSync(file(project), 'utf8')).capabilities;
  assert.deepEqual(disk().find((c: { id: string }) => c.id === 'tool').sourceVariants, globalEntry.sourceVariants);
  save(root, [{ ...globalEntry, discoveredFrom: 'gemini', sourceVariants: undefined }]);
  const drift = await checkMcpProject(project, root);
  assert.equal(drift.summary.mismatch, 1);
  await syncMcpDrift(project, root, drift);
  assert.equal(disk().find((c: { id: string }) => c.id === 'tool').discoveredFrom, 'gemini');
  assert.equal((await checkMcpProject(project, root)).summary.mismatch, 0);
  save(root, []);
  await syncMcpProject(project, root);
  assert.deepEqual(
    effective()
      .map((c) => c.id)
      .sort(),
    ['local', 'skill'],
  );
  assert.deepEqual(disk(), [skill, local]);
});

test('all-project sync handles new, old and overridden projects and preserves local blocks', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'mcp-projects-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const [host, fresh, old, custom] = ['host', 'new', 'old', 'custom'].map((dir) => join(base, dir));
  for (const dir of [host, fresh, old, custom]) mkdirSync(join(dir, '.cat-cafe'), { recursive: true });
  const file = (dir: string) => join(dir, '.cat-cafe/capabilities.json');
  const save = (dir: string, entry: object) =>
    saveFile(file(dir), JSON.stringify({ version: 2, capabilities: [entry] }));
  const load = (dir: string) => JSON.parse(readFileSync(file(dir), 'utf8')).capabilities[0];
  const entries = [fresh, old, custom].map((projectPath) => ({ projectPath }));
  saveFile(join(host, '.cat-cafe/governance-registry.json'), JSON.stringify({ entries }));
  const entry = {
    id: 'node_repl',
    source: 'external',
    type: 'mcp',
    enabled: true,
    mcpServer: { command: '/fixture/node_repl', args: [] },
  };
  const global = { ...entry, discoveredFrom: 'codex' };
  save(host, { ...global, blockedCats: ['global-block'] });
  save(old, { ...entry, blockedCats: ['project-block'] });
  save(custom, { ...entry, mcpServerOverride: { command: 'custom', args: [] } });
  assert.deepEqual((await syncMcpAll(host)).summary, { synced: 3, skipped: 0 });
  for (const dir of [fresh, old]) assert.equal(load(dir).discoveredFrom, 'codex');
  assert.deepEqual(load(old).blockedCats, ['global-block', 'project-block']);
  save(host, { ...global, globalEnabled: false });
  await syncMcpAll(host);
  assert.equal(load(old).globalEnabled, false);
  assert.equal(load(old).blockedCats, undefined);
  save(host, global);
  await syncMcpAll(host);
  assert.deepEqual(load(old).blockedCats, ['project-block']);
  assert.deepEqual(load(fresh).blockedCats, []);
  assert.equal(load(custom).mcpServerOverride.command, 'custom');
  assert.deepEqual((await syncMcpProject(old, host)).updated, []);
});
