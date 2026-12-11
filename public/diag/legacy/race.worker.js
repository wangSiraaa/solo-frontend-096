/**
 * public/diag/legacy/race.worker.js — 旧版线程化改造的 Worker（故意不做归属校验）
 * 真实跑同一批波形的频谱分析，并用 delayMs 模拟「前一台机组解算/排队更久、结果晚到」。
 */
import { analyzeChannel, analyzeTurbineChannels } from '/shared/spectrum-core.js';

self.onmessage = async (event) => {
  const msg = event.data;
  if (!msg || msg.type !== 'race-analyze') return;
  try {
    const inputs = msg.channels.map((ch) => ({
      channelId: ch.id,
      channelName: ch.name,
      analysis: analyzeChannel(ch.data, msg.fs),
    }));
    const summary = analyzeTurbineChannels(inputs);
    await new Promise((r) => setTimeout(r, msg.delayMs ?? 0));
    self.postMessage({
      type: 'race-result',
      reqId: msg.reqId,
      turbineId: msg.turbineId,
      kind: summary.kind,
      label: summary.label,
      topPeaks: summary.topPeaks.slice(0, 10),
      keyFreq: summary.topPeaks[0]?.freqHz ?? null,
      keyAmp: summary.topPeaks[0]?.amp ?? null,
      keyChannel: summary.topPeaks[0]?.channelId ?? null,
      computeMs: null,
    });
  } catch (err) {
    self.postMessage({ type: 'race-error', turbineId: msg.turbineId, message: String(err?.stack ?? err) });
  }
};
