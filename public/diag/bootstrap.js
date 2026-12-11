/**
 * public/diag/bootstrap.js — 诊断台入口（diag.html 唯一静态模块）
 * 首页不加载本文件；进入单机诊断后才：
 *   1) 动态 import workbench.js（控制器 + API 客户端）；
 *   2) workbench 内再动态 import plot.js（Canvas 绘图模块）；
 *   3) 实例化 spectrum.worker.js（后台解算，模块 Worker 再加载 /shared/spectrum-core.js）。
 */
const statusText = document.getElementById('wb-status-text');

try {
  const workbenchModule = await import('/diag/workbench.js');
  window.__diagReady = workbenchModule.mountWorkbench();
  await window.__diagReady;
} catch (err) {
  console.error('[bootstrap] 诊断工作台启动失败', err);
  if (statusText) {
    statusText.textContent = '诊断模块加载失败：' + (err?.message ?? err);
  }
  document.getElementById('wb-status')?.setAttribute('data-state', 'error');
  throw err;
}
