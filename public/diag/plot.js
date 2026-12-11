/**
 * public/diag/plot.js — 波形/频谱 Canvas 绘图模块（由 workbench 动态 import，首页与 bootstrap 均不加载）
 *
 * 特点：
 *  - DPR 自适应 + ResizeObserver 重绘；按像素列做 min/max 抽稀，8192×6 点也只画数千段；
 *  - 频谱：曲线 + 检出峰红点 + 既定特征规则橙色虚线/标签 + 悬停读数；
 *  - 时域：六通道原始只读 Float32Array，支持「同图叠图（共享物理量纲）」与「分道堆叠」；
 *  - 游标按原始采样索引反查，onCursor 回传每个通道的真实采样值（不经过抽稀）。
 */

export const CHANNEL_COLORS = ['#38bdf8', '#34d399', '#fbbf24', '#f472b6', '#a78bfa', '#fb923c'];

const FONT = '11px "PingFang SC","Microsoft YaHei","Noto Sans CJK SC","WenQuanYi Micro Hei",sans-serif';
const FONT_SMALL = '10px "PingFang SC","Microsoft YaHei","Noto Sans CJK SC","WenQuanYi Micro Hei",sans-serif';
const PAD = { l: 60, r: 16, t: 16, b: 36 };

function setupCanvas(canvas) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = canvas.clientWidth || canvas.parentElement?.clientWidth || 300;
  const h = canvas.clientHeight || canvas.parentElement?.clientHeight || 150;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

function niceTicks(min, max, count = 5) {
  const span = max - min || 1;
  const raw = span / count;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const norm = raw / mag;
  const step = (norm >= 5 ? 10 : norm >= 2 ? 5 : norm >= 1 ? 2 : 1) * mag;
  const ticks = [];
  for (let v = Math.ceil(min / step) * step; v <= max + 1e-9; v += step) {
    ticks.push(Number(v.toFixed(6)));
  }
  return ticks;
}

/* ============================== 频谱图 ============================== */

export function createSpectrumPlot(canvas, hooks = {}) {
  let data = null; // { channels, activeChannelId, fs }
  let xRange = [0, 5120];
  let hoverX = null; // CSS px
  let resizeObs = null;

  function activeChannel() {
    if (!data) return null;
    return data.channels.find((c) => c.channelId === data.activeChannelId) ?? data.channels[0] ?? null;
  }

  function draw() {
    const { ctx, w, h } = setupCanvas(canvas);
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = '#080f1e';
    ctx.fillRect(0, 0, w, h);

    const ch = activeChannel();
    if (!ch || !ch.spectrum) {
      ctx.fillStyle = '#5b6b8c';
      ctx.font = FONT;
      ctx.textAlign = 'center';
      ctx.fillText('暂无频谱数据', w / 2, h / 2);
      return;
    }

    const binHz = ch.binHz;
    const nyquist = (ch.spectrum.length - 1) * binHz;
    const [xMin, xMax] = xRange;
    const i0 = Math.max(0, Math.floor(xMin / binHz));
    const i1 = Math.min(ch.spectrum.length - 1, Math.ceil(xMax / binHz));

    // y 范围（取可见区间最大值的 1.12 倍，至少 0.05）
    let yMax = 0.05;
    for (let i = i0; i <= i1; i++) if (ch.spectrum[i] > yMax) yMax = ch.spectrum[i];
    yMax *= 1.12;

    const plotW = w - PAD.l - PAD.r;
    const plotH = h - PAD.t - PAD.b;
    const X = (f) => PAD.l + ((f - xMin) / (xMax - xMin)) * plotW;
    const Y = (a) => PAD.t + plotH - (a / yMax) * plotH;

    // 网格 + y 轴刻度
    ctx.strokeStyle = 'rgba(38,53,84,.55)';
    ctx.lineWidth = 1;
    ctx.fillStyle = '#8fa2c4';
    ctx.font = FONT_SMALL;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (const t of niceTicks(0, yMax, 4)) {
      const y = Y(t);
      ctx.beginPath(); ctx.moveTo(PAD.l, y); ctx.lineTo(w - PAD.r, y); ctx.stroke();
      ctx.fillText(t >= 1 ? t.toFixed(1) : t.toFixed(2), PAD.l - 7, y);
    }
    // x 轴刻度
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    const xStep = xMax - xMin <= 700 ? 100 : xMax - xMin <= 2600 ? 250 : 500;
    for (let f = Math.ceil(xMin / xStep) * xStep; f <= xMax + 1e-6; f += xStep) {
      const x = X(f);
      ctx.strokeStyle = 'rgba(38,53,84,.4)';
      ctx.beginPath(); ctx.moveTo(x, PAD.t); ctx.lineTo(x, PAD.t + plotH); ctx.stroke();
      ctx.fillStyle = '#8fa2c4';
      ctx.fillText(`${f}`, x, PAD.t + plotH + 7);
    }
    // 轴标题
    ctx.fillStyle = '#6f82a8';
    ctx.font = FONT_SMALL;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    ctx.fillText('频率 Hz', PAD.l + plotW / 2, h - 3);
    ctx.save();
    ctx.translate(13, PAD.t + plotH / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.textBaseline = 'middle';
    ctx.fillText('幅值 (m/s²)', 0, 0);
    ctx.restore();

    // 特征规则竖线（仅当前通道命中的规则）
    for (const m of ch.matches ?? []) {
      if (m.expectedHz < xMin || m.expectedHz > xMax) continue;
      const x = X(m.matchedFreqHz ?? m.expectedHz);
      ctx.strokeStyle = 'rgba(251,191,36,.55)';
      ctx.setLineDash([5, 4]);
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(x, PAD.t); ctx.lineTo(x, PAD.t + plotH); ctx.stroke();
      ctx.setLineDash([]);
    }

    // 频谱曲线 + 渐变填充（按像素列把 bin 抽稀，填充与描边共用同一点列）
    const cols = Math.max(2, Math.floor(plotW));
    const pts = [];
    for (let px = 0; px <= cols; px++) {
      const bin = Math.min(i1, Math.max(i0, i0 + Math.round((px / cols) * (i1 - i0))));
      pts.push({ x: X(bin * binHz), y: Y(ch.spectrum[bin]) });
    }
    const grad = ctx.createLinearGradient(0, PAD.t, 0, PAD.t + plotH);
    grad.addColorStop(0, 'rgba(56,189,248,.35)');
    grad.addColorStop(1, 'rgba(56,189,248,.02)');
    ctx.beginPath();
    ctx.moveTo(pts[0].x, Y(0));
    for (const p of pts) ctx.lineTo(p.x, p.y);
    ctx.lineTo(pts[pts.length - 1].x, Y(0));
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    ctx.beginPath();
    pts.forEach((p, idx) => (idx === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 1.4;
    ctx.stroke();

    // 检出峰标记（取幅值最高的若干，且落在视窗）
    const peaks = (ch.peaks ?? []).filter((p) => p.freqHz >= xMin && p.freqHz <= xMax).slice(0, 10);
    for (const p of peaks) {
      const x = X(p.freqHz);
      const y = Y(p.amp);
      ctx.beginPath(); ctx.arc(x, y, 3.4, 0, Math.PI * 2);
      ctx.fillStyle = '#f87171'; ctx.fill();
      ctx.strokeStyle = '#fff'; ctx.lineWidth = 1; ctx.stroke();
    }

    // 峰标签：按幅值优先，做简单的屏幕矩形碰撞避让（密集边带/低频簇自动上下错开）
    ctx.fillStyle = '#fecaca';
    ctx.font = FONT_SMALL;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    const labelBoxes = [];
    for (const p of peaks.slice(0, 7)) {
      const x = Math.min(w - PAD.r - 16, Math.max(PAD.l + 16, X(p.freqHz)));
      const y = Y(p.amp);
      const label = p.freqHz >= 1000 ? p.freqHz.toFixed(0) : p.freqHz.toFixed(1);
      for (const lift of [8, 22, 36, 50]) {
        const ly = y - lift; // 文字底边
        const box = { x: x - 15, y: ly - 11, w: 30, h: 12 };
        const collide = labelBoxes.some((b) =>
          !(box.x + box.w < b.x || box.x > b.x + b.w || box.y + box.h < b.y || box.y > b.y + b.h));
        if (!collide && ly > PAD.t + 2) {
          labelBoxes.push(box);
          ctx.fillText(label, x, ly);
          break;
        }
      }
    }

    // 悬停十字线与读数
    if (hoverX !== null && hoverX >= PAD.l && hoverX <= w - PAD.r) {
      const f = xMin + ((hoverX - PAD.l) / plotW) * (xMax - xMin);
      const bin = Math.min(ch.spectrum.length - 1, Math.max(0, Math.round(f / binHz)));
      const amp = ch.spectrum[bin];
      ctx.strokeStyle = 'rgba(231,238,252,.5)';
      ctx.setLineDash([3, 3]);
      ctx.beginPath(); ctx.moveTo(hoverX, PAD.t); ctx.lineTo(hoverX, PAD.t + plotH); ctx.stroke();
      ctx.setLineDash([]);
      const y = Y(amp);
      ctx.beginPath(); ctx.arc(X(bin * binHz), y, 3, 0, Math.PI * 2);
      ctx.fillStyle = '#e7eefc'; ctx.fill();
      hooks.onHover?.({ freqHz: bin * binHz, amp, x: hoverX });
    } else {
      hooks.onHover?.(null);
    }
  }

  function eventX(ev) {
    const rect = canvas.getBoundingClientRect();
    return ev.clientX - rect.left;
  }
  canvas.addEventListener('mousemove', (ev) => { hoverX = eventX(ev); draw(); });
  canvas.addEventListener('mouseleave', () => { hoverX = null; draw(); });

  if (typeof ResizeObserver !== 'undefined') {
    resizeObs = new ResizeObserver(() => draw());
    resizeObs.observe(canvas);
  }
  window.addEventListener('resize', draw);

  return {
    setData(next) { data = next; draw(); },
    setActiveChannel(id) { if (data) { data.activeChannelId = id; draw(); } },
    setRange(range) {
      const presets = { all: [0, 5120], low: [0, 600], mesh: [1500, 4000], bearing: [100, 500] };
      xRange = Array.isArray(range) ? range : (presets[range] ?? presets.all);
      hoverX = null;
      draw();
    },
    redraw: draw,
    destroy() { resizeObs?.disconnect(); window.removeEventListener('resize', draw); },
  };
}

/* ============================== 时域波形图 ============================== */

export function createWaveformPlot(canvas, hooks = {}) {
  let data = null; // { channels:[{id,name,color,data:Float32Array}], fs, overlay }
  let visible = new Set();
  let cursorIndex = null;
  let cursorX = null;
  let resizeObs = null;

  function draw() {
    const { ctx, w, h } = setupCanvas(canvas);
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = '#080f1e';
    ctx.fillRect(0, 0, w, h);
    if (!data || !data.channels?.length) {
      ctx.fillStyle = '#5b6b8c'; ctx.font = FONT; ctx.textAlign = 'center';
      ctx.fillText('暂无波形', w / 2, h / 2);
      return;
    }

    const n = data.channels[0].data.length;
    const tMax = (n - 1) / data.fs;
    const plotW = w - PAD.l - PAD.r;
    const plotH = h - PAD.t - PAD.b;
    const X = (i) => PAD.l + (i / (n - 1)) * plotW;

    const active = data.channels.filter((c) => visible.has(c.id));
    if (active.length === 0) {
      ctx.fillStyle = '#5b6b8c'; ctx.font = FONT; ctx.textAlign = 'center';
      ctx.fillText('所有通道已隐藏', w / 2, h / 2);
      return;
    }

    // 时间轴刻度
    ctx.fillStyle = '#8fa2c4'; ctx.font = FONT_SMALL; ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    const tStep = tMax <= 1 ? 0.1 : 0.2;
    for (let t = 0; t <= tMax + 1e-9; t += tStep) {
      const x = X(Math.round((t / tMax) * (n - 1)));
      ctx.strokeStyle = 'rgba(38,53,84,.4)';
      ctx.beginPath(); ctx.moveTo(x, PAD.t); ctx.lineTo(x, PAD.t + plotH); ctx.stroke();
      ctx.fillText(`${t.toFixed(1)}s`, x, PAD.t + plotH + 7);
    }
    ctx.fillStyle = '#6f82a8';
    ctx.textBaseline = 'bottom';
    ctx.fillText('时间 s', PAD.l + plotW / 2, h - 3);

    const bucketCount = Math.max(2, Math.floor(plotW));

    if (data.overlay) {
      // ---- 同图叠图：共享物理量纲，按全部可见通道全局 min/max 定标 ----
      let yMin = Infinity, yMax = -Infinity;
      for (const c of active) for (let i = 0; i < n; i++) {
        const v = c.data[i];
        if (v < yMin) yMin = v;
        if (v > yMax) yMax = v;
      }
      if (yMin === yMax) { yMin -= 1; yMax += 1; }
      const pad = (yMax - yMin) * 0.06;
      yMin -= pad; yMax += pad;
      const Y = (v) => PAD.t + plotH - ((v - yMin) / (yMax - yMin)) * plotH;

      // 零基线
      if (yMin < 0 && yMax > 0) {
        ctx.strokeStyle = 'rgba(143,162,196,.35)';
        ctx.beginPath(); ctx.moveTo(PAD.l, Y(0)); ctx.lineTo(w - PAD.r, Y(0)); ctx.stroke();
      }
      // y 刻度
      ctx.fillStyle = '#8fa2c4'; ctx.font = FONT_SMALL; ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
      for (const t of niceTicks(yMin, yMax, 4)) {
        const y = Y(t);
        ctx.strokeStyle = 'rgba(38,53,84,.4)';
        ctx.beginPath(); ctx.moveTo(PAD.l, y); ctx.lineTo(w - PAD.r, y); ctx.stroke();
        ctx.fillText(t.toFixed(1), PAD.l - 6, y);
      }

      for (const c of active) {
        ctx.strokeStyle = c.color;
        ctx.lineWidth = 1;
        ctx.globalAlpha = 0.92;
        ctx.beginPath();
        for (let b = 0; b < bucketCount; b++) {
          const iStart = Math.floor((b / bucketCount) * (n - 1));
          const iEnd = Math.max(iStart + 1, Math.floor(((b + 1) / bucketCount) * (n - 1)));
          let mn = Infinity, mx = -Infinity;
          for (let i = iStart; i < iEnd && i < n; i++) {
            const v = c.data[i];
            if (v < mn) mn = v;
            if (v > mx) mx = v;
          }
          const x = PAD.l + ((b + 0.5) / bucketCount) * plotW;
          ctx.moveTo(x, Y(mn));
          ctx.lineTo(x, Y(mx));
        }
        ctx.stroke();
        ctx.globalAlpha = 1;
      }

      drawCursor(ctx, w, h, {
        X, Y, n, active, mode: 'overlay',
      });
    } else {
      // ---- 分道堆叠：每通道独立量程 ----
      const laneH = plotH / active.length;
      active.forEach((c, li) => {
        const top = PAD.t + li * laneH;
        const bottom = top + laneH;
        let yMin = Infinity, yMax = -Infinity;
        for (let i = 0; i < n; i++) { const v = c.data[i]; if (v < yMin) yMin = v; if (v > yMax) yMax = v; }
        if (yMin === yMax) { yMin -= 1; yMax += 1; }
        const p = (yMax - yMin) * 0.08;
        yMin -= p; yMax += p;
        const Y = (v) => top + 4 + (1 - (v - yMin) / (yMax - yMin)) * (laneH - 8);

        ctx.strokeStyle = 'rgba(38,53,84,.5)';
        ctx.strokeRect(PAD.l, top, plotW, laneH - 3);
        if (yMin < 0 && yMax > 0) {
          ctx.strokeStyle = 'rgba(143,162,196,.25)';
          ctx.beginPath(); ctx.moveTo(PAD.l, Y(0)); ctx.lineTo(w - PAD.r, Y(0)); ctx.stroke();
        }
        ctx.fillStyle = c.color; ctx.font = FONT_SMALL; ctx.textAlign = 'left'; ctx.textBaseline = 'top';
        ctx.fillText(c.name, PAD.l + 6, top + 4);

        ctx.strokeStyle = c.color; ctx.lineWidth = 1;
        ctx.beginPath();
        for (let b = 0; b < bucketCount; b++) {
          const iStart = Math.floor((b / bucketCount) * (n - 1));
          const iEnd = Math.max(iStart + 1, Math.floor(((b + 1) / bucketCount) * (n - 1)));
          let mn = Infinity, mx = -Infinity;
          for (let i = iStart; i < iEnd && i < n; i++) {
            const v = c.data[i];
            if (v < mn) mn = v;
            if (v > mx) mx = v;
          }
          const x = PAD.l + ((b + 0.5) / bucketCount) * plotW;
          ctx.moveTo(x, Y(mn));
          ctx.lineTo(x, Y(mx));
        }
        ctx.stroke();

        if (cursorIndex !== null) {
          const x = X(cursorIndex);
          ctx.beginPath(); ctx.arc(x, Y(c.data[cursorIndex]), 3, 0, Math.PI * 2);
          ctx.fillStyle = '#fff'; ctx.fill();
          ctx.strokeStyle = c.color; ctx.lineWidth = 1.5; ctx.stroke();
        }
      });

      if (cursorIndex !== null) {
        const x = X(cursorIndex);
        ctx.strokeStyle = 'rgba(34,211,238,.8)';
        ctx.setLineDash([4, 3]); ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(x, PAD.t); ctx.lineTo(x, PAD.t + plotH); ctx.stroke();
        ctx.setLineDash([]);
      }
    }
  }

  function drawCursor(ctx, w, h, { X, Y, n, active, mode }) {
    if (cursorIndex === null) return;
    const x = X(cursorIndex);
    ctx.strokeStyle = 'rgba(34,211,238,.85)';
    ctx.setLineDash([4, 3]); ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(x, PAD.t); ctx.lineTo(x, PAD.t + (h - PAD.t - PAD.b)); ctx.stroke();
    ctx.setLineDash([]);
    for (const c of active) {
      const y = Y(c.data[cursorIndex]);
      ctx.beginPath(); ctx.arc(x, y, 3.6, 0, Math.PI * 2);
      ctx.fillStyle = c.color; ctx.fill();
      ctx.strokeStyle = '#fff'; ctx.lineWidth = 1; ctx.stroke();
    }
  }

  function updateCursorFromEvent(ev) {
    if (!data) return;
    const rect = canvas.getBoundingClientRect();
    const x = ev.clientX - rect.left;
    cursorX = x;
    const plotW = rect.width - PAD.l - PAD.r;
    const ratio = Math.min(1, Math.max(0, (x - PAD.l) / plotW));
    const n = data.channels[0].data.length;
    cursorIndex = Math.round(ratio * (n - 1));
    const t = cursorIndex / data.fs;
    const values = data.channels
      .filter((c) => visible.has(c.id))
      .map((c) => ({ id: c.id, name: c.name, color: c.color, value: c.data[cursorIndex] }));
    hooks.onCursor?.({ index: cursorIndex, t, values });
    draw();
  }

  canvas.addEventListener('mousemove', updateCursorFromEvent);
  canvas.addEventListener('mouseleave', () => {
    cursorIndex = null;
    hooks.onCursor?.(null);
    draw();
  });

  if (typeof ResizeObserver !== 'undefined') {
    resizeObs = new ResizeObserver(() => draw());
    resizeObs.observe(canvas);
  }
  window.addEventListener('resize', draw);

  return {
    setData(next) {
      data = next;
      if (next) visible = new Set(next.channels.map((c) => c.id));
      cursorIndex = null;
      draw();
    },
    setVisibility(ids) { visible = new Set(ids); draw(); },
    setOverlay(overlay) { if (data) { data.overlay = overlay; draw(); } },
    redraw: draw,
    destroy() { resizeObs?.disconnect(); window.removeEventListener('resize', draw); },
  };
}
