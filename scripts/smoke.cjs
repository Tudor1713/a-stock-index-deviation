const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright');

const file = path.resolve(__dirname, '../index.html');
const html = fs.readFileSync(file, 'utf8');
const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)];
const main = scripts.find(m => !m[1].trim())[2];
const seed = JSON.parse(scripts.find(m => m[1].includes('id="ds-indexdev"'))[2]);
const codes = ['sh000001', 'sz399001', 'sz399006', 'sh000688'];
const allowed = url => /^https:\/\/(?:web\.)?ifzq\.gtimg\.cn\/appstock\/app\/fqkline\/get\?/.test(url);
const live = process.argv.includes('--live');
new vm.Script(main);
assert.equal(scripts.filter(m => /application\/json/.test(m[1])).length, 1);
assert(!/<script[^>]*\bsrc=|<link[^>]*\brel=["']stylesheet/.test(html));
assert(!/[A-Z]:\\(?:Users|Documents)|C:\/Users\//.test(html));
for (const marker of ['const Direct', 'fuyao.aicubes.cn', 'X-api-key', 'FinchData', 'SnapSync', 'WatchSync', 'trade-review-document']) {
  assert(!main.includes(marker), `Removed dependency found: ${marker}`);
}

// Synthetic bars exist only in this test's intercepted responses.
const bars = Array.from({ length: 300 }, (_, i) => {
  const day = new Date(Date.UTC(2009, 8, 1 + i)).toISOString().slice(0, 10);
  const close = 1000 + i * 2 + Math.sin(i / 15) * 250;
  return [day, String(close), String(close), String(close * 1.02), String(close * 0.98)];
});

(async () => {
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.INDEX_DEV_CHROME_PATH ? { executablePath: process.env.INDEX_DEV_CHROME_PATH } : {}),
  });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1100 }, locale: 'zh-CN', timezoneId: 'Asia/Shanghai' });
    if (!live) {
      const at = Date.parse(seed.generatedAt.replaceAll('/', '-').replace(' ', 'T') + ':00+08:00') + 2000;
      await context.addInitScript(at => {
        const RealDate = Date;
        window.__testClock = at;
        window.Date = class extends RealDate {
          constructor(...args) { super(...(args.length ? args : [window.__testClock])); }
          static now() { return window.__testClock; }
        };
      }, at);
    }
    let phase = 'offline';
    const requests = [], errors = [];
    await context.route('**/*', route => {
      const url = route.request().url();
      if (/^(file:|data:|blob:)/.test(url)) return route.continue();
      requests.push(url);
      if (!allowed(url)) return route.abort();
      if (live) return route.continue();
      const param = new URL(url).searchParams.get('param');
      const code = param.split(',')[0];
      if (phase === 'offline' || (phase === 'partial' && param.startsWith('sh000001,day,2009-09-01'))) return route.abort();
      return route.fulfill({
        status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' },
        body: JSON.stringify({ data: { [code]: { day: param.includes('2009-09-01') ? bars : [] } } }),
      });
    });
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(pathToFileURL(file).href);
    await page.waitForFunction(() => Hub.get('indexDev')?.indexes?.length === 4 && !devState.busy, null, { timeout: 180000 });
    const regs = await page.evaluate(() => ({ modules: Modules.map(x => x.id), requests: [...Hub.requests.keys()], datasets: [...Hub.datasets.keys()] }));
    assert.deepEqual(regs, { modules: ['idxdev'], requests: ['index-dev-bars'], datasets: ['indexDev'] });
    assert.equal(await page.locator('.crumb').count(), 0);
    if (!live) assert.deepEqual(await page.evaluate(() => Hub.get('indexDev')), seed);

    if (live) {
      requests.length = 0;
      await page.getByRole('button', { name: '更新数据', exact: true }).click();
      await page.waitForFunction(() => !BoardBusy.has('idxdev') && !devState.busy, null, { timeout: 180000 });
      assert.equal(await page.locator('#board-state').innerText(), '已更新');
      const data = await page.evaluate(() => Hub.get('indexDev'));
      assert(data.indexes.every(x => x.series?.length && !x.stale && !x.err));
      assert(requests.length >= 20);
      console.log(`PASS live: ${data.tradeDate}, ${requests.length} requests`);
    } else {
      let cases = 0;
      for (const code of codes) {
        await page.getByRole('group', { name: '指数', exact: true }).getByRole('button', { name: seed.indexes.find(x => x.code === code).name, exact: true }).click();
        for (const mode of ['first', 'daily']) {
          await page.getByRole('group', { name: '计数口径', exact: true }).getByRole('button', { name: mode === 'first' ? '首次触及' : '每日样本', exact: true }).click();
          for (const bucket of ['u10', 'u15', 'u20', 'd10', 'd15', 'd20']) {
            await page.locator(`tr[aria-label^="${bucket[0] === 'u' ? '向上 ≥ +' : '向下 ≤ −'}${bucket.slice(1)}%"]`).click();
            assert.deepEqual(await page.evaluate(() => [devState.ix, devState.mode, devState.bucket]), [code, mode, bucket]);
            cases++;
          }
        }
      }
      await page.locator('#theme-btn').click();
      await page.locator('#theme-btn').click();
      await page.locator('#sync-btn').click();
      assert((await page.locator('#sync-panel').innerText()).includes('唯一外部来源'));
      assert.equal(await page.locator('#sync-panel input').count(), 0);
      await page.keyboard.press('Escape');
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(350);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

      phase = 'success';
      await page.evaluate(() => { window.__testClock += 1000; return runBoardRefresh(moduleById('idxdev')); });
      const complete = await page.evaluate(() => Hub.get('indexDev'));
      assert(complete.indexes.every(x => !x.stale && !x.err && x.series?.length));
      const expectedMA = bars.slice(-60).reduce((sum, x) => sum + Number(x[2]), 0) / 60;
      assert(Math.abs(complete.indexes[0].ma - expectedMA) < 0.011);
      assert.equal(complete.indexes[0].last, bars.at(-1)[0]);
      phase = 'partial';
      await page.evaluate(() => { window.__testClock += 1000; return runBoardRefresh(moduleById('idxdev')); });
      const partial = await page.evaluate(() => Hub.get('indexDev'));
      assert(partial.indexes[0].stale);
      assert.deepEqual(partial.indexes[0].series, complete.indexes[0].series);
      assert(partial.indexes.slice(1).every(x => !x.stale && !x.err));
      phase = 'offline';
      await page.evaluate(() => { window.__testClock += 1000; return runBoardRefresh(moduleById('idxdev')); });
      assert.deepEqual(await page.evaluate(() => Hub.get('indexDev')), partial);
      assert.match(await page.locator('#board-state').innerText(), /更新失败/);
      await page.waitForFunction(async () => (await Store.all()).some(x => x.key === 'indexDev'));
      await page.reload();
      await page.locator('.dev-card').first().waitFor();
      assert.equal(await page.evaluate(() => Hub.get('indexDev').indexes.length), 4);
      console.log(`PASS offline: ${cases} combinations, source panel, mobile, refresh, partial failure, total failure, reload`);
    }
    assert(requests.every(allowed), 'Unexpected external data source');
    // A local viewer may deny History writes. Even a retired bookmark must
    // still open a usable default view from the bundled snapshot.
    const restricted = await context.newPage();
    restricted.on('pageerror', error => errors.push(error.message));
    await restricted.route(/^https?:/, route => route.abort());
    await restricted.addInitScript(() => {
      history.replaceState = () => { throw new DOMException('blocked', 'SecurityError'); };
    });
    await restricted.goto(page.url().split('#')[0] + '#/retired');
    await restricted.locator('.dev-card').first().waitFor({ timeout: 8000 });
    await restricted.close();
    console.log('PASS retired bookmark with restricted local history');
    assert.deepEqual(errors, []);
    console.log('PASS source allowlist and zero browser script errors');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
