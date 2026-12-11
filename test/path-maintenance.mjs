/**
 * test/path-maintenance.mjs — 三条核验路径之二：下游停机检修服务逐项核验
 * 覆盖：台账升版续单、陈旧视图晚读、保供禁停拦阻、海上班次清零/消耗、
 *       陆上无约束机组照旧排修、归档历史工单永久不可改动（前后快照比对）。
 * 自带独立服务实例与临时状态，可与 UI/性能路径并行。
 */
import { startServer, Checker } from './harness.mjs';

const srv = await startServer({ name: 'maintenance' });
const B = srv.base;
const c = new Checker('path-maintenance');

async function api(p, opt = {}) {
  const r = await fetch(`${B}${p}`, opt);
  let b = null;
  try { b = await r.json(); } catch { b = await r.text(); }
  return { status: r.status, b };
}
const post = (p, body) =>
  api(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const P1 = [{ channelId: 'MESH', channelName: '齿轮啮合测点', freqHz: 1850, amp: 0.8467 }, { channelId: 'MESH', freqHz: 3700, amp: 0.2958 }];
const BPFO = [{ channelId: 'HS-DRIVE', channelName: '高速轴驱动端', freqHz: 137.5, amp: 1.6884 }];

try {
  // 0) 服务与同一批波形参数
  {
    const h = await api('/api/health');
    c.check('健康检查在线', h.status === 200 && h.b.ok === true, `bootMs=${h.b.bootMs}`);
    c.check('同一批波形参数 30 台 / 6 通道 / 8192 点 / 10240Hz',
      h.b.fleetCount === 30 && h.b.waveform.channelCount === 6 &&
      h.b.waveform.samplesPerChannel === 8192 && h.b.waveform.fs === 10240);
    const sample = await fetch(`${B}/api/turbines/WT-01/samples`);
    const buf = Buffer.from(await sample.arrayBuffer());
    c.check('波形二进制平面布局 196608 字节且头信息正确',
      sample.status === 200 && buf.length === 6 * 8192 * 4 &&
      sample.headers.get('x-wave-fs') === '10240' && sample.headers.get('x-wave-channels') === '6',
      `${buf.length}B`);
  }

  const fleet = (await api('/api/turbines')).b.turbines;
  const byId = Object.fromEntries(fleet.map((t) => [t.id, t]));
  c.check('场景机组属性就位（WT-01 v2 陆上无锁 / WT-02 禁停 / WT-12 班次0 / WT-03 班4 / WT-07 班3）',
    byId['WT-01'].ledgerVersion === 2 && !byId['WT-01'].supplyLock && byId['WT-01'].location === 'onshore' &&
    byId['WT-02'].supplyLock === true && byId['WT-12'].vesselShiftsRemaining === 0 &&
    byId['WT-03'].vesselShiftsRemaining === 4 && byId['WT-07'].vesselShiftsRemaining === 3);
  c.check('WT-05 为陆上健康机组且无禁停锁',
    byId['WT-05'].location === 'onshore' && !byId['WT-05'].supplyLock && byId['WT-05'].faultKind === 'healthy');

  // 1) 历史归档工单：篡改被拒 + 快照不变
  const seed = (await api('/api/orders?turbineId=WT-01')).b.orders.find((o) => o.id === 'WO-SEED-ARCH-WT01');
  c.check('WT-01 播种了 8 峰证据的历史归档工单', !!seed && seed.status === 'archived' && seed.peaks.length === 8 && seed.ledgerVersion === 1);
  const seedSnap = JSON.stringify(seed);
  const tamperAttempts = [
    ['PATCH 改状态/峰', () => api('/api/orders/WO-SEED-ARCH-WT01', {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'scheduled', peaks: [] }),
    })],
    ['DELETE 删除', () => api('/api/orders/WO-SEED-ARCH-WT01', { method: 'DELETE' })],
    ['再次归档', () => post('/api/orders/WO-SEED-ARCH-WT01/archive', {})],
  ];
  for (const [label, req] of tamperAttempts) {
    const r = await req();
    c.check(`归档历史单拒绝${label}（409 不可变）`,
      r.status === 409 && /ORDER_ARCHIVED_IMMUTABLE|ORDER_ALREADY_ARCHIVED/.test(r.b.error.code), r.b.error?.code);
  }
  const seedAfter = (await api('/api/orders?turbineId=WT-01')).b.orders.find((o) => o.id === 'WO-SEED-ARCH-WT01');
  c.check('先前归档工单原封未动（逐字段快照一致）', JSON.stringify(seedAfter) === seedSnap);

  // 2) 陈旧视图晚读：持 v1 提交（服务端当前 v2）
  let r = await post('/api/orders', { turbineId: 'WT-01', ledgerVersion: 1, peaks: P1 });
  c.check('陈旧视图晚读被拒 STALE_LEDGER（v1 vs 当前 v2）',
    r.status === 409 && r.b.error.code === 'STALE_LEDGER' && r.b.error.details.currentVersion === 2, r.b.error?.code);

  // 3) 当前版本 v2 正常开单
  r = await post('/api/orders', { turbineId: 'WT-01', ledgerVersion: 2, faultKind: 'gear-mesh-hs', faultLabel: '高速级啮合异常', peaks: P1 });
  c.check('WT-01 凭当前台账 v2 开单成功（201 scheduled）', r.status === 201 && r.b.order?.status === 'scheduled' && /^WO-\d{8}-/.test(r.b.order.id),
    `${r.status} ${r.b.order?.id ?? r.b.error?.code}`);
  const wo01v2 = r.b.order.id;
  c.check('新工单携带故障特征峰与台账版本', r.b.order.peaks.length === 2 && r.b.order.ledgerVersion === 2);

  // 4) 台账升版 → 旧版本再拒 → 新版本可续开新单
  r = await post('/api/turbines/WT-01/ledger/upgrade', { reason: '核验：监测台账升版' });
  c.check('台账升版接口 v2→v3 且追加历史留痕',
    r.status === 200 && r.b.ledger.currentVersion === 3 && r.b.ledger.history.length === 2 && r.b.ledger.history[1].reason.includes('升版'));
  r = await post('/api/orders', { turbineId: 'WT-01', ledgerVersion: 2, peaks: P1 });
  c.check('升版后持旧视图 v2 晚读再次被拒',
    r.status === 409 && r.b.error.code === 'STALE_LEDGER' && r.b.error.details.currentVersion === 3);
  r = await post('/api/orders', { turbineId: 'WT-01', ledgerVersion: 3, faultKind: 'gear-mesh-hs', peaks: P1 });
  c.check('同一风机随台账升版续开新检修单成功', r.status === 201 && r.b.order.ledgerVersion === 3);
  const wo01v3 = r.b.order.id;
  c.check('升版前后两张新单 ID 不同且与归档种子共存', wo01v2 !== wo01v3 && wo01v2 && wo01v3);

  // 5) 保供禁停锁拦阻（含陆上 WT-02 与 WT-09）
  r = await post('/api/orders', { turbineId: 'WT-02', ledgerVersion: 2, peaks: P1 });
  c.check('WT-02 电网保供禁停锁开启 → 立即挡停 SUPPLY_LOCKED',
    r.status === 409 && r.b.error.code === 'SUPPLY_LOCKED' && r.b.error.details.supplyLock === true);
  r = await post('/api/orders', { turbineId: 'WT-09', ledgerVersion: 1, peaks: BPFO });
  c.check('WT-09 保供禁停同样拦阻（锁规则不分陆海）', r.status === 409 && r.b.error.code === 'SUPPLY_LOCKED');
  // 被拦后不得产生工单
  const wo02 = (await api('/api/orders?turbineId=WT-02')).b.orders;
  c.check('被禁停拦阻的 WT-02 没有任何工单落库', wo02.length === 0, `${wo02.length} 单`);

  // 6) 班次清零拦阻（WT-12 / WT-22）
  r = await post('/api/orders', { turbineId: 'WT-12', ledgerVersion: 2, peaks: P1 });
  c.check('WT-12 海上运维船班次为 0 → SHIFTS_EXHAUSTED 挡停',
    r.status === 409 && r.b.error.code === 'SHIFTS_EXHAUSTED' && r.b.error.details.vesselShiftsRemaining === 0);
  r = await post('/api/orders', { turbineId: 'WT-22', ledgerVersion: 1, peaks: BPFO });
  c.check('WT-22 班次清零同样挡停', r.status === 409 && r.b.error.code === 'SHIFTS_EXHAUSTED');

  // 7) WT-07 余班 3：连开三单逐单消耗，第四单清零挡停
  const afterShifts = [];
  for (let i = 1; i <= 3; i++) {
    r = await post('/api/orders', { turbineId: 'WT-07', ledgerVersion: 1, faultKind: 'bearing-bpfo', peaks: BPFO });
    c.check(`WT-07 第 ${i} 单排修成功并消耗 1 班次（余 ${3 - i}）`,
      r.status === 201 && r.b.order?.constraints.vesselShiftsAfter === 3 - i,
      `after=${r.b.order?.constraints?.vesselShiftsAfter} code=${r.b.error?.code}`);
    afterShifts.push(r.b.order?.constraints?.vesselShiftsAfter);
  }
  const wt07 = (await api('/api/turbines/WT-07')).b.turbine;
  c.check('WT-07 服务端班次余量落为 0', wt07.vesselShiftsRemaining === 0);
  r = await post('/api/orders', { turbineId: 'WT-07', ledgerVersion: 1, peaks: BPFO });
  c.check('WT-07 班次用罄后新单被挡停', r.status === 409 && r.b.error.code === 'SHIFTS_EXHAUSTED');

  // 8) 旁侧不受保供约束且班次宽裕的陆上风机 WT-05 照旧排修
  r = await post('/api/orders', { turbineId: 'WT-05', ledgerVersion: 3, faultKind: 'healthy', peaks: [{ channelId: 'MESH', freqHz: 1850, amp: 0.3258 }] });
  c.check('陆上无锁机组 WT-05 正常排修且不消耗船班',
    r.status === 201 && r.b.order.location === 'onshore' && r.b.order.constraints.vesselShiftsAfter === null);

  // 9) 新单归档后永久不可改
  r = await post('/api/orders', { turbineId: 'WT-04', ledgerVersion: 1, peaks: [{ channelId: 'LS-DRIVE', freqHz: 250, amp: 0.7943 }] });
  const wo04 = r.b.order?.id;
  c.check('WT-04 检修单创建成功', r.status === 201 && !!wo04);
  r = await post(`/api/orders/${wo04}/archive`, {});
  c.check('WT-04 工单归档成功', r.status === 200 && r.b.order.status === 'archived' && !!r.b.order.archivedAt);
  const snap04 = JSON.stringify((await api('/api/orders?turbineId=WT-04')).b.orders.find((o) => o.id === wo04));
  r = await api(`/api/orders/${wo04}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ note: '尝试篡改', peaks: [] }) });
  c.check('新归档单 PATCH 被拒 ORDER_ARCHIVED_IMMUTABLE', r.status === 409 && r.b.error.code === 'ORDER_ARCHIVED_IMMUTABLE');
  r = await api(`/api/orders/${wo04}`, { method: 'DELETE' });
  c.check('新归档单 DELETE 被拒', r.status === 409 && r.b.error.code === 'ORDER_ARCHIVED_IMMUTABLE');
  const snap04b = JSON.stringify((await api('/api/orders?turbineId=WT-04')).b.orders.find((o) => o.id === wo04));
  c.check('新归档单内容前后完全一致', snap04 === snap04b);

  // 10) 输入边界
  r = await post('/api/orders', { turbineId: 'WT-01', ledgerVersion: 3, peaks: [] });
  c.check('缺少特征峰证据 → 400 NO_FEATURE_PEAKS', r.status === 400 && r.b.error.code === 'NO_FEATURE_PEAKS');
  r = await post('/api/orders', { turbineId: 'WT-99', ledgerVersion: 1, peaks: P1 });
  c.check('未知机组 → 404 TURBINE_NOT_FOUND', r.status === 404 && r.b.error.code === 'TURBINE_NOT_FOUND');
  r = await api('/api/orders');
  c.check('工单总列表可查且包含归档/排修多状态', r.status === 200 && r.b.orders.length >= 8 && r.b.orders.some((o) => o.status === 'archived'));
} catch (err) {
  c.check('核验脚本自身无异常', false, err?.stack ?? String(err));
}

const ok = c.finish('maintenance');
await srv.stop();
process.exit(ok ? 0 : 1);
