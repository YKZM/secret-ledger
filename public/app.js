/* mw 前端 —— 原生 JS，无框架 */
'use strict';

const IC = window.ICONS || {};
const KEYICON = IC['key-round'] || '';

// ---------------------------------------------------------------- 状态

const state = {
  view: 'overview',
  token: localStorage.getItem('mw_token') || null,
  config: null,
  rows: [],
  summary: null,
  comps: [],
  filters: { type: null, tag: null, env: null, status: null, q: '' },
  sort: { key: 'name', dir: 1 },
  selected: new Set(),
  drawer: null,          // { slug, env }
  drawerVars: null,
  drawerInstance: null,
  drawerHistory: null,    // { versions: [], current: {} }
  drawerHistDiff: null,   // 就地展开的某一版：{ id, loading, data }
  drawerVersion: null,    // 正在查看的历史版本 id（null = 看当前）
  drawerVersionVars: null,
  drawerVersionDiff: null,
  rollback: null,         // 回滚沙盘 { id, preview, skipSecrets }
  drawerSchema: null,
  revealedHist: {},       // 历史版本里揭示过的密钥
  editing: null,         // { slug, env, key }
  editingMeta: false,    // 元数据块是不是在编辑态
  search: { open: false, q: '', items: [], idx: 0, data: null },
  diff: { slug: null, a: null, b: null, resolve: false, onlyDiff: true, rows: null, expanded: false },
  exp: { items: [], format: 'env', includeSecrets: false, preview: null },
  creds: { items: [], groups: [], q: '', form: null, loaded: false, revealed: {}, secrets: [], renaming: null },
  lineage: null,         // 密钥世系 { lineages: [], summary }
  impact: null,          // 密钥影响面 { secrets: [], summary }
  drift: null,           // 落差矩阵 { envs, cells, pairs, vsBaseline, summary }
  driftPair: null,       // 选中的环境对 "a|b"
  driftDetail: null,     // 这一对的明细
  imp: { step: 0, files: [], previews: [], policy: 'store' },
  patch: null,           // 跨环境补丁工作台（扇出）{ slug, sourceEnv, fromId, toId, targets, plan, resolutions }
  tm: null,              // 时间机器 { lanes, events, fromMs, toMs, span, pos, sel }
  matrix: null,           // 覆盖矩阵 { envs, components, gaps, summary }
  matrixOnlyGaps: false,  // 矩阵只看有缺口的组件
  mxFocus: { env: null, slug: null },   // 矩阵的高亮：一列 / 一行
  doctor: null,          // 体检报告 { issues, summary }
  gap: null,             // 差异台 { slug, env, data, pending }
  lf: {                  // 变量生命线 { key, q, data, keys, menuOpen, node, onlyChanged, loading }
    key: null,
    q: '',
    data: null,
    keys: [],
    menuOpen: false,
    node: null,          // 展开的节点 { slug, env, idx }
    onlyChanged: false,
    loading: false,
    mode: 'one',         // one = 一个变量看它的一生；matrix = 所有变量 × 所有环境
  },
  vm: null,              // 变量矩阵 { envs, components, rows, summary }
  vmFilter: 'all',       // all / one / partial / covered / secret
  topo: null,            // 拓扑 { nodes, edges, components, compEdges, warnings, ambiguous, summary }
  topoSel: null,         // 选中的东西：{ kind:'node'|'edge'|'var', ... }
  topoImpact: null,      // 影响面 { direct, transitive, instances }
  ovMode: 'list',        // 总览页模式：list 清单 / topo 拓扑
  seen: null,            // 自上次以来 { at, lanes, diff, totals }
  seenOpen: false,       // 那条「自上次以来」展开了没
  upstream: null,        // 上游版本检查结果 { rows: [], checkedAt }
  upstreamBusy: false,
  modal: null,
  theme: localStorage.getItem('mw_theme') || 'auto',
  busy: false,
};

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---------------------------------------------------------------- API

async function api(method, url, body) {
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(state.token ? { 'X-MW-Token': state.token } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (e) {
    // 连不上 = 服务没在跑。这是**用户能自己解决**的问题，
    // 得说清楚，别只丢一句「Failed to fetch」。
    const err = new Error('连不上服务 —— 后端可能已经停了。在项目目录跑 `node bin/mw.js ui` 重新启动。');
    err.offline = true;
    throw err;
  }
  if (res.status === 401) {
    toast('未授权：token 无效或服务已重启', 'err');
    throw new Error('unauthorized');
  }
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!res.ok) throw new Error((data && data.error) || `HTTP ${res.status}`);
  return data;
}

// ---------------------------------------------------------------- 工具

function toast(msg, kind = '') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), kind === 'err' ? 5200 : 2600);
}

async function copyText(text, label) {
  try {
    await navigator.clipboard.writeText(text);
    toast(`${label}已复制`, 'ok');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    toast(`${label}已复制`, 'ok');
  }
}

function rowKey(r) { return `${r.slug}::${r.env}`; }

/** 版本号排序键：拆成数字段。 */
function versionKey(v) {
  return String(v || '').split(/[.\-+]/).map((p) => {
    const n = parseInt(p, 10);
    return Number.isFinite(n) ? n : -1;
  });
}
function compareVersionKeys(a, b) {
  const ka = versionKey(a); const kb = versionKey(b);
  const len = Math.max(ka.length, kb.length);
  for (let i = 0; i < len; i++) {
    const d = (ka[i] ?? -1) - (kb[i] ?? -1);
    if (d) return d;
  }
  return 0;
}

// ---------------------------------------------------------------- 启动

async function boot() {
  const url = new URL(location.href);
  const t = url.searchParams.get('t');
  if (t) {
    state.token = t;
    localStorage.setItem('mw_token', t);
    url.searchParams.delete('t');
    history.replaceState({}, '', url);
  }
  applyTheme();
  try {
    state.config = await api('GET', '/api/config');
    $('#store-path').textContent = state.config.storeDir;
    await loadComponents();
    loadSeen();
  } catch (e) {
    $('#main').innerHTML = `<div class="card card-pad"><b>无法连接服务</b><br>
      <span class="muted">${esc(e.message)}</span></div>`;
    return;
  }
  render();
  bindGlobal();
}

async function loadComponents() {
  const data = await api('GET', '/api/components');
  state.rows = data.rows;
  state.summary = data.summary;
  state.comps = data.components || [];
  applyUpstreamFlags();
}

/**
 * 把「检查上游版本」的结果贴到行上。
 *
 * 上游检查是**手动触发**的（打开总览时不偷偷联网）——
 * 结果只在本次会话里有效，刷新后要重新检查。
 */
function applyUpstreamFlags() {
