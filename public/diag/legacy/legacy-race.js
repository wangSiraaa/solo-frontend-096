/**
 * public/diag/legacy/legacy-race.js — 旧疾二重演：早期 Worker 化控制器（无代次/归属守卫）
 *
 * 缺陷复现路径：
 *   点击 A(WT-01, 慢 350ms) → 立即点击 B(WT-03, 快 40ms)
 *   B 结果先到并上屏；A 的慢结果晚到后，控制器无条件渲染 → 当前 B 的曲线/峰被 A 盖掉。
 * 新版 workbench.js 用 generation + currentId 双校验彻底杜绝（见 path-ui 核验）。
 */
import { api } from '../api-client.js';

const autoBtn = document.getElementById('race-auto-btn');
const aBtn = document.getElementById('race-a-btn');
const bBtn = document.getElementById('race-b-btn');
const resetBtn = document.getElementById('race-reset-btn');
const stateEl = document.getElementById('race-state');
const logEl = document.getElementById('race-log');
const verdictEl = document.getElementById('race-verdict');
const canvas = document.getElementById('race-canvas');
const ctx = canvas.getContext('2d');

const SLOW_DELAY = { 'WT-01': 350, 'WT-03': 40 };
const waveforms = new Map();

const state = {
  selectedId: null, // 用户当前选定机组（界面应展示它）
  displayedId: null, // 屏幕实际被渲染的机组（可能被晚到旧果带偏）
  overwriteCount: 0,
  reqSeq: 0,
  log: [],
};

const worker = new Worker('/diag/legacy/race.worker.js', { type: 'module' });

function logLine(text, cls = '') {
  const div = document.createElement('div');
  if (cls) div.className = cls;
  div.textContent = text;
  logEl.prepend(div);
  while (logEl.children.length > 40) logEl.lastChild.remove();
  state.log.push({ t: Number(performance.now().toFixed(1)), text, cls });
}

function renderState() {
  stateEl.textContent =
    `selected=${state.selectedId ?? '—'}　displayed=${state.displayedId ?? '—'}　wrongOverwrites=${state.overwriteCount}`;
}

function drawRaceCanvas(msg) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = canvas.clientWidth || 560;
  const h = canvas.clientHeight || 190;
  if (canvas.width !== Math.round(w * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = '#080f1e';
  ctx.fillRect(0, 0, w, h);
  const padL = 44, padR = 12, padT = 26, padB = 24;
  const plotW = w - padL - padR, plotH = h - padT - padB;
  ctx.strokeStyle = 'rgba(38,53,84,.6)';
  ctx.strokeRect(padL, padT, plotW, plotH);
  ctx.fillStyle = '#e7eefc';
  ctx.font = 'bold 15px sans-serif';
  ctx.textAlign = 'left';
  const wrong = msg.turbineId !== state.selectedId;
  ctx.fillStyle = wrong ? '#f87171' : '#34d399';
  ctx.fillText(`屏幕当前曲线归属：${msg.turbineId}（${msg.kind}）${wrong ? '  ⚠ 与选定机组不一致！' : ' ✓'}`, padL + 6, 18);

  const peaks = msg.topPeaks ?? [];
  const maxAmp = Math.max(0.1, ...peaks.map((p) => p.amp));
  ctx.font = '10px monospace';
  ctx.textAlign = 'center';
  for (const p of peaks.slice(0, 10)) {
    const x = padL + Math.min(1, p.freqHz / 5120) * plotW;
    const bh = (p.amp / maxAmp) * (plotH - 10);
    ctx.strokeStyle = wrong ? '#f87171' : '#38bdf8';
    ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(x, padT + plotH); ctx.lineTo(x, padT + plotH - bh); ctx.stroke();
    ctx.fillStyle = '#fecaca';
    ctx.fillText(p.freqHz >= 1000 ? p.freqHz.toFixed(0) : p.freqHz.toFixed(1), x, padT + plotH - bh - 3);
  }
  ctx.fillStyle = '#8fa2c4';
  ctx.textAlign = 'center';
  ctx.fillText('0', padL, h - 8);
  ctx.fillText('频率 Hz（峰茎图）', padL + plotW / 2, h - 8);
}

// 旧控制器：收到任何 worker 结果就直接渲染，不校验 turbineId/代次
worker.addEventListener('message', (ev) => {
  const msg = ev.data;
  if (msg.type === 'race-error') {
    logLine(`Worker 错误 ${msg.turbineId}: ${msg.message}`, 'wrong');
    return;
  }
  if (msg.type !== 'race-result') return;

  const wrong = msg.turbineId !== state.selectedId;
  const seq = ++state.reqSeq; // 仅记录到达顺序，不做丢弃判断
  if (wrong) state.overwriteCount += 1;
  state.displayedId = msg.turbineId; // 无条件覆盖屏幕归属
  drawRaceCanvas(msg);
  renderState();

  logLine(
    `#${seq} 结果到达：${msg.turbineId}(${msg.kind}, 主峰 ${msg.keyFreq}Hz@${msg.keyChannel}) → 渲染；` +
    `此刻 selected=${state.selectedId}${wrong ? '  ❌ 旧果串台覆写' : '  ✓ 归属一致'}`,
    wrong ? 'wrong' : 'ok',
  );

  if (state.overwriteCount > 0) {
    verdictEl.className = 'verdict bug';
    verdictEl.textContent =
      `已复现旧疾：最后选定 ${state.selectedId}，但屏幕被晚到的 ${state.displayedId} 结果覆盖（wrongOverwrites=${state.overwriteCount}）。` +
      '运维若据此读数，可能把健康/其他机组误判停机——这正是新版代次令牌要消灭的问题。';
  }
});

async function ensureWave(id) {
  if (!waveforms.has(id)) waveforms.set(id, await api.loadWaveform(id));
  return waveforms.get(id);
}

async function switchTo(id, delayOverride) {
  state.selectedId = id; // 用户选择立即生效
  renderState();
  logLine(`用户切机 → ${id}（发出解算任务，模拟耗时 ${delayOverride ?? SLOW_DELAY[id] ?? 60}ms）`);
  const wf = await ensureWave(id);
  const reqId = `req-${++state.reqSeq}-${id}`;
  worker.postMessage({
    type: 'race-analyze',
    reqId,
    turbineId: id,
    fs: wf.fs,
    delayMs: delayOverride ?? SLOW_DELAY[id] ?? 60,
    channels: wf.channels.map((data, c) => ({ id: `ch${c}`, name: `ch${c}`, data })),
  });
}

async function autoReplay() {
  reset(false);
  await switchTo('WT-01');
  setTimeout(() => switchTo('WT-03'), 120); // 急切连点：A 尚未返回就切 B
}

function reset(clearLog = true) {
  state.selectedId = null;
  state.displayedId = null;
  state.overwriteCount = 0;
  state.reqSeq = 0;
  state.log = [];
  if (clearLog) logEl.innerHTML = '';
  verdictEl.className = 'verdict';
  verdictEl.textContent = '尚未重演。';
  ctx.clearRect(0, 0, canvas.clientWidth, canvas.clientHeight);
  renderState();
}

autoBtn.addEventListener('click', () => autoReplay());
aBtn.addEventListener('click', () => switchTo('WT-01'));
bBtn.addEventListener('click', () => switchTo('WT-03'));
resetBtn.addEventListener('click', () => reset(true));

window.__legacyRace = {
  get selectedId() { return state.selectedId; },
  get displayedId() { return state.displayedId; },
  get overwriteCount() { return state.overwriteCount; },
  log: state.log,
  autoReplay,
  switchTo,
  reset: () => reset(true),
};
renderState();
logLine('实验室就绪：波形批次与生产面板一致（服务端确定性现算）。', 'ok');
