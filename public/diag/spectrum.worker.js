/**
 * public/diag/spectrum.worker.js — 后台频谱解算 Worker（模块 worker）
 *
 * 所有沉重 FFT / 峰检 / 分类都在这里执行，主线程只负责投递与渲染，
 * 因此高速切机期间点击事件不被演算阻塞。
 *
 * 协议：
 *   主线程 → Worker
 *     { type:'analyze', jobId, turbineId, gen, fs, channels:[{id,name,data:Float32Array}] }
 *       —— 结构化克隆投递（策略 B）：主线程保留只读原件用于叠图/游标；
 *     { type:'block',   blockId, turbineId, gen, blockIndex, blockCount, fs,
 *       channels:[{id,name,data:Float32Array}] }
 *       —— 持续加窗块解算泵的单个 2048 点块。
 *   Worker → 主线程
 *     { type:'result', jobId, turbineId, gen, computeMs, channels:[{...,spectrum:Float32Array(转移)}], summary }
 *     { type:'block-result', blockId, turbineId, gen, blockIndex, blockCount, channelPeaks }
 *     { type:'error', jobId|blockId, turbineId, gen, message }
 *
 * 谱缓冲通过 Transferable 回传（Worker 侧不再需要），避免大块回拷；
 * 采样块去程采用结构化克隆而非 transfer，以保住主线程原件（详见 workbench 设计权衡）。
 */
import { analyzeChannel, analyzeBlock, analyzeTurbineChannels } from '/shared/spectrum-core.js';

self.onmessage = (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== 'object') return;

  try {
    if (msg.type === 'analyze') {
      const t0 = performance.now();
      const inputs = msg.channels.map((ch) => ({
        channelId: ch.id,
        channelName: ch.name,
        analysis: analyzeChannel(ch.data, msg.fs),
      }));
      const summary = analyzeTurbineChannels(inputs);
      const computeMs = performance.now() - t0;

      // 取出谱数组用于转移；channelSummaries 与 inputs 共享同一 spectrum 引用
      const outChannels = summary.channelSummaries.map((ch) => ({
        channelId: ch.channelId,
        channelName: ch.channelName,
        binHz: ch.binHz,
        peaks: ch.peaks,
        matches: ch.matches,
        spectrum: ch.spectrum,
      }));
      const transfer = outChannels.map((ch) => ch.spectrum.buffer);

      self.postMessage(
        {
          type: 'result',
          jobId: msg.jobId,
          turbineId: msg.turbineId,
          gen: msg.gen,
          computeMs: Number(computeMs.toFixed(2)),
          channels: outChannels,
          summary: {
            kind: summary.kind,
            label: summary.label,
            severity: summary.severity,
            confidence: summary.confidence,
            evidence: summary.evidence,
            topPeaks: summary.topPeaks,
          },
        },
        transfer,
      );
      return;
    }

    if (msg.type === 'block') {
      const t0 = performance.now();
      const channelPeaks = msg.channels.map((ch) => {
        const r = analyzeBlock(ch.data, msg.fs);
        return {
          channelId: ch.id,
          channelName: ch.name,
          peaks: r.peaks.slice(0, 3).map((p) => ({ freqHz: Number(p.freqHz.toFixed(1)), amp: Number(p.amp.toFixed(3)) })),
          matches: r.matches.filter((m) => m.amp >= 0.12).slice(0, 3),
        };
      });
      self.postMessage({
        type: 'block-result',
        blockId: msg.blockId,
        turbineId: msg.turbineId,
        gen: msg.gen,
        blockIndex: msg.blockIndex,
        blockCount: msg.blockCount,
        computeMs: Number((performance.now() - t0).toFixed(2)),
        channelPeaks,
      });
      return;
    }

    if (msg.type === 'ping') {
      self.postMessage({ type: 'ready', at: performance.now() });
    }
  } catch (err) {
    self.postMessage({
      type: 'error',
      jobId: msg.jobId ?? null,
      blockId: msg.blockId ?? null,
      turbineId: msg.turbineId ?? null,
      gen: msg.gen ?? null,
      message: String(err?.stack ?? err),
    });
  }
};
