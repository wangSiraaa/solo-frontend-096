/**
 * shared/fleet.js — 风场机组目录、运维场景参数与齿轮箱运动学特征频率（唯一事实源）
 *
 * 服务端启动时据此「凭既定参数现算」六路采样序列；浏览器 Worker 据此做峰匹配；
 * 三条核验路径（界面 / 检修 / 性能）也都引用这里的同一批参数，保证核验针对同一批波形。
 *
 * 频率取值全部落在 FFT  bin 上：FS / N = 10240 / 8192 = 1.25 Hz，
 * 因此特征峰在加窗谱中可被稳定复现，便于自动化断言。
 */

export const FS = 10240; // 采样率 Hz（齿轮箱高频振动）
export const N = 8192; // 每通道采样点数（数千点）
export const BIN_HZ = FS / N; // 1.25 Hz
export const CHANNEL_COUNT = 6;
export const BLOCK_WIN = 2048; // 持续加窗解算的块长
export const BLOCK_HOP = 1024; // 块移（50% 重叠）

/** 六通道测点定义（顺序即二进制波形的平面布局） */
export const CHANNELS = [
  { id: 'HS-DRIVE', name: '高速轴驱动端', short: '高驱', gain: 1.0 },
  { id: 'HS-ND', name: '高速轴非驱动端', short: '高非', gain: 0.8 },
  { id: 'IMS-DRIVE', name: '中间轴驱动端', short: '中驱', gain: 0.9 },
  { id: 'LS-DRIVE', name: '低速轴驱动端', short: '低驱', gain: 1.1 },
  { id: 'MESH', name: '齿轮啮合测点', short: '啮合', gain: 1.25 },
  { id: 'GEN', name: '发电机端', short: '发电', gain: 0.7 },
];

/** 齿轮箱既定运动学/故障特征频率规则（Hz），tol 为峰匹配容差 */
export const FEATURE_RULES = [
  { id: 'F-LS-ROT', label: '低速轴转频 2.5Hz', freq: 2.5, tol: 0.6, group: 'shaft' },
  { id: 'F-IM-ROT', label: '中速轴转频 17.5Hz', freq: 17.5, tol: 0.9, group: 'shaft' },
  { id: 'F-HS-ROT', label: '高速轴转频 25Hz', freq: 25, tol: 1.0, group: 'shaft' },
  { id: 'F-MESH-L', label: '低速级啮合频 250Hz', freq: 250, tol: 2.0, group: 'mesh-low' },
  { id: 'F-MESH-L-2X', label: '低速级啮合倍频 500Hz', freq: 500, tol: 3.0, group: 'mesh-low' },
  { id: 'F-MESH-H', label: '高速级啮合频 1850Hz', freq: 1850, tol: 3.0, group: 'mesh-high' },
  { id: 'F-MESH-H-2X', label: '高速级啮合二倍频 3700Hz', freq: 3700, tol: 5.0, group: 'mesh-high' },
  { id: 'F-MESH-H-3X', label: '高速级啮合三倍频 5550Hz', freq: 5550, tol: 6.0, group: 'mesh-high' },
  { id: 'F-BPFO', label: '轴承外圈故障特征 137.5Hz', freq: 137.5, tol: 2.0, group: 'bearing' },
  { id: 'F-BPFO-2X', label: '轴承外圈二倍频 275Hz', freq: 275, tol: 3.0, group: 'bearing' },
  { id: 'F-BPFO-3X', label: '轴承外圈三倍频 412.5Hz', freq: 412.5, tol: 4.0, group: 'bearing' },
  { id: 'F-RESONANCE', label: '轴承高频共振带 2200Hz', freq: 2200, tol: 60, group: 'bearing-res' },
];

/** 故障谱型 → 工作台/检修端使用的中文结论与判定阈值（跨通道最大匹配幅值） */
export const FAULT_PROFILES = {
  healthy: {
    kind: 'healthy',
    label: '未见明确故障特征',
    severity: 'normal',
    rules: [],
  },
  'gear-mesh-hs': {
    kind: 'gear-mesh-hs',
    label: '高速级齿轮啮合异常（啮合频及其倍频/边带突出）',
    severity: 'warning',
    keyRule: 'F-MESH-H',
    threshold: 0.5,
    rules: ['F-MESH-H', 'F-MESH-H-2X', 'F-MESH-H-3X', 'F-HS-ROT'],
  },
  'gear-mesh-ls': {
    kind: 'gear-mesh-ls',
    label: '低速级齿轮局部缺陷（250Hz 啮合频与 17.5Hz 边带）',
    severity: 'warning',
    keyRule: 'F-MESH-L',
    threshold: 0.55,
    rules: ['F-MESH-L', 'F-MESH-L-2X', 'F-IM-ROT'],
  },
  'bearing-bpfo': {
    kind: 'bearing-bpfo',
    label: '高速轴驱动端轴承外圈剥落（BPFO 137.5Hz 与高频共振）',
    severity: 'critical',
    keyRule: 'F-BPFO',
    threshold: 0.6,
    rules: ['F-BPFO', 'F-BPFO-2X', 'F-BPFO-3X', 'F-RESONANCE'],
  },
};

/**
 * 30 台机组名册。场景属性被核验脚本逐项使用：
 *  - WT-01 陆上、无禁停锁、台账 v2、高速啮合故障（主核验机组，含历史归档工单）
 *  - WT-02 陆上但电网保供禁停锁开启 → 必须拦停
 *  - WT-03 海上、班次 4、轴承故障（与 WT-01 指纹截然不同，切机串台核验对打）
 *  - WT-05 陆上健康机组
 *  - WT-12 海上班次 0 → 班次清零必须拦停
 *  - WT-15 陆上且禁停锁开启
 *  - WT-07 海上、班次 3（可连开检修单并消耗班次）
 */
function t(id, patch) {
  return {
    id,
    name: patch.name ?? `${id} 号齿轮箱机组`,
    farm: patch.farm ?? '北山陆上风场',
    location: patch.location ?? 'onshore', // onshore | offshore
    ratedMW: patch.ratedMW ?? 4.5,
    ledgerVersion: patch.ledgerVersion ?? 1,
    supplyLock: patch.supplyLock ?? false, // 电网保供禁停锁
    vesselShifts: patch.vesselShifts ?? null, // 海上运维船剩余班次；陆上为 null（不受此约束）
    fault: patch.fault ?? 'healthy',
    seed: patch.seed ?? Number(id.slice(3)) * 101 + 7,
    status: patch.status ?? 'running',
  };
}

export const TURBINES = [
  // 北山陆上风场（1-10）
  t('WT-01', { name: '北山风场 01 号机组', farm: '北山陆上风场', location: 'onshore', ledgerVersion: 2, fault: 'gear-mesh-hs', seed: 1001 }),
  t('WT-02', { name: '北山风场 02 号机组', farm: '北山陆上风场', location: 'onshore', ledgerVersion: 2, supplyLock: true, fault: 'gear-mesh-hs', seed: 1002 }),
  t('WT-03', { name: '嵊泗海上风场 03 号机组', farm: '嵊泗海上风场', location: 'offshore', vesselShifts: 4, ledgerVersion: 1, fault: 'bearing-bpfo', seed: 1003 }),
  t('WT-04', { name: '北山风场 04 号机组', farm: '北山陆上风场', location: 'onshore', ledgerVersion: 1, fault: 'gear-mesh-ls', seed: 1004 }),
  t('WT-05', { name: '北山风场 05 号机组', farm: '北山陆上风场', location: 'onshore', ledgerVersion: 3, fault: 'healthy', seed: 1005 }),
  t('WT-06', { name: '嵊泗海上风场 06 号机组', farm: '嵊泗海上风场', location: 'offshore', vesselShifts: 2, ledgerVersion: 2, fault: 'gear-mesh-hs', seed: 1006 }),
  t('WT-07', { name: '嵊泗海上风场 07 号机组', farm: '嵊泗海上风场', location: 'offshore', vesselShifts: 3, ledgerVersion: 1, fault: 'bearing-bpfo', seed: 1007 }),
  t('WT-08', { name: '北山风场 08 号机组', farm: '北山陆上风场', location: 'onshore', ledgerVersion: 4, fault: 'gear-mesh-ls', seed: 1008 }),
  t('WT-09', { name: '北山风场 09 号机组', farm: '北山陆上风场', location: 'onshore', ledgerVersion: 1, supplyLock: true, fault: 'bearing-bpfo', seed: 1009 }),
  t('WT-10', { name: '嵊泗海上风场 10 号机组', farm: '嵊泗海上风场', location: 'offshore', vesselShifts: 1, ledgerVersion: 2, fault: 'gear-tooth-ls', seed: 1010 }),

  // 栖霞陆上风场（11-20）
  t('WT-11', { name: '栖霞风场 11 号机组', farm: '栖霞陆上风场', location: 'onshore', ledgerVersion: 2, fault: 'healthy', seed: 1011 }),
  t('WT-12', { name: '嵊泗海上风场 12 号机组', farm: '嵊泗海上风场', location: 'offshore', vesselShifts: 0, ledgerVersion: 2, fault: 'gear-mesh-hs', seed: 1012 }),
  t('WT-13', { name: '栖霞风场 13 号机组', farm: '栖霞陆上风场', location: 'onshore', ledgerVersion: 1, fault: 'gear-mesh-hs', seed: 1013 }),
  t('WT-14', { name: '栖霞风场 14 号机组', farm: '栖霞陆上风场', location: 'onshore', ledgerVersion: 3, fault: 'healthy', seed: 1014 }),
  t('WT-15', { name: '栖霞风场 15 号机组', farm: '栖霞陆上风场', location: 'onshore', ledgerVersion: 2, supplyLock: true, fault: 'gear-mesh-ls', seed: 1015 }),
  t('WT-16', { name: '嵊泗海上风场 16 号机组', farm: '嵊泗海上风场', location: 'offshore', vesselShifts: 6, ledgerVersion: 1, fault: 'healthy', seed: 1016 }),
  t('WT-17', { name: '栖霞风场 17 号机组', farm: '栖霞陆上风场', location: 'onshore', ledgerVersion: 2, fault: 'bearing-bpfo', seed: 1017 }),
  t('WT-18', { name: '栖霞风场 18 号机组', farm: '栖霞陆上风场', location: 'onshore', ledgerVersion: 5, fault: 'gear-mesh-hs', seed: 1018 }),
  t('WT-19', { name: '嵊泗海上风场 19 号机组', farm: '嵊泗海上风场', location: 'offshore', vesselShifts: 2, ledgerVersion: 3, fault: 'bearing-bpfo', seed: 1019 }),
  t('WT-20', { name: '栖霞风场 20 号机组', farm: '栖霞陆上风场', location: 'onshore', ledgerVersion: 1, fault: 'healthy', seed: 1020 }),

  // 岱山海上风场（21-30）
  t('WT-21', { name: '岱山海上风场 21 号机组', farm: '岱山海上风场', location: 'offshore', vesselShifts: 4, ledgerVersion: 2, fault: 'gear-mesh-ls', seed: 1021 }),
  t('WT-22', { name: '岱山海上风场 22 号机组', farm: '岱山海上风场', location: 'offshore', vesselShifts: 0, ledgerVersion: 1, fault: 'bearing-bpfo', seed: 1022 }),
  t('WT-23', { name: '栖霞风场 23 号机组', farm: '栖霞陆上风场', location: 'onshore', ledgerVersion: 2, fault: 'gear-mesh-hs', seed: 1023 }),
  t('WT-24', { name: '岱山海上风场 24 号机组', farm: '岱山海上风场', location: 'offshore', vesselShifts: 3, ledgerVersion: 4, fault: 'healthy', seed: 1024 }),
  t('WT-25', { name: '北山风场 25 号机组', farm: '北山陆上风场', location: 'onshore', ledgerVersion: 1, fault: 'gear-mesh-ls', seed: 1025 }),
  t('WT-26', { name: '岱山海上风场 26 号机组', farm: '岱山海上风场', location: 'offshore', vesselShifts: 5, ledgerVersion: 2, fault: 'gear-mesh-hs', seed: 1026 }),
  t('WT-27', { name: '栖霞风场 27 号机组', farm: '栖霞陆上风场', location: 'onshore', ledgerVersion: 3, supplyLock: true, fault: 'healthy', seed: 1027 }),
  t('WT-28', { name: '岱山海上风场 28 号机组', farm: '岱山海上风场', location: 'offshore', vesselShifts: 1, ledgerVersion: 1, fault: 'bearing-bpfo', seed: 1028 }),
  t('WT-29', { name: '北山风场 29 号机组', farm: '北山陆上风场', location: 'onshore', ledgerVersion: 2, fault: 'healthy', seed: 1029 }),
  t('WT-30', { name: '岱山海上风场 30 号机组', farm: '岱山海上风场', location: 'offshore', vesselShifts: 2, ledgerVersion: 3, fault: 'gear-mesh-ls', seed: 1030 }),
];

const BY_ID = new Map(TURBINES.map((x) => [x.id, x]));
export function getTurbine(id) {
  return BY_ID.get(id) ?? null;
}

/** 核验用：某故障谱型必须在谱中复现的特征频率（含容差与至少一个强调通道） */
export function expectedSignature(fault) {
  switch (fault) {
    case 'gear-mesh-hs':
      return [
        { freqHz: 1850, tolHz: 3, ruleId: 'F-MESH-H' },
        { freqHz: 3700, tolHz: 5, ruleId: 'F-MESH-H-2X' },
        { freqHz: 25, tolHz: 1.5, ruleId: 'F-HS-ROT' },
      ];
    case 'gear-mesh-ls':
      return [
        { freqHz: 250, tolHz: 2, ruleId: 'F-MESH-L' },
        { freqHz: 500, tolHz: 3, ruleId: 'F-MESH-L-2X' },
        { freqHz: 17.5, tolHz: 1, ruleId: 'F-IM-ROT' },
      ];
    case 'bearing-bpfo':
      return [
        { freqHz: 137.5, tolHz: 2, ruleId: 'F-BPFO' },
        { freqHz: 275, tolHz: 3, ruleId: 'F-BPFO-2X' },
        { freqHz: 412.5, tolHz: 4, ruleId: 'F-BPFO-3X' },
      ];
    default:
      return [{ freqHz: 1850, tolHz: 4, ruleId: 'F-MESH-H' }]; // 健康机组仍应有啮合结构峰
  }
}
