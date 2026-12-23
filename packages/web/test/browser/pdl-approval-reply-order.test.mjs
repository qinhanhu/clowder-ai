import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import 'tsx';
import { findFreePort, stopServer, waitForPage } from './_harness.mjs';
import { createChatProofApi, CURRENT_THREAD as threadId } from './fixtures/f322-chat-real-page-data.mjs';
import { createNextDevTestEnvironment } from './next-dev-test-environment.mjs';

const web = fileURLToPath(new URL('../..', import.meta.url));
const catId = 'codex-astra';
const invocationId = 'approval-turn';
const interactionId = 'approval-check';
const blockId = `runtime-interaction:${interactionId}`;
const before = '先核实当前工作区。';
const progress = '审批后继续检查文件。';
const failure = 'AGY 工具调用未获批准，本轮未完成。';

function conversation() {
  const now = Date.now() - 5000;
  const from = { kind: 'agent', catId };
  const provider = { providerId: 'agy-native', method: 'session/request_permission', requestId: 'check-status' };
  const cardRef = { threadId, messageId: 'approval', blockId };
  const record = {
    request: {
      version: 1,
      kind: 'approval',
      interactionId,
      provider,
      createdAt: now + 2,
      owner: { threadId, catId, invocationId, userId: 'owner-proof' },
      title: 'AGY 请求执行 run_command',
      description: JSON.stringify({ args: { CommandLine: 'git status -sb' } }),
      decisions: [
        { id: 'allow_once', label: '允许本次执行', outcome: 'accept' },
        { id: 'reject_once', label: '拒绝', outcome: 'decline' },
      ],
    },
    source: { kind: 'provider_request', provider },
    returnBinding: { kind: 'provider_waiter' },
    status: 'pending',
    hostEpoch: 'test',
    revision: 1,
    cardRef,
    updatedAt: now + 2,
  };
  const reply = {
    id: 'reply',
    threadId,
    catId,
    from,
    content: before,
    origin: 'stream',
    timestamp: now + 1,
    extra: { stream: { invocationId: 'parent', turnInvocationId: invocationId } },
    lifecycle: {
      kind: 'response',
      orderKey: `${now + 1}:reply`,
      invocationId,
      targetId: catId,
      startedAt: now + 1,
      inputEntryIds: ['input-entry'],
      inputMessageIds: ['input'],
      status: 'processing',
    },
  };
  const card = {
    id: cardRef.messageId,
    threadId,
    catId,
    from,
    content: record.request.title,
    timestamp: now + 2,
    extra: { runtimeInteractionCard: { version: 1, interactionId, blockId, requestKind: 'approval' } },
  };
  const receipt = {
    id: 'receipt',
    threadId,
    from: { kind: 'system', service: 'approval-hub' },
    content: '本次已批准',
    timestamp: now + 3,
    source: {
      connector: 'approval-hub',
      label: 'Host 审批结果回执',
      icon: '📋',
      meta: {
        presentation: 'system_notice',
        approvalDecisionReceipt: {
          v: 1,
          kind: 'approval_decision_receipt',
          producerId: 'F306',
          canonicalProposalId: interactionId,
          resolution: 'accepted',
          approvalCardRef: { threadId, messageId: card.id },
          requesterCatId: catId,
          decidedAt: now + 3,
          decidedBy: 'owner-proof',
        },
      },
    },
  };
  // The storage order never changes. Only the actual page can put the same reply after the receipt.
  const messages = [
    {
      id: 'input',
      threadId,
      from: { kind: 'user', userId: 'owner-proof' },
      content: `检查工作区\n\n${'此前的检查记录。\n\n'.repeat(25)}`,
      timestamp: now,
    },
    reply,
    card,
  ];
  return {
    record,
    reply,
    messages,
    receipt,
    approve(body) {
      assert.equal(record.status, 'pending');
      assert.deepEqual(body, { cardRef, response: { kind: 'decision', decisionId: 'allow_once' } });
      record.status = 'answered';
      record.revision++;
      record.updatedAt = now + 3;
      record.terminal = { status: 'answered', reasonCode: 'answered', settledAt: now + 3, response: body.response };
      messages.push(receipt);
    },
    advance(failed) {
      reply.content = [before, progress, ...(failed ? [failure] : [])].join('\n\n');
      reply.timelineOrderAt = now + (failed ? 5 : 4);
      if (failed)
        Object.assign(reply.lifecycle, { status: 'failed', reason: 'native_permission_denied', completedAt: now + 5 });
    },
  };
}

// Simulate the transport only. Socket.IO, the store, history hydration, PDL and button handlers are real.
async function attachRoom(page) {
  let wire;
  const joined = Promise.withResolvers();
  await page.routeWebSocket('**/socket.io/**', (socket) => {
    const sid = 'approval-fixture';
    socket.send(`0${JSON.stringify({ sid, upgrades: [], pingInterval: 60000, pingTimeout: 30000 })}`);
    socket.onMessage((packet) => {
      const text = String(packet);
      if (text.startsWith('40')) socket.send(`40${JSON.stringify({ sid })}`);
      if (!text.startsWith('42')) return;
      const start = text.indexOf('[');
      const [event, room] = JSON.parse(text.slice(start));
      if (event !== 'join_room') return;
      const ack = { ok: true, room };
      if (room === `thread:${threadId}`) {
        wire = socket;
        joined.resolve();
        ack.joinId = 'approval-join';
        socket.send(`42${JSON.stringify(['response_stream_replay', { threadId, joinId: ack.joinId, responses: [] }])}`);
      }
      const id = text.slice(2, start);
      if (id) socket.send(`43${id}${JSON.stringify([ack])}`);
    });
  });
  return async (event, message) => {
    await joined.promise;
    wire.send(`42${JSON.stringify([event, { threadId, message }])}`);
  };
}

function serveApi(fixture, flow, packages, theme, request, url) {
  const api = `/api/runtime-interactions/${interactionId}`;
  const send = (json) => ({ json });
  // The general fixture also creates a queued placeholder, which would take up a history slot.
  if (url.pathname.endsWith('/queue')) return send({ queue: [] });
  if (url.pathname === '/api/config/console-themes') return send({ themes: { active: 'sys:1', customs: [] } });
  if (url.pathname === '/api/console-themes/packages') return send({ packages });
  if (url.pathname === '/api/console-themes/packages/default') return send(theme);
  if (url.pathname === '/api/messages' && request.method() === 'GET' && url.searchParams.get('threadId') === threadId)
    return send({ messages: flow.messages, hasMore: false });
  if (url.pathname === api && request.method() === 'GET') return send({ interaction: flow.record });
  if (url.pathname === `${api}/respond` && request.method() === 'POST') {
    flow.approve(request.postDataJSON());
    return send({ interaction: flow.record });
  }
  return fixture.respond(request, url) ?? { status: 404, body: '{}' };
}

const row = '#stream [data-stream] > [data-mid]';
async function checkReply(page, expected) {
  const reply = page.locator(`${row}[data-mid="reply"]`);
  await reply.getByText(expected, { exact: true }).waitFor();
  await page.waitForFunction(
    (selector) => {
      const ids = [...document.querySelectorAll(selector)].map((el) => el.dataset.mid);
      return ids.join(',') === 'input,approval,receipt,reply';
    },
    row,
    { timeout: 5000 },
  );
  const bounds = await page.evaluate(
    ({ row, expected }) => {
      const port = document.querySelector('#stream');
      const stream = port.getBoundingClientRect();
      const receipt = document.querySelector(`${row}[data-mid="receipt"]`).getBoundingClientRect();
      const reply = document.querySelector(`${row}[data-mid="reply"]`);
      const part = [...reply.querySelectorAll('p')].find((node) => node.textContent.trim() === expected);
      return {
        top: stream.top,
        bottom: stream.bottom,
        overflow: port.scrollHeight - port.clientHeight,
        scrollTop: port.scrollTop,
        receiptBottom: receipt.bottom,
        replyTop: reply.getBoundingClientRect().top,
        textTop: part.getBoundingClientRect().top,
        textBottom: part.getBoundingClientRect().bottom,
      };
    },
    { row, expected },
  );
  assert.ok(bounds.replyTop >= bounds.receiptBottom - 1, JSON.stringify(bounds));
  assert.ok(bounds.overflow > 0, 'exercise a real scrolling timeline');
  assert.ok(bounds.textTop >= bounds.top - 1 && bounds.textBottom <= bounds.bottom + 1, JSON.stringify(bounds));
  const text = await reply.innerText();
  assert.ok(text.includes(before) && text.includes(progress));
}

test(
  'PDL keeps progress and failure on the same visible reply after approval, including after reload',
  { timeout: 900_000 },
  async (t) => {
    const { listPackages, readPackage, themeRoots } = await import(
      '../../../api/src/domains/console-themes/packages.ts'
    );
    const env = await createNextDevTestEnvironment('approval-reply');
    const port = await findFreePort();
    const origin = `http://127.0.0.1:${port}`;
    const server = spawn(
      process.execPath,
      [path.join(web, 'node_modules/next/dist/bin/next'), 'dev', '-H', '127.0.0.1', '-p', String(port)],
      { cwd: web, env: env.env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const output = [];
    for (const stream of [server.stdout, server.stderr]) stream.on('data', (chunk) => output.push(chunk.toString()));
    let browser;
    t.after(async () => {
      await browser?.close();
      await stopServer(server);
      await env.cleanup();
    });
    const themes = themeRoots(env.distDirPath, path.join(web, 'public/pdl/themes'));
    const packages = await listPackages(themes);
    const theme = await readPackage(themes, 'default');
    const address = `${origin}/thread/${threadId}`;
    await waitForPage(address, server, output, { timeoutMs: 600_000 });
    browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    });
    const context = await browser.newContext({ viewport: { width: 1400, height: 760 }, serviceWorkers: 'block' });
    const fixture = createChatProofApi(Date.now(), false, true);
    const flow = conversation();
    await context.route('**/*', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin && url.origin !== env.env.NEXT_PUBLIC_API_URL) return route.abort();
      const path = url.pathname;
      if (!path.startsWith('/api/')) return url.origin === origin ? route.continue() : route.abort();
      const headers = { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true' };
      if (request.method() === 'OPTIONS')
        return route.fulfill({
          status: 204,
          headers: {
            ...headers,
            'access-control-allow-headers': request.headers()['access-control-request-headers'] ?? '',
            'access-control-allow-methods': 'GET, POST',
          },
        });
      const response = serveApi(fixture, flow, packages, theme, request, url);
      return route.fulfill({ ...response, headers: { ...response.headers, ...headers } });
    });
    const page = await context.newPage();
    const emit = await attachRoom(page);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    try {
      await page.goto(address, { waitUntil: 'domcontentloaded' });
      const button = page
        .locator(`${row}[data-mid="approval"] [data-act="runtimeRespond"]`)
        .filter({ hasText: '允许本次执行' });
      await button.waitFor({ timeout: 100_000 });
      assert.deepEqual(await page.locator(row).evaluateAll((rows) => rows.map((node) => node.dataset.mid)), [
        'input',
        'reply',
        'approval',
      ]);
      await page.locator(`${row}[data-mid="reply"]`).getByText(before, { exact: true }).waitFor();
      await button.click();
      await button.waitFor({ state: 'detached' });
      assert.equal(flow.record.status, 'answered');
      await emit('connector_message', flow.receipt);
      flow.advance(false);
      await emit('message_snapshot_updated', flow.reply);
      await checkReply(page, progress);
      flow.advance(true);
      await emit('message_snapshot_updated', flow.reply);
      await checkReply(page, failure);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await checkReply(page, failure);
      // A cold page has the receipt in its initial ten rows but the card is just outside them.
      const later = Array.from({ length: 9 }, (_, i) => ({
        ...flow.messages[0],
        id: `later-${i}`,
        content: `后续消息 ${i}\n\n${'已完成。\n\n'.repeat(12)}`,
        timestamp: flow.receipt.timestamp + 100 + i,
      }));
      flow.messages.push(...later);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.locator(`${row}[data-mid="later-8"]`).waitFor();
      await page.locator(`${row}[data-mid="reply"]`).getByText(failure, { exact: true }).waitFor();
      assert.deepEqual(await page.locator(row).evaluateAll((rows) => rows.map((node) => node.dataset.mid)), [
        'reply',
        ...later.map((message) => message.id),
      ]);
      assert.deepEqual(errors, []);
    } catch (error) {
      t.diagnostic(
        JSON.stringify({
          errors,
          rows: await page.locator(row).allTextContents(),
          server: output.join('').slice(-800),
        }),
      );
      throw error;
    }
  },
);
