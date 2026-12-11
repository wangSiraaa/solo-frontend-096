/**
 * public/home.js — 首页逻辑：只拉取机组目录并渲染，点击才跳转诊断台。
 * 不 import 任何频谱/绘图模块，保证首屏体量与职责干净。
 */
const groupsEl = document.getElementById('fleet-groups');
const countEl = document.getElementById('fleet-count');
const filterEl = document.getElementById('fleet-filter');
const errorEl = document.getElementById('fleet-error');
const pillEl = document.getElementById('service-pill');
const pillText = document.getElementById('service-text');

let turbines = [];

function setService(state, text) {
  pillEl.dataset.state = state;
  pillText.textContent = text;
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function faultBadge(t) {
  if (t.supplyLock) return `<span class="badge lock">🔒 保供禁停锁</span>`;
  if (t.location === 'offshore' && t.vesselShiftsRemaining <= 0) {
    return `<span class="badge shift-zero">🚢 船班已罄</span>`;
  }
  if (t.severity === 'critical') return `<span class="badge fault-critical">● ${esc(t.faultLabel || '轴承故障')}</span>`;
  if (t.severity === 'warning') return `<span class="badge fault-warning">▲ ${esc(t.faultLabel || '齿轮异常')}</span>`;
  return `<span class="badge">✓ 运行正常</span>`;
}

function cardHTML(t) {
  const shift = t.location === 'offshore'
    ? `<span class="badge">🚢 余班 ${t.vesselShiftsRemaining}</span>` : `<span class="badge">陆上排修</span>`;
  return `
    <a class="turbine-card" href="/diag.html?id=${encodeURIComponent(t.id)}" data-id="${esc(t.id)}"
       aria-label="进入 ${esc(t.name)} 诊断工作台">
      <div class="card-top">
        <span class="t-id">${esc(t.id)}</span>
        <span class="t-loc ${t.location}">${esc(t.locationLabel)}</span>
      </div>
      <div class="t-name" title="${esc(t.name)}">${esc(t.name)}</div>
      <div class="badges">
        ${faultBadge(t)}
        ${shift}
        <span class="badge ledger">台账 v${t.ledgerVersion}</span>
      </div>
      <span class="card-arrow" aria-hidden="true">进入诊断 →</span>
    </a>`;
}

function render(keyword = '') {
  const kw = keyword.trim().toLowerCase();
  const list = kw
    ? turbines.filter((t) =>
        [t.id, t.name, t.farm, t.locationLabel, t.faultKind, t.faultLabel]
          .some((v) => String(v ?? '').toLowerCase().includes(kw)))
    : turbines;

  if (list.length === 0) {
    groupsEl.innerHTML = `<div class="empty-row">没有匹配「${esc(keyword)}」的机组。</div>`;
    return;
  }

  // 按风场分组（保持服务端顺序）
  const farms = new Map();
  for (const t of list) {
    if (!farms.has(t.farm)) farms.set(t.farm, []);
    farms.get(t.farm).push(t);
  }

  groupsEl.innerHTML = [...farms.entries()].map(([farm, items]) => `
    <section class="farm-group">
      <div class="group-head">
        <h3>${esc(farm)}</h3>
        <span class="group-meta">${items.length} 台 · ${items.filter((t) => t.location === 'offshore').length} 台海上</span>
      </div>
      <div class="cards">${items.map(cardHTML).join('')}</div>
    </section>`).join('');
}

async function boot() {
  try {
    const [healthRes, fleetRes] = await Promise.all([
      fetch('/api/health', { cache: 'no-store' }),
      fetch('/api/turbines', { cache: 'no-store' }),
    ]);
    if (!healthRes.ok || !fleetRes.ok) throw new Error(`服务响应异常 ${healthRes.status}/${fleetRes.status}`);
    const health = await healthRes.json();
    const fleet = await fleetRes.json();
    turbines = fleet.turbines;
    countEl.textContent = `${turbines.length} 台`;
    setService('online', `本机服务在线 · ${health.fleetCount} 台 · 启动现算 ${health.bootMs}ms`);
    render();
  } catch (err) {
    setService('offline', '本机服务不可用');
    errorEl.hidden = false;
    errorEl.textContent = `无法加载机组目录：${err.message}。请先运行 ./start.sh 或 npm start 启动本机服务。`;
    groupsEl.innerHTML = '';
  }
}

filterEl.addEventListener('input', () => render(filterEl.value));
boot();
