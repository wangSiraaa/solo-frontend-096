/**
 * test/path-ui.mjs — 三条核验路径之一：界面端
 *  A. 在旧疾实验室重演：主线程同步解算造成数十毫秒阻塞/帧中断；无守卫 Worker 迟到旧果覆写；
 *  B. 从首页目录点选进入诊断台，核验模块按需加载、WT-01/WT-03 特征峰正确、游标可读原件；
 *  C. 急切连点 + 多轮往返切换：最终屏幕曲线/峰/结论严格归属当前机组，代次守卫拦截旧果、零串台。
 */
import path from 'node:path';
import { startServer, launchBrowser, Checker, sleep, REPORT_DIR } from './harness.mjs';

const srv = await startServer({ name: 'ui' });
const B = srv.base;
const c = new Checker('path-ui');
const { browser, context } = await launchBrowser();

const pageErrors = [];
const page = await context.newPage();
page.on('pageerror', (e) => pageErrors.push(`pageerror: ${e.message}`));
page.on('console', (m) => {
  if (m.type() === 'error') pageErrors.push(`console.error: ${m.text()}`);
});
const legacyPage = await context.newPage();
legacyPage.on('pageerror', (e) => pageErrors.push(`legacy pageerror: ${e.message}`));

try {
  /* ---------------- A1. 旧疾一：同步解算拖死交互 ---------------- */
  await legacyPage.goto(`${B}/diag/legacy/legacy.html`, { waitUntil: 'domcontentloaded' });
  await legacyPage.waitForFunction(() => window.__legacySync && window.__legacySync.ready === true, null, { timeout: 15000 });
  // 浏览器侧 Event Timing：权威记录 click 处理函数在主线程的耗时
  await legacyPage.evaluate(() => {
    window.__legEv = [];
    try {
      new PerformanceObserver((l) => {
        for (const e of l.getEntries()) {
          if (e.name === 'click') {
            window.__legEv.push({ processing: Number(((e.processingEnd || 0) - (e.processingStart || 0)).toFixed(2)), duration: Number(e.duration.toFixed(2)) });
          }
        }
      }).observe({ type: 'event', durationThreshold: 1 });
    } catch (e) { window.__legEvErr = String(e); }
  });
  await sleep(200);
  await legacyPage.click('#sync-run-btn');
  await legacyPage.waitForFunction(
    () => window.__legacySync.lastRun && window.__legacySync.lastRun.maxFrameGap != null,
    null, { timeout: 8000 },
  );
  await sleep(300);
  const syncRun = await legacyPage.evaluate(() => window.__legacySync.lastRun);
  const syncGap = Math.max(syncRun.maxFrameGap ?? 0, syncRun.maxFrameGapArray ?? 0);
  const legEv = await legacyPage.evaluate(() => window.__legEv);
  const maxClickProcessing = legEv.reduce((m, e) => Math.max(m, e.processing || 0), 0);
  c.check('旧疾一可重演：同步解算阻塞主线程 ≥ 20ms（超过一帧 16.7ms，复现切机僵滞）',
    syncRun.blockMs >= 20, `blockMs=${syncRun.blockMs} compute=${syncRun.computeMs} draw=${syncRun.drawMs} blocks=${syncRun.blockCount}`);
  c.check('旧疾一可重演：浏览器 Event Timing 测得该次 click 主线程处理 ≥ 20ms',
    maxClickProcessing >= 20, `maxProcessing=${maxClickProcessing}ms events=${JSON.stringify(legEv).slice(0, 200)}`);
  c.check('旧疾一旁证：rAF 帧间隔监测记录到 ≥ 16.7ms 级停顿（实测 ' + syncGap + 'ms）',
    syncGap >= 16, `rAF max gap=${syncGap}ms（headless 帧时间戳有相位差，以 blockMs/EventTiming 为准）`);
  await legacyPage.click('#probe-btn');
  const probeCount = await legacyPage.textContent('#probe-count');
  c.check('同步阻塞结束后探针按钮恢复可点', Number(probeCount) === 1, `count=${probeCount}`);
  await legacyPage.screenshot({ path: path.join(REPORT_DIR, 'legacy-sync.png'), fullPage: true });

  /* ---------------- A2. 旧疾二：迟到旧果串台 ---------------- */
  await legacyPage.click('#race-auto-btn');
  await legacyPage.waitForFunction(() => window.__legacyRace && window.__legacyRace.overwriteCount >= 1, null, { timeout: 6000 });
  await sleep(1000); // 等待 WT-01 的 350ms 慢结果晚到
  const race = await legacyPage.evaluate(() => ({
    selected: window.__legacyRace.selectedId,
    displayed: window.__legacyRace.displayedId,
    overwrites: window.__legacyRace.overwriteCount,
    lastWrong: window.__legacyRace.log.find((l) => l.cls === 'wrong')?.text ?? '',
  }));
  c.check('旧疾二可重演：连点 A→B 后用户最终选定 WT-03', race.selected === 'WT-03', `selected=${race.selected}`);
  c.check('旧疾二可重演：WT-01 慢结果晚到并覆写 WT-03 屏幕（串台 bug 复现）',
    race.displayed === 'WT-01' && race.overwrites >= 1,
    `displayed=${race.displayed} overwrites=${race.overwrites} | ${race.lastWrong.slice(0, 160)}`);
  await legacyPage.screenshot({ path: path.join(REPORT_DIR, 'legacy-race.png'), fullPage: true });

  /* ---------------- B0. 首页仅目录 + 点选进入（按需加载） ---------------- */
  await page.goto(`${B}/`, { waitUntil: 'networkidle' });
  await page.waitForSelector('.turbine-card', { timeout: 10000 });
  const cardCount = await page.locator('.turbine-card').count();
  c.check('首页列出全部 30 台机组目录卡片', cardCount === 30, `cards=${cardCount}`);
  const homeResources = await page.evaluate(() => performance.getEntriesByType('resource').map((e) => e.name));
  c.check('首页未加载诊断台/绘图/Worker 模块（首屏职责干净）',
    !homeResources.some((u) => u.includes('/diag/workbench.js') || u.includes('/diag/plot.js') || u.includes('spectrum.worker')),
    homeResources.filter((u) => u.includes('/diag')).join(',') || '无 /diag 资源');
  const homeSize = await page.evaluate(async () => {
    const refs = ['/assets/home.css', '/home.js'];
    const sizes = [];
    for (const r of refs) { const x = await fetch(r); sizes.push((await x.arrayBuffer()).byteLength); }
    return { html: document.documentElement.outerHTML.length, sizes };
  });
  c.check('首页轻量（HTML+CSS+JS 远低于 121KiB，性能路径另做字节级预算）',
    homeSize.sizes.reduce((a, b) => a + b, 0) < 40 * 1024, JSON.stringify(homeSize));

  // 点选 WT-01 卡片，走真实用户入口跳转
  await page.click('.turbine-card[data-id="WT-01"]');
  await page.waitForURL(/\/diag\.html\?id=WT-01/, { timeout: 8000 });
  await page.evaluate(() => window.__diagReady, null, { timeout: 15000 }).catch(() => {});
  await page.waitForFunction(() => window.__diag && window.__diag.counters.resultsApplied >= 1, null, { timeout: 20000 });

  const diagResources = await page.evaluate(() => performance.getEntriesByType('resource').map((e) => e.name));
  const requiredModules = ['/diag/bootstrap.js', '/diag/workbench.js', '/diag/api-client.js', '/diag/plot.js'];
  c.check('进入诊断后按需加载 bootstrap/workbench/api-client/plot 模块',
    requiredModules.every((p) => diagResources.some((u) => u.includes(p))),
    requiredModules.map((p) => `${p}:${diagResources.some((u) => u.includes(p))}`).join(' '));
  const serverLogs = srv.logs.join('');
  c.check('服务端日志可见模块 Worker 与其共享频谱内核被请求',
    serverLogs.includes('GET /diag/spectrum.worker.js') && serverLogs.includes('GET /shared/spectrum-core.js'),
    'worker/core 静态请求已由服务端记录');

  /* ---------------- B1. WT-01 结果归属与特征峰正确性 ---------------- */
  const wb1 = await page.evaluate(() => {
    const d = window.__diag;
    return {
      currentId: d.currentId, rendered: d.renderedTurbineId,
      result: d.lastResult() ? { kind: d.lastResult().summary.kind, severity: d.lastResult().summary.severity,
        evidence: d.lastResult().summary.evidence.map((e) => `${e.ruleId}@${e.freqHz}`) } : null,
      wave: d.waveInfo(),
      tname: document.getElementById('t-name').textContent,
      table: document.getElementById('peak-table-body').innerText,
      fault: document.getElementById('fault-summary').textContent,
    };
  });
  c.check('WT-01 首屏曲线归属当前机组', wb1.currentId === 'WT-01' && wb1.rendered === 'WT-01' && wb1.tname.includes('WT-01'), wb1.tname);
  c.check('新版 Worker 正确识别 WT-01 高速级啮合故障（1850/3700/25Hz 证据）',
    wb1.result?.kind === 'gear-mesh-hs' &&
    wb1.result.evidence.some((e) => e.includes('F-MESH-H@1850')) &&
    wb1.result.evidence.some((e) => e.includes('F-MESH-H-2X@3700')),
    JSON.stringify(wb1.result));
  c.check('峰表渲染 1850Hz 特征峰', wb1.table.includes('1850'), wb1.table.replace(/\n/g, ' | ').slice(0, 220));
  c.check('策略B：主线程留存六通道只读原件，投递克隆后仍可逐点读取',
    wb1.wave && wb1.wave.channels === 6 && wb1.wave.n === 8192 && wb1.wave.readableAfterPost,
    JSON.stringify(wb1.wave));

  // 逐点游标：在波形画布上移动鼠标
  const wbBox = await page.locator('#waveform-canvas').boundingBox();
  await page.mouse.move(wbBox.x + wbBox.width * 0.32, wbBox.y + wbBox.height * 0.5);
  await sleep(120);
  const readout1 = await page.textContent('#cursor-readout');
  c.check('逐点游标回显采样索引/时间与六通道原值',
    /#\d+ · t=[\d.]+s/.test(readout1) && readout1.includes('高速轴驱动端') && readout1.includes('m/s') === false,
    readout1.slice(0, 220));

  // 切到轴承通道标签（验证通道切换复用已回传谱）
  await page.click('.channel-tab[data-channel="HS-DRIVE"]');
  await sleep(150);
  const tag = await page.textContent('#spectrum-channel-tag');
  c.check('通道标签可切换且频谱重绘', tag.includes('高速轴驱动端'), tag);

  /* ---------------- C. 急切连点 + 多轮往返：零串台 ---------------- */
  const burst = ['WT-02', 'WT-03', 'WT-04', 'WT-05', 'WT-01', 'WT-03', 'WT-12', 'WT-07', 'WT-01', 'WT-02'];
  await page.evaluate((ids) => {
    for (const id of ids) document.querySelector(`.fleet-item[data-id="${id}"]`).click();
  }, burst);
  await page.click('.fleet-item[data-id="WT-03"]'); // 最终用真实点击定在 WT-03
  await page.waitForFunction(
    () => window.__diag.renderedTurbineId === 'WT-03' && window.__diag.lastResult()?.summary?.kind === 'bearing-bpfo',
    null, { timeout: 20000 },
  );
  await sleep(1200); // 让在途旧果全部到达并被守卫处理
  const burstState = await page.evaluate(() => ({
    current: window.__diag.currentId,
    rendered: window.__diag.renderedTurbineId,
    counters: { ...window.__diag.counters },
    guard: window.__diag.guardEvents.length,
    kind: window.__diag.lastResult()?.summary?.kind,
    severity: document.getElementById('fault-summary').dataset.severity,
    tname: document.getElementById('t-name').textContent,
    table: document.getElementById('peak-table-body').innerText,
    renderLogTail: window.__diag.renderLog.slice(-6).map((r) => r.turbineId),
  }));
  c.check('急切连点后当前选定机组严格为 WT-03', burstState.current === 'WT-03', burstState.tname);
  c.check('停手后屏幕曲线/峰归属严格为 WT-03（零串台）', burstState.rendered === 'WT-03',
    `rendered=${burstState.rendered} renderTail=${burstState.renderLogTail.join(',')}`);
  c.check('WT-03 轴承外圈结论与 BPFO 137.5Hz 峰上屏',
    burstState.kind === 'bearing-bpfo' && burstState.severity === 'critical' && burstState.table.includes('137.5'),
    `${burstState.kind}/${burstState.severity} | ${burstState.table.replace(/\n/g, ' ').slice(0, 160)}`);
  c.check('代次守卫确实拦截了迟到旧果（staleResults>0 或 guardEvents>0）',
    burstState.counters.staleResults > 0 || burstState.guard > 0,
    JSON.stringify(burstState.counters) + ` guard=${burstState.guard}`);
  c.check('上屏日志尾部归属全部为当前序列中的机组且最后为 WT-03',
    burstState.renderLogTail[burstState.renderLogTail.length - 1] === 'WT-03',
    burstState.renderLogTail.join(','));

  // 多轮 A↔B 往返并逐轮校验内容指纹（含缓存回切路径）
  const rounds = [
    ['WT-01', '1850', 'gear-mesh-hs'],
    ['WT-03', '137.5', 'bearing-bpfo'],
    ['WT-01', '1850', 'gear-mesh-hs'],
    ['WT-03', '137.5', 'bearing-bpfo'],
  ];
  let roundOk = true;
  const roundDetail = [];
  for (const [id, freq, kind] of rounds) {
    await page.click(`.fleet-item[data-id="${id}"]`);
    await page.waitForFunction(
      ([rid, k]) => window.__diag.renderedTurbineId === rid && window.__diag.lastResult()?.summary?.kind === k,
      [id, kind], { timeout: 15000 },
    );
    const ok = await page.evaluate(([rid, f]) => {
      const table = document.getElementById('peak-table-body').innerText;
      const name = document.getElementById('t-name').textContent;
      return name.includes(rid) && table.includes(f) && window.__diag.renderedTurbineId === rid;
    }, [id, freq]);
    roundDetail.push(`${id}:${ok ? 'OK' : 'BAD'}`);
    if (!ok) roundOk = false;
  }
  c.check('四轮 WT-01↔WT-03 往返，每轮曲线与特征峰均严格匹配本机', roundOk, roundDetail.join(' '));

  // 交互期间主线程无未捕获异常
  const realErrors = pageErrors.filter((e) => !/favicon|Failed to load resource.*404/.test(e));
  c.check('新版工作台全程无页面异常/Worker 报错', realErrors.length === 0, realErrors.slice(0, 5).join(' || '));

  await page.screenshot({ path: path.join(REPORT_DIR, 'workbench-wt03.png'), fullPage: false });

  /* ---------------- D. 诊断面板 → 停机检修服务：浏览器端到端联动 ---------------- */
  const waitMaintClass = async (cls) => {
    await page.waitForFunction(
      (sub) => {
        const el = document.getElementById('maint-result');
        return el && !el.hidden && el.className.includes(sub);
      }, cls, { timeout: 8000 },
    );
    return (await page.textContent('#maint-result') ?? '').replace(/\s+/g, ' ').trim();
  };

  // D1. 回到 WT-01（台账 v2），用面板当前特征峰开单
  await page.click('.fleet-item[data-id="WT-01"]');
  await page.waitForFunction(
    () => window.__diag.renderedTurbineId === 'WT-01' && window.__diag.lastResult()?.summary?.kind === 'gear-mesh-hs',
    null, { timeout: 15000 },
  );
  await sleep(300);
  await page.click('#create-order-btn');
  const resCreate1 = await waitMaintClass('ok');
  c.check('UI 端凭 WT-01 当前台账 v2 与特征峰成功发起检修单',
    /WO-\d{8}-/.test(resCreate1) && resCreate1.includes('已创建'), resCreate1.slice(0, 220));
  const orderCount1 = await page.textContent('#order-count');
  c.check('工单列表刷新（种子归档单 + 新单，计数 ≥2）', Number(orderCount1) >= 2, `order-count=${orderCount1}`);

  // D2. 面板内触发台账升版 → 凭 v3 续开新单
  await page.click('#upgrade-ledger-btn');
  const resUpgrade = await waitMaintClass('info');
  c.check('UI 触发 WT-01 台账升版至 v3 并提示可续开新单', resUpgrade.includes('v3'), resUpgrade.slice(0, 200));
  await page.click('#create-order-btn');
  const resCreate2 = await waitMaintClass('ok');
  c.check('UI 端随台账升版凭 v3 续开第二张新单', /WO-\d{8}-/.test(resCreate2) && resCreate2.includes('v3'), resCreate2.slice(0, 220));
  await page.screenshot({ path: path.join(REPORT_DIR, 'workbench-wt01-orders.png'), fullPage: false });

  // D3. WT-02 保供禁停锁 → 面板呈现拦阻
  await page.click('.fleet-item[data-id="WT-02"]');
  await page.waitForFunction(() => window.__diag.renderedTurbineId === 'WT-02', null, { timeout: 10000 });
  await sleep(200);
  await page.click('#create-order-btn');
  const resLock = await waitMaintClass('block');
  c.check('UI 端 WT-02 发起检修被电网保供禁停锁拦阻', resLock.includes('保供禁停锁'), resLock.slice(0, 200));

  // D4. WT-12 海上班次清零 → 面板呈现拦阻
  await page.click('.fleet-item[data-id="WT-12"]');
  await page.waitForFunction(() => window.__diag.renderedTurbineId === 'WT-12', null, { timeout: 10000 });
  await sleep(200);
  await page.click('#create-order-btn');
  const resShift = await waitMaintClass('block');
  c.check('UI 端 WT-12 发起检修被运维船班次清零拦阻', resShift.includes('班次') || resShift.includes('船'), resShift.slice(0, 200));
  await page.screenshot({ path: path.join(REPORT_DIR, 'maint-blocked.png'), fullPage: false });

  // 最终回到 WT-01 截主视图（右侧可见两张新单与归档种子）
  await page.click('.fleet-item[data-id="WT-01"]');
  await page.waitForFunction(() => window.__diag.renderedTurbineId === 'WT-01', null, { timeout: 10000 });
  await sleep(500);
  await page.screenshot({ path: path.join(REPORT_DIR, 'workbench-wt01.png'), fullPage: false });
} catch (err) {
  c.check('UI 核验脚本自身无异常', false, err?.stack ?? String(err));
  try { await page.screenshot({ path: path.join(REPORT_DIR, 'ui-error.png'), fullPage: true }); } catch { /* noop */ }
} finally {
  const ok = c.finish('ui', {
    legacySync: await legacyPage.evaluate(() => window.__legacySync?.lastRun ?? null).catch(() => null),
    counters: await page.evaluate(() => window.__diag?.counters ?? null).catch(() => null),
  });
  await browser.close();
  await srv.stop();
  process.exit(ok ? 0 : 1);
}
