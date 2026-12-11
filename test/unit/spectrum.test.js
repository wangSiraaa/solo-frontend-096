/**
 * test/unit/spectrum.test.js — 频谱内核与故障分类单元测试（node:test，零依赖）
 * 使用与服务端/Worker 完全相同的 shared 模块和同一批确定性波形参数。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { FS, N, CHANNELS, TURBINES, expectedSignature } from '../../shared/fleet.js';
import { synthesizeTurbine } from '../../shared/waveform.js';
import { fftRadix2, magnitudeSpectrum, findPeaks, analyzeChannel, analyzeTurbineChannels } from '../../shared/spectrum-core.js';

test('FFT 冲激响应为全 1（前向变换正确）', () => {
  const re = new Float64Array(8);
  const im = new Float64Array(8);
  re[0] = 1;
  fftRadix2(re, im);
  for (let i = 0; i < 8; i++) assert.ok(Math.abs(re[i] - 1) < 1e-9 && Math.abs(im[i]) < 1e-9);
});

test('已知正弦 1850Hz/幅度0.5 经 Hann 谱归一化后在 bin 1480 精确还原', () => {
  const x = new Float32Array(N);
  for (let i = 0; i < N; i++) x[i] = 0.5 * Math.sin((2 * Math.PI * 1850 * i) / FS);
  const { spectrum, binHz } = magnitudeSpectrum(x, FS, { fftSize: N });
  assert.equal(binHz, 1.25);
  let maxAmp = 0, maxBin = 0;
  spectrum.forEach((v, i) => { if (v > maxAmp) { maxAmp = v; maxBin = i; } });
  assert.equal(maxBin, 1480);
  assert.ok(Math.abs(maxAmp - 0.5) < 0.01, `amp=${maxAmp}`);
  const peaks = findPeaks(spectrum, binHz, { threshold: 0.05 });
  assert.ok(peaks.some((p) => Math.abs(p.freqHz - 1850) < 0.5));
});

for (const id of ['WT-01', 'WT-02', 'WT-03', 'WT-04', 'WT-07', 'WT-12', 'WT-22']) {
  const tb = TURBINES.find((t) => t.id === id);
  test(`${id}（${tb.fault}）分类正确且规定特征频率在通道匹配中复现`, () => {
    const set = synthesizeTurbine(tb);
    const inputs = CHANNELS.map((ch, c) => ({
      channelId: ch.id, channelName: ch.name, analysis: analyzeChannel(set.channels[c], FS),
    }));
    const summary = analyzeTurbineChannels(inputs);
    assert.equal(summary.kind, tb.fault, `kind=${summary.kind} label=${summary.label}`);
    // 汇总所有通道的规则匹配
    const matched = new Map();
    for (const ch of summary.channelSummaries) {
      for (const m of ch.matches) matched.set(m.ruleId, m);
    }
    for (const sig of expectedSignature(tb.fault)) {
      const m = matched.get(sig.ruleId);
      assert.ok(m, `${id} 缺少规则匹配 ${sig.ruleId} @${sig.freqHz}`);
      assert.ok(Math.abs(m.matchedFreqHz - sig.freqHz) <= sig.tolHz,
        `${sig.ruleId} 测得 ${m.matchedFreqHz} 偏离 ${sig.freqHz}`);
    }
  });
}

test('WT-05 健康机组不被误判为故障（仍有啮合结构峰）', () => {
  const tb = TURBINES.find((t) => t.id === 'WT-05');
  const set = synthesizeTurbine(tb);
  const inputs = CHANNELS.map((ch, c) => ({ channelId: ch.id, channelName: ch.name, analysis: analyzeChannel(set.channels[c], FS) }));
  const summary = analyzeTurbineChannels(inputs);
  assert.equal(summary.kind, 'healthy');
  const hasMesh = summary.channelSummaries.some((ch) => ch.matches.some((m) => m.ruleId === 'F-MESH-H'));
  assert.ok(hasMesh);
});

test('波形合成确定性：同一种子两次生成逐位一致', () => {
  const tb = TURBINES.find((t) => t.id === 'WT-03');
  const a = synthesizeTurbine(tb).channels[0];
  const b = synthesizeTurbine(tb).channels[0];
  assert.equal(a.length, b.length);
  for (let i = 0; i < a.length; i++) assert.equal(a[i], b[i]);
});

test('临时状态文件路径可被 JsonStore 风格的 maintenance 域直接驱动（领域层冒烟）', async () => {
  // 动态引入以避免本文件顶部加载顺序问题
  const { JsonStore } = await import('../../server/store.js');
  const { MaintenanceService } = await import('../../server/maintenance.js');
  const { initialRuntimeState } = await import('../../server/windfarm.js');
  const file = path.join(os.tmpdir(), `wf-unit-${process.pid}-${Date.now()}.json`);
  const store = new JsonStore(file, () => initialRuntimeState());
  const svc = new MaintenanceService(store, { baseline: new Map() });
  assert.equal(svc.listOrders('WT-01').some((o) => o.id === 'WO-SEED-ARCH-WT01'), true);
  assert.throws(() => svc.createOrder({ turbineId: 'WT-01', ledgerVersion: 99, peaks: [{ freqHz: 1, amp: 1 }] }),
    /STALE_LEDGER|台账已升版/);
  assert.throws(() => svc.createOrder({ turbineId: 'WT-02', ledgerVersion: 2, peaks: [{ freqHz: 1, amp: 1 }] }),
    /SUPPLY_LOCKED|禁停锁/);
  assert.throws(() => svc.createOrder({ turbineId: 'WT-12', ledgerVersion: 2, peaks: [{ freqHz: 1, amp: 1 }] }),
    /SHIFTS_EXHAUSTED|班次/);
});
