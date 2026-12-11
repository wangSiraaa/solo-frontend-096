/**
 * server/server.js — 风电场齿轮箱振动诊断面板 + 停机检修服务（本机自启，零运行时依赖）
 *
 * 启动：node server/server.js  （或 npm start / ./start.sh）
 * 环境变量：WF_PORT（默认 8787）、WF_HOST（默认 127.0.0.1）、WF_STATE_FILE（默认 var/runtime-state.json）
 *
 * 职责：
 *  - 启服时按 shared/fleet.js 既定参数为全部机组现算六通道数千点波形并常驻；
 *  - 静态托管 public/（首页仅机组目录，诊断台与解算/绘图模块按需加载）与 shared/（同构频谱内核）；
 *  - 提供波形二进制、台账升版、检修工单（禁停锁/班次/归档不可变）API。
 */
import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { TURBINES, getTurbine, FS, N, CHANNEL_COUNT, expectedSignature } from '../shared/fleet.js';
import { encodeSamples } from '../shared/waveform.js';
import { JsonStore } from './store.js';
import { buildFleetRuntime, catalogEntry, initialRuntimeState } from './windfarm.js';
import { MaintenanceService, ApiError } from './maintenance.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(REPO_ROOT, 'public');
const SHARED_DIR = path.join(REPO_ROOT, 'shared');

const PORT = Number(process.env.WF_PORT ?? 8787);
const HOST = process.env.WF_HOST ?? '127.0.0.1';
const STATE_FILE = process.env.WF_STATE_FILE ?? path.join(REPO_ROOT, 'var', 'runtime-state.json');
const BODY_LIMIT = 256 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

function sendJSON(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function sendApiError(res, err) {
  if (err instanceof ApiError) {
    return sendJSON(res, err.status, { ok: false, error: { code: err.code, message: err.message, details: err.details } });
  }
  console.error('[wf] 未处理错误:', err);
  return sendJSON(res, 500, { ok: false, error: { code: 'INTERNAL', message: String(err?.message ?? err) } });
}

function readJSONBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > BODY_LIMIT) {
        reject(new ApiError(413, 'BODY_TOO_LARGE', '请求体超过 256KiB 限制'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new ApiError(400, 'BAD_JSON', '请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

/** 静态资源映射；返回 true 表示已处理（含 404），false 表示不是静态路径 */
async function serveStatic(req, res, pathname) {
  let filePath = null;
  let allowedRoot = PUBLIC_DIR;

  if (pathname === '/' || pathname === '/index.html') {
    filePath = path.join(PUBLIC_DIR, 'index.html');
  } else if (pathname === '/diag.html') {
    filePath = path.join(PUBLIC_DIR, 'diag.html');
  } else if (pathname === '/home.js') {
    filePath = path.join(PUBLIC_DIR, 'home.js');
  } else if (pathname === '/diag.css') {
    filePath = path.join(PUBLIC_DIR, 'diag.css');
  } else if (pathname.startsWith('/assets/')) {
    filePath = path.join(PUBLIC_DIR, pathname);
  } else if (pathname.startsWith('/diag/')) {
    filePath = path.join(PUBLIC_DIR, pathname);
  } else if (pathname.startsWith('/shared/')) {
    filePath = path.join(SHARED_DIR, pathname.slice('/shared/'.length));
    allowedRoot = SHARED_DIR;
  } else if (pathname === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return true;
  } else {
    return false;
  }

  const resolved = path.resolve(filePath);
  if (resolved !== allowedRoot && !resolved.startsWith(allowedRoot + path.sep)) {
    sendJSON(res, 403, { ok: false, error: { code: 'FORBIDDEN_PATH', message: '路径越界' } });
    return true;
  }

  let st;
  try {
    st = await stat(resolved);
  } catch {
    sendJSON(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: `资源不存在: ${pathname}` } });
    return true;
  }
  if (!st.isFile()) {
    sendJSON(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: `资源不是文件: ${pathname}` } });
    return true;
  }

  const ext = path.extname(resolved).toLowerCase();
  const data = await readFile(resolved);
  res.writeHead(200, {
    'content-type': MIME[ext] ?? 'application/octet-stream',
    'content-length': data.length,
    // 核验环境要求每次拿到最新模块；本地服务无构建哈希，no-cache 即可
    'cache-control': 'no-cache',
  });
  res.end(data);
  return true;
}

function createRequestHandler(runtime, maintenance) {
  const store = maintenance.store;

  return async function handler(req, res) {
    const started = Date.now();
    const url = new URL(req.url, `http://${HOST}:${PORT}`);
    const pathname = decodeURIComponent(url.pathname);
    const method = req.method ?? 'GET';

    try {
      // ---------- API ----------
      if (pathname.startsWith('/api/')) {
        // 健康检查
        if (method === 'GET' && pathname === '/api/health') {
          return sendJSON(res, 200, {
            ok: true,
            service: 'windfarm-gearbox-diagnosis',
            panel: '/',
            diagnostic: '/diag.html',
            startedAt: BOOT_AT,
            bootMs: BOOT_MS,
            fleetCount: TURBINES.length,
            waveform: { fs: FS, samplesPerChannel: N, channelCount: CHANNEL_COUNT, encoding: 'float32-le-planar' },
          });
        }

        // 机组目录
        if (method === 'GET' && pathname === '/api/turbines') {
          return sendJSON(res, 200, {
            ok: true,
            generatedAt: new Date().toISOString(),
            params: { fs: FS, n: N, channelCount: CHANNEL_COUNT },
            turbines: TURBINES.map((tb) => catalogEntry(tb, store.data, runtime.baseline)),
          });
        }

        // 机组详情
        let m = pathname.match(/^\/api\/turbines\/([^/]+)$/);
        if (method === 'GET' && m) {
          const tb = getTurbine(m[1]);
          if (!tb) throw new ApiError(404, 'TURBINE_NOT_FOUND', `机组不存在: ${m[1]}`);
          return sendJSON(res, 200, {
            ok: true,
            turbine: catalogEntry(tb, store.data, runtime.baseline),
            channels: [
              { id: 'HS-DRIVE', name: '高速轴驱动端' },
              { id: 'HS-ND', name: '高速轴非驱动端' },
              { id: 'IMS-DRIVE', name: '中间轴驱动端' },
              { id: 'LS-DRIVE', name: '低速轴驱动端' },
              { id: 'MESH', name: '齿轮啮合测点' },
              { id: 'GEN', name: '发电机端' },
            ],
            featureSignature: expectedSignature(tb.fault),
            ledger: maintenance.ledgerView(tb),
          });
        }

        // 六通道波形二进制（Float32LE 平面布局）
        m = pathname.match(/^\/api\/turbines\/([^/]+)\/samples$/);
        if (method === 'GET' && m) {
          const tb = getTurbine(m[1]);
          if (!tb) throw new ApiError(404, 'TURBINE_NOT_FOUND', `机组不存在: ${m[1]}`);
          const set = runtime.samples.get(tb.id);
          const buf = set.buffer;
          res.writeHead(200, {
            'content-type': 'application/octet-stream',
            'content-length': buf.byteLength,
            'cache-control': 'no-store',
            'x-wave-encoding': 'float32-le-planar',
            'x-wave-fs': String(FS),
            'x-wave-n': String(N),
            'x-wave-channels': String(CHANNEL_COUNT),
          });
          return res.end(Buffer.from(buf));
        }

        // 台账视图 / 升版
        m = pathname.match(/^\/api\/turbines\/([^/]+)\/ledger$/);
        if (method === 'GET' && m) {
          const tb = getTurbine(m[1]);
          if (!tb) throw new ApiError(404, 'TURBINE_NOT_FOUND', `机组不存在: ${m[1]}`);
          return sendJSON(res, 200, { ok: true, ledger: maintenance.ledgerView(tb) });
        }
        m = pathname.match(/^\/api\/turbines\/([^/]+)\/ledger\/upgrade$/);
        if (method === 'POST' && m) {
          const body = await readJSONBody(req);
          const ledger = maintenance.upgradeLedger(m[1], body.reason);
          return sendJSON(res, 200, { ok: true, ledger });
        }

        // 工单集合
        if (method === 'GET' && pathname === '/api/orders') {
          const turbineId = url.searchParams.get('turbineId') ?? undefined;
          return sendJSON(res, 200, { ok: true, orders: maintenance.listOrders(turbineId) });
        }
        if (method === 'POST' && pathname === '/api/orders') {
          const body = await readJSONBody(req);
          const order = maintenance.createOrder(body);
          return sendJSON(res, 201, { ok: true, order });
        }

        // 工单归档 / 修改 / 删除
        m = pathname.match(/^\/api\/orders\/([^/]+)\/archive$/);
        if (method === 'POST' && m) {
          const order = maintenance.archiveOrder(m[1]);
          return sendJSON(res, 200, { ok: true, order });
        }
        m = pathname.match(/^\/api\/orders\/([^/]+)$/);
        if (m) {
          if (method === 'PATCH') {
            const body = await readJSONBody(req);
            const order = maintenance.mutateOrder(m[1], body);
            return sendJSON(res, 200, { ok: true, order });
          }
          if (method === 'DELETE') {
            maintenance.deleteOrder(m[1]);
            return sendJSON(res, 200, { ok: true });
          }
        }

        throw new ApiError(404, 'API_NOT_FOUND', `接口不存在: ${method} ${pathname}`);
      }

      // ---------- 静态资源 ----------
      const handled = await serveStatic(req, res, pathname);
      if (handled) {
        if (pathname.startsWith('/api/') === false && process.env.WF_ACCESS_LOG === '1') {
          console.log(`[wf] ${method} ${pathname} -> ${res.statusCode} ${Date.now() - started}ms`);
        }
        return;
      }

      sendJSON(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: `路径不存在: ${pathname}` } });
    } catch (err) {
      sendApiError(res, err);
    } finally {
      if (process.env.WF_ACCESS_LOG === '1') {
        // API 访问日志（核验排障用）
        if (pathname.startsWith('/api/')) {
          console.log(`[wf-api] ${method} ${pathname} -> ${res.statusCode} ${Date.now() - started}ms`);
        }
      }
    }
  };
}

// ---------- 启服：现算全部波形 ----------
const bootStarted = Date.now();
console.log(`[wf] 风电场齿轮箱诊断服务启动中（${HOST}:${PORT}），按既定参数现算 ${TURBINES.length} 台机组六通道波形 ...`);
const runtime = buildFleetRuntime({
  onProgress: (done, total) => {
    if (done % 10 === 0 || done === total) console.log(`[wf] 波形现算进度 ${done}/${total}`);
  },
});
// 预编码二进制缓冲，避免每次请求重复序列化
for (const set of runtime.samples.values()) {
  set.buffer = encodeSamples(set);
}
const BOOT_MS = Date.now() - bootStarted;
const BOOT_AT = new Date().toISOString();
console.log(`[wf] 全部波形现算+基线复核完成，用时 ${BOOT_MS}ms，波形常驻 ${(TURBINES.length * CHANNEL_COUNT * N * 4 / 1024 / 1024).toFixed(2)} MiB`);

const store = new JsonStore(STATE_FILE, () => initialRuntimeState(BOOT_AT));
const maintenance = new MaintenanceService(store, runtime);
const handler = createRequestHandler(runtime, maintenance);
const server = http.createServer(handler);

server.on('clientError', (err, socket) => {
  try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch { /* noop */ }
  console.warn('[wf] clientError:', err.message);
});

server.listen(PORT, HOST, () => {
  const actualPort = server.address()?.port ?? PORT;
  console.log(`[wf] LISTENING http://${HOST}:${actualPort}`);
  console.log(`[wf] READY bootMs=${BOOT_MS} state=${STATE_FILE} home=/`);
});

const shutdown = (sig) => {
  console.log(`[wf] 收到 ${sig}，关闭服务 ...`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

export { server, runtime, maintenance, store };
