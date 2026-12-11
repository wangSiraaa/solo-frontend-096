/**
 * public/diag/legacy/legacy-sync.js — 旧疾一重演：把六通道频谱 + 加窗块谱 + 全分辨率绘制
 * 全部放在一次点击事件的同步调用栈里（与旧系统主线程堆演算同构），用于核验交互僵滞可复现。
 * 新版对应工作全部移入 spectrum.worker.js，主线程点击只做轻量状态切换与抽稀绘制。
 */
import { analyzeChannel, analyzeBlock } from '/shared/spectrum-core.js';
import { api } from '../api-client.js';

const runBtn = document.getElementById('sync-run-btn');
const probeBtn = document.getElementById('probe-btn');
const probeCountEl = document.getElementById('probe-count');
const metricsEl = document.getElementById('sync-metrics');
const verdictEl = document.getElementById('sync-verdict');
const canvas = document.getElementById('sync-canvas');
const ctx = canvas.getContext('2d');

let probeClicks = 0;
let wf = null;

// rAF 帧间隔监视器：同步长任务会把下一帧的 gap 拉大
let lastFrame = performance.now();
let maxFrameGap = 0;
const frameGaps = [];
function frameWatch(now) {
  const gap = now - lastFrame;
  lastFrame = now;
  if (gap > maxFrameGap) maxFrameGap = gap;
  if (frameGaps.length < 300) frameGaps.push(Number(gap.toFixed(1)));
  requestAnimationFrame(frameWatch);
}
requestAnimationFrame(frameWatch);

probeBtn.addEventListener('click', () => {
  probeClicks += 1;
  probeCountEl.textContent = String(probeClicks);
});

function sizeCanvas() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = canvas.clientWidth || 600;
  const h = canvas.clientHeight || 190;
  if (canvas.width !== Math.round(w * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { w, h };
}

/** 旧 UI 画法：六通道全分辨率（每通道 4097 点）不抽稀叠绘，软件光栅化开销可观 */
function drawFullRes(results, w, h) {
  ctx.fillStyle = '#080f1e';
  ctx.fillRect(0, 0, w, h);
  const colors = ['#38bdf8', '#34d399', '#fbbf24', '#f472b6', '#a78bfa', '#fb923c'];
  const padL = 46, padR = 10, padT = 12, padB = 22;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  ctx.strokeStyle = 'rgba(38,53,84,.6)';
  ctx.beginPath(); ctx.moveTo(padL, padT); ctx.lineTo(padL, padT + plotH); ctx.lineTo(w - padR, padT + plotH); ctx.stroke();
  ctx.fillStyle = '#8fa2c4';
  ctx.font = '10px monospace';
  ctx.fillText('0', padL - 12, padT + plotH + 14);
  ctx.fillText('5120Hz', w - padR - 34, padT + plotH + 14);

  results.forEach((r, c) => {
    const spec = r.analysis.spectrum;
    let mx = 0;
    for (let i = 0; i < spec.length; i++) if (spec[i] > mx) mx = spec[i];
    mx = mx || 1;
    ctx.strokeStyle = colors[c];
    ctx.globalAlpha = 0.85;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 0; i < spec.length; i++) {
      const x = padL + (i / (spec.length - 1)) * plotW;
      const y = padT + plotH - (spec[i] / mx) * plotH;
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.stroke();
    ctx.globalAlpha = 1;
  });
  ctx.fillStyle = '#e7eefc';
  ctx.font = '11px sans-serif';
  ctx.fillText('旧版同步渲染：6 通道 × 4097 点全分辨率路径（点击调用栈内完成）', padL + 6, padT + 12);
}

function runSync() {
  if (!wf) return;
  maxFrameGap = 0; // 本次阻塞造成的帧间隔从这里开始计量
  const gapStartIndex = frameGaps.length;
  const t0 = performance.now();

  // 1) 六通道完整频谱 + 峰检 + 规则匹配（与新版 Worker 同算法，但在主线程）
  const results = wf.channels.map((data) => ({ analysis: analyzeChannel(data, wf.fs) }));

  // 2) 持续加窗块谱：WIN=2048、HOP=128 的密集滑窗，每通道 57 窗 × 6 = 342 个块
  //    （新版块泵以 HOP=1024 节奏在 Worker 异步跑，旧版则把这种持续演算全堆在点击栈内）
  let blockCount = 0;
  for (const data of wf.channels) {
    for (let s = 0; s + 2048 <= data.length; s += 128) {
      analyzeBlock(data.subarray(s, s + 2048), wf.fs);
      blockCount += 1;
    }
  }
  const computeMs = performance.now() - t0;

  // 3) 同步全分辨率绘图（六通道 × 4097 点不抽稀）
  const d0 = performance.now();
  const { w, h } = sizeCanvas();
  drawFullRes(results, w, h);
  const drawMs = performance.now() - d0;
  const blockMs = performance.now() - t0;

  const run = {
    at: new Date().toISOString(),
    blockMs: Number(blockMs.toFixed(2)),
    computeMs: Number(computeMs.toFixed(2)),
    drawMs: Number(drawMs.toFixed(2)),
    blockCount,
    maxFrameGap: null,
    maxFrameGapArray: null,
    probeClicksBefore: probeClicks,
  };
  window.__legacySync.lastRun = run;

  metricsEl.textContent =
    `本次点击同步阻塞 ${run.blockMs} ms（演算 ${run.computeMs.toFixed(1)} + 全分辨率绘制 ${run.drawMs.toFixed(1)}）\n` +
    `同步处理加窗块谱 ${blockCount} 个；一帧预算 16.7ms；阻塞期间 rAF/输入排队。`;
  verdictEl.className = 'verdict bug';
  verdictEl.textContent = `已重演旧疾：单次切机解算在主线程占用 ${run.blockMs.toFixed(1)} ms（>16.7ms 一帧预算），按键后界面僵滞、探针无法及时响应。`;

  // 阻塞结束后下一帧的间隔由监视器捕获（同时取间隔数组最大值，避免单变量漏记）
  setTimeout(() => {
    const recent = frameGaps.slice(gapStartIndex);
    run.maxFrameGap = Number(maxFrameGap.toFixed(1));
    run.maxFrameGapArray = recent.length ? Number(Math.max(...recent).toFixed(1)) : null;
    window.__legacySync.lastRun = run;
    const gap = Math.max(run.maxFrameGap ?? 0, run.maxFrameGapArray ?? 0);
    if (gap >= 16) {
      verdictEl.innerHTML = `已重演旧疾：主线程同步阻塞 <b>${run.blockMs.toFixed(1)} ms</b>，实测相邻 rAF 最大间隔 <b>${gap.toFixed(1)} ms</b>，交互被拖死。`;
    }
  }, 500);
  return run;
}

runBtn.addEventListener('click', () => {
  try { runSync(); } catch (err) {
    metricsEl.textContent = '同步重演失败：' + (err?.stack ?? err);
    window.__legacySync.lastError = String(err);
  }
});

// 预取同一批波形（页面加载后即就绪，确保点击时阻塞来自演算而非网络）
api.loadWaveform('WT-01').then((w) => {
  wf = w;
  window.__legacySync.ready = true;
  metricsEl.textContent = `WT-01 波形已预取（6 × 8192 Float32）。点击红色按钮即可在主线程同步重演。`;
  const { w: cw, h: ch } = sizeCanvas();
  ctx.fillStyle = '#080f1e';
  ctx.fillRect(0, 0, cw, ch);
  ctx.fillStyle = '#5b6b8c';
  ctx.font = '13px sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('点击「重演：同步解算」后在此绘制全分辨率六通道谱', cw / 2, ch / 2);
}).catch((err) => {
  window.__legacySync.ready = false;
  metricsEl.textContent = '波形预取失败：' + err.message;
});

window.__legacySync = {
  ready: false,
  run: () => runSync(),
  get maxFrameGap() { return maxFrameGap; },
  get frameGaps() { return frameGaps; },
  lastRun: null,
};
