/**
 * test/size-check.mjs — 首屏体量预算检查（题设 ≤ 121 KiB）
 * 启动本机服务，按首页 HTML 中 eager 的样式/脚本引用实测字节。
 */
import { startServer, measureHomeSize, Checker, FIRST_SCREEN_LIMIT } from './harness.mjs';

const srv = await startServer({ name: 'size' });
const c = new Checker('size-check');
try {
  const size = await measureHomeSize(srv.base);
  console.log('首屏资源明细：');
  for (const d of size.details) console.log(`  ${d.status}  ${String(d.bytes).padStart(7)} B  ${d.ref}`);
  console.log(`合计 ${size.total} B = ${(size.total / 1024).toFixed(2)} KiB，预算 ${FIRST_SCREEN_LIMIT / 1024} KiB`);
  c.check('首屏体量不逾 121 KiB', size.ok, `${(size.total / 1024).toFixed(2)} KiB`);
} catch (err) {
  c.check('体量检查执行成功', false, err?.stack ?? String(err));
}
const ok = c.finish('size');
await srv.stop();
process.exit(ok ? 0 : 1);
