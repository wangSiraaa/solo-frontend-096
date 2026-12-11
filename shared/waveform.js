/**
 * shared/waveform.js — 风场齿轮箱六通道高频振动波形的确定性合成
 *
 * 同一批波形被三处共用：
 *   1) server/server.js 启动时逐机组现算并以 Float32LE 平面二进制铺出（/api/turbines/:id/samples）；
 *   2) 浏览器 Worker 对取回的同一批采样做加窗 FFT / 峰定位；
 *   3) test/ 下三条核验路径直接引用本模块的真值参数。
 *
 * 无随机种子之外的任何不确定性：mulberry32 +  Box-Muller，给定机组 seed 逐位可复现。
 */

import { FS, N, CHANNELS } from './fleet.js';

/** 确定性伪随机数发生器 */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(rng) {
  // Box–Muller
  const u = Math.max(rng(), 1e-12);
  const v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/**
 * 故障谱型在各通道上的「故障分量增益」。
 * 故障能量集中在与故障测点就近的通道，其余通道仍可观测但较弱——
 * 与真实齿轮箱六通道布点一致，也让「跨通道聚合特征峰」有意义。
 */
function faultGroupGain(fault, channelIndex) {
  switch (fault) {
    case 'gear-mesh-hs':
      // 高速级啮合异常：啮合测点(4)与高速轴驱动端(0)最敏感
      return [2.2, 1.1, 1.0, 1.05, 2.6, 0.9][channelIndex] ?? 1;
    case 'gear-mesh-ls':
      // 低速级局部缺陷：低速轴驱动端(3)与啮合测点(4)最敏感
      return [1.0, 0.9, 1.05, 2.4, 1.8, 0.9][channelIndex] ?? 1;
    case 'bearing-bpfo':
      // 高速轴驱动端轴承外圈：通道 0/1 最敏感
      return [2.4, 1.8, 1.0, 0.9, 1.0, 1.1][channelIndex] ?? 1;
    default:
      return 1;
  }
}

/**
 * 合成单通道波形。
 * @param {object} turbine fleet.js 中的机组描述
 * @param {number} channelIndex 0..5
 * @returns {Float32Array} 长度 N 的加速度采样（量级约 m/s²）
 */
export function synthesizeChannel(turbine, channelIndex) {
  const ch = CHANNELS[channelIndex];
  const rng = mulberry32((turbine.seed * 7919 + channelIndex * 104729 + 17) >>> 0);
  const out = new Float32Array(N);
  const g = ch.gain;
  const fg = faultGroupGain(turbine.fault, channelIndex);
  const phase = rng() * Math.PI * 2;
  const noiseSigma = 0.09 * g;

  // 角频率（rad/s），与时间 t=i/FS 相乘得到相位；冲击载波同理
  const wRad = (f) => 2 * Math.PI * f;

  // 基础结构成分（所有机组都有，健康机组只余这些）
  const aLS = 0.1 * g; // 低速轴转频 2.5Hz
  const aIM = 0.14 * g; // 中速轴转频 17.5Hz
  const aHS = 0.18 * g; // 高速轴转频 25Hz
  const aMeshL = 0.3 * g; // 低速级啮合 250Hz
  const aMeshL2 = 0.1 * g; // 500Hz
  const aMeshH = 0.26 * g; // 高速级啮合 1850Hz
  const aMeshH2 = 0.09 * g; // 3700Hz
  const aMeshH3 = 0.05 * g; // 5550Hz
  const aRumble = 0.06 * g; // 0.7Hz 低频翻滚

  // 故障附加成分（幅度为信号真实峰值量级，谱归一化后可直接与阈值比较）
  const fault = turbine.fault;
  const addMeshHFault = fault === 'gear-mesh-hs';
  const addMeshLFault = fault === 'gear-mesh-ls';
  const addBearing = fault === 'bearing-bpfo';

  // 周期冲击序列的预计算脉冲表（在记录窗内按重复频率布脉冲）
  /** @type {{t:number, amp:number, tau:number, carrier:number}[]} */
  const impulses = [];
  if (addMeshHFault) {
    const repF = 25; // 高速轴转频冲击
    const period = 1 / repF;
    for (let t = phase * 0.01 % period; t < N / FS; t += period) {
      impulses.push({ t, amp: 0.5 * g * fg, tau: 0.0035, carrier: 2200 });
    }
  } else if (addMeshLFault) {
    const repF = 17.5; // 中间轴转频冲击
    const period = 1 / repF;
    for (let t = (phase * 0.01) % period; t < N / FS; t += period) {
      impulses.push({ t, amp: 0.42 * g * fg, tau: 0.005, carrier: 900 });
    }
  } else if (addBearing) {
    const repF = 137.5; // BPFO 外圈冲击
    const period = 1 / repF;
    for (let t = (phase * 0.001) % period; t < N / FS; t += period) {
      impulses.push({ t, amp: 0.85 * g * fg, tau: 0.0011, carrier: 2200 });
    }
  }

  // 故障边带显式正弦（调制产物，频率均为 bin 整数倍）
  /** @type {[number, number, number][]} [频率, 幅度, 相位] */
  const sidebands = [];
  if (addMeshHFault) {
    for (const k of [-2, -1, 1, 2]) {
      sidebands.push([1850 + k * 25, (k % 2 === 0 ? 0.1 : 0.18) * g * Math.min(fg, 1.6), rng() * 6.28]);
    }
  }
  if (addMeshLFault) {
    for (const k of [-2, -1, 1, 2]) {
      sidebands.push([250 + k * 17.5, (k % 2 === 0 ? 0.12 : 0.2) * g * Math.min(fg, 1.6), rng() * 6.28]);
    }
  }
  if (addBearing) {
    // BPFO 调制到高频共振载波上的边带（137.5 ± 少量转频）
    for (const k of [-1, 1]) {
      sidebands.push([2200 + k * 137.5, 0.16 * g * fg, rng() * 6.28]);
    }
  }

  const wLS = wRad(2.5);
  const wIM = wRad(17.5);
  const wHS = wRad(25);
  const wMeshL = wRad(250);
  const wMeshL2 = wRad(500);
  const wMeshH = wRad(1850);
  const wMeshH2 = wRad(3700);
  const wMeshH3 = wRad(5550);
  const wRumble = wRad(0.7);

  // 故障主分量增益
  const meshHBoost = addMeshHFault ? fg : 1;
  const meshLBoost = addMeshLFault ? fg : 1;
  const bpfoAmp = addBearing ? 0.72 * g * fg : 0;
  const bpfo2Amp = addBearing ? 0.4 * g * fg : 0;
  const bpfo3Amp = addBearing ? 0.22 * g * fg : 0;

  for (let i = 0; i < N; i++) {
    const t = i / FS;
    let y = 0;

    y += aRumble * Math.sin(wRumble * t + phase);
    y += aLS * Math.sin(wLS * t + phase * 1.7);
    y += aIM * Math.sin(wIM * t + phase * 0.6);
    y += aHS * Math.sin(wHS * t + phase * 2.3);

    y += aMeshL * meshLBoost * Math.sin(wMeshL * t + phase * 0.4);
    y += aMeshL2 * meshLBoost * Math.sin(wMeshL2 * t + phase * 1.1);
    y += aMeshH * meshHBoost * Math.sin(wMeshH * t + phase * 0.9);
    y += aMeshH2 * meshHBoost * Math.sin(wMeshH2 * t + phase * 1.4);
    y += aMeshH3 * meshHBoost * Math.sin(wMeshH3 * t + phase * 2.0);

    if (bpfoAmp > 0) {
      y += bpfoAmp * Math.sin(wRad(137.5) * t + phase);
      y += bpfo2Amp * Math.sin(wRad(275) * t + phase * 1.3);
      y += bpfo3Amp * Math.sin(wRad(412.5) * t + phase * 2.1);
    }

    for (const [f, amp, ph] of sidebands) {
      y += amp * Math.sin(wRad(f) * t + ph);
    }

    // 阻尼周期冲击：仅在脉冲邻近窗内计算指数衰减正弦
    for (const p of impulses) {
      const dt = t - p.t;
      if (dt >= 0 && dt < p.tau * 6) {
        y += p.amp * Math.exp(-dt / p.tau) * Math.sin(wRad(p.carrier) * dt);
      }
    }

    y += gaussian(rng) * noiseSigma;
    out[i] = y;
  }

  return out;
}

/** 合成一台机组的六通道波形（平面数组，顺序与 CHANNELS 一致） */
export function synthesizeTurbine(turbine) {
  const channels = CHANNELS.map((_, c) => synthesizeChannel(turbine, c));
  return { turbineId: turbine.id, fs: FS, n: N, channels };
}

/** 序列化为小端 Float32LE 平面二进制：channel c 占据 [c*N, (c+1)*N) */
export function encodeSamples(sampleSet) {
  const { channels } = sampleSet;
  const buf = new ArrayBuffer(channels.length * N * 4);
  const view = new DataView(buf);
  let offset = 0;
  for (const ch of channels) {
    for (let i = 0; i < N; i++) {
      view.setFloat32(offset, ch[i], true);
      offset += 4;
    }
  }
  return buf;
}
