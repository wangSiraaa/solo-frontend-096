/**
 * test/harness.mjs — 三条核验路径共用工具：
 *  - startServer：以独立临时状态文件、随机端口启动本机服务（三条路径并行互不干扰）；
 *  - launchBrowser：启动 Playwright Chromium（自动注入用户态解包的 ARM64 运行库）；
 *  - measureHomeSize：按首页 HTML 中 eager 的 <link>/<script> 实测首屏字节；
 *  - Checker：逐项断言 + JSON 报告。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const REPORT_DIR = path.join(REPO_ROOT, 'test', '.reports');
mkdirSync(REPORT_DIR, { recursive: true });

export const KIB = 1024;
export const FIRST_SCREEN_LIMIT = 121 * KIB; // 题设：首屏体量不逾 121 KiB
export const HEAP_GROWTH_LIMIT = 13 * KIB * KIB; // 题设：八往返+回收后堆净涨顶多 13 MiB
export const P90_LIMIT_MS = 16; // 题设：前景交互 P90 ≤ 16ms

export function writeReport(name, data) {
  const file = path.join(REPORT_DIR, `${name}.json`);
  writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
  return file;
}

/** 启动一个服务实例；端口传 0 由内核分配，从 LISTENING 日志解析实际端口 */
export function startServer({ name = 'verify', stateFile } = {}) {
  const sf = stateFile ?? path.join(REPORT_DIR, `state-${name}-${process.pid}.json`);
  if (existsSync(sf)) {
    try { writeFileSync(sf, ''); } catch { /* ignore */ }
  }
  const child = spawn(process.execPath, [path.join(REPO_ROOT, 'server', 'server.js')], {
    cwd: REPO_ROOT,
    env: { ...process.env, WF_PORT: '0', WF_HOST: '127.0.0.1', WF_STATE_FILE: sf, WF_ACCESS_LOG: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logs = [];
  let resolved = false;
  let base = null;
  let port = null;

  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`服务 ${name} 启动超时（15s）`)), 15000);
    child.stdout.on('data', (chunk) => {
      const text = chunk.toString();
      logs.push(text);
      const m = text.match(/\[wf\] LISTENING http:\/\/127\.0\.0\.1:(\d+)/);
      if (m && !resolved) {
        resolved = true;
        port = Number(m[1]);
        base = `http://127.0.0.1:${port}`;
        clearTimeout(timer);
        resolve({ base, port, child, logs, stateFile: sf, stop });
      }
    });
    child.stderr.on('data', (chunk) => logs.push(chunk.toString()));
    child.on('exit', (code) => {
      if (!resolved) {
        clearTimeout(timer);
        reject(new Error(`服务 ${name} 提前退出 code=${code}\n${logs.join('').slice(-2000)}`));
      }
    });
  });

  function stop() {
    return new Promise((resolve) => {
      if (child.killed || child.exitCode !== null) return resolve();
      child.once('exit', () => resolve());
      child.kill('SIGTERM');
      setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* noop */ } resolve(); }, 3000);
    });
  }

  return ready;
}

/** 启动 Chromium；若存在用户态解包的运行库则注入 LD_LIBRARY_PATH（本沙箱无 root 装系统库） */
export async function launchBrowser() {
  const libPrefix = '/home/node/wf-chrome-libs';
  if (existsSync(libPrefix)) {
    const dirs = [
      path.join(libPrefix, 'usr/lib/aarch64-linux-gnu'),
      path.join(libPrefix, 'lib/aarch64-linux-gnu'),
    ].filter((d) => existsSync(d));
    if (dirs.length) {
      process.env.LD_LIBRARY_PATH = `${dirs.join(':')}${process.env.LD_LIBRARY_PATH ? `:${process.env.LD_LIBRARY_PATH}` : ''}`;
    }
  }
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--js-flags=--expose-gc',
      '--enable-precise-memory-info',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
    ],
  });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  return { browser, context };
}

/** 实测首页首屏体量：HTML 本身 + 其中 eager 加载的样式/脚本（不含 fetch 的 API 数据与动态 import） */
export async function measureHomeSize(base) {
  const htmlRes = await fetch(`${base}/`);
  const html = await htmlRes.text();
  const refs = [];
  for (const m of html.matchAll(/<link[^>]+rel=["']stylesheet["'][^>]*href=["']([^"']+)["']/g)) refs.push(m[1]);
  for (const m of html.matchAll(/<script[^>]+src=["']([^"']+)["']/g)) refs.push(m[1]);

  const details = [{ ref: '/ (index.html)', bytes: Buffer.byteLength(html), status: htmlRes.status }];
  let total = Buffer.byteLength(html);
  for (const ref of refs) {
    const r = await fetch(`${base}${ref}`);
    const b = Buffer.from(await r.arrayBuffer());
    total += b.length;
    details.push({ ref, bytes: b.length, status: r.status });
  }
  return { total, limit: FIRST_SCREEN_LIMIT, ok: total <= FIRST_SCREEN_LIMIT, details };
}

/** 轻量断言收集器 */
export class Checker {
  constructor(pathName) {
    this.pathName = pathName;
    this.checks = [];
  }
  check(name, cond, detail = '') {
    const ok = Boolean(cond);
    this.checks.push({ name, ok, detail: String(detail ?? '').slice(0, 500) });
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${String(detail).slice(0, 180)}` : ''}`);
    return ok;
  }
  async run(name, fn) {
    try { await fn(); } catch (err) { this.check(name, false, err?.stack ?? err); }
  }
  summary() {
    const passed = this.checks.filter((c) => c.ok).length;
    const failed = this.checks.length - passed;
    return { path: this.pathName, total: this.checks.length, passed, failed, checks: this.checks };
  }
  finish(reportName, extra = {}) {
    const summary = this.summary();
    writeReport(reportName, { ...summary, ...extra, at: new Date().toISOString() });
    console.log(`\n[${this.pathName}] ${summary.passed}/${summary.total} 通过，报告 test/.reports/${reportName}.json`);
    return summary.failed === 0;
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
