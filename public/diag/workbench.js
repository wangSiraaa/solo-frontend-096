/**
 * public/diag/workbench.js — 诊断工作台控制器（由 bootstrap 动态 import，属按需加载模块）
 *
 * 防串台核心：
 *  - 每次选择机组都令 generation 单调 +1，并记录 currentId；
 *  - Worker 回包必须同时满足 turbineId===currentId 且 gen===generation 才允许上屏；
 *    迟到的旧机组/旧代次结果只写入按机组隔离的 resultCache（回切可瞬时呈现），绝不触碰当前曲线；
 *  - 切机瞬间先把画布置为空态/缓存态，杜绝上一台曲线残留；
 *  - 连续块解算泵携带代次令牌，切机即令旧泵停止续投。
 *
 * 传输权衡（本实现的选择）：
 *  - 采样块去程采用结构化克隆：主线程长期保留只读 Float32Array 原件，
 *    六通道叠图、分道与逐点游标可直接按索引读原值，复用最顺手；
 *    单机组去程约 6×32KiB≈192KiB，块仅 6×8KiB，克隆开销在亚毫秒级且不阻塞演算；
 *  - 频谱结果回传采用 Transferable：Worker 产出的谱缓冲所有权转移回主线程，省掉大块回拷与瞬时双份；
 *  - 代价（克隆复制 + 短暂双份内存）由分块、有界缓存与切机代次失效控制，实测堆净涨远低于预算。
 */
import { api } from './api-client.js';

const CHANNEL_META = [
  { id: 'HS-DRIVE', name: '高速轴驱动端' },
  { id: 'HS-ND', name: '高速轴非驱动端' },
  { id: 'IMS-DRIVE', name: '中间轴驱动端' },
  { id: 'LS-DRIVE', name: '低速轴驱动端' },
  { id: 'MESH', name: '齿轮啮合测点' },
  { id: 'GEN', name: '发电机端' },
];

const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC_MAP[c]);

export class Workbench {
  constructor(plotMod) {
    this.plotMod = plotMod;
    this.$ = (id) => document.getElementById(id);

    // 数据与状态
    this.fleet = [];
    this.fleetById = new Map();
    this.waveCache = new Map(); // id -> {channels: Float32Array[]} 主线程只读原件
    this.resultCache = new Map(); // id -> 最新 worker 结果消息（含转移回的谱）
    this.orderReqSeq = 0;

    // 选择代次 / 防串台
    this.currentId = null;
    this.generation = 0;
    this.renderedTurbineId = null;
    this.currentResult = null;
    this.activeChannelId = 'MESH';
    this.channelManuallyPicked = false;
    this.range = 'all';
    this.overlay = true;
    this.visibleChannelIds = new Set(CHANNEL_META.map((c) => c.id));
    this.ledgerVersion = null;
    this.ledgerDetail = null;

    // 块泵
    this.blockSeq = 0;
    this.jobSeq = 0;
    this.blockResolvers = new Map();
    this.pumpToken = null;

    // 计数与核验钩子
    this.counters = {
      selections: 0,
      jobsPosted: 0,
      resultsReceived: 0,
      resultsApplied: 0,
      staleResults: 0,
      blocksPosted: 0,
      blocksApplied: 0,
      staleBlocks: 0,
      orderRequests: 0,
    };
    this.perfSamples = []; // {label, handlerMs, at}
    this.renderLog = []; // 每次真正上屏的归属记录
    this.guardEvents = []; // 被代次守卫拦下的迟到旧果

    this.worker = null;
    this.rawWorkerMessages = 0;
    this.workerErrorMessages = [];
    this._boundWorkerMessage = this.onWorkerMessage.bind(this);
  }

  /* ------------------------------- 初始化 ------------------------------- */

  async init() {
    this.cacheDom();
    this.initPlots();
    this.initChannelTabs();
    this.initWaveLegend();
    this.bindControls();
    this.initWorker();
    this.bindKeyboard();
    this.updateCounters();

    const fleet = await api.fleet();
    this.fleet = fleet.turbines;
    this.fleetById = new Map(this.fleet.map((t) => [t.id, t]));
    this.renderFleetList('');

    const qid = new URLSearchParams(location.search).get('id');
    const initialId = this.fleetById.has(qid) ? qid : (this.fleet[0]?.id ?? 'WT-01');
    this.select(initialId);
  }

  cacheDom() {
    this.dom = {
      status: this.$('wb-status'),
      statusText: this.$('wb-status-text'),
      counters: this.$('wb-counters'),
      fleetSideCount: this.$('fleet-side-count'),
      sideFilter: this.$('side-filter'),
      fleetList: this.$('fleet-list'),
      tName: this.$('t-name'),
      tMeta: this.$('t-meta'),
      channelTabs: this.$('channel-tabs'),
      overlayToggle: this.$('overlay-toggle'),
      reanalyzeBtn: this.$('reanalyze-btn'),
      spectrumCanvas: this.$('spectrum-canvas'),
      spectrumLoading: this.$('spectrum-loading'),
      spectrumChannelTag: this.$('spectrum-channel-tag'),
      rangeBtns: this.$('range-btns'),
      spectrumStatus: this.$('spectrum-status'),
      waveformCanvas: this.$('waveform-canvas'),
      cursorReadout: this.$('cursor-readout'),
      waveLegend: this.$('wave-legend'),
      blockFeed: this.$('block-feed'),
      peakCount: this.$('peak-count'),
      faultSummary: this.$('fault-summary'),
      peakTableBody: this.$('peak-table-body'),
      maintLedger: this.$('maint-ledger'),
      createOrderBtn: this.$('create-order-btn'),
      upgradeLedgerBtn: this.$('upgrade-ledger-btn'),
      maintResult: this.$('maint-result'),
      orderCount: this.$('order-count'),
      orderList: this.$('order-list'),
    };
    this.dom.fleetSideCount.textContent = String(this.fleet.length || 30);
  }

  initPlots() {
    this.spectrumPlot = this.plotMod.createSpectrumPlot(this.dom.spectrumCanvas, {
      onHover: (info) => {
        if (info) {
          this.dom.spectrumStatus.textContent =
            `悬停 ${info.freqHz.toFixed(2)} Hz · 幅值 ${info.amp.toFixed(3)} m/s²（谱解算在 Worker，主线程不阻塞）`;
        }
      },
    });
    this.wavePlot = this.plotMod.createWaveformPlot(this.dom.waveformCanvas, {
      onCursor: (c) => this.onCursorInspect(c),
    });
  }

  initChannelTabs() {
    this.dom.channelTabs.innerHTML = CHANNEL_META.map((c, i) =>
      `<button type="button" class="channel-tab${c.id === this.activeChannelId ? ' active' : ''}"
         data-channel="${c.id}" title="${esc(c.name)}">${esc(c.name)}<span style="opacity:.6;font-family:var(--mono)"> ${i + 1}</span></button>`
    ).join('');
    this.dom.spectrumChannelTag.textContent = CHANNEL_META.find((c) => c.id === this.activeChannelId).name;
    this.dom.channelTabs.addEventListener('click', (ev) => {
      const btn = ev.target.closest('.channel-tab');
      if (!btn) return;
      this.recordInteraction('channel-tab', () => {
        this.channelManuallyPicked = true;
        this.activeChannelId = btn.dataset.channel;
        this.dom.channelTabs.querySelectorAll('.channel-tab').forEach((b) => b.classList.toggle('active', b === btn));
        this.dom.spectrumChannelTag.textContent = btn.title;
        this.spectrumPlot.setActiveChannel(this.activeChannelId);
      });
    });
  }

  initWaveLegend() {
    this.dom.waveLegend.innerHTML = CHANNEL_META.map((c, i) => `
      <label title="${esc(c.name)}">
        <input type="checkbox" checked data-channel="${c.id}" />
        <span class="swatch" style="background:${this.plotMod.CHANNEL_COLORS[i]}"></span>${esc(c.name)}
      </label>`).join('');
    this.dom.waveLegend.addEventListener('change', (ev) => {
      const cb = ev.target.closest('input[type=checkbox]');
      if (!cb) return;
      const id = cb.dataset.channel;
      if (cb.checked) this.visibleChannelIds.add(id); else this.visibleChannelIds.delete(id);
      this.wavePlot.setVisibility([...this.visibleChannelIds]);
    });
  }

  bindControls() {
    this.dom.overlayToggle.addEventListener('change', () => {
      this.overlay = this.dom.overlayToggle.checked;
      this.wavePlot.setOverlay(this.overlay);
    });
    this.dom.rangeBtns.addEventListener('click', (ev) => {
      const btn = ev.target.closest('.range-btn');
      if (!btn) return;
      this.recordInteraction('range-btn', () => {
        this.range = btn.dataset.range;
        this.dom.rangeBtns.querySelectorAll('.range-btn').forEach((b) => b.classList.toggle('active', b === btn));
        this.spectrumPlot.setRange(this.range);
      });
    });
    this.dom.reanalyzeBtn.addEventListener('click', () => {
      this.recordInteraction('reanalyze', () => this.select(this.currentId));
    });
    this.dom.sideFilter.addEventListener('input', () => this.renderFleetList(this.dom.sideFilter.value));
    this.dom.createOrderBtn.addEventListener('click', () => this.recordInteraction('create-order', () => this.createOrder()));
    this.dom.upgradeLedgerBtn.addEventListener('click', () => this.recordInteraction('upgrade-ledger', () => this.upgradeLedger()));
  }

  initWorker() {
    this.worker = new Worker('/diag/spectrum.worker.js', { type: 'module' });
    this.worker.addEventListener('message', (ev) => {
      this.rawWorkerMessages += 1;
      this._boundWorkerMessage(ev.data);
    });
    this.worker.addEventListener('error', (err) => {
      this.workerErrorMessages.push(String(err.message ?? err));
      this.setStatus('error', 'Worker 解算异常：' + (err.message ?? '未知错误'));
      this.dom.spectrumLoading.classList.remove('show');
    });
  }

  bindKeyboard() {
    window.addEventListener('keydown', (ev) => {
      const tag = document.activeElement?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return;
      const idx = this.fleet.findIndex((t) => t.id === this.currentId);
      if (idx < 0) return;
      const next = this.fleet[Math.min(this.fleet.length - 1, Math.max(0, idx + (ev.key === 'ArrowRight' ? 1 : -1)))];
      ev.preventDefault();
      this.recordInteraction('keyboard-' + ev.key, () => this.select(next.id));
    });
  }

  /* ----------------------------- 交互耗时采样 ----------------------------- */

  recordInteraction(label, fn) {
    const t0 = performance.now();
    try {
      const ret = fn();
      this.perfSamples.push({ label, handlerMs: Number((performance.now() - t0).toFixed(3)), at: t0 });
      if (this.perfSamples.length > 400) this.perfSamples.shift();
      return ret;
    } catch (err) {
      this.perfSamples.push({ label, handlerMs: Number((performance.now() - t0).toFixed(3)), at: t0, error: String(err) });
      throw err;
    }
  }

  p90HandlerMs(labelPrefix = 'fleet') {
    const xs = this.perfSamples.filter((s) => s.label.startsWith(labelPrefix)).map((s) => s.handlerMs).sort((a, b) => a - b);
    if (!xs.length) return null;
    return xs[Math.min(xs.length - 1, Math.ceil(xs.length * 0.9) - 1)];
  }

  /* ----------------------------- 机组切换（防串台入口） ----------------------------- */

  /** 同步执行：代次递增 + 外壳即时切换 + 缓存即时上屏；异步管线在后台推进 */
  select(id) {
    const tb = this.fleetById.get(id);
    if (!tb) return;
    const gen = ++this.generation;
    this.currentId = id;
    this.counters.selections += 1;

    // URL 同步但不触发刷新
    try { history.replaceState(null, '', `/diag.html?id=${encodeURIComponent(id)}`); } catch { /* noop */ }

    this.syncSelectionShell(tb, gen);
    this.loadOrdersPanel(id); // 自带请求序号守卫
    this.pipelineAnalyze(id, gen);
    this.startBlockPump(id, gen);
    this.updateCounters();
  }

  syncSelectionShell(tb, gen) {
    this.dom.tName.textContent = `${tb.id} · ${tb.name}`;
    const lockHtml = tb.supplyLock
      ? `<span class="pill-tag lock">🔒 电网保供禁停锁</span>`
      : `<span class="pill-tag online">保供锁未开启</span>`;
    const shiftHtml = tb.location === 'offshore'
      ? `<span class="pill-tag off">海上 · 运维船余班 <b>${tb.vesselShiftsRemaining}</b></span>`
      : `<span class="pill-tag online">陆上 · 不占船班</span>`;
    const faultHtml = tb.severity === 'critical'
      ? `<span class="pill-tag lock">${esc(tb.faultLabel || '轴承故障')}</span>`
      : tb.severity === 'warning'
        ? `<span class="pill-tag" style="color:var(--warn);border-color:rgba(251,191,36,.4)">${esc(tb.faultLabel || '齿轮异常')}</span>`
        : `<span class="pill-tag online">运行正常</span>`;
    this.dom.tMeta.innerHTML =
      `<span>风场：<b>${esc(tb.farm)}</b></span>` +
      `<span>装机：<b>${tb.ratedMW} MW</b></span>` +
      `<span>台账：<b>v${tb.ledgerVersion}</b></span>` + lockHtml + shiftHtml + faultHtml;

    // 侧栏高亮
    this.dom.fleetList.querySelectorAll('.fleet-item').forEach((li) => {
      li.classList.toggle('active', li.dataset.id === tb.id);
      li.setAttribute('aria-current', li.dataset.id === tb.id ? 'true' : 'false');
    });

    // 检修结果横幅属于上一操作上下文：切机即清空，避免任何跨机组的反馈残留
    this.dom.maintResult.hidden = true;
    this.dom.maintResult.innerHTML = '';
    this.dom.maintResult.className = 'maint-result';

    // 检修台账卡（先用目录数据即时渲染，再拉详情校准）
    this.ledgerVersion = tb.ledgerVersion;
    this.renderMaintLedger(tb, null);
    this.refreshLedgerDetail(tb.id);

    // 屏幕先切换到「该机组的缓存或空态」，绝不保留上一台曲线
    const cachedResult = this.resultCache.get(tb.id);
    const cachedWave = this.waveCache.get(tb.id);
    if (cachedWave) this.renderWaveform(cachedWave);
    else this.wavePlot.setData(null);

    if (cachedResult) {
      this.applyResult(cachedResult, { cache: true });
    } else {
      this.spectrumPlot.setData(null);
      this.dom.peakTableBody.innerHTML = `<tr><td colspan="4" class="muted">后台解算结果到达后填充（代次 ${gen}）</td></tr>`;
      this.dom.faultSummary.dataset.severity = 'normal';
      this.dom.faultSummary.textContent = `${tb.id} 后台频谱解算中…（六通道 × 8192 点）`;
      this.dom.peakCount.textContent = '';
      this.dom.spectrumLoading.classList.add('show');
      this.setStatus('computing', `${tb.id} 后台解算中 · 代次 ${gen}`);
    }

    this.dom.cursorReadout.textContent = '在波形上移动游标查验采样点';
    this.dom.blockFeed.innerHTML = '';
  }

  /* ----------------------------- 后台解算管线 ----------------------------- */

  async pipelineAnalyze(id, gen) {
    try {
      let wf = this.waveCache.get(id);
      if (!wf) {
        wf = await api.loadWaveform(id);
        this.waveCache.set(id, wf); // 原件永久留存于主线程（策略 B）
      }
      // 若仍停留在本代次，立即用原件绘制波形（叠图/游标复用）
      if (this.currentId === id && this.generation === gen) {
        this.renderWaveform(wf);
      }
      // 无论是否已切走都投递解算：结果按机组入缓存，供回切瞬时呈现；上屏由代次守卫决定
      const jobId = ++this.jobSeq;
      this.counters.jobsPosted += 1;
      const channels = wf.channels.map((data, c) => ({
        id: CHANNEL_META[c].id,
        name: CHANNEL_META[c].name,
        data, // 直接投递 TypedArray：结构化克隆去程，主线程原件不受影响
      }));
      this.worker.postMessage(
        { type: 'analyze', jobId, turbineId: id, gen, fs: wf.fs, channels },
      );
      this.updateCounters();
    } catch (err) {
      if (this.currentId === id && this.generation === gen) {
        this.setStatus('error', `波形/解算管线失败：${err.message}`);
        this.dom.spectrumLoading.classList.remove('show');
      }
      console.error('[workbench] pipelineAnalyze', id, err);
    }
  }

  /* ----------------------------- 持续块解算泵 ----------------------------- */

  startBlockPump(id, gen) {
    if (this.pumpToken) this.pumpToken.alive = false;
    const token = { id, gen, alive: true, round: 0 };
    this.pumpToken = token;
    void this.runBlockPump(token);
  }

  async runBlockPump(token) {
    const WIN = 2048;
    const HOP = 1024;
    const N = 8192;
    const starts = [];
    for (let s = 0; s + WIN <= N; s += HOP) starts.push(s);
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    while (token.alive && this.currentId === token.id && this.generation === token.gen) {
      token.round += 1;
      const wf = this.waveCache.get(token.id);
      if (!wf) { await sleep(60); continue; } // 波形可能仍在首拉
      for (let bi = 0; bi < starts.length; bi++) {
        if (!token.alive || this.currentId !== token.id || this.generation !== token.gen) return;
        const start = starts[bi];
        const blockChannels = wf.channels.map((arr, c) => ({
          id: CHANNEL_META[c].id,
          name: CHANNEL_META[c].name,
          data: arr.slice(start, start + WIN), // 块副本（每通道 8KiB），克隆投递后即可释放
        }));
        const blockId = ++this.blockSeq;
        const waiter = new Promise((resolve) => this.blockResolvers.set(blockId, resolve));
        this.worker.postMessage({
          type: 'block', blockId, turbineId: token.id, gen: token.gen,
          blockIndex: bi, blockCount: starts.length, fs: wf.fs, channels: blockChannels,
        });
        this.counters.blocksPosted += 1;
        this.updateCounters();
        await Promise.race([waiter, sleep(1200)]);
        this.blockResolvers.delete(blockId);
        if (!token.alive || this.currentId !== token.id || this.generation !== token.gen) return;
        await sleep(110); // 节奏控制：持续运算但不霸占主线程/Worker 队列
      }
    }
  }

  /* ----------------------------- Worker 回包与代次守卫 ----------------------------- */

  onWorkerMessage(msg) {
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'error') {
      this.workerErrorMessages.push(`${msg.jobId ?? msg.blockId ?? '?'}: ${msg.message}`);
      console.error('[workbench] worker 报告错误', msg);
      if (this.currentId === msg.turbineId || msg.turbineId == null) {
        this.setStatus('error', '后台解算错误：' + String(msg.message ?? '').split('\n')[0]);
        this.dom.spectrumLoading.classList.remove('show');
      }
      return;
    }

    if (msg.type === 'result') {
      this.counters.resultsReceived += 1;
      this.resultCache.set(msg.turbineId, msg); // 按机组缓存（数据确定性，归属永远正确）

      const onScreen = msg.turbineId === this.currentId && msg.gen === this.generation;
      if (!onScreen) {
        this.counters.staleResults += 1;
        this.guardEvents.push({
          kind: 'result', at: performance.now(),
          arrivedTurbine: msg.turbineId, arrivedGen: msg.gen,
          currentTurbine: this.currentId, currentGen: this.generation,
          jobId: msg.jobId,
        });
        if (this.guardEvents.length > 200) this.guardEvents.shift();
        this.updateCounters();
        return; // 关键：迟到旧果一律不碰屏幕
      }
      this.counters.resultsApplied += 1;
      this.applyResult(msg);
      this.updateCounters();
      return;
    }

    if (msg.type === 'block-result') {
      const resolve = this.blockResolvers.get(msg.blockId);
      if (resolve) resolve(msg);
      const onScreen = msg.turbineId === this.currentId && msg.gen === this.generation;
      if (!onScreen) {
        this.counters.staleBlocks += 1;
        return;
      }
      this.counters.blocksApplied += 1;
      this.appendBlockFeed(msg);
      this.updateCounters();
    }
  }

  applyResult(msg) {
    this.currentResult = msg;
    this.renderedTurbineId = msg.turbineId;
    this.renderLog.push({ at: performance.now(), turbineId: msg.turbineId, gen: msg.gen, jobId: msg.jobId });
    if (this.renderLog.length > 300) this.renderLog.shift();

    // 首次结果：若用户未手动挑通道，默认定位到全局最强峰所在通道
    if (!this.channelManuallyPicked && msg.summary.topPeaks.length) {
      this.activeChannelId = msg.summary.topPeaks[0].channelId;
      this.dom.channelTabs.querySelectorAll('.channel-tab').forEach((b) => {
        const on = b.dataset.channel === this.activeChannelId;
        b.classList.toggle('active', on);
        if (on) this.dom.spectrumChannelTag.textContent = b.title;
      });
    }

    this.spectrumPlot.setData({ channels: msg.channels, activeChannelId: this.activeChannelId });
    this.spectrumPlot.setRange(this.range);
    this.dom.spectrumLoading.classList.remove('show');
    this.setStatus('running', `${msg.turbineId} 频谱就绪 · Worker 解算 ${msg.computeMs}ms · 六通道峰定位完成`);

    // 故障结论
    const s = msg.summary;
    this.dom.faultSummary.dataset.severity = s.severity;
    this.dom.faultSummary.innerHTML =
      `<span class="conf">置信度 ${(s.confidence * 100).toFixed(0)}%</span>${esc(s.label)}` +
      (s.evidence.length ? `<div style="margin-top:6px;color:var(--muted);font-size:11.5px">证据峰：${s.evidence.slice(0, 5).map((e) => `${esc(e.label)}@${e.channelId} ${e.freqHz}Hz`).join('；')}</div>` : '');

    // 峰表
    this.dom.peakCount.textContent = `${s.topPeaks.length} 峰`;
    this.dom.peakTableBody.innerHTML = s.topPeaks.slice(0, 18).map((p) => {
      const match = this.matchLabel(msg.channels, p.channelId, p.freqHz);
      const color = this.plotMod.CHANNEL_COLORS[CHANNEL_META.findIndex((c) => c.id === p.channelId)] ?? '#38bdf8';
      return `<tr>
        <td class="ch-name"><span style="display:inline-block;width:7px;height:7px;border-radius:50%;background:${color};margin-right:6px"></span>${esc(p.channelName || p.channelId)}</td>
        <td>${Number(p.freqHz).toFixed(2)}</td>
        <td>${Number(p.amp).toFixed(3)}</td>
        <td class="match">${match ? esc(match) : '—'}</td>
      </tr>`;
    }).join('');
  }

  matchLabel(channels, channelId, freq) {
    const ch = channels.find((c) => c.channelId === channelId);
    if (!ch) return '';
    const m = (ch.matches ?? []).find((x) => Math.abs(x.matchedFreqHz - freq) <= x.tolHz);
    return m ? m.label : '';
  }

  appendBlockFeed(msg) {
    const lines = msg.channelPeaks
      .flatMap((cp) => cp.peaks.slice(0, 2).map((p) => `${cp.channelId} ${p.freqHz.toFixed(1)}Hz/${p.amp.toFixed(2)}`))
      .slice(0, 4)
      .join('　');
    const row = document.createElement('div');
    row.className = 'bf-new';
    row.textContent = `窗口 ${msg.blockIndex + 1}/${msg.blockCount}（代次${msg.gen}）· ${lines}`;
    this.dom.blockFeed.prepend(row);
    while (this.dom.blockFeed.children.length > 6) this.dom.blockFeed.lastChild.remove();
  }

  /* ----------------------------- 波形绘制与游标 ----------------------------- */

  renderWaveform(wf) {
    const chans = CHANNEL_META.map((m, c) => ({
      id: m.id,
      name: m.name,
      color: this.plotMod.CHANNEL_COLORS[c],
      data: wf.channels[c],
    }));
    this.wavePlot.setData({ channels: chans, fs: wf.fs, overlay: this.overlay });
    this.wavePlot.setVisibility([...this.visibleChannelIds]);
  }

  onCursorInspect(c) {
    if (!c) {
      this.dom.cursorReadout.textContent = '在波形上移动游标查验采样点';
      return;
    }
    const vals = c.values.map((v) =>
      `<span style="color:${v.color}">${esc(v.name)} ${v.value.toFixed(3)}</span>`).join('　');
    this.dom.cursorReadout.innerHTML =
      `#${c.index} · t=${c.t.toFixed(4)}s　${vals}`;
  }

  /* ----------------------------- 侧栏列表 ----------------------------- */

  renderFleetList(keyword) {
    const kw = (keyword ?? '').trim().toLowerCase();
    const list = this.fleet.filter((t) =>
      !kw || [t.id, t.name, t.farm, t.faultLabel].some((v) => String(v ?? '').toLowerCase().includes(kw)));
    this.dom.fleetList.innerHTML = list.map((t) => {
      let dot = '';
      if (t.supplyLock) dot = 'lock';
      else if (t.severity === 'critical') dot = 'crit';
      else if (t.severity === 'warning') dot = 'warn';
      const sub = t.location === 'offshore' ? `海上·余${t.vesselShiftsRemaining}班` : '陆上';
      return `<li>
        <button type="button" class="fleet-item${t.id === this.currentId ? ' active' : ''}" data-id="${t.id}"
          title="${esc(t.name)}｜台账 v${t.ledgerVersion}${t.supplyLock ? '｜保供禁停' : ''}">
          <span class="fdot ${dot}"></span>
          <span class="fid">${esc(t.id)}</span>
          <span class="fmeta">${esc(t.farm.slice(0, 6))} · ${sub}</span>
        </button>
      </li>`;
    }).join('');

    this.dom.fleetList.querySelectorAll('.fleet-item').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.recordInteraction('fleet-click', () => this.select(btn.dataset.id));
      });
    });
  }

  /* ----------------------------- 检修服务面板 ----------------------------- */

  renderMaintLedger(tb, detail) {
    const lock = tb.supplyLock
      ? `<div>🔒 电网保供禁停锁：<span class="lock-yes">已开启 → 停机将被拦阻</span></div>`
      : `<div>🔓 电网保供禁停锁：未开启</div>`;
    const shift = tb.location === 'offshore'
      ? (tb.vesselShiftsRemaining <= 0
        ? `<div>🚢 海上运维船班次：<span class="shift-zero">剩余 0（用罄，挡停）</span></div>`
        : `<div>🚢 海上运维船剩余班次：<span class="lv">${tb.vesselShiftsRemaining}</span></div>`)
      : `<div>🏔 陆上风机：不受运维船班次约束，班次规则不适用</div>`;
    const hist = detail?.history?.length
      ? `<div style="margin-top:4px;opacity:.8">台账历史：${detail.history.map((h) => `v${h.version}`).join(' → ')}</div>`
      : '';
    this.dom.maintLedger.innerHTML =
      `<div>当前监测台账版本：<span class="lv">v${this.ledgerVersion ?? tb.ledgerVersion}</span>（提交检修单必须与此一致）</div>${lock}${shift}${hist}`;
  }

  async refreshLedgerDetail(id) {
    try {
      const r = await api.ledger(id);
      this.ledgerDetail = r.ledger;
      const tb = this.fleetById.get(id);
      if (tb && this.currentId === id) this.renderMaintLedger({ ...tb, ledgerVersion: r.ledger.currentVersion }, r.ledger);
    } catch { /* 目录数据已足够渲染 */ }
  }

  async loadOrdersPanel(id) {
    const seq = ++this.orderReqSeq;
    try {
      const r = await api.orders(id);
      if (seq !== this.orderReqSeq || this.currentId !== id) return; // 陈旧视图晚读：不渲染旧机组工单
      this.dom.orderCount.textContent = String(r.orders.length);
      this.dom.orderList.innerHTML = r.orders.length ? r.orders.map((o) => `
        <li class="order-item ${o.status === 'archived' ? 'archived' : ''}" data-order="${esc(o.id)}">
          <div class="oi-head">
            <span class="oi-id">${esc(o.id)}</span>
            <span class="oi-status ${o.status}">${o.status === 'archived' ? '已归档·只读' : '已排修'}</span>
          </div>
          <div class="oi-meta">台账 v${o.ledgerVersion} · ${esc(o.faultKind ?? '—')} · 峰 ${o.peaks.length} 个</div>
          <div class="oi-meta">${new Date(o.createdAt).toLocaleString('zh-CN', { hour12: false })}</div>
          ${o.status !== 'archived'
            ? `<button type="button" class="btn btn-ghost archive-btn" data-archive="${esc(o.id)}">归档（完结并锁定）</button>`
            : `<div class="oi-meta" style="color:var(--violet)">🔒 历史工单永久不可改动</div>`}
        </li>`).join('') : '<li class="muted">该机组暂无工单</li>';
      this.dom.orderList.querySelectorAll('[data-archive]').forEach((b) => {
        b.addEventListener('click', () => this.recordInteraction('archive-order', () => this.archiveOrder(b.dataset.archive)));
      });
    } catch (err) {
      if (seq === this.orderReqSeq) this.dom.orderList.innerHTML = `<li class="muted">工单加载失败：${esc(err.message)}</li>`;
    }
  }

  showMaintResult(kind, html) {
    this.dom.maintResult.hidden = false;
    this.dom.maintResult.className = `maint-result ${kind}`;
    this.dom.maintResult.innerHTML = html;
  }

  async createOrder() {
    const id = this.currentId;
    const tb = this.fleetById.get(id);
    if (!this.currentResult) {
      this.showMaintResult('block', '当前机组频谱尚未解算完成，请稍候再发起检修。');
      return;
    }
    const peaks = this.currentResult.summary.topPeaks.slice(0, 12).map((p) => ({
      channelId: p.channelId, channelName: p.channelName, freqHz: p.freqHz, amp: p.amp,
    }));
    this.dom.createOrderBtn.disabled = true;
    try {
      const r = await api.createOrder({
        turbineId: id,
        ledgerVersion: this.ledgerVersion,
        peaks,
        faultKind: this.currentResult.summary.kind,
        faultLabel: this.currentResult.summary.label,
        note: '诊断工作台自动提交：六通道后台频谱特征峰',
      });
      const o = r.order;
      this.showMaintResult('ok',
        `✅ 检修单 <b>${esc(o.id)}</b> 已创建（状态：已排修）。<br>台账 v${o.ledgerVersion}；` +
        (o.constraints.vesselShiftsAfter !== null
          ? `消耗运维船 1 班次，余 ${o.constraints.vesselShiftsAfter}。`
          : '陆上风机，按常规排修，不占船班。'));
      await this.refreshTurbineMeta(id);
      await this.loadOrdersPanel(id);
    } catch (err) {
      if (err.code === 'STALE_LEDGER') {
        this.showMaintResult('block',
          `⛔ 陈旧台账晚读被拒：${esc(err.message)}<br>服务端当前版本 v${err.details.currentVersion}，请点「模拟监测台账升版」或刷新后重试。`);
        await this.refreshLedgerDetail(id);
      } else if (err.code === 'SUPPLY_LOCKED') {
        this.showMaintResult('block', `⛔ 停机拦阻（保供禁停锁）：${esc(err.message)}`);
      } else if (err.code === 'SHIFTS_EXHAUSTED') {
        this.showMaintResult('block', `⛔ 停机拦阻（船班清零）：${esc(err.message)}`);
      } else {
        this.showMaintResult('block', `⚠ 开单失败：${esc(err.message)}（${esc(err.code)}）`);
      }
    } finally {
      this.dom.createOrderBtn.disabled = false;
    }
  }

  async upgradeLedger() {
    const id = this.currentId;
    try {
      const r = await api.upgradeLedger(id, '诊断工作台手动触发：新一轮高频频谱复核发布');
      this.ledgerVersion = r.ledger.currentVersion;
      this.ledgerDetail = r.ledger;
      const tb = this.fleetById.get(id);
      if (tb) { tb.ledgerVersion = r.ledger.currentVersion; }
      this.renderMaintLedger(tb, r.ledger);
      this.renderFleetList(this.dom.sideFilter.value);
      this.dom.tMeta.innerHTML = this.dom.tMeta.innerHTML.replace(/台账：<b>v\d+<\/b>/, `台账：<b>v${r.ledger.currentVersion}</b>`);
      this.showMaintResult('info', `📈 ${id} 监测台账已升版至 <b>v${r.ledger.currentVersion}</b>，现在可凭新版本续开一张检修单；历史工单保持不变。`);
      await this.loadOrdersPanel(id);
    } catch (err) {
      this.showMaintResult('block', `台账升版失败：${esc(err.message)}`);
    }
  }

  async archiveOrder(id) {
    try {
      await api.archiveOrder(id);
      this.showMaintResult('ok', `🔒 工单 ${esc(id)} 已归档，转为永久只读历史记录。`);
      await this.loadOrdersPanel(this.currentId);
    } catch (err) {
      this.showMaintResult('block', `归档失败：${esc(err.message)}`);
    }
  }

  async refreshTurbineMeta(id) {
    try {
      const r = await api.turbine(id);
      const idx = this.fleet.findIndex((t) => t.id === id);
      if (idx >= 0) this.fleet[idx] = r.turbine;
      this.fleetById.set(id, r.turbine);
      if (this.currentId === id) {
        this.ledgerVersion = r.turbine.ledgerVersion;
        this.renderMaintLedger(r.turbine, r.ledger);
        this.renderFleetList(this.dom.sideFilter.value);
      }
    } catch { /* 忽略元数据刷新失败 */ }
  }

  /* ----------------------------- 状态与调试钩子 ----------------------------- */

  setStatus(state, text) {
    this.dom.status.dataset.state = state;
    this.dom.statusText.textContent = text;
  }

  updateCounters() {
    const c = this.counters;
    this.dom.counters.textContent =
      `选 ${c.selections} · 投解算 ${c.jobsPosted} · 上屏 ${c.resultsApplied} · 拦旧果 ${c.staleResults} · 块 ${c.blocksApplied}/${c.blocksPosted}`;
  }

  /** 供 Playwright 三条核验路径与人工控制台使用的只读/控制钩子 */
  debugHandle() {
    const wb = this;
    return {
      ready: true,
      get currentId() { return wb.currentId; },
      get generation() { return wb.generation; },
      get renderedTurbineId() { return wb.renderedTurbineId; },
      get activeChannelId() { return wb.activeChannelId; },
      counters: wb.counters,
      rawWorkerMessages: () => wb.rawWorkerMessages,
      workerErrorMessages: () => wb.workerErrorMessages,
      workerRef: () => wb.worker,
      perfSamples: wb.perfSamples,
      renderLog: wb.renderLog,
      guardEvents: wb.guardEvents,
      fleet: () => wb.fleet.map((t) => ({ id: t.id, severity: t.severity, supplyLock: t.supplyLock, vesselShiftsRemaining: t.vesselShiftsRemaining, ledgerVersion: t.ledgerVersion, faultKind: t.faultKind })),
      lastResult: () => wb.currentResult,
      waveInfo: (id) => {
        const wf = wb.waveCache.get(id ?? wb.currentId);
        if (!wf) return null;
        return {
          id: wf.id ?? wb.currentId,
          fs: wf.fs, n: wf.n, channels: wf.channels.length,
          firstSample: wf.channels[4] ? wf.channels[4][0] : null,
          readableAfterPost: Number.isFinite(wf.channels[0][0]) && Number.isFinite(wf.channels[4][wf.n - 1]),
        };
      },
      select: (id) => wb.recordInteraction('debug-select', () => wb.select(id)),
      p90: (prefix) => wb.p90HandlerMs(prefix),
      gcHeap: async () => { if (typeof window.gc === 'function') window.gc(); return performance.memory?.usedJSHeapSize ?? null; },
    };
  }
}

export async function mountWorkbench() {
  const plotMod = await import('/diag/plot.js'); // 绘图模块按需加载
  const wb = new Workbench(plotMod);
  window.__diag = wb.debugHandle(); // 尽早暴露，供核验脚本等待
  await wb.init();
  return wb;
}
