/**
 * server/windfarm.js — 风场运行时：机组目录 + 启服现算波形 + 基线频谱复核 + 可变台账/班次状态
 */
import { TURBINES, getTurbine, FS, N, CHANNELS } from '../shared/fleet.js';
import { synthesizeTurbine } from '../shared/waveform.js';
import { analyzeChannel, analyzeTurbineChannels } from '../shared/spectrum-core.js';

export const BOOT_REASON = '启服基线：按既定参数现算六路波形并完成特征峰复核';

/** 构建可变运行时状态的初始值（台账版本/历史、海上班次、工单） */
export function initialRuntimeState(nowIso = new Date().toISOString()) {
  const ledger = {};
  const shifts = {};
  for (const tb of TURBINES) {
    ledger[tb.id] = {
      version: tb.ledgerVersion,
      history: [
        {
          version: tb.ledgerVersion,
          at: nowIso,
          reason: BOOT_REASON,
          by: 'server-boot',
        },
      ],
    };
    if (tb.location === 'offshore') shifts[tb.id] = tb.vesselShifts;
  }
  return { schema: 1, ledger, shifts, orders: [], orderSeq: 0 };
}

/**
 * 启服时逐机组现算六路采样序列并做一次基线频谱分析（结果用于播种历史工单的特征峰证据）。
 * 波形常驻内存，供 /api/turbines/:id/samples 以 Float32LE 平面二进制铺出。
 */
export function buildFleetRuntime({ onProgress } = {}) {
  const samples = new Map(); // id -> { turbineId, fs, n, channels: Float32Array[] }
  const baseline = new Map(); // id -> 精简后的故障结论与 Top 峰（不含频谱大数组）

  let i = 0;
  for (const tb of TURBINES) {
    const set = synthesizeTurbine(tb);
    samples.set(tb.id, set);

    const inputs = CHANNELS.map((ch, c) => ({
      channelId: ch.id,
      channelName: ch.name,
      analysis: analyzeChannel(set.channels[c], FS),
    }));
    const summary = analyzeTurbineChannels(inputs);
    baseline.set(tb.id, {
      kind: summary.kind,
      label: summary.label,
      severity: summary.severity,
      confidence: summary.confidence,
      evidence: summary.evidence,
      topPeaks: summary.topPeaks.slice(0, 10),
    });

    i += 1;
    if (onProgress && i % 5 === 0) onProgress(i, TURBINES.length);
  }

  return { samples, baseline };
}

/** 对外目录条目（不含波形大对象） */
export function catalogEntry(tb, state, baseline) {
  const ledger = state.ledger[tb.id];
  const shifts = state.shifts[tb.id] ?? tb.vesselShifts;
  const base = baseline?.get(tb.id);
  return {
    id: tb.id,
    name: tb.name,
    farm: tb.farm,
    location: tb.location,
    locationLabel: tb.location === 'offshore' ? '海上' : '陆上',
    ratedMW: tb.ratedMW,
    status: tb.status,
    supplyLock: tb.supplyLock,
    vesselShiftsRemaining: tb.location === 'offshore' ? shifts : null,
    ledgerVersion: ledger.version,
    fault: tb.fault,
    faultKind: base?.kind ?? tb.fault,
    faultLabel: base?.label ?? '',
    severity: base?.severity ?? 'normal',
    confidence: base?.confidence ?? 0,
  };
}

export { TURBINES, getTurbine, FS, N, CHANNELS };
