/**
 * shared/spectrum-core.js — 零依赖频谱分析内核（ isomorphic：Node 与浏览器 Worker 共用）
 *
 * 流水线：浮点采样块 → Hann 加窗 → Radix-2 FFT → 幅值谱（按窗能量归一，
 * 读数即信号峰值量级）→ 局部极大 + 贪心最小间距峰检 + 二次插值 →
 * 与 fleet.FEATURE_RULES 匹配 → 跨通道故障分类。
 *
 * 设计为纯函数、无 DOM、无定时器，便于 node:test 直接核验，也便于 Worker 调用。
 */

import { FEATURE_RULES, FAULT_PROFILES, FS, N, BLOCK_WIN } from './fleet.js';

/** 原地迭代 Radix-2 FFT（长度必须为 2 的幂）。invert=true 为逆变换。 */
export function fftRadix2(re, im, invert = false) {
  const n = re.length;
  if (n <= 1) return;
  // 位逆序置换
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr;
      const ti = im[i]; im[i] = im[j]; im[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const angle = (invert ? 2 : -2) * Math.PI / len;
    const wlr = Math.cos(angle);
    const wli = Math.sin(angle);
    for (let i = 0; i < n; i += len) {
      let wr = 1;
      let wi = 0;
      for (let k = 0; k < half; k++) {
        const a = i + k;
        const b = a + half;
        const vr = re[b] * wr - im[b] * wi;
        const vi = re[b] * wi + im[b] * wr;
        re[b] = re[a] - vr;
        im[b] = im[a] - vi;
        re[a] += vr;
        im[a] += vi;
        const nextWr = wr * wlr - wi * wli;
        wi = wr * wli + wi * wlr;
        wr = nextWr;
      }
    }
  }
  if (invert) {
    for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
  }
}

/** Hann 窗（周期型，长度 n），返回 Float64Array 供加窗使用 */
export function hannWindow(n) {
  const w = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    w[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / n));
  }
  return w;
}

/**
 * 计算单边幅值谱。
 * @param {Float32Array|Float64Array} samples 时域采样
 * @param {number} fs 采样率
 * @param {{fftSize?:number, window?:boolean}} [opts]
 * @returns {{binHz:number, spectrum:Float32Array, fftSize:number, windowSum:number}}
 *   spectrum 长度 fftSize/2+1，单位与采样相同（峰值幅值归一）
 */
export function magnitudeSpectrum(samples, fs, opts = {}) {
  const len = samples.length;
  let fftSize = opts.fftSize ?? 1;
  while (fftSize < len) fftSize <<= 1;
  if (fftSize !== len && opts.fftSize) fftSize = opts.fftSize; // 允许显式指定（须为 2 幂且 >=? 这里允许 <= 截断由调用方切窗）
  const re = new Float64Array(fftSize);
  const im = new Float64Array(fftSize);
  const useWindow = opts.window !== false;
  const win = useWindow ? hannWindow(len) : null;
  let windowSum = 0;
  for (let i = 0; i < len; i++) {
    const w = win ? win[i] : 1;
    re[i] = samples[i] * w;
    windowSum += w;
  }
  fftRadix2(re, im, false);

  const bins = fftSize / 2 + 1;
  const spectrum = new Float32Array(bins);
  // 幅值归一：单边谱 ×2 / 窗能量和（直流与奈奎斯特不折半，这里近似处理影响极小）
  const scale = 2 / (windowSum || 1);
  for (let k = 0; k < bins; k++) {
    const mag = Math.hypot(re[k], im[k]);
    spectrum[k] = mag * scale;
  }
  return { binHz: fs / fftSize, spectrum, fftSize, windowSum };
}

/**
 * 峰检测：局部极大 + 幅值阈值 + 贪心最小频距 + 二次插值。
 * @returns {Array<{freqHz:number, amp:number, bin:number}>} 按幅值降序（截取 topK）
 */
export function findPeaks(spectrum, binHz, opts = {}) {
  const threshold = opts.threshold ?? 0.08;
  const minBinDist = opts.minBinDist ?? 3;
  const topK = opts.topK ?? 12;
  const n = spectrum.length;
  const candidates = [];
  for (let i = 1; i < n - 1; i++) {
    const p = spectrum[i];
    if (p < threshold) continue;
    if (p > spectrum[i - 1] && p >= spectrum[i + 1]) {
      // 二次插值求亚 bin 峰位
      const a = spectrum[i - 1];
      const b = spectrum[i + 1];
      const denom = a - 2 * p + b;
      let delta = denom !== 0 ? (0.5 * (a - b)) / denom : 0;
      if (delta > 1) delta = 1;
      if (delta < -1) delta = -1;
      candidates.push({ bin: i + delta, freqHz: (i + delta) * binHz, amp: p });
    }
  }
  candidates.sort((x, y) => y.amp - x.amp);
  const accepted = [];
  for (const c of candidates) {
    if (accepted.every((a) => Math.abs(a.bin - c.bin) >= minBinDist)) {
      accepted.push(c);
      if (accepted.length >= topK) break;
    }
  }
  return accepted;
}

/** 把检出峰与既定特征规则匹配（每条规则取容差内最强峰） */
export function matchFeatureRules(peaks, rules = FEATURE_RULES) {
  const matches = [];
  for (const rule of rules) {
    let best = null;
    for (const p of peaks) {
      const d = Math.abs(p.freqHz - rule.freq);
      if (d <= rule.tol && (!best || p.amp > best.amp)) {
        best = { ...p, deltaHz: p.freqHz - rule.freq };
      }
    }
    if (best) {
      matches.push({
        ruleId: rule.id,
        label: rule.label,
        group: rule.group,
        expectedHz: rule.freq,
        tolHz: rule.tol,
        matchedFreqHz: Number(best.freqHz.toFixed(2)),
        amp: Number(best.amp.toFixed(4)),
        deltaHz: Number(best.deltaHz.toFixed(2)),
      });
    }
  }
  return matches;
}

/** 单通道完整分析（全记录 Hann FFT + 峰 + 规则匹配） */
export function analyzeChannel(samples, fs = FS, opts = {}) {
  const { binHz, spectrum } = magnitudeSpectrum(samples, fs, { fftSize: N });
  const peaks = findPeaks(spectrum, binHz, opts.peak ?? {});
  const matches = matchFeatureRules(peaks);
  return { spectrum, binHz, peaks, matches };
}

/** 单个加窗块分析（块长默认 BLOCK_WIN，供持续块解算泵使用） */
export function analyzeBlock(block, fs = FS, blockWin = BLOCK_WIN) {
  const { binHz, spectrum } = magnitudeSpectrum(block, fs, { fftSize: blockWin });
  const peaks = findPeaks(spectrum, binHz, { threshold: 0.1, minBinDist: 2, topK: 6 });
  const matches = matchFeatureRules(peaks);
  return { binHz, spectrum, peaks, matches };
}

/**
 * 跨六通道聚合 + 故障分类。
 * @param {Array<{channelId:string, channelName:string, analysis:object}>} channelInputs
 * @returns {{kind:string,label:string,severity:string,confidence:number,
 *   evidence:Array, topPeaks:Array, channelSummaries:Array}}
 */
export function analyzeTurbineChannels(channelInputs) {
  const channelSummaries = channelInputs.map(({ channelId, channelName, analysis }) => ({
    channelId,
    channelName,
    binHz: analysis.binHz,
    spectrum: analysis.spectrum,
    peaks: analysis.peaks,
    matches: analysis.matches,
  }));

  // 每个规则在所有通道上的最强匹配（故障能量至少在一个就近通道显著）
  const ruleBest = new Map();
  for (const ch of channelSummaries) {
    for (const m of ch.matches) {
      const cur = ruleBest.get(m.ruleId);
      if (!cur || m.amp > cur.amp) ruleBest.set(m.ruleId, { ...m, channelId: ch.channelId });
    }
  }

  const evidence = [];
  let kind = 'healthy';
  let confidence = 0.5;

  // 判定优先级：轴承外圈 → 高速级啮合 → 低速级啮合
  const decide = (profileKey) => {
    const profile = FAULT_PROFILES[profileKey];
    const key = ruleBest.get(profile.keyRule);
    if (key && key.amp >= profile.threshold) {
      const hitRules = profile.rules
        .map((id) => ruleBest.get(id))
        .filter(Boolean)
        .map((m) => ({ ruleId: m.ruleId, label: m.label, freqHz: m.matchedFreqHz, amp: m.amp, channelId: m.channelId }));
      evidence.push(...hitRules);
      // 置信度：主特征越超阈值越高，且伴生特征命中越多越高
      const ratio = key.amp / profile.threshold;
      confidence = Math.min(0.99, 0.62 + Math.min(0.3, (ratio - 1) * 0.25) + hitRules.length * 0.04);
      return true;
    }
    return false;
  };

  if (decide('bearing-bpfo')) kind = 'bearing-bpfo';
  else if (decide('gear-mesh-hs')) kind = 'gear-mesh-hs';
  else if (decide('gear-mesh-ls')) kind = 'gear-mesh-ls';

  const profile = FAULT_PROFILES[kind];

  // 跨通道 Top 特征峰（工单载荷 / 右侧表格用）：按幅值取全局最强，保留通道归属
  const all = [];
  for (const ch of channelSummaries) {
    for (const p of ch.peaks) {
      all.push({ channelId: ch.channelId, channelName: ch.channelName, freqHz: Number(p.freqHz.toFixed(2)), amp: Number(p.amp.toFixed(4)) });
    }
  }
  all.sort((a, b) => b.amp - a.amp);
  const topPeaks = all.slice(0, 18);

  return {
    kind,
    label: profile.label,
    severity: profile.severity,
    confidence: Number(confidence.toFixed(3)),
    evidence,
    topPeaks,
    channelSummaries,
  };
}

/** 从二进制平面缓冲解出六通道 Float32Array 视图（不拷贝，偏移布局与 encodeSamples 对应） */
export function decodeSamplesBuffer(buffer, channelCount, n) {
  const channels = [];
  for (let c = 0; c < channelCount; c++) {
    channels.push(new Float32Array(buffer, c * n * 4, n));
  }
  return channels;
}
