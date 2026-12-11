# 风电场齿轮箱高频振动离线诊断面板 + 停机检修服务

面向风电集控值班场景的一套**本机自启**系统：几十台风机的齿轮箱六通道高频振动波形在服务启动时按既定参数确定性现算铺出；诊断工作台在 Web Worker 中持续做加窗 FFT、Welch/块谱与故障峰定位，支持高速切机零串台；下游停机检修服务依据故障特征峰与监测台账版本，自行查验**电网保供禁停锁**与**海上运维船剩余班次**并执行工单全生命周期管理。

- 运行时**零第三方依赖**（仅 Node.js ≥ 20 内置模块 + 原生 ES Module 前端，无构建步骤、无构建产物）。
- 核验基于**同一批确定性波形**：服务端现算、浏览器 Worker 解算、三条核验路径引用同一份 `shared/` 参数与算法。
- 已通过三条并行核验路径 + 12 项单元测试（见下文「核验结果」）。

## 一、快速开始

```bash
# 1) 启动本机服务（默认 127.0.0.1:8787，启动时现算 30 台机组波形，约 0.5s）
./start.sh
# 或
npm start

# 2) 浏览器打开
#    首页（仅机组目录）：      http://127.0.0.1:8787/
#    单机诊断工作台：          http://127.0.0.1:8787/diag.html?id=WT-01
#    旧疾重演实验室（核验用）： http://127.0.0.1:8787/diag/legacy/legacy.html
```

环境变量：`WF_PORT`（默认 8787）、`WF_HOST`（默认 127.0.0.1）、`WF_STATE_FILE`（默认 `var/runtime-state.json`，保存台账升版/班次余量/工单；删除即重新播种）。

可选安装为 systemd 开机自启服务：模板见 [`deploy/windfarm-panel.service`](deploy/windfarm-panel.service)（拷贝到 `/etc/systemd/system/` 后 `systemctl enable --now windfarm-panel`）。

## 二、核验与实测结果

```bash
npm test                  # node:test 单元测试（FFT/谱/分类/检修领域），12/12 通过
npm run size              # 首页首屏字节预算（≤121 KiB）
npm run verify:maintenance# 路径二：检修服务 36 项 HTTP 断言
npm run verify:ui         # 路径一：旧疾重演 + 新版零串台 + 按需加载 + 游标/传输
npm run verify:perf       # 路径三：首屏体量 / 八往返堆增长 / 点击 P90
npm run verify            # 先跑单元测试，再并行跑三条路径，汇总退出码
```

浏览器路径使用 Playwright（devDependency，仅核验需要）：

```bash
npm install
npx playwright install chromium
npm run verify
```

本仓库在 **Debian 12 / aarch64 无 root** 沙箱中完成实测：Chromium 已由 Playwright 安装，缺失的系统库通过 `apt-get download` + `dpkg-deb -x` 解包到 `/home/node/wf-chrome-libs`，核验 harness 检测到该目录会自动注入 `LD_LIBRARY_PATH`；中文字体使用解包的文泉驿 + Noto Color Emoji（`~/.fonts`）。在常规 x86/arm  Linux 上按 Playwright 官方方式 `npx playwright install-deps chromium` 即可。

最近一次完整 `npm run verify`（并行）实测：

| 核验项 | 题设阈值 | 实测 | 结论 |
|---|---|---|---|
| 单元测试 | 全通过 | **12/12** | ✅ |
| 路径一·界面 | 旧疾可重演、新版零串台 | **30/30** | ✅ |
| 路径二·检修 | 规则逐项通过、旧单不变 | **36/36** | ✅ |
| 路径三·性能 | 全部指标达标 | **7/7** | ✅ |
| 首页首屏体量（HTML+CSS+JS eager） | ≤ 121 KiB | **12.19 KiB**（12 487 B） | ✅ |
| 八往返切机 + 两次 `gc()` 后堆净涨 | ≤ 13 MiB | **约 0.2–0.4 MiB**（`performance.memory`） | ✅ |
| 前景点击处理耗时 P90（46 个点击采样：16 次往返 + 30 机组节拍爆发） | ≤ 16 ms | **5.1–7.3 ms**（并行终验 6.8；P50≈2.8–4.7，Max≤10.9） | ✅ |
| 30 机组节拍爆发期间 ≥50 ms 长任务 | 0 | **0** | ✅ |

旧疾重演（同一批 WT-01/WT-03 波形）的实测证据：

- **同步阻塞**：旧版把六通道 FFT + 294 个密集加窗块谱 + 六通道 4097 点全分辨率绘制放在一次点击调用栈内，多次运行单次同步阻塞实测 **29.5–35 ms**；浏览器 Event Timing 测得该 `click` 的 `processingEnd-processingStart` 为 **29.9–35.3 ms**、`duration` 约 32–48 ms，稳定超过 16.7 ms 一帧预算。
- **迟到串台**：无守卫的旧 Worker 控制器中，WT-01（慢 350 ms）先点、WT-03（快 40 ms）后点；最终 `selected=WT-03` 而屏幕 `displayed=WT-01`、`wrongOverwrites=1`，日志记录到 `#4 WT-01 结果 … ❶ 旧果串台覆写`。
- **新版对照**：同一急切序列下代次守卫记录 **9 次迟到旧果拦截**，最终屏幕 `renderedTurbineId=WT-03`、结论 `bearing-bpfo/critical`、峰表含 `137.50 Hz`；再做四轮 WT-01↔WT-03 往返，每轮曲线与特征峰指纹（1850 Hz / 137.5 Hz）全部匹配。

结构化报告与截图落盘在 `test/.reports/`（已 gitignore）：`ui.json`、`maintenance.json`、`perf.json`、`verify-all.json` 与 `home.png`、`workbench-wt01.png`、`workbench-wt03.png`、`workbench-wt01-orders.png`、`maint-blocked.png`、`legacy-sync.png`、`legacy-race.png`。

## 三、目录结构

```
.
├── start.sh                     # 本机自启入口（前台运行 node server/server.js）
├── deploy/windfarm-panel.service# 可选 systemd 自启模板
├── package.json                 # 仅 devDependency: playwright（核验用）；运行时零依赖
├── shared/                      # 前后端/核验共用的唯一事实源（isomorphic ESM）
│   ├── fleet.js                 # 30 台机组目录、运维场景、六通道、运动学/故障特征频率规则
│   ├── waveform.js              # 确定性波形合成（mulberry32 + Box-Muller，逐位可复现）
│   └── spectrum-core.js          # Radix-2 FFT、Hann 加窗、幅值归一、峰检测插值、规则匹配、故障分类
├── server/
│   ├── server.js                # node:http 路由 + 静态托管 + 启服现算 + 二进制波形 API
│   ├── windfarm.js              # 启服逐机组现算波形/基线复核、目录条目、初始台账状态
│   ├── maintenance.js           # 检修领域：台账版本/禁停锁/班次/工单与归档不可变
│   └── store.js                 # JSON 原子写持久化（var/runtime-state.json）
├── public/
│   ├── index.html + home.js + assets/home.css   # 首页：仅机组目录（12 KiB 级）
│   ├── diag.html + assets/diag.css              # 诊断台外壳
│   └── diag/
│       ├── bootstrap.js          # diag.html 唯一静态模块：动态 import workbench
│       ├── workbench.js         # 控制器：代次令牌防串台、缓存、块泵、检修联动、性能钩子
│       ├── api-client.js        # fetch/JSON 与 Float32LE 二进制解码
│       ├── plot.js              # 按需加载的 Canvas 频谱/波形绘图（DPR、抽稀、游标、碰撞避让）
│       ├── spectrum.worker.js    # 后台解算 Worker（analyze / block 协议，谱缓冲 Transfer 回传）
│       └── legacy/              # 旧疾重演实验室（legacy.html + legacy-sync/race + race.worker）
└── test/
    ├── unit/spectrum.test.js    # node:test 12 项
    ├── harness.mjs              # 并行服务编排、浏览器启动、首屏体量测量、Checker/报告
    ├── size-check.mjs           # 首屏 ≤121 KiB
    ├── path-maintenance.mjs    # 路径二（36 项 HTTP 断言）
    ├── path-ui.mjs              # 路径一（30 项浏览器断言，含面板端到端开单/拦阻）
    ├── path-perf.mjs            # 路径三（体量/堆/P90/长任务）
    └── verify-all.mjs            # 单元 + 三路径并行编排
```

## 四、关键设计

### 1. 同一批波形，启服现算铺出

- 采样参数固定：`Fs = 10240 Hz`、每通道 `N = 8192` 点（0.8 s）、**六通道**（高速轴驱动/非驱动端、中间轴驱动端、低速轴驱动端、齿轮啮合测点、发电机端）。
- 30 台机组各有确定性种子与故障谱型：`gear-mesh-hs`（WT-01/02/06/12/18/23/26 等，1850 Hz 高速级啮合频及 2×/3×、25 Hz 边带）、`gear-mesh-ls`（250 Hz 低速级啮合及 17.5 Hz 边带）、`bearing-bpfo`（WT-03/07/09/17/19/22/28，137.5 Hz BPFO 及 275/412.5、2200 Hz 共振）、`healthy`。
- 频率全部落在 FFT bin（`Fs/N = 1.25 Hz`），特征峰可被自动化稳定复现。服务启动时逐机组合成 + 基线频谱复核（本机实测约 0.5 s，波形常驻 5.63 MiB），并以 `Float32LE` 平面二进制（通道 c 占 `[c*N,(c+1)*N)`，196 608 B/机组）经 `/api/turbines/:id/samples` 铺出。

### 2. 后台解算 + 代次令牌，急切切机零串台

- 沉重的 FFT/峰检/分类全部在模块 Worker（`spectrum.worker.js`）执行；主线程点击只做状态切换与抽稀绘制，点击处理 P90 实测 ≤ 8 ms。
- 每次选择机组令 `generation` 单调递增并记录 `currentId`。Worker 回包（含每个全量解算与每个块结果）必须同时满足 `turbineId === currentId && gen === generation` 才允许上屏；迟到的旧机组/旧代次结果：
  - **绝不触碰当前曲线与峰表**，只写入按机组隔离的 `resultCache`（数据确定性，归属永远正确），回切时同步瞬时呈现；
  - 计入 `staleResults/guardEvents` 供核验断言。
- 切机瞬间画布先切到「该机组缓存态或空态」，不保留上一台曲线；连续加窗块解算泵携带代次令牌，切机即令旧泵停止续投；工单/台账请求带请求序号，陈旧响应不渲染。
- 核验钩子 `window.__diag` 暴露 `currentId/generation/renderedTurbineId/counters/guardEvents/renderLog/perfSamples`，三条路径据此做确定性断言。

### 3. 界面线程 ↔ Worker 浮点块传输的权衡与取舍

题设的两种策略在本系统中**按方向混合使用**，并把权衡落到代码与实测：

| 方向 | 采用策略 | 理由 | 代价控制 |
|---|---|---|---|
| 采样块/全通道 **主线程 → Worker（去程）** | **结构化克隆**（不 transfer），主线程长期保留只读 `Float32Array` 原件 | 六通道叠图（共享量纲）、分道堆叠、逐点游标都要按原始索引直接读真实值；克隆后原件仍可反复使用，交互复用最顺手 | 单机组去程约 6×32 KiB≈192 KiB、块约 6×8 KiB，克隆亚毫秒级；块用 `slice` 副本且泵一次只在途一个；缓存按机组有界 |
| 频谱结果 **Worker → 主线程（回程）** | **Transferable 转移谱缓冲** | 谱数组（6×4097 Float32 ≈ 98 KiB/机组）无需 Worker 再用，转移省去大块回拷与瞬时双份 | 转移后 Worker 侧谱失效但已完成计算；主线程持有转移后的谱供绘图/缓存 |

因此既拿到了「转移权属省拷贝、压低峰值水位」的回程收益，又保留了「结构化克隆 + 主线程只读原数组」带来的叠图/游标便利；八往返 + GC 后主线程堆净涨实测仅约 0.2–0.4 MiB（预算 13 MiB），无泄漏式增长。

### 4. 首屏按需加载与交互性能

- 首页 `index.html` 只引用 `home.css` 与 `home.js`（合计 12.19 KiB），只拉 `/api/turbines` 渲染目录；**不加载** workbench/plot/worker。
- 点选机组进入 `diag.html` 后，`bootstrap.js` 才动态 `import('/diag/workbench.js')`，控制器再动态 `import('/diag/plot.js')` 并实例化模块 Worker（Worker 内再加载 `/shared/spectrum-core.js`）。路径一断言了这些模块的加载时序与服务端请求记录。
- 绘图按像素列 min/max 抽稀（8192 点 ×6 通道只画数千段）、DPR 上限 2、`ResizeObserver` 重绘、峰标签碰撞避让；切机点击的同步工作量被限制在状态更新与缓存重绘。

### 5. 停机检修服务规则

`server/maintenance.js` 在服务端独立查验（前端只负责递交特征峰与台账版本，不能绕过）：

1. **台账新鲜度**：提交的 `ledgerVersion` 必须等于当前版本，否则 `409 STALE_LEDGER`（陈旧视图晚读）；`POST /api/turbines/:id/ledger/upgrade` 升版并追加历史，同一机组可凭新版本续开新单。
2. **电网保供禁停锁**：`supplyLock=true`（如 WT-02、WT-09、WT-15、WT-27）一律 `409 SUPPLY_LOCKED`，陆上机组同样适用。
3. **海上运维船班次**：`location=offshore` 且 `vesselShiftsRemaining<=0`（WT-12、WT-22）→ `409 SHIFTS_EXHAUSTED`；成功开单消耗 1 班次并落库（WT-07 余 3，连开三单后第四单被挡）。陆上风机不占用船班（如 WT-05 照常排修）。
4. **工单 append-only / 归档不可变**：工单只可创建与归档；归档后 PATCH/DELETE/重复归档分别返回 `409 ORDER_ARCHIVED_IMMUTABLE / ORDER_ALREADY_ARCHIVED`，测试对种子归档单与新归档单做前后 JSON 快照比对，内容逐字段不变。

主要 API：

| 方法与路径 | 说明 |
|---|---|
| `GET /api/health` | 服务状态、启动耗时、波形参数、机组数 |
| `GET /api/turbines` / `GET /api/turbines/:id` | 目录（含锁/班次/台账版本/故障结论）/ 详情 + 特征签名 + 台账 |
| `GET /api/turbines/:id/samples` | 六通道 Float32LE 平面二进制（响应头含 fs/n/channels） |
| `GET /api/turbines/:id/ledger` / `POST .../ledger/upgrade` | 台账视图 / 升版留痕 |
| `GET /api/orders?turbineId=` | 工单列表 |
| `POST /api/orders` | 开单 `{turbineId, ledgerVersion, peaks, faultKind, faultLabel, note}` |
| `POST /api/orders/:id/archive` | 归档（合法终态迁移） |
| `PATCH/DELETE /api/orders/:id` | 不支持修改/删除；归档单返回 409 不可变 |

## 五、核验路径与复现方式

- **路径一 `test/path-ui.mjs`（30 项）**：先在 `legacy.html` 用真实点击重演同步阻塞（自计 `blockMs` + Event Timing 旁证）与无守卫 Worker 串台（断言 `selected/displayed/overwrites`）；再从首页卡片真实点选进入，断言模块按需加载、WT-01/WT-03 指纹、游标原值、传输后原件可读、同步密集爆发与四轮往返零串台、面板端到端开单/升版续单/两类拦阻。
- **路径二 `test/path-maintenance.mjs`（36 项）**：独立服务 + 临时状态，逐项覆盖台账升版、升版前后的陈旧晚读、禁停拦阻（含被拦无落单）、班次清零与逐单消耗、陆上放行、归档篡改/删除/重复归档与快照不变、输入边界。
- **路径三 `test/path-perf.mjs（7 项）**：Node 实测首页 eager 字节 + 浏览器 ResourceTiming 交叉；WT-01↔WT-02 真实点击八往返（每回等归属落屏），两次 `gc()` 后读 `performance.memory` 算净涨；30 机组 8 ms 节拍爆发采集 46 个点击处理器耗时算 P90，并挂 Event Timing/LongTask 观察器。
- `test/verify-all.mjs` 先跑 `node --test test/unit`，再以三个独立服务实例（随机端口 + 独立临时状态文件）并行跑三条路径，汇总 `test/.reports/verify-all.json`。

## 六、仓库整洁与运维说明

- 无打包/构建步骤，因此**没有 dist/build 产物**；`node_modules/`、`var/` 运行时状态、`test/.reports/` 核验产物均在 `.gitignore`。
- 服务状态仅存于 `WF_STATE_FILE`（默认 `var/runtime-state.json`，原子写）；删除后重启会重新播种（含一张 WT-01 的历史归档种子工单，其证据峰来自启服基线频谱）。
- 所有数据确定性可复现：给定机组 seed 与 `shared/fleet.js` 参数，波形与谱峰逐位一致，便于离线比对与回归。
