import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import type { Thread } from '../src/domains/cats/services/stores/ports/ThreadStore.js';
import { memoryPageReadRoutes } from '../src/routes/memory-page-read.js';
import type { RecallStatsReader } from '../src/routes/memory-recall-stats.js';

test('Recall waits for a pending restart only on a validated owner request and rechecks the session', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  let revoked = false;
  let revokeOnWait = false;
  let disconnect = false;
  let abortRead: () => void;
  let cancelled = false;
  let rejectWait = false;
  let waits = 0;
  let reads = 0;
  app.addHook('preHandler', async (request) => {
    request.sessionUserId = request.headers['x-user'] === 'other' ? 'other' : 'owner';
    abortRead = () => request.raw.emit('aborted');
    request.assertSessionCurrent = () => {
      if (revoked) throw new Error('session changed');
    };
  });
  await app.register(memoryPageReadRoutes, {
    ownerUserId: 'owner',
    waitForRecallStartup: async (signal) => {
      waits++;
      signal.throwIfAborted();
      await Promise.resolve();
      if (revokeOnWait) revoked = true;
      if (disconnect) {
        abortRead();
        cancelled = signal.aborted;
      }
      if (rejectWait) throw new Error('startup cancelled');
    },
    recallProvider: {
      async attempt() {
        reads++;
        if (!waits) return { status: 'failed', effect: 'not_started' };
        return {
          status: 'returned',
          value: {
            days: 0,
            from: 0,
            to: Date.now(),
            readStatus: 'ready',
            records: [],
            replies: [],
            replyCursors: {},
            next: null,
          },
        };
      },
    },
  });
  const url = '/api/memory/recall?days=0&threadId=mine';
  assert.equal((await app.inject({ url, headers: { 'x-user': 'other' } })).statusCode, 403);
  assert.equal((await app.inject(url + '&limit=101')).statusCode, 400);
  assert.equal(waits, 0);
  assert.equal((await app.inject(url)).statusCode, 200);
  assert.equal(waits, 1);
  revokeOnWait = true;
  assert.equal((await app.inject(url)).statusCode, 503);
  revokeOnWait = false;
  revoked = false;
  disconnect = true;
  assert.equal((await app.inject(url)).statusCode, 503);
  assert.equal(cancelled, true);
  disconnect = false;
  rejectWait = true;
  assert.equal((await app.inject(url)).statusCode, 503);
  assert.equal(reads, 1);
});

test('Recall stats passes only canonically revalidated threads and the exact requested window to memory', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const reads: Parameters<RecallStatsReader>[0][] = [];
  const batchReads: string[][] = [];
  const own = {
    id: 'own',
    title: 'Owner thread',
    projectPath: '',
    createdBy: 'owner',
    participants: [],
    lastActiveAt: 0,
    createdAt: 0,
  } satisfies Thread;
  const threads = new Map<string, Thread | null>([
    ['own', own],
    ['foreign', { ...own, id: 'foreign', createdBy: 'other-owner', title: 'Unrelated private title' }],
    ['missing', null],
    ['deleted', { ...own, id: 'deleted', deletedAt: 1 }],
    ['system', { ...own, id: 'system', createdBy: 'system' }],
  ]);
  const rows = [{ source: 'pull', surface: 'search', presented: 4, inspected: 2, used: 1 }] as const;
  let active = true;
  app.addHook('preHandler', async (request) => {
    request.sessionUserId = request.headers['x-test-session'] as string | undefined;
  });
  await app.register(memoryPageReadRoutes, {
    ownerUserId: 'owner',
    recallSources: {
      threadStore: {
        list: async () => [...threads.keys(), 'own'].map((id) => ({ ...own, id })),
        get: () => {
          throw new Error('unexpected per-thread recovery');
        },
        getMany: async (ids, options) => {
          assert.equal(options?.recoverMissing, false);
          batchReads.push([...ids]);
          return new Map(ids.map((id) => [id, threads.get(id) ?? null]));
        },
      },
    },
    readRecallStats: async (input) => {
      reads.push(input);
      if (!active) throw new Error('plugin stopped');
      return [...rows];
    },
  });

  const url = '/api/memory/recall/stats?days=14';
  const headers = { 'x-test-session': 'owner' };
  assert.equal((await app.inject({ url })).statusCode, 401);
  assert.equal((await app.inject({ url, headers: { 'x-cat-cafe-user': 'owner' } })).statusCode, 401);
  assert.equal((await app.inject({ url, headers: { 'x-test-session': 'other-owner' } })).statusCode, 403);
  assert.deepEqual(reads, []);
  assert.deepEqual(batchReads, []);
  const response = await app.inject({ url, headers });
  assert.equal(response.statusCode, 200, response.body);
  const body = response.json();
  assert.equal(body.days, 14);
  assert.deepEqual(body.rows, rows);
  assert.equal(body.to - body.from, 14 * 86400000);
  assert.deepEqual(reads, [{ from: body.from, to: body.to, threadIds: ['own', 'system'] }]);
  assert.deepEqual(batchReads, [['own', 'foreign', 'missing', 'deleted', 'system']]);
  assert.equal(response.body.includes('Unrelated private title'), false);

  active = false;
  assert.equal((await app.inject({ url, headers })).statusCode, 503);
  for (const days of ['0', '8']) {
    assert.equal((await app.inject({ url: '/api/memory/recall/stats?days=' + days, headers })).statusCode, 400);
  }
});

test('Recall stays mounted for a valid owner without the plugin and rejects malformed filters', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  app.addHook('preHandler', async (request) => {
    request.sessionUserId = 'owner';
  });
  await app.register(memoryPageReadRoutes, { ownerUserId: 'owner' });
  assert.equal((await app.inject('/api/memory/recall')).statusCode, 503);
  assert.equal((await app.inject('/api/memory/recall/stats')).statusCode, 503);
  for (const query of ['days=8', 'source=other', 'limit=0', 'limit=101', 'catId=', 'threadId=', 'cursor=garbage']) {
    assert.equal((await app.inject('/api/memory/recall?' + query)).statusCode, 400, query);
  }
});
