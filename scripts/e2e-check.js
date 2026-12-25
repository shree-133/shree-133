// End-to-end check of the SingSync AI UI in headless Chromium.
// Usage: node e2e.js [baseUrl] [screenshotDir]
const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer-core');

const BASE = process.argv[2] || 'http://127.0.0.1:8000';
const SHOTS = process.argv[3] || './shots';
fs.mkdirSync(SHOTS, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function clickButton(page, text) {
  const ok = await page.evaluate((t) => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.trim().includes(t) && !b.disabled);
    if (!btn) return false;
    btn.click();
    return true;
  }, text);
  if (!ok) throw new Error(`button not found or disabled: ${text}`);
}

async function indicators(page) {
  return page.evaluate(() =>
    [...document.querySelectorAll('.indicator')].map((el) => ({
      label: el.querySelector('.ind-label').textContent,
      value: el.querySelector('.ind-value').textContent,
      sub: el.querySelector('.ind-sub').textContent,
    })),
  );
}

(async () => {
  const browser = await puppeteer.launch({
    executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/local/bin/chromium',
    headless: 'new',
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
      '--mute-audio',
    ],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 360, height: 800, deviceScaleFactor: 2, isMobile: true, hasTouch: true });

  const consoleErrors = [];
  const pageErrors = [];
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') consoleErrors.push(`[${m.type()}] ${m.text()}`);
  });
  page.on('pageerror', (e) => pageErrors.push(String(e)));

  const result = {};
  await page.goto(BASE, { waitUntil: 'networkidle0', timeout: 60000 });
  await sleep(800);
  result.title = await page.title();
  await page.screenshot({ path: path.join(SHOTS, '01-idle.png'), fullPage: true });

  // ---------- demo mode ----------
  await clickButton(page, 'Try demo melody');
  await sleep(2500);
  await page.screenshot({ path: path.join(SHOTS, '02-demo-start.png'), fullPage: true });

  const timeline = [];
  for (let i = 0; i < 8; i++) {
    await sleep(2000);
    timeline.push({ t: (i + 1) * 2 + 2.5, ind: await indicators(page), dbg: await page.evaluate(() => window.__singsyncDebug?.()) });
  }
  result.demoTimeline = timeline.map((e) => ({
    t: e.t,
    key: e.ind[0].value,
    tempo: e.ind[1].value,
    pitch: e.ind[2].value,
    latency: e.ind[3].value,
    enginePlaying: e.dbg?.enginePlaying,
    engineBpm: e.dbg?.engineBpm,
    detectedKey: e.dbg?.detectedKey,
    singing: e.dbg?.singing,
    pausing: e.dbg?.pausing,
  }));
  await page.screenshot({ path: path.join(SHOTS, '03-demo-playing.png'), fullPage: true });

  // ---------- pause / resume ----------
  await clickButton(page, 'Pause');
  await sleep(600);
  result.pausedStatus = await page.evaluate(() => document.querySelector('.status-pill').textContent.trim());
  await clickButton(page, 'Resume');
  await sleep(1200);
  result.resumedStatus = await page.evaluate(() => document.querySelector('.status-pill').textContent.trim());

  // ---------- recording ----------
  await clickButton(page, '● Record');
  await sleep(4000);
  await clickButton(page, 'Stop recording');
  await sleep(1200);
  const rec = await page.evaluate(async () => {
    const audio = document.querySelector('audio.player');
    if (!audio) return { ok: false };
    const buf = await (await fetch(audio.src)).arrayBuffer();
    const bytes = new Uint8Array(buf);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return { ok: true, size: bytes.length, b64: btoa(bin) };
  });
  result.recording = { ok: rec.ok, size: rec.size };
  if (rec.ok) fs.writeFileSync('./e2e-recording.webm', Buffer.from(rec.b64, 'base64'));
  await page.screenshot({ path: path.join(SHOTS, '04-recorded.png'), fullPage: true });

  // ---------- studio mode ----------
  await clickButton(page, 'Build arrangement');
  await sleep(2500);
  result.studio = await page.evaluate(() => document.querySelector('.studio-out')?.textContent.trim() || null);
  await page.screenshot({ path: path.join(SHOTS, '05-studio.png'), fullPage: true });
  await clickButton(page, '▶ Play');
  await sleep(800);
  result.studioPlaying = await page.evaluate(() => [...document.querySelectorAll('button')].some((b) => b.textContent.includes('■ Stop')));

  // ---------- stop session ----------
  await clickButton(page, 'Stop');
  await sleep(1000);
  result.afterStop = await page.evaluate(() => document.querySelector('.status-pill').textContent.trim());
  await page.screenshot({ path: path.join(SHOTS, '06-stopped.png'), fullPage: true });

  // ---------- microphone (fake device) ----------
  await clickButton(page, 'Start Singing');
  await sleep(6000);
  result.micStatus = await page.evaluate(() => document.querySelector('.status-pill').textContent.trim());
  result.micIndicators = await indicators(page);
  result.micDebug = await page.evaluate(() => window.__singsyncDebug?.());
  await page.screenshot({ path: path.join(SHOTS, '07-mic.png'), fullPage: true });
  await clickButton(page, 'Stop');
  await sleep(500);

  // ---------- narrow viewport check ----------
  await page.setViewport({ width: 320, height: 700, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  await sleep(400);
  result.overflow320 = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  await page.screenshot({ path: path.join(SHOTS, '08-narrow.png'), fullPage: true });

  result.consoleErrors = consoleErrors;
  result.pageErrors = pageErrors;
  console.log(JSON.stringify(result, null, 1));
  await browser.close();
})().catch((e) => {
  console.error('E2E FAILED', e);
  process.exit(1);
});
