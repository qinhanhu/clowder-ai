import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { chromium } from 'playwright';

const source = await readFile(new URL('../../public/pdl/engine/core.js', import.meta.url), 'utf8');
const identity = source.slice(source.indexOf('function nodeId('), source.indexOf('function streamVer('));
const anchoring = source.slice(source.indexOf('const KEYED_SEL ='), source.indexOf('function streamTop()'));
const frame = await readFile(new URL('../../public/pdl/engine/frame.js', import.meta.url), 'utf8');
const streamCss = await readFile(new URL('../../public/pdl/library/css/stream.css', import.meta.url), 'utf8');
const observers =
  frame.slice(frame.indexOf('const TREE_IN ='), frame.indexOf('/* 视口附近')) +
  frame.slice(frame.indexOf('let ANCHOR_CAPTURE_BATCH'), frame.indexOf('let RENDERING ='));

async function sampleReadingPositions(kind) {
  const ordinary = kind === 'ordinary';
  const s = document.getElementById('viewport');
  const reading = s.querySelector('[data-id="reading"]');
  const changing = s.querySelector(ordinary ? '[data-id="before"]' : '[data-id="live"]');
  const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));
  const samples = [];
  await nextFrame();
  for (let i = 1; i <= 8; i++) {
    changing.style.height = `${(ordinary ? 200 : 150) + i * 60}px`;
    // Sample the previous paint before any deferred resize correction can hide a jump.
    await nextFrame();
    const y = reading.getBoundingClientRect().top - s.getBoundingClientRect().top;
    samples.push(kind === 'bottom' ? s.scrollTop : y);
  }
  return samples;
}

function readingFixture(mode) {
  const layout = mode === 'ordinary' ? '' : 'stick-end';
  const height = mode === 'whole-unit' ? 150 : 1600;
  return `<style>${streamCss} .scroll { height: 400px }</style>
    <div id="viewport" class="scroll ${layout}"><div>
      <section data-id="before" style="height:200px"></section>
      <section data-id="reading" style="height:${height}px">Reading</section>
      <section data-id="following" style="height:150px"></section>
      <section data-id="live" style="height:150px">Live</section>
    </div></div>`;
}

test('native resize anchoring preserves a tall visible unit and keeps bottom-following', async (t) => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  });
  try {
    for (const mode of ['reading', 'replaced', 'bottom', 'ordinary', 'whole-unit']) {
      await t.test(mode, async () => {
        const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
        try {
          await page.setContent(readingFixture(mode));
          await page.addScriptTag({ content: identity + anchoring + observers });
          await page.evaluate((kind) => {
            const s = document.getElementById('viewport');
            treeChanges([{ addedNodes: [s], removedNodes: [] }]);
            s.scrollTop = { bottom: 0, ordinary: 800, 'whole-unit': -200, reading: -800, replaced: -800 }[kind];
          }, mode);
          await page.waitForTimeout(100);
          const before = await page.evaluate(() => {
            const s = document.getElementById('viewport'),
              n = s.querySelector('[data-id="reading"]');
            return {
              y: n.getBoundingClientRect().top - s.getBoundingClientRect().top,
              refs: anchorTake(s).refs?.map((r) => r.id) ?? [],
            };
          });
          if (mode === 'replaced')
            await page.evaluate(() => {
              const n = document.querySelector('[data-id="reading"]');
              n.replaceWith(n.cloneNode(true));
            });
          const positions = await page.evaluate(sampleReadingPositions, mode);
          const expected = mode === 'bottom' ? 0 : before.y;
          assert.ok(
            positions.every((y) => Math.abs(y - expected) < 0.01),
            JSON.stringify({ expected, positions }),
          );
          if (mode === 'whole-unit') assert.equal(before.refs[0], 'reading', 'prefer the fully visible unit');
        } finally {
          await page.close();
        }
      });
    }
  } finally {
    await browser.close();
  }
});

async function streamLines() {
  const port = document.getElementById('stream');
  const reading = port.querySelector('[data-mid="reading"]');
  const live = port.querySelector('[data-mid="live"]');
  const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));
  const top = () => reading.getBoundingClientRect().top - port.getBoundingClientRect().top;
  port.scrollTop = -600;
  await nextFrame();
  await nextFrame();
  const start = top();
  const offsets = [];
  for (let i = 0; i < 32; i++) {
    live.append('下一行正在输出\n');
    await nextFrame();
    offsets.push(top() - start);
  }
  port.scrollTop = 0;
  await nextFrame();
  live.append('回到底部继续跟随\n');
  await nextFrame();
  return { offsets, height: live.getBoundingClientRect().height, bottom: port.scrollTop };
}

for (const scale of [1, 1.25]) {
  test(`streaming fractional lines holds the reading position at device scale ${scale}`, async () => {
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
      args: [`--force-device-scale-factor=${scale}`],
    });
    try {
      // Emulating a viewport overrides the native scroll grid used by Chromium.
      const page = await browser.newPage({ viewport: null });
      await page.setContent(`<style>${streamCss}
        #stream { height: 400px }
        .stream-inner { display: flex; flex-direction: column }
        [data-mid="live"] { font: 15px/1.75 sans-serif; white-space: pre }
      </style>`);
      await page.addScriptTag({ content: identity + anchoring + observers });
      await page.evaluate(() => {
        document.body.innerHTML = `<div id="stream" class="scroll stick-end"><div class="stream-inner">
          <div data-stream="chat">
            <div data-mid="reading" style="height:1600px">Reading</div>
            <div data-mid="live"></div>
          </div>
        </div></div>`;
      });
      const { offsets, height, bottom } = await page.evaluate(streamLines);
      assert.ok(height > 800, 'streamed text must actually grow');
      assert.equal(bottom, 0);
      assert.ok(
        offsets.every((dy) => Math.abs(dy) < 0.01),
        JSON.stringify(offsets),
      );
    } finally {
      await browser.close();
    }
  });
}
