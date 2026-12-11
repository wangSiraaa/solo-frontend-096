/**
 * public/diag/api-client.js — 诊断台与本机服务的唯一数据出入口（fetch + 二进制波形解码）
 */

async function requestJSON(url, options) {
  const res = await fetch(url, options);
  let body = null;
  try { body = await res.json(); } catch { /* 非 JSON */ }
  if (!res.ok || (body && body.ok === false)) {
    const err = new Error(body?.error?.message ?? `HTTP ${res.status}`);
    err.status = res.status;
    err.code = body?.error?.code ?? 'HTTP_ERROR';
    err.details = body?.error?.details ?? {};
    throw err;
  }
  return body;
}

export const api = {
  health: () => requestJSON('/api/health'),
  fleet: () => requestJSON('/api/turbines'),
  turbine: (id) => requestJSON(`/api/turbines/${encodeURIComponent(id)}`),
  ledger: (id) => requestJSON(`/api/turbines/${encodeURIComponent(id)}/ledger`),
  upgradeLedger: (id, reason) =>
    requestJSON(`/api/turbines/${encodeURIComponent(id)}/ledger/upgrade`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason }),
    }),
  orders: (turbineId) =>
    requestJSON(`/api/orders${turbineId ? `?turbineId=${encodeURIComponent(turbineId)}` : ''}`),
  createOrder: (payload) =>
    requestJSON('/api/orders', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  archiveOrder: (id) => requestJSON(`/api/orders/${encodeURIComponent(id)}/archive`, { method: 'POST' }),

  /**
   * 拉取机组六通道 Float32LE 平面波形并解码为共享同一 ArrayBuffer 的只读视图。
   * 主线程长期留存这些原件，供多通道叠图与逐点游标直接读取（策略 B：不转移原件权属）。
   */
  async loadWaveform(id) {
    const res = await fetch(`/api/turbines/${encodeURIComponent(id)}/samples`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`波形加载失败 HTTP ${res.status}`);
    const buffer = await res.arrayBuffer();
    const fs = Number(res.headers.get('x-wave-fs') ?? 10240);
    const n = Number(res.headers.get('x-wave-n') ?? 8192);
    const channelCount = Number(res.headers.get('x-wave-channels') ?? 6);
    const channels = [];
    for (let c = 0; c < channelCount; c++) {
      channels.push(new Float32Array(buffer, c * n * 4, n));
    }
    return { id, buffer, fs, n, channelCount, channels };
  },
};
