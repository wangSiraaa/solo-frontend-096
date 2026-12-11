/**
 * test/path-perf.mjs — 三条核验路径之三：首屏体量 / 切机堆内存 / 前景交互 P90
 *  - 首页 eager 资源字节预算 ≤ 121 KiB（Node 实测 + 浏览器 ResourceTiming 交叉）；
 *  - 诊断台 WT-01↔WT-02 真实点击往返 8 回，每回等结果归属落屏，两次 gc 后测堆净涨 ≤ 13 MiB；
 *  - 随后 30 机组急切点击爆发，采样工作台同步点击处理耗时，P90 ≤ 16ms；
 *  - PerformanceObserver 记录 Event Timing 与 longtask 作为旁证。
 */
import path from 'node:path';
import { startServer, launchBrowser, Checker, measureHomeSize, sleep, REPORT_DIR,
  FIRST_SCREEN_LIMIT, HEAP_GROWTH_LIMIT, P90_LIMIT_MS } from './harness.mjs';

const percentile = (xs, p) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(s.length * p) - 1)];
};

const srv = await startServer({ name: 'perf' });
const c = new Checker('path-perf');
const { browser, context } = await launchBrowser();
const page = await context.newPage();
const report = { measurements: {} };

try {
  /* 1) 首屏字节预算（Node 直接按 HTML eager 引用实测） */
  const size = await measureHomeSize(srv.base);
  report.measurements.firstScreen = size;
  c.check(`首页首屏 eager 体量 ${(size.total / 1024).toFixed(2)} KiB ≤ 121 KiB`, size.ok,
    size.details.map((d) => `${d.ref.split('/').pop() || 'html'}=${(d.bytes / 1024).toFixed(1)}KiB`).join(' + '));

  /* 2) 浏览器 Resource Timing 交叉验证 + 首页截图 */
  await page.goto(`${srv.base}/`, { waitUntil: 'networkidle' });
  await page.waitForSelector('.turbine-card', { timeout: 10000 });
  const rt = await page.evaluate(() =>
    performance.getEntriesByType('resource')
      .filter((e) => e.initiatorType === 'link' || e.initiatorType === 'script')
      .map((e) => ({ name: e.name.split('/').pop(), encoded: e.encodedBodySize, transfer: e.transferSize })));
  const rtTotal = rt.reduce((a, e) => a + (e.encoded || 0), 0);
  c.check(`浏览器 ResourceTiming 首屏脚本/样式 ${(rtTotal / 1024).toFixed(2)} KiB 且无诊断模块`,
    rtTotal <= FIRST_SCREEN_LIMIT && !rt.some((e) => /workbench|plot|worker/.test(e.name)),
    JSON.stringify(rt));
  const cardCount = await page.locator('.turbine-card').count();
  c.check('首页仅渲染机组目录（30 张卡片，无诊断台内容）', cardCount === 30, `cards=${cardCount}`);
  await page.screenshot({ path: path.join(REPORT_DIR, 'home.png'), fullPage: true });

  /* 3) 进入诊断台并等待首台解算上屏 */
  await page.goto(`${srv.base}/diag.html?id=WT-01`, { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => window.__diagReady).catch(() => {});
  await page.waitForFunction(() => window.__diag && window.__diag.counters.resultsApplied >= 1, null, { timeout: 20000 });
  await sleep(500); // 让首批块泵/渲染稳定

  await page.evaluate(() => {
    window.__ev = [];
    window.__lt = [];
    try {
      new PerformanceObserver((l) => {
        for (const e of l.getEntries()) window.__ev.push({ name: e.name, duration: e.duration, processing: (e.processingEnd || 0) - (e.processingStart || 0) });
      }).observe({ type: 'event', durationThreshold: 1 });
    } catch (e) { window.__evObserverErr = String(e); }
    try {
      new PerformanceObserver((l) => {
        for (const e of l.getEntries()) window.__lt.push({ duration: e.duration, name: e.name });
      }).observe({ entryTypes: ['longtask'] });
    } catch (e) { window.__ltObserverErr = String(e); }
  });

  /* 4) 堆基线：GC 后读数 */
  const heap0 = await page.evaluate(async () => {
    if (typeof window.gc === 'function') { window.gc(); window.gc(); }
    await new Promise((r) => setTimeout(r, 150));
    return performance.memory.usedJSHeapSize;
  });

  /* 5) 八回 WT-01 ↔ WT-02 真实往返，每回等到归属落屏 */
  const heapTrace = [];
  const roundTimings = [];
  for (let i = 1; i <= 8; i++) {
    let t = performance.now();
    await page.click('.fleet-item[data-id="WT-02"]');
    await page.waitForFunction(() => window.__diag.renderedTurbineId === 'WT-02', null, { timeout: 12000 });
    roundTimings.push({ round: i, to: 'WT-02', waitMs: Number((performance.now() - t).toFixed(1)) });

    t = performance.now();
    await page.click('.fleet-item[data-id="WT-01"]');
    await page.waitForFunction(() => window.__diag.renderedTurbineId === 'WT-01', null, { timeout: 12000 });
    roundTimings.push({ round: i, to: 'WT-01', waitMs: Number((performance.now() - t).toFixed(1)) });

    if (i % 2 === 0) {
      heapTrace.push(await page.evaluate(() => performance.memory.usedJSHeapSize));
    }
  }
  await sleep(800); // 等在途旧果/块泵收尾

  const heap1 = await page.evaluate(async () => {
    if (typeof window.gc === 'function') { window.gc(); window.gc(); }
    await new Promise((r) => setTimeout(r, 250));
    return performance.memory.usedJSHeapSize;
  });
  const heapDelta = heap1 - heap0;
  report.measurements.heap = {
    heap0MiB: Number((heap0 / 1048576).toFixed(2)),
    heap1MiB: Number((heap1 / 1048576).toFixed(2)),
    deltaMiB: Number((heapDelta / 1048576).toFixed(2)),
    traceMiB: heapTrace.map((h) => Number((h / 1048576).toFixed(2))),
    limitMiB: 13,
  };
  c.check(`八往返并触发回收后堆净涨 ${(heapDelta / 1048576).toFixed(2)} MiB ≤ 13 MiB`,
    heapDelta <= HEAP_GROWTH_LIMIT, JSON.stringify(report.measurements.heap));

  /* 6) 30 机组急切点击爆发：每次点击作为独立事件任务、间隔 8ms（贴近真实连点节奏），
     采样工作台同步点击处理耗时；避免把多次点击压进同一个 JS 任务造成长任务聚合假象 */
  const burstIds = ['WT-03', 'WT-04', 'WT-05', 'WT-06', 'WT-07', 'WT-08', 'WT-09', 'WT-10',
    'WT-11', 'WT-12', 'WT-13', 'WT-14', 'WT-15', 'WT-16', 'WT-17', 'WT-18', 'WT-19', 'WT-20',
    'WT-21', 'WT-22', 'WT-23', 'WT-24', 'WT-25', 'WT-26', 'WT-27', 'WT-28', 'WT-29', 'WT-30', 'WT-01', 'WT-02'];
  await page.evaluate(async (ids) => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    for (const id of ids) {
      document.querySelector(`.fleet-item[data-id="${id}"]`)?.click();
      await wait(8);
    }
  }, burstIds);
  await sleep(1500); // 让爆发后的异步管线/守卫跑完

  const perf = await page.evaluate(() => {
    const xs = window.__diag.perfSamples.filter((s) => s.label === 'fleet-click').map((s) => s.handlerMs);
    const evClick = (window.__ev || []).filter((e) => e.name === 'click');
    return {
      n: xs.length,
      p50: percentileLocal(xs, 0.5),
      p90: percentileLocal(xs, 0.9),
      p99: percentileLocal(xs, 0.99),
      max: xs.length ? Math.max(...xs) : null,
      eventClickCount: evClick.length,
      eventProcessingP90: percentileLocal(evClick.map((e) => e.processing), 0.9),
      eventDurationP90: percentileLocal(evClick.map((e) => e.duration), 0.9),
      longtasks: window.__lt || [],
      counters: { ...window.__diag.counters },
    };
    function percentileLocal(a, p) {
      if (!a.length) return null;
      const s = [...a].sort((x, y) => x - y);
      return Number(s[Math.min(s.length - 1, Math.ceil(s.length * p) - 1)].toFixed(3));
    }
  });
  report.measurements.interaction = perf;
  c.check(`前景点击处理 P90 = ${perf.p90} ms ≤ 16 ms（n=${perf.n}，P50=${perf.p50}，Max=${perf.max}）`,
    perf.p90 != null && perf.p90 <= P90_LIMIT_MS,
    `eventProcessingP90=${perf.eventProcessingP90} eventDurationP90=${perf.eventDurationP90}`);
  const bigLongTasks = perf.longtasks.filter((t) => t.duration >= 50);
  c.check('切机爆发期间无 ≥50ms 长任务（主线程始终跟手）', bigLongTasks.length === 0,
    `longtasks=${JSON.stringify(perf.longtasks.map((t) => ({ d: Number(t.duration.toFixed(1)) }))).slice(0, 300)}`);
  c.check('爆发后最终归属仍为最后点击的 WT-02 且无串台',
    await page.evaluate(() => window.__diag.currentId === 'WT-02' && window.__diag.renderedTurbineId === 'WT-02'),
    `current=${await page.evaluate(() => window.__diag.currentId)} rendered=${await page.evaluate(() => window.__diag.renderedTurbineId)}`);

  await page.screenshot({ path: path.join(REPORT_DIR, 'perf-final.png') });
} catch (err) {
  c.check('性能核验脚本自身无异常', false, err?.stack ?? String(err));
  try { await page.screenshot({ path: path.join(REPORT_DIR, 'perf-error.png'), fullPage: true }); } catch { /* noop */ }
} finally {
  const ok = c.finish('perf', report);
  await browser.close();
  await srv.stop();
  process.exit(ok ? 0 : 1);
}
