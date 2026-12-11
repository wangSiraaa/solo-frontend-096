/**
 * test/verify-all.mjs — 三条核验路径并行编排（同一批波形、各自独立服务实例）：
 *   路径一 界面端   node test/path-ui.mjs           （旧疾重演 + 新版零串台 + 按需加载/游标）
 *   路径二 检修端   node test/path-maintenance.mjs   （台账升版/陈旧晚读/禁停/班次/归档不可变）
 *   路径三 性能端   node test/path-perf.mjs         （121KiB 首屏 / 13MiB 堆 / P90 16ms）
 * 先跑 node:test 纯单元测试（频谱内核 + 检修领域），再并行三条路径，汇总退出码与报告。
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeReport } from './harness.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

function run(cmd, args, { label, prefix } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: path.resolve(here, '..'), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const pipe = (stream) => {
      stream.on('data', (chunk) => {
        const text = chunk.toString();
        out += text;
        if (prefix) {
          for (const line of text.split('\n')) {
            if (line.trim()) console.log(`${prefix} ${line}`);
          }
        } else {
          process.stdout.write(chunk);
        }
      });
    };
    pipe(child.stdout);
    pipe(child.stderr);
    child.on('exit', (code) => resolve({ label, code, output: out }));
  });
}

console.log('=== 0/4 单元测试（频谱内核 + 检修领域）===');
const unit = await run(process.execPath, ['--test', path.join(here, 'unit')], { label: 'unit' });
console.log(`单元测试退出码 ${unit.code}`);

console.log('\n=== 1/4 三条核验路径并行启动 ===');
const paths = [
  { script: 'path-ui.mjs', label: 'ui', prefix: '[UI]      ' },
  { script: 'path-maintenance.mjs', label: 'maintenance', prefix: '[MAINT]   ' },
  { script: 'path-perf.mjs', label: 'perf', prefix: '[PERF]    ' },
];

const results = await Promise.all(paths.map((p) =>
  run(process.execPath, [path.join(here, p.script)], p)));

const summary = {
  at: new Date().toISOString(),
  unit: { exitCode: unit.code },
  paths: results.map((r) => ({ path: r.label, exitCode: r.code, ok: r.code === 0 })),
  allOk: unit.code === 0 && results.every((r) => r.code === 0),
};
writeReport('verify-all', summary);

console.log('\n================ 核验汇总 ================');
console.log(`单元测试        : ${unit.code === 0 ? 'PASS' : `FAIL (exit ${unit.code})`}`);
for (const r of results) {
  console.log(`路径 ${r.label.padEnd(12)}: ${r.code === 0 ? 'PASS' : `FAIL (exit ${r.code})`}`);
}
console.log(`报告目录        : test/.reports/*.json 与截图`);
console.log(summary.allOk ? '✅ 三条路径 + 单元测试全部通过' : '❌ 存在失败项，请查看上方日志与 test/.reports/');
process.exit(summary.allOk ? 0 : 1);
