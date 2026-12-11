/**
 * server/maintenance.js — 停机检修服务领域逻辑
 *
 * 核验覆盖的四条业务规则：
 *  1) 台账升版：同一机组台账 version 递增后，可凭新版本再开一张新工单；
 *  2) 陈旧视图晚读：客户端持旧 ledgerVersion 提交（期间台账已升版）→ STALE_LEDGER 拒单；
 *  3) 电网保供禁停锁开启 → SUPPLY_LOCKED 立即挡停（陆上机组同样适用）；
 *  4) 海上运维船剩余班次为 0 → SHIFTS_EXHAUSTED 挡停；成功开单消耗一个班次。
 * 工单只追加；归档工单永久不可改（PATCH/DELETE/再次归档均拒绝，内容逐字节保持）。
 */

import { getTurbine } from '../shared/fleet.js';

export class ApiError extends Error {
  constructor(status, code, message, details = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const PEAK_FIELDS = ['channelId', 'channelName', 'freqHz', 'amp'];

function sanitizePeaks(peaks) {
  if (!Array.isArray(peaks)) return [];
  return peaks
    .filter((p) => p && Number.isFinite(Number(p.freqHz)) && Number.isFinite(Number(p.amp)))
    .slice(0, 30)
    .map((p) => {
      const out = {};
      for (const f of PEAK_FIELDS) {
        if (p[f] !== undefined) out[f] = typeof p[f] === 'number' ? Number(p[f]) : String(p[f]);
      }
      return out;
    });
}

export class MaintenanceService {
  /**
   * @param {import('./store.js').JsonStore} store
   * @param {{baseline: Map<string, object>}} runtime
   */
  constructor(store, runtime) {
    this.store = store;
    this.state = store.data;
    this.runtime = runtime;
    this.seedArchivedOrders();
  }

  /** 首次播种一张 WT-01 的历史归档工单（证据峰来自启服基线频谱，状态永久 archived） */
  seedArchivedOrders() {
    const SEED_ID = 'WO-SEED-ARCH-WT01';
    if (this.state.orders.some((o) => o.id === SEED_ID)) return;
    const tb = getTurbine('WT-01');
    const base = this.runtime.baseline.get('WT-01');
    const archivedAt = '2026-11-20T02:10:00.000Z';
    this.state.orders.push({
      id: SEED_ID,
      turbineId: 'WT-01',
      turbineName: tb.name,
      farm: tb.farm,
      location: tb.location,
      ledgerVersion: 1, // 历史台账版本（当前已 v2）
      faultKind: base?.kind ?? tb.fault,
      faultLabel: base?.label ?? '',
      peaks: (base?.topPeaks ?? []).slice(0, 8),
      note: '上一轮齿轮箱高速级啮合异常检修，已更换高速级齿轮并复核振动回落。',
      status: 'archived',
      createdAt: '2026-11-18T06:00:00.000Z',
      archivedAt,
      constraints: { supplyLock: false, vesselShiftsBefore: null, vesselShiftsAfter: null },
      seed: true,
      audit: [
        { at: '2026-11-18T06:00:00.000Z', action: 'created', by: 'diagnostic-panel', detail: '依据 v1 台账特征峰开单' },
        { at: archivedAt, action: 'archived', by: 'maintenance-service', detail: '检修完成，工单归档，永久只读' },
      ],
    });
    this.store.save();
  }

  listOrders(turbineId) {
    const orders = turbineId ? this.state.orders.filter((o) => o.turbineId === turbineId) : this.state.orders.slice();
    // 新单在前；归档种子仍可按时间查到
    return orders.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }

  getOrder(id) {
    const order = this.state.orders.find((o) => o.id === id);
    if (!order) throw new ApiError(404, 'ORDER_NOT_FOUND', `工单不存在: ${id}`);
    return order;
  }

  ledgerOf(turbineId) {
    const tb = getTurbine(turbineId);
    if (!tb) throw new ApiError(404, 'TURBINE_NOT_FOUND', `机组不存在: ${turbineId}`);
    return this.state.ledger[turbineId];
  }

  /** 监测台账升版（模拟监测端发布新一轮复核结果）；同一机组升版后可续开新单 */
  upgradeLedger(turbineId, reason) {
    const tb = getTurbine(turbineId);
    if (!tb) throw new ApiError(404, 'TURBINE_NOT_FOUND', `机组不存在: ${turbineId}`);
    const ledger = this.state.ledger[turbineId];
    ledger.version += 1;
    ledger.history.push({
      version: ledger.version,
      at: new Date().toISOString(),
      reason: typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 200) : '监测台账升版：新一轮高频频谱复核发布',
      by: 'monitoring-ledger',
    });
    this.store.save();
    return this.ledgerView(tb);
  }

  ledgerView(tb) {
    const ledger = this.state.ledger[tb.id];
    return {
      turbineId: tb.id,
      currentVersion: ledger.version,
      history: ledger.history,
      supplyLock: tb.supplyLock,
      location: tb.location,
      vesselShiftsRemaining: tb.location === 'offshore' ? this.state.shifts[tb.id] : null,
    };
  }

  /**
   * 创建停机检修单。查验顺序：机组存在 → 台账版本新鲜 → 保供禁停锁 → 海上班次 → 峰证据。
   */
  createOrder(input = {}) {
    const turbineId = String(input.turbineId ?? '');
    const tb = getTurbine(turbineId);
    if (!tb) throw new ApiError(404, 'TURBINE_NOT_FOUND', `机组不存在: ${turbineId}`);

    const ledger = this.state.ledger[turbineId];
    const submittedVersion = Number(input.ledgerVersion);
    if (!Number.isInteger(submittedVersion) || submittedVersion !== ledger.version) {
      throw new ApiError(
        409,
        'STALE_LEDGER',
        `监测台账已升版至 v${ledger.version}，当前视图停留在 v${Number.isInteger(submittedVersion) ? submittedVersion : '?'}，请刷新后再提交`,
        { turbineId, submittedVersion: Number.isInteger(submittedVersion) ? submittedVersion : null, currentVersion: ledger.version },
      );
    }

    // 电网保供禁停锁：开启即挡停（不区分陆上/海上）
    if (tb.supplyLock) {
      throw new ApiError(409, 'SUPPLY_LOCKED', '电网保供禁停锁已开启，当前时段禁止停机检修', {
        turbineId,
        supplyLock: true,
        reason: input.lockReason ?? '电网负荷保供时段',
      });
    }

    // 海上运维船班次：用罄即挡停；陆上风机不占用船舶班次
    const shiftsBefore = tb.location === 'offshore' ? this.state.shifts[turbineId] ?? tb.vesselShifts : null;
    if (tb.location === 'offshore' && shiftsBefore <= 0) {
      throw new ApiError(409, 'SHIFTS_EXHAUSTED', '海上运维船剩余班次为 0，无法安排出海检修', {
        turbineId,
        location: 'offshore',
        vesselShiftsRemaining: 0,
      });
    }

    const peaks = sanitizePeaks(input.peaks);
    if (peaks.length === 0) {
      throw new ApiError(400, 'NO_FEATURE_PEAKS', '缺少故障特征峰证据，无法创建检修单');
    }

    const now = new Date();
    const day = now.toISOString().slice(0, 10).replace(/-/g, '');
    this.state.orderSeq += 1;
    const id = `WO-${day}-${String(this.state.orderSeq).padStart(4, '0')}`;
    const iso = now.toISOString();

    const order = {
      id,
      turbineId,
      turbineName: tb.name,
      farm: tb.farm,
      location: tb.location,
      ledgerVersion: ledger.version,
      faultKind: typeof input.faultKind === 'string' ? input.faultKind : null,
      faultLabel: typeof input.faultLabel === 'string' ? input.faultLabel.slice(0, 200) : '',
      peaks,
      note: typeof input.note === 'string' ? input.note.slice(0, 500) : '',
      status: 'scheduled',
      createdAt: iso,
      archivedAt: null,
      constraints: {
        supplyLock: false,
        vesselShiftsBefore: shiftsBefore,
        vesselShiftsAfter: tb.location === 'offshore' ? shiftsBefore - 1 : null,
      },
      audit: [
        {
          at: iso,
          action: 'created',
          by: 'diagnostic-panel',
          detail: `凭台账 v${ledger.version} 与 ${peaks.length} 个特征峰开单；${tb.location === 'offshore' ? `消耗运维船 1 个班次（余 ${shiftsBefore - 1}）` : '陆上排修，不占船舶班次'}`,
        },
      ],
    };

    if (tb.location === 'offshore') this.state.shifts[turbineId] = shiftsBefore - 1;
    this.state.orders.push(order);
    this.store.save();
    return order;
  }

  /** 归档工单（合法状态迁移）；已归档工单永久不可再动 */
  archiveOrder(id) {
    const order = this.getOrder(id);
    if (order.status === 'archived') {
      throw new ApiError(409, 'ORDER_ALREADY_ARCHIVED', `工单 ${id} 已归档，历史工单永久不可改动`, { id, status: order.status });
    }
    const at = new Date().toISOString();
    order.status = 'archived';
    order.archivedAt = at;
    order.audit.push({ at, action: 'archived', by: 'maintenance-service', detail: '检修完成，工单归档，转为永久只读' });
    this.store.save();
    return order;
  }

  /** 任何对工单字段的修改请求：归档单一律拒绝；未归档单也不允许直接改（只允许归档迁移） */
  mutateOrder(id, patch) {
    const order = this.getOrder(id);
    if (order.status === 'archived') {
      throw new ApiError(409, 'ORDER_ARCHIVED_IMMUTABLE', `已归档历史工单 ${id} 永久不可改动`, {
        id,
        status: 'archived',
        attemptedKeys: Object.keys(patch ?? {}),
      });
    }
    throw new ApiError(405, 'ORDER_APPEND_ONLY', '工单为追加式审计记录，不支持直接修改；如需完结请调用归档接口', { id });
  }

  deleteOrder(id) {
    const order = this.getOrder(id);
    if (order.status === 'archived') {
      throw new ApiError(409, 'ORDER_ARCHIVED_IMMUTABLE', `已归档历史工单 ${id} 永久不可删除`, { id });
    }
    throw new ApiError(405, 'ORDER_APPEND_ONLY', '工单不支持删除（审计留痕）；如需完结请归档', { id });
  }
}
