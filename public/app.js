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
