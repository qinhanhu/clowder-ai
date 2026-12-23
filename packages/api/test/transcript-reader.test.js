/**
 * TranscriptReader Tests
 * F24 Phase D: Read sealed session transcripts from disk.
 *
 * Uses TranscriptWriter to create test fixtures, then reads back.
 */

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

describe('TranscriptReader', () => {
  let tmpDir;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'transcript-reader-test-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  async function loadModules() {
    const { TranscriptWriter } = await import('../dist/domains/cats/services/session/TranscriptWriter.js');
    const { TranscriptReader } = await import('../dist/domains/cats/services/session/TranscriptReader.js');
    return { TranscriptWriter, TranscriptReader };
  }

  const SESSION_INFO = {
    sessionId: 'sess-abc',
    threadId: 'thread-1',
    catId: 'opus',
    cliSessionId: 'cli-123',
    seq: 0,
  };

  async function createFixtureSession(modules, overrides = {}) {
    const { TranscriptWriter, TranscriptReader } = modules;
    const writer = new TranscriptWriter({ dataDir: tmpDir });
    const reader = new TranscriptReader({ dataDir: tmpDir });
    const session = { ...SESSION_INFO, ...overrides };

    // Write some events
    writer.appendEvent(session, {
      type: 'assistant',
      content: [{ type: 'text', text: 'Hello, I am opus!' }],
    });
    writer.appendEvent(session, {
      type: 'user',
      content: [{ type: 'text', text: 'Please edit the file' }],
    });
    writer.appendEvent(session, {
      type: 'tool_use',
      name: 'Edit',
      input: { file_path: '/src/app.ts' },
    });
    writer.appendEvent(session, {
      type: 'tool_result',
      content: 'File edited successfully',
    });
    writer.appendEvent(session, {
      type: 'assistant',
      content: [{ type: 'text', text: 'Done editing the file!' }],
    });

    await writer.flush(session, { createdAt: 1000, sealedAt: 2000 });

    return { writer, reader, session };
  }

  describe('readEvents()', () => {
    test('reads all events from sealed session', async () => {
      const modules = await loadModules();
      const { reader } = await createFixtureSession(modules);

      const result = await reader.readEvents('sess-abc', 'thread-1', 'opus');
      assert.equal(result.events.length, 5);
      assert.equal(result.total, 5);
      assert.equal(result.events[0].eventNo, 0);
      assert.equal(result.events[4].eventNo, 4);
    });

    test('supports cursor-based pagination', async () => {
      const modules = await loadModules();
      const { reader } = await createFixtureSession(modules);

      // Read first 2
      const page1 = await reader.readEvents('sess-abc', 'thread-1', 'opus', undefined, 2);
      assert.equal(page1.events.length, 2);
      assert.ok(page1.nextCursor, 'Should have next cursor');

      // Read next 2 from cursor
      const page2 = await reader.readEvents('sess-abc', 'thread-1', 'opus', page1.nextCursor, 2);
      assert.equal(page2.events.length, 2);
      assert.ok(page2.nextCursor);

      // Read remaining
      const page3 = await reader.readEvents('sess-abc', 'thread-1', 'opus', page2.nextCursor, 10);
      assert.equal(page3.events.length, 1);
      assert.equal(page3.nextCursor, undefined); // No more events
    });

    test('returns empty for nonexistent session', async () => {
      const modules = await loadModules();
      const reader = new modules.TranscriptReader({ dataDir: tmpDir });

      const result = await reader.readEvents('nonexistent', 'thread-1', 'opus');
      assert.equal(result.events.length, 0);
      assert.equal(result.total, 0);
    });
  });

  describe('large sealed archives', () => {
    async function archive() {
      const { TranscriptReader } = await loadModules();
      const reader = new TranscriptReader({ dataDir: tmpDir });
      const args = ['sess-abc', 'thread-1', 'opus'];
      const dir = reader.getSessionDir(args[1], args[2], args[0]);
      await mkdir(dir, { recursive: true });
      const offsets = [];
      let text = '';
      for (let eventNo = 0; eventNo < 300; eventNo++) {
        if (eventNo % 100 === 0) offsets.push(Buffer.byteLength(text));
        text += `${JSON.stringify({
          v: 1,
          t: eventNo,
          threadId: args[1],
          catId: args[2],
          sessionId: args[0],
          eventNo,
          event: { type: 'text', content: '归档🐱'.repeat(100) },
        })}\n`;
      }
      await writeFile(join(dir, 'events.jsonl'), text);
      const index = { v: 1, eventCount: 300, stride: 100, offsets };
      const saveIndex = () => writeFile(join(dir, 'index.json'), JSON.stringify(index));
      await saveIndex();
      return { reader, args, index, saveIndex };
    }

    test('an expired seal hook cannot crash the host after returning a partial page', async () => {
      const { reader, args } = await archive();
      const hook = new AbortController();
      const signal = AbortSignal.any([hook.signal, AbortSignal.timeout(5000)]);
      const first = await reader.readEvents(...args, undefined, 5, signal, true);
      assert.equal(first.nextCursor.eventNo, 5);
      hook.abort(new DOMException('seal deadline', 'TimeoutError'));
      // A late stream error used to escape the already-resolved read on the next I/O tick.
      const next = await reader.readEvents(...args, first.nextCursor, 5);
      assert.deepEqual(
        next.events.map((row) => row.eventNo),
        [5, 6, 7, 8, 9],
      );
    });

    test('cancelling a scan while a visitor is running stops delivery and preserves the error', async () => {
      const { reader, args } = await archive();
      const controller = new AbortController();
      const reason = new Error('visitor cancelled');
      let visited = 0;
      await assert.rejects(
        reader.scanEvents(
          ...args,
          () => {
            visited++;
            controller.abort(reason);
          },
          controller.signal,
        ),
        (error) => error === reason,
      );
      assert.equal(visited, 1);
    });

    test('deep pages keep UTF-8 coordinates and fall back if the sparse index is stale', async () => {
      const { reader, args, index, saveIndex } = await archive();
      for (const offset of [index.offsets[2], index.offsets[1], 9999999, index.offsets[1] + 2]) {
        index.offsets[2] = offset;
        await saveIndex();
        const page = await reader.readEvents(...args, { eventNo: 297 }, 4);
        assert.deepEqual(
          page.events.map((row) => row.eventNo),
          [297, 298, 299],
        );
        assert.equal(page.events[0].event.content, '归档🐱'.repeat(100));
        assert.equal(page.total, 300);
        assert.equal(page.nextCursor, undefined);
      }
    });
  });

  describe('readDigest()', () => {
    test('reads extractive digest', async () => {
      const modules = await loadModules();
      const { reader } = await createFixtureSession(modules);

      const digest = await reader.readDigest('sess-abc', 'thread-1', 'opus');
      assert.ok(digest);
      assert.equal(digest.v, 1);
      assert.equal(digest.sessionId, 'sess-abc');
      assert.equal(digest.catId, 'opus');
    });

    test('returns null for nonexistent digest', async () => {
      const modules = await loadModules();
      const reader = new modules.TranscriptReader({ dataDir: tmpDir });

      const digest = await reader.readDigest('nonexistent', 'thread-1', 'opus');
      assert.equal(digest, null);
    });
  });

  describe('search()', () => {
    test('finds events matching query', async () => {
      const modules = await loadModules();
      const { reader } = await createFixtureSession(modules);

      const hits = await reader.search('thread-1', 'opus');
      assert.ok(hits.length > 0, 'Should find at least one hit');
    });

    test('finds digest matching query', async () => {
      const modules = await loadModules();
      const { reader } = await createFixtureSession(modules);

      // The digest contains tool names like "Edit"
      const hits = await reader.search('thread-1', 'Edit', { scope: 'digests' });
      assert.ok(hits.length > 0);
      assert.equal(hits[0].kind, 'digest');
    });

    test('finds events matching query in transcripts scope', async () => {
      const modules = await loadModules();
      const { reader } = await createFixtureSession(modules);

      const hits = await reader.search('thread-1', 'Hello', { scope: 'transcripts' });
      assert.ok(hits.length > 0);
      assert.equal(hits[0].kind, 'event');
    });

    test('respects limit', async () => {
      const modules = await loadModules();
      const { reader } = await createFixtureSession(modules);

      const hits = await reader.search('thread-1', 'opus', { limit: 1 });
      assert.ok(hits.length <= 1);
    });

    test('returns empty for no match', async () => {
      const modules = await loadModules();
      const { reader } = await createFixtureSession(modules);

      const hits = await reader.search('thread-1', 'xyzzy_nonexistent_string');
      assert.equal(hits.length, 0);
    });

    test('filters by catId', async () => {
      const modules = await loadModules();
      const { reader } = await createFixtureSession(modules);

      // Search for codex sessions (none exist)
      const hits = await reader.search('thread-1', 'opus', { cats: ['codex'] });
      assert.equal(hits.length, 0);
    });
  });

  describe('pending reseal', () => {
    let reader;
    let directory;
    const { sessionId, threadId, catId } = SESSION_INFO;
    const match = 'latest-reseal-match';

    beforeEach(async () => {
      const fixture = await createFixtureSession(await loadModules());
      reader = fixture.reader;
      directory = reader.getSessionDir(threadId, catId, sessionId);
      for (let i = 0; i < 60; i++) {
        fixture.writer.appendEvent(
          SESSION_INFO,
          { type: 'text', content: i === 59 ? match : 'x'.repeat(2048) },
          'late',
        );
      }
      await fixture.writer.drainPendingWrites(sessionId);
      // A reseal staged its digest but could not replace the previous events.jsonl.
      await writeFile(join(directory, '.seal-pending'), '');
      await writeFile(join(directory, 'digest.extractive.json'), JSON.stringify({ seq: 0, summary: match }));
    });

    test('search returns the live suffix hit with its logical pointer and hides the staged digest', async () => {
      const hits = await reader.search(threadId, match);
      assert.deepEqual(
        hits.map(({ kind, pointer }) => [kind, pointer]),
        [['event', { eventNo: 64, invocationId: 'late' }]],
      );
      assert.deepEqual(await reader.search(threadId, match, { scope: 'digests' }), []);
    });

    test('scan visits the published prefix and live suffix in order, preserving cancellation', async () => {
      const visited = [];
      const result = await reader.scanEvents(sessionId, threadId, catId, (evt) => {
        visited.push(evt.eventNo);
        if (evt.eventNo === 64) assert.equal(evt.event.content, match);
      });
      assert.deepEqual(result, { present: true, eventCount: 65 });
      assert.deepEqual(
        visited,
        Array.from({ length: 65 }, (_, index) => index),
      );

      const controller = new AbortController();
      let delivered = 0;
      await assert.rejects(
        reader.scanEvents(
          sessionId,
          threadId,
          catId,
          () => {
            delivered++;
            controller.abort(new Error('stop visiting'));
          },
          controller.signal,
        ),
        /stop visiting/,
      );
      assert.equal(delivered, 1);
    });
  });

  describe('hasTranscript()', () => {
    test('returns true for existing transcript', async () => {
      const modules = await loadModules();
      const { reader } = await createFixtureSession(modules);

      const exists = await reader.hasTranscript('sess-abc', 'thread-1', 'opus');
      assert.equal(exists, true);
    });

    test('returns false for nonexistent transcript', async () => {
      const modules = await loadModules();
      const reader = new modules.TranscriptReader({ dataDir: tmpDir });

      const exists = await reader.hasTranscript('nonexistent', 'thread-1', 'opus');
      assert.equal(exists, false);
    });
  });
});
