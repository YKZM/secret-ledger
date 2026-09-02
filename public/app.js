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
  if (!state.upstream) return;
  for (const r of state.rows) {
    r.outdated = state.upstream.rows.some(
      (u) => u.slug === r.slug && u.env === r.env && u.outdated,
    );
  }
  if (state.summary) {
    state.summary.outdated = state.rows.filter((r) => r.outdated).length;
  }
}

async function checkUpstream() {
  if (state.upstreamBusy) return;
  state.upstreamBusy = true;
  render();
  try {
    state.upstream = await api('GET', '/api/versions/outdated');
    applyUpstreamFlags();
    const rows = state.upstream.rows || [];
    const n = state.summary ? state.summary.outdated : 0;
    // 查不到上游 ≠ 跟上了上游。这两种情况必须分开说。
    const failed = rows.filter((r) => r.error || !r.latest);
    if (!rows.length) {
      toast('没有填镜像的实例 —— 先在「编辑元数据」里填上镜像才能查上游版本', 'warn');
    } else if (failed.length === rows.length) {
      toast(`查不到上游版本：${failed[0].error || '没查到标签'}`, 'warn');
    } else if (failed.length) {
      toast(`${rows.length} 个实例里 ${n} 个落后，${failed.length} 个没查到上游`, 'warn');
    } else {
      toast(n ? `${rows.length} 个实例里 ${n} 个落后了` : `${rows.length} 个实例都是最新的`,
        n ? 'warn' : 'ok');
    }
  } catch (e) {
    toast(e.message || '查上游失败', 'err');
  }
  state.upstreamBusy = false;
  render();
}

function applyTheme() {
  const t = state.theme;
  const dark = t === 'dark' ||
    (t === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  const btn = document.getElementById('theme-toggle');
  if (btn) btn.innerHTML = dark ? (IC.sun || '') : (IC.moon || '');
}

// ---------------------------------------------------------------- 渲染入口

function render() {
  $$('#nav .nav-item').forEach((b) =>
    b.classList.toggle('active', b.dataset.view === state.view));
  // 记住焦点 —— 重画之后要还回去，不然输入框里的光标就没了
  const act = document.activeElement;
  const focusId = act && act.id ? act.id : null;
  const caret = act && typeof act.selectionStart === 'number' ? act.selectionStart : null;
  const main = $('#main');
  if (state.view === 'overview') main.innerHTML = viewOverview();
  else if (state.view === 'matrix') main.innerHTML = viewMatrix();
  else if (state.view === 'drift') main.innerHTML = viewDrift();
  else if (state.view === 'doctor') main.innerHTML = viewDoctor();
  else if (state.view === 'credentials') main.innerHTML = viewCredentials();
  else if (state.view === 'lifeline') main.innerHTML = viewLifeline();
  else if (state.view === 'diff') main.innerHTML = viewDiff();
  else if (state.view === 'export') main.innerHTML = viewExport();
  else if (state.view === 'settings') main.innerHTML = viewSettings();
  if (state.view === 'overview') renderSelectionBar();
  if (focusId) {
    const el = document.getElementById(focusId);
    if (el && el !== document.activeElement) {
      el.focus();
      if (caret !== null && typeof el.setSelectionRange === 'function') {
        try { el.setSelectionRange(caret, caret); } catch { /* 有的输入框不支持 */ }
      }
    }
  }
}

function visibleRows() {
  const f = state.filters;
  let rows = state.rows.filter((r) => {
    if (f.type && r.type !== f.type) return false;
    if (f.tag && !r.tags.includes(f.tag)) return false;
    if (f.env && r.env !== f.env) return false;
    if (f.status && r.status !== f.status) return false;
    if (f.q) {
      const q = f.q.toLowerCase();
      if (!(r.name.toLowerCase().includes(q) ||
            r.env.toLowerCase().includes(q) ||
            (r.tags || []).join(' ').toLowerCase().includes(q) ||
            String(r.version || '').toLowerCase().includes(q))) return false;
    }
    return true;
  });
  const s = state.sort;
  rows.sort((a, b) => {
    let d = 0;
    if (s.key === 'name') d = a.name.localeCompare(b.name, 'zh');
    else if (s.key === 'env') d = a.env.localeCompare(b.env, 'zh');
    else if (s.key === 'version') d = compareVersionKeys(a.version, b.version);
    else if (s.key === 'type') d = (a.type || '').localeCompare(b.type || '', 'zh');
    else if (s.key === 'status') d = a.status.localeCompare(b.status);
    else if (s.key === 'vars') d = a.varCount - b.varCount;
    else if (s.key === 'updated') d = String(a.updatedAt || '').localeCompare(String(b.updatedAt || ''));
    return d * s.dir;
  });
  return rows;
}

/**
 * 状态胶囊 —— 三态，不是两态。
 *
 * 原来只有「正常 / 漂移」两档，结果**每个环境都挂红**：
 * dev 的 HOST 本来就该和 prod 不一样，那不是漂移，是常态。
 * 真正的问题（dev 缺了 prod 有的键）被噪音淹没了。
 *
 * 现在分三档：
 *   ▲ 缺 N   基线有它没有   → 真问题，该补
 *   ◆ 值不同 N  键都在，值不一样 → 正常，只作信息
 *   ● 同步    键集合一致
 *
 * 点胶囊 → 右侧滑出「与基线的差异」三组清单。
 */
function statusBadge(r) {
  const pill = (cls, text, title) =>
    `<button class="badge ${cls} pill" data-act="status-diff"
      data-slug="${esc(r.slug)}" data-env="${esc(r.env)}" title="${esc(title)}">${text}</button>`;
  let out;
  if (r.status === 'gap') {
    out = pill('warn', `缺 ${r.missing.length}`,
      `基线有它没有的 ${r.missing.length} 个变量 —— 点开看看是哪些`);
  } else if (r.status === 'changed') {
    out = pill('quiet', `值不同 ${r.changed.length}`,
      `${r.changed.length} 个键的值和基线不一样（多半是正常的）—— 点开看看`);
  } else if (r.status === 'sync') {
    out = pill('ok', '同步', '键和基线完全一致 —— 点开看看');
  } else if (r.status === 'empty') {
    out = '<span class="badge muted">空</span>';
  } else {
    out = '<span class="badge muted">无基线</span>';
  }
  if (r.outdated) out += ' <span class="badge warn">落后</span>';
  return out;
}

// ---------------------------------------------------------------- 总览：组件卡

/**
 * 组件卡 —— 总览页的基本单位。
 *
 * ## 为什么按组件分组，而不是一行一个实例
 *
 * 用户脑子里的清单是**组件**：「我有哪些 Redis、哪些 MySQL」。
 * 不是实例：「Redis 的 dev 和 prod 是两个实例」——
 * 那是同一件事的两面。
 *
 * 原来一行一个实例，结果是：
 *   · 同一个组件的名字重复三遍（Redis、Redis、Redis）
 *   · 每个组件的各个环境之间没有视觉联系，看不出它们**是一伙的**
 *   · 表格里全是重复行，眼睛要在每行里重新定位「这是哪个组件」
 *
 * 改成一张卡一个组件，环境在里面横着排：
 *   · 名字只出现一次
 *   · 组件的各个环境一眼能横向对比（dev 缺了、prod 同步…）
 *   · 组件的**状态**（有几个环境缺东西）可以直接写在卡头上
 *
 * ## 卡片上放什么
 *
 * 一个组件卡要回答三个问题：
 *   1. 这是什么？（名字 + 类型 + 标签）
 *   2. 它有哪几个环境，各自什么状态？（横排的格子）
 *   3. 它整体有没有问题？（卡头右边的计数）
 *
 * 多余的东西（版本号、变量数）都收进格子里，不占卡头的位置。
 */

const ENV_TONE = {
  prod: 'prod', dev: 'dev', test: 'test', staging: 'stage', qa: 'qa',
};

/** 环境的颜色键 —— 配置里写了颜色就用它，否则按名字猜。 */
function envTone(env) {
  const c = (state.config?.envs || []).find((e) => e.name === env);
  if (c?.color) return c.color;
  return ENV_TONE[env] || 'plain';
}

/** 状态 → 一句话 + 一个色。 */
function envStateInfo(r) {
  if (r.status === 'gap') return { cls: 'gap', glyph: '▲', text: `缺 ${r.missing.length}` };
  if (r.status === 'changed') return { cls: 'diff', glyph: '◆', text: `不同 ${r.changed.length}` };
  if (r.status === 'sync') return { cls: 'ok', glyph: '●', text: '同步' };
  if (r.status === 'empty') return { cls: 'empty', glyph: '○', text: '空' };
  return { cls: 'none', glyph: '—', text: '无基线' };
}

/** 一个组件的所有实例排在一起。 */
function groupByComponent(rows) {
  const map = new Map();
  for (const r of rows) {
    if (!map.has(r.slug)) map.set(r.slug, []);
    map.get(r.slug).push(r);
  }
  // 环境顺序：配置里的顺序在前
  const configured = (state.config?.envs || []).map((e) => e.name);
  for (const list of map.values()) {
    list.sort((a, b) => {
      const ia = configured.indexOf(a.env);
      const ib = configured.indexOf(b.env);
      if (ia >= 0 && ib >= 0) return ia - ib;
      if (ia >= 0) return -1;
      if (ib >= 0) return 1;
      return a.env.localeCompare(b.env);
    });
  }
  return map;
}

/**
 * 一张组件卡。
 */
function matrixRow(comp, rows, envs) {
  const gaps = rows.filter((r) => r.status === 'gap');
  const diffs = rows.filter((r) => r.status === 'changed');
  const worst = gaps.length ? 'gap' : diffs.length ? 'diff' : 'ok';
  const type = comp.type || '';
  const tone = /数据库/.test(type) ? 'db' : /缓存/.test(type) ? 'rd'
    : /异步|任务|worker/i.test(type) ? 'wk' : 'ap';
  const abbr = /^[\x00-\x7f]/.test(comp.name)
    ? comp.name.replace(/[^a-z0-9]/gi, '').slice(0, 2).toUpperCase()
    : comp.name.slice(0, 1);

  const cells = envs.map((env) => {
    const r = rows.find((x) => x.env === env);
    if (!r) {
      return `<td class="mx-cell empty"><span class="none-label">—</span></td>`;
    }
    const st = envStateInfo(r);
    const hint = st.cls === 'gap' ? (r.missing || [])[0]
      : st.cls === 'diff' ? (r.changed || [])[0] : '';
    return `<td class="mx-cell state-${st.cls}" data-act="row-open"
      data-slug="${esc(r.slug)}" data-env="${esc(r.env)}"
      title="${esc(r.name)} / ${esc(r.env)}${r.version ? ` · ${esc(r.version)}` : ''} · ${esc(st.text)}">
      <div class="envcell">
        <div class="meta">
          <span class="ver">${esc(r.version || `${r.varCount} 变量`)}</span>
          <span class="count">${r.varCount} 变量</span>
        </div>
        <button class="statuslink" data-act="status-diff"
          data-slug="${esc(r.slug)}" data-env="${esc(r.env)}"
          title="跟基线比一比，点开看差在哪"><i class="dot"></i>${esc(st.text)}</button>
        <div class="hint">${hint ? esc(hint) : '&nbsp;'}</div>
      </div>
    </td>`;
  }).join('');

  const coverCells = envs.map((env) => {
    const r = rows.find((x) => x.env === env);
    if (!r || r.status === 'empty') return '<i></i>';
    if (r.status === 'gap') return '<i class="miss"></i>';
    if (r.status === 'changed') return '<i class="diff"></i>';
    return '<i class="ok"></i>';
  }).join('');
  const okEnvs = envs.filter((env) => rows.some((x) => x.env === env && x.status === 'sync')).length;
  const cover = `<td class="mx-cover">
    <div class="cover${gaps.length ? ' bad' : ''}">${okEnvs}/${envs.length} 同步</div>
    <div class="bars">${coverCells}</div>
  </td>`;

  return `<tr class="mx-comp-row ${worst}" data-slug="${esc(comp.slug)}">
    <td class="mx-rowhead">
      <div class="comp">
        <span class="avatar tone-${tone}">${esc(abbr)}</span>
        <div class="clines">
          <button class="cname" data-act="row-open" data-slug="${esc(comp.slug)}"
            data-env="${esc(rows[0]?.env || '')}">${esc(comp.name)}</button>
          <div class="ckind">${esc(type)}${(comp.tags || []).length ? ' · ' + (comp.tags || []).map(esc).join(' · ') : ''}</div>
        </div>
      </div>
    </td>${cells}${cover}</tr>`;
}

/** 上次检查上游的结果，一句话说明。查不到和「跟上了」是两回事。 */
function upstreamNote() {
  const u = state.upstream;
  if (!u) return '';
  const rows = u.rows || [];
  const failed = rows.filter((r) => r.error || !r.latest);
  const n = rows.filter((r) => r.outdated).length;
  const parts = [];
  if (rows.length) parts.push(`${rows.length} 个已查`);
  if (n) parts.push(`${n} 个落后`);
  if (failed.length) parts.push(`${failed.length} 个没查到`);
  return parts.length ? `上次检查：${parts.join('，')}` : '上次检查：没有可查的实例';
}

// ---------------------------------------------------------------- 视图：总览

function viewOverview() {
  const s = {
    components: state.summary?.components || 0,
    instances: state.summary?.instances || 0,
    gap: state.summary?.gap || 0,
    changed: state.summary?.changed || 0,
    empty: state.summary?.empty || 0,
    outdated: state.summary?.outdated || 0,
  };
  const rows = visibleRows();
  const opts = collectOptions();
  const f = state.filters;

  /*
   * 指标条
   * ------------------------------------------------------------
   * **不是四个方块，是一行数字。**
   *
   * 之前每个指标一个带边框的卡片 —— 又是四个盒子。
   * 现在是一行：**数字大、标签小、竖线分隔**，像一句摘要。
   *
   * 「缺变量」那个数是**可点的** —— 它直接跳到有缺口的组件。
   * 指标存在的意义就是「告诉你有问题，并让你一键过去」。
   */
  const stats = [
    { n: s.components, l: '组件' },
    { n: s.instances, l: '实例' },
    { n: s.gap, l: '缺变量', warn: s.gap, act: 'ov-jump-gap' },
    { n: s.changed, l: '值不同', hint: '键都在，只是值不一样 —— 通常是正常的' },
    { n: s.outdated, l: '落后', warn: s.outdated, act: 'ov-jump-outdated' },
    { n: s.empty, l: '空环境' },
  ].filter((x) => x.n || x.l === '组件' || x.l === '实例').map((x) => {
    const cls = `ov-stat${x.warn ? ' warn' : ''}${x.act ? ' clickable' : ''}`;
    const attrs = x.act ? ` data-act="${x.act}"` : '';
    const title = x.hint ? ` title="${esc(x.hint)}"` : '';
    return `<${x.act ? 'button' : 'div'} class="${cls}"${attrs}${title}>
      <b>${x.n}</b><span>${x.l}</span>
    </${x.act ? 'button' : 'div'}>`;
  }).join('');

  /*
   * 筛选片
   * ------------------------------------------------------------
   * 光写「类型」「标签」是**没用的** —— 用户不知道里面有什么，
   * 也不知道该点开还是该跳过。
   *
   * 所以每片都带上**选项数**和一个下拉箭头：
   *   类型 3 ▾   ← 「一共三种类型，点开选」
   * 选中之后直接显示选中的值。
   */
  const chip = (kind, label, value, list) => {
    if (!list.length) return '';
    const on = f[kind] ? ' on' : '';
    const count = list.length;
    const shown = f[kind] ? ' <span class="x">✕</span>' : ' <span class="cv">▾</span>';
    const text = f[kind] ? `${label}：${f[kind]}` : `${label} ${count}`;
    return `<button class="chip${on}" data-act="filter-open" data-kind="${kind}"
      data-label="${esc(label)}" data-options="${esc(JSON.stringify(list))}"
      title="${esc(label)}（${count} 项）">${esc(text)}${shown}</button>`;
  };

  const toolbar = `
    <div class="tb-filters">
      ${chip('type', '类型', f.type, opts.types)}
      ${chip('tag', '标签', f.tag, opts.tags)}
      ${chip('env', '环境', f.env, opts.envs)}
      ${chip('status', '状态', f.status, opts.statuses)}
      ${(f.type || f.tag || f.env || f.status || f.q)
        ? `<button class="chip" data-act="filter-clear">${IC.x} 清除</button>` : ''}
    </div>
    <input type="search" id="filter-q" data-act="filter-q" placeholder="过滤组件 / 环境 / 版本"
      value="${esc(f.q)}" class="tb-q">
    <div class="tb-actions">
      <button class="chip" data-act="upstream-check" title="联网查 Docker Hub 的最新版本，结果只在本页有效"
        ${state.upstreamBusy ? 'disabled' : ''}>
        ${state.upstreamBusy ? '查上游…' : '检查上游版本'}</button>
      <button class="chip" data-act="tm-open" title="打开时间机器：一条轴看所有组件的改动时间线">${IC.history} 时间机器</button>
    </div>
    ${state.upstream ? `<span class="muted" style="font-size:11.5px">${esc(upstreamNote())}</span>` : ''}
    <span class="muted tb-count">${rows.length} 个实例</span>`;

  // ── 按组件分组：一张卡一个组件，环境在卡里横排 ──────────────
  const groups = groupByComponent(rows);
  const compMeta = new Map((state.comps || []).map((c) => [c.slug, c]));
  for (const r of rows) {
    if (!compMeta.has(r.slug)) {
      compMeta.set(r.slug, { slug: r.slug, name: r.name, type: r.type, tags: r.tags });
    }
  }
  const cardList = [...groups.entries()].map(([slug, list]) => ({
    slug, rows: list,
    comp: compMeta.get(slug) || { slug, name: slug, type: '', tags: [] },
  }));
  const sort = state.sort;
  const rank = (x) => (x.rows.some((r) => r.status === 'gap')
    ? 0 : x.rows.some((r) => r.status === 'changed') ? 1 : 2);
  cardList.sort((a, b) => {
    let d = 0;
    if (sort.key === 'name') d = a.comp.name.localeCompare(b.comp.name, 'zh');
    else if (sort.key === 'env') d = (a.rows[0]?.env || '').localeCompare(b.rows[0]?.env || '', 'zh');
    else if (sort.key === 'vars') d = b.rows.length - a.rows.length;
    else if (sort.key === 'status') d = rank(a) - rank(b);
    else d = a.comp.name.localeCompare(b.comp.name, 'zh');
    return d * sort.dir;
  });

  const empties = cardList.length ? '' : `<tr><td colspan="${envs.length + 2}"><div class="empty">
    <b>${state.rows.length ? '没有符合筛选条件的组件' : '还没有任何组件'}</b>
    ${state.rows.length ? '试试放宽筛选条件' : '用「导入」把散落的 .env 文件一次性收进来'}
  </div></td></tr>`;

  // 列 = 环境。用配置里的顺序；过滤了环境就只留那一列。
  let envs = (state.config?.envs || []).map((e) => e.name);
  if (!envs.length) envs = [...new Set(state.rows.map((r) => r.env))];
  for (const r of state.rows) if (!envs.includes(r.env)) envs.push(r.env);
  if (state.filters.env) envs = envs.filter((e) => e === state.filters.env);
  const baseline = state.config?.baselineEnv;
  const head = envs.map((env) => `<th class="th-env">
    <span class="envdot tone-${esc(envTone(env))}"></span>${esc(env)}
    ${env === baseline ? '<span class="tag-base">基线</span>' : ''}</th>`).join('')
    + '<th class="th-cover">覆盖</th>';
  const body = cardList.map((x) => matrixRow(x.comp, x.rows, envs)).join('');
  const matrix = `<div class="panel mx-panel"><div class="table-wrap"><table class="matrix">
    <thead><tr><th class="th-comp">组件<span class="th-n">${cardList.length}</span></th>${head}</tr></thead>
    <tbody>${body}${empties}
      <tr class="addrow"><td colspan="${envs.length + 2}">
        <button class="addbtn" data-act="comp-new">${IC.plus || ''}加一个组件</button>
      </td></tr>
    </tbody>
  </table></div></div>`;

  return `
    <div class="page-head">
      <div class="page-id">
        <h1 class="page-title">${state.ovMode === 'topo' ? '拓扑' : '总览'}</h1>
        <span class="page-sub">${state.ovMode === 'topo'
          ? '谁连着谁 —— 边是读出来的，不是配出来的'
          : '每个组件的每个环境，一眼看清记全了没有'}</span>
      </div>
      <div class="ov-stats">${stats}</div>
      <div class="ov-modes">
        <button class="${state.ovMode === 'list' ? 'on' : ''}" data-act="ov-mode"
          data-mode="list">${IC["layout-grid"]} 清单</button>
        <button class="${state.ovMode === 'topo' ? 'on' : ''}" data-act="ov-mode"
          data-mode="topo">${IC["git-fork"]} 拓扑</button>
      </div>
      <button class="btn" style="margin-left:auto" data-act="import-open">${IC.upload} 导入 .env</button>
    </div>
    ${state.ovMode === 'topo' ? viewTopology() : `
    ${viewSeen()}
    <div class="toolbar">${toolbar}</div>
    ${matrix}`}`;
}

function viewSeen() {
  const s = state.seen;
  if (!s) return '';
  const t = s.totals || { lanes: 0, added: 0, removed: 0, changed: 0 };
  const lanes = (s.diff && s.diff.lanes) || [];

  if (!s.at && !Object.keys(s.lanes || {}).length) {
    return `<div class="sn-bar fresh">
      <span class="sn-ico">${IC.clock}</span>
      <span class="sn-txt">还没记过基线 —— 看完点「记下此刻」，
        下次进来就知道这几处改了哪些。</span>
      <button class="btn sm" data-act="seen-mark">${IC.clock} 记下此刻</button>
    </div>`;
  }

  if (!lanes.length) {
    return `<div class="sn-bar calm">
      <span class="sn-ico">${IC.clock}</span>
      <span class="sn-txt">自 ${esc(fmtTime(s.at))} 记下以来，<b>什么都没变</b>。</span>
      <button class="btn sm" data-act="seen-mark">${IC.clock} 记下此刻</button>
    </div>`;
  }

  const rows = lanes.map((l) => {
    const items = l.rows.map((r) => {
      const op = r.kind === 'add' ? '+' : r.kind === 'del' ? '−' : '~';
      const from = r.kind === 'add' ? '' : r.secret
        ? `<span class="mono sn-secret">${KEYICON} ${esc(r.from && r.from.replace('@secret:', ''))}</span>`
        : `<span class="mono">${esc(r.from)}</span>`;
      const to = r.kind === 'del' ? '' : r.secret
        ? `<span class="mono sn-secret">${KEYICON} ${esc(r.to && r.to.replace('@secret:', ''))}</span>`
        : `<span class="mono">${esc(r.to)}</span>`;
      return `<div class="sn-row">
        <span class="sn-op ${r.kind}">${op}</span>
        <span class="mono sn-k">${esc(r.key)}</span>
        ${from ? `<span class="sn-from">${from}</span><span class="sn-arrow">→</span>` : ''}
        <span class="sn-to">${to}</span>
      </div>`;
    }).join('');
    return `<div class="sn-lane" data-act="seen-open" data-slug="${esc(l.slug)}" data-env="${esc(l.env)}"
      data-version="${esc(l.toId || '')}">
      <div class="sn-lane-head">
        <span class="sn-lane-where"><b>${esc(l.name)}</b>/${esc(l.env)}</span>
        <span class="muted">${l.fromId ? `${esc(l.fromId)} → ${esc(l.toId || '')}` : '（之前没有记录）'}</span>
        <span class="sn-lane-n">${l.rows.length} 处</span>
      </div>
      <div class="sn-rows">${items}</div>
    </div>`;
  }).join('');

  return `<div class="sn-bar hot">
    <span class="sn-ico">${IC.clock}</span>
    <span class="sn-txt">自 ${esc(fmtTime(s.at))} 记下以来，
      <b>${t.lanes} 个实例</b>改了，<b>${t.added + t.removed + t.changed} 处改动</b>${
        t.secretChanged ? `（含 ${t.secretChanged} 处密码）` : ''}</span>
    <button class="btn sm" data-act="seen-toggle">${
      state.seenOpen ? '▾ 收起' : '▸ 看看改了什么'}</button>
    <button class="btn sm" data-act="seen-mark">${IC.clock} 记下此刻</button>
  </div>
  ${state.seenOpen ? `<div class="sn-detail">${rows}</div>` : ''}`;
}

async function loadSeen() {
  try {
    state.seen = await api('GET', '/api/seen');
  } catch (e) {
    state.seen = null;
  }
  if (state.view === 'overview') render();
}

function collectOptions() {
  const types = new Set(); const tags = new Set(); const envs = new Set();
  const statuses = new Set();
  for (const r of state.rows) {
    if (r.type) types.add(r.type);
    (r.tags || []).forEach((t) => tags.add(t));
    envs.add(r.env);
    statuses.add(r.status);
  }
  const statusLabel = {
    ok: '无基线', sync: '同步', gap: '缺变量', changed: '值不同', empty: '空环境',
  };
  return {
    types: [...types].sort(),
    tags: [...tags].sort(),
    envs: [...envs].sort(),
    statuses: [...statuses].sort().map((s) => ({ value: s, label: statusLabel[s] || s })),
  };
}

function renderSelectionBar() {
  $$('.selection-bar').forEach((e) => e.remove());
  if (!state.selected.size) return;
  const bar = document.createElement('div');
  bar.className = 'selection-bar';
  bar.innerHTML = `<span>已选 <b>${state.selected.size}</b> 项</span>
    <button class="btn primary sm" data-act="sel-export">导出所选</button>
    <button class="btn sm" data-act="sel-clear">清除</button>`;
  document.body.appendChild(bar);
}

// ---------------------------------------------------------------- 差异台

/**
 * 差异台 —— 右边停靠的一块，不是弹窗。
 *
 * 总览表上那个胶囊点开就是它。左边的表格还在，右边滑出来三组清单：
 *   ▲ 缺变量   基线有它没有 —— 该补
 *   ◆ 值不同   键都在，值不一样 —— 正常，多半是 dev 的 HOST 故意跟 prod 不同
 *   ＋ 多出来的 它有基线没有 —— 只是记下来，不报警
 *
 * 改动先**攒在待办里**，点「应用」才写 —— 一次改动只留一版历史，
 * 而不是补三个键就多出三版。
 */
async function openBench(slug, env) {
  const g = {
    slug,
    env,
    loading: true,
    data: null,
    error: null,
    drafts: new Map(),      // 改到一半还没「攒进待办」的值
    pending: { adds: new Map(), overwrites: new Set(), removes: new Set() },
  };
  state.gap = g;
  renderBench();
  try {
    const data = await api('GET',
      `/api/components/${encodeURIComponent(slug)}/envs/${encodeURIComponent(env)}/diff`);
    if (state.gap !== g) return;          // 用户已经切到别的行去了
    g.data = data;
    g.loading = false;
  } catch (e) {
    if (state.gap !== g) return;
    g.loading = false;
    g.error = e.message || '取差异失败';
  }
  renderBench();
}

function closeBench() {
  state.gap = null;
  renderBench();
}

/** 待办里一共有几处要写。 */
function benchPendingCount(g) {
  return g.pending.adds.size + g.pending.overwrites.size + g.pending.removes.size;
}

function benchValueOf(g, key) {
  if (g.drafts.has(key)) return g.drafts.get(key);
  if (g.pending.adds.has(key)) return g.pending.adds.get(key);
  const m = (g.data.missing || []).find((x) => x.key === key);
  if (!m) return '';
  return m.isSecret ? (m.secretRef || '') : (m.value || '');
}

function renderBench() {
  const el = $('#bench');
  const g = state.gap;
  if (!g) {
    el.hidden = true;
    el.innerHTML = '';
    document.body.classList.remove('bench-open');
    return;
  }
  el.hidden = false;
  document.body.classList.add('bench-open');

  const head = (sub) => `<div class="bench-head">
    <div style="flex:1">
      <div class="bench-h1">与基线的差异</div>
      <div class="bench-sub">${sub}</div>
    </div>
    <button class="icon-btn" data-act="bench-close" title="收起">${IC.x}</button>
  </div>`;

  if (g.loading) {
    el.innerHTML = `${head('正在比…')}<div class="bench-body"><div class="empty">正在比…</div></div>`;
    return;
  }
  if (g.error) {
    el.innerHTML = `${head('')}<div class="bench-body"><div class="empty"><b>没能取到差异</b>
      <span class="muted">${esc(g.error)}</span></div></div>`;
    return;
  }

  const d = g.data;
  const p = g.pending;
  const n = benchPendingCount(g);
  const sub = `${d.name} · ${d.env} ←→ ${d.baseEnv}`;

  if (d.isBaseline) {
    el.innerHTML = `${head(sub)}<div class="bench-body"><div class="empty">
      <b>${esc(d.env)} 就是基线</b>
      <span class="muted">它自己跟自己比当然没有差异。换个环境看看。</span>
    </div></div>`;
    return;
  }
  if (!d.hasBaseline) {
    el.innerHTML = `${head(sub)}<div class="bench-body"><div class="empty">
      <b>没有基线可比</b>
      <span class="muted">这个组件还没有 <b>${esc(d.baseEnv)}</b> 环境，
      先把基线环境建出来，才知道别的环境缺了什么。</span>
    </div></div>`;
    return;
  }

  // 缺变量：可以就地改值再补上
  const missing = (d.missing || []).map((m) => {
    const staged = p.adds.has(m.key);
    const val = benchValueOf(g, m.key);
    return `<div class="bi${staged ? ' staged' : ''}">
      <span class="bi-k mono">${esc(m.key)}</span>
      <input class="bi-in mono" data-act="bench-input" data-key="${esc(m.key)}"
        value="${esc(val)}" placeholder="${m.isSecret ? '密钥引用名' : '值'}"
        title="${m.isSecret ? '填的是密钥文件里的引用名 —— 明文不进清单' : '基线里的值，可以改'}">
      ${m.isSecret ? `<span class="bi-tag" title="密钥引用">${KEYICON}</span>` : ''}
      <button class="btn sm ${staged ? '' : 'primary'}" data-act="bench-add" data-key="${esc(m.key)}">
        ${staged ? '撤回' : '补上'}</button>
    </div>`;
  }).join('');

  // 值不同：两个值摆一起，让人一眼看出「这个不一样是故意的还是漏了」
  const changed = (d.changed || []).map((c) => {
    const staged = p.overwrites.has(c.key);
    const mine = c.mine || {};
    const show = (x) => (x.isSecret ? (x.secretRef || '（密钥）') : (x.value || '（空）'));
    return `<div class="bi${staged ? ' staged' : ''}">
      <span class="bi-k mono">${esc(c.key)}</span>
      <div class="bi-cmp">
        <span class="bi-v"><i>基线</i><b class="mono">${esc(show(c))}</b></span>
        <span class="bi-arrow">≠</span>
        <span class="bi-v"><i>这里</i><b class="mono">${esc(show(mine))}</b></span>
      </div>
      <button class="btn sm ${staged ? '' : ''}" data-act="bench-overwrite" data-key="${esc(c.key)}"
        ${staged ? 'disabled' : ''}>${staged ? '已改回' : '用基线的'}</button>
    </div>`;
  }).join('');

  // 多出来的：多半是 dev 特有的配置，留着也没坏处
  const extra = (d.extra || []).map((x) => {
    const staged = p.removes.has(x.key);
    return `<div class="bi${staged ? ' staged' : ''}">
      <span class="bi-k mono">${esc(x.key)}</span>
      <span class="bi-v"><b class="mono">${esc(x.isSecret ? (x.secretRef || '（密钥）') : (x.value || ''))}</b></span>
      <button class="btn sm" data-act="bench-remove" data-key="${esc(x.key)}">
        ${staged ? '撤回' : '删掉'}</button>
    </div>`;
  }).join('');

  const group = (cls, title, hint, body, count) => `
    <section class="bg ${cls}">
      <div class="bg-head"><b>${title}</b><span class="bg-n">${count}</span></div>
      ${hint ? `<div class="bg-hint">${hint}</div>` : ''}
      ${body || '<div class="bg-empty">没有</div>'}
    </section>`;

  el.innerHTML = `${head(sub)}
    <div class="bench-body">
      ${group('gap', '▲ 缺变量', '基线里有、这个环境没有的键 —— 补上它们',
        missing, (d.missing || []).length)}
      ${group('chg', '◆ 值不同', '键都在，值不一样 —— 这通常是故意的（dev 的 HOST 本来就不该跟 prod 一样）',
        changed, (d.changed || []).length)}
      ${group('ext', '＋ 多出来的', '这个环境有、基线没有的键 —— 只记下来，不报警',
        extra, (d.extra || []).length)}
    </div>
    <div class="bench-foot">
      <span class="muted">${n ? `攒了 ${n} 处改动` : '攒好了再应用 —— 一次改动只留一版历史'}</span>
      <div class="bench-actions">
        ${n ? '<button class="btn sm" data-act="bench-reset">重来</button>' : ''}
        <button class="btn primary sm" data-act="bench-apply" ${n ? '' : 'disabled'}>应用</button>
      </div>
    </div>`;
}

/** 把待办一次写回去 —— 后端合成一版，历史里只多一条。 */
async function applyBench() {
  const g = state.gap;
  if (!g || !g.data) return;
  const p = g.pending;
  const n = benchPendingCount(g);
  if (!n) return;
  const missMap = new Map((g.data.missing || []).map((m) => [m.key, m]));
  const body = {
    base: g.data.baseEnv,
    add: [...p.adds].map(([key, v]) => {
      const m = missMap.get(key);
      // 密钥只送引用名 —— 明文一个字都不往外走
      return m && m.isSecret ? { key, ref: v } : { key, value: v };
    }),
    overwrite: [...p.overwrites],
    remove: [...p.removes],
  };
  try {
    const res = await api('POST',
      `/api/components/${encodeURIComponent(g.slug)}/envs/${encodeURIComponent(g.env)}/fill`, body);
    toast(`已写入 ${body.add.length + body.overwrite.length + body.remove.length} 处，记为 ${res.version}`, 'ok');
    p.adds.clear(); p.overwrites.clear(); p.removes.clear();
    await loadComponents();
    render();                       // 总览表的状态胶囊要跟着变
    if (state.drawer && state.drawer.slug === g.slug) await openDrawer(g.slug, g.env);
    const data = await api('GET',
      `/api/components/${encodeURIComponent(g.slug)}/envs/${encodeURIComponent(g.env)}/diff`);
    if (state.gap === g) { g.data = data; g.loading = false; }
    renderBench();
  } catch (e) {
    toast(e.message || '写回去失败', 'err');
  }
}

// ---------------------------------------------------------------- 视图：覆盖矩阵

/**
 * 覆盖矩阵：组件（行）× 环境（列）。
 *
 * 这是「存得下（广度）」那一半的兑现点。
 * 总览表是按行看的 —— 你得一行一行扫，才能发现「test 环境压根没记密码」。
 * 矩阵是按格子看的 —— 缺口自己会跳出来。
 *
 * 一个格子画四段：**地址 / 端口 / 用户 / 密码**。
 * 填了就是实心，缺就是空心，一眼就知道缺哪一段。
 */
function viewMatrix() {
  const m = state.matrix;
  if (!m) return '<div class="empty">正在算覆盖矩阵…</div>';

  const only = state.matrixOnlyGaps;
  const comps = m.components.filter((c) => {
    if (!only) return true;
    return m.envs.some((e) => {
      const cell = c.cells[e];
      return cell && cell.varCount > 0 && cell.gaps.length > 0;
    });
  });

  const roleLabel = { host: '地址', port: '端口', user: '用户', password: '密码' };
  const roleOrder = ['host', 'port', 'user', 'password'];
  const focus = state.mxFocus;
  // 高亮时，不在焦点里的格子淡下去 —— 矩阵是整体的，别把人拽走
  const dim = (env, slug) =>
    (focus.env && focus.env !== env) || (focus.slug && focus.slug !== slug);

  const head = `<tr>
    <th class="mx-rowhead"><span class="mx-th">组件</span></th>
    ${m.envs.map((e) => {
      const filled = comps.filter((c) => c.cells[e] && c.cells[e].varCount > 0).length;
      const on = focus.env === e;
      return `<th class="mx-colhead${on ? ' on' : ''}" data-act="mx-env" data-env="${esc(e)}"
        title="只看 ${esc(e)}">${esc(e)}<span class="mx-colcount">${filled}/${comps.length}</span></th>`;
    }).join('')}
  </tr>`;

  const body = comps.map((c) => {
    const cells = m.envs.map((e) => {
      const cell = c.cells[e];
      const faded = dim(e, c.slug) ? ' faded' : '';
      if (!cell) {
        return `<td class="mx-cell${faded}"><div class="mx-box empty" style="cursor:default">
          <div class="mx-pips">${roleOrder.map(() => '<span class="mx-pip"></span>').join('')}</div>
          <div class="mx-meta"><span class="mx-n">—</span></div></div></td>`;
      }
      const pips = roleOrder.map((r) => {
        const on = cell.roles[r].length > 0;
        const sec = r === 'password' && on;
        const names = cell.roles[r];
        const title = names.length
          ? `${roleLabel[r]}：${names.join('、')}`
          : `缺 ${roleLabel[r]}`;
        return `<span class="mx-pip${on ? ' on' : ''}${sec ? ' sec' : ''}" title="${esc(title)}"></span>`;
      }).join('');
      const flags = [];
      if (cell.status === 'gap') {
        flags.push(`<span class="mx-flag gap" title="基线有它没有的 ${cell.missing.length} 个变量">缺${cell.missing.length}</span>`);
      } else if (cell.status === 'changed') {
        flags.push(`<span class="mx-flag drift" title="${cell.changed.length} 个键的值和基线不一样（正常）">不同 ${cell.changed.length}</span>`);
      }
      if (cell.secretCount) flags.push(`<span class="mx-flag secrec" title="含密钥变量">${IC["key-round"]}</span>`);
      if (cell.outdated) flags.push('<span class="mx-flag outdated">落后</span>');
      if (cell.gaps.length) flags.push(`<span class="mx-flag gap">缺${cell.gaps.length}</span>`);
      const tip = [
        `${c.name} / ${e}`,
        cell.varCount ? `${cell.varCount} 个变量` : '这个环境还没有变量',
        cell.version ? `版本 ${cell.version}` : '',
        cell.gaps.length ? `缺：${cell.gaps.map((r) => roleLabel[r]).join('、')}` : '该记的都记了',
      ].filter(Boolean).join(' · ');
      return `<td class="mx-cell${faded}"><div class="mx-box${cell.varCount ? '' : ' empty'}"
        data-act="mx-cell" data-slug="${esc(c.slug)}" data-env="${esc(e)}" title="${esc(tip)}">
        <div class="mx-pips">${pips}</div>
        <div class="mx-meta"><span class="mx-n">${cell.present.length}/4</span>
          <span>${cell.varCount} 变量</span>${flags.join('')}</div>
      </div></td>`;
    }).join('');
    const rowFaded = focus.slug && focus.slug !== c.slug ? ' faded' : '';
    return `<tr class="${rowFaded}">
      <th class="mx-rowhead"><div class="mx-name${focus.slug === c.slug ? ' on' : ''}"
        data-act="mx-comp" data-slug="${esc(c.slug)}" data-name="${esc(c.name)}">
        <b>${esc(c.name)}</b>
        ${c.type ? `<span class="tag">${esc(c.type)}</span>` : ''}
        ${c.tags.map((t) => `<span class="tag">${esc(t)}</span>`).join('')}
      </div></th>
      ${cells}
    </tr>`;
  }).join('');

  const gapRows = m.gaps.map((g) => `
    <div class="mx-gap" data-act="mx-cell" data-slug="${esc(g.slug)}" data-env="${esc(g.env)}">
      <span class="mx-gap-where">${esc(g.name)}</span>
      <span class="mx-gap-env">${esc(g.env)}</span>
      <span class="mx-gap-what">缺 ${esc(g.label)}</span>
      <button class="btn sm">去补 →</button>
    </div>`).join('');

  const s = m.summary;
  return `
    <div class="page-head">
      <h1 class="page-title">覆盖</h1>
      <span class="page-sub">每个组件的每个环境，地址 / 端口 / 用户 / 密码记全了没有</span>
      <span style="margin-left:auto;display:flex;gap:8px">
        <button class="chip${only ? ' on' : ''}" data-act="mx-toggle-gaps">
          ${only ? IC.check + " " : ""}只设有缺口的</button>
        <button class="chip" data-act="tm-open">${IC.history} 时间机器</button>
      </span>
    </div>
    <div class="ov-stats">
      <div class="ov-stat"><b>${s.cells}</b><span>个格子</span></div>
      <div class="ov-stat"><b>${s.full}</b><span>完整</span></div>
      <div class="ov-stat${s.partial ? ' warn' : ''}"><b>${s.partial}</b><span>有缺口</span></div>
      ${s.empty ? `<div class="ov-stat"><b>${s.empty}</b><span>空环境</span></div>` : ''}
    </div>
    <div class="card card-pad">
      <div class="mx-legend">
        <span><i class="l-full"></i>实心 = 这一项记了</span>
        <span><i class="l-part"></i>空心 = 缺</span>
        <span><i class="l-sec"></i>橙 = 密码</span>
        <span style="margin-left:auto">点格子看详情 · 点环境名只看那一列</span>
      </div>
      <div class="mx-wrap">
        <table class="mx-grid">
          <thead>${head}</thead>
          <tbody>${body || `<tr><td colspan="${m.envs.length + 1}"><div class="empty">
            ${m.gaps.length ? '没有有缺口的组件' : '还没有任何组件'}</div></td></tr>`}</tbody>
        </table>
      </div>
    </div>
    ${m.gaps.length ? `
      <div class="section-title">缺口 <span class="muted" style="font-weight:400">${m.gaps.length} 处</span></div>
      <div class="card card-pad"><div class="mx-gaps">${gapRows}</div></div>` : ''}`;
}

async function loadMatrix() {
  try {
    state.matrix = await api('GET', '/api/matrix');
  } catch (e) {
    state.matrix = { envs: [], components: [], gaps: [], summary: {} };
    toast(e.message, 'err');
  }
  if (state.view === 'matrix') render();
}

// ---------------------------------------------------------------- 视图：落差矩阵

/**
 * 落差矩阵：环境 × 环境。
 *
 * 别的视图都只跟基线比。这里每一对环境都比一遍 ——
 * 「test 和 dev 哪个更接近 prod」，只看基线是答不出来的。
 *
 * 图形上刻意不做成又一个方格表 —— 方格表在这个工具里已经有三个了。
 * 这里用**一组连通的块**：两个环境之间画一条线，
 * 线越粗 = 落差越大。四个环境的时候，一眼就能看出谁跟谁是一伙的。
 */
function viewDrift() {
  const d = state.drift;
  if (!d) return '<div class="card card-pad"><div class="empty">正在算落差…</div></div>';
  if (d.envs.length < 2) {
    return `<div class="card card-pad"><div class="empty">
      <b>只有一个环境，落差无从谈起</b>
      再加一个环境就能看出它们差多少。
    </div></div>`;
  }

  // 兜底：加载失败时 summary 是 {}，不兜底就会渲染出 undefined
  const s = {
    envs: d.summary?.envs || d.envs.length,
    pairs: d.summary?.pairs || 0,
    drifted: d.summary?.drifted || 0,
    maxDrop: d.summary?.maxDrop || 0,
    worst: d.summary?.worst || null,
  };
  const max = Math.max(1, s.maxDrop);

  // 落差榜 —— 最drifted的一对排最前
  const ranked = d.pairs.map((p) => {
    const cell = d.cells[`${p.a}|${p.b}`];
    const pct = Math.round((cell.drop / max) * 100);
    const isBase = d.baselineEnv && (p.a === d.baselineEnv || p.b === d.baselineEnv);
    return `<div class="df-row${state.driftPair === `${p.a}|${p.b}` ? ' on' : ''}"
      data-act="drift-pair" data-a="${esc(p.a)}" data-b="${esc(p.b)}">
      <span class="df-pair"><b>${esc(p.a)}</b><span class="df-vs">↔</span><b>${esc(p.b)}</b>
        ${isBase ? '<span class="df-base">跟基线</span>' : ''}</span>
      <span class="df-bar"><i style="width:${pct}%"></i></span>
      <span class="df-n"><b>${cell.drop}</b> 个键不一样</span>
      <span class="df-ch">值不同 ${cell.changed}${cell.secretChanged ? ` · ${KEYICON}${cell.secretChanged}` : ''}</span>
    </div>`;
  }).join('');

  // 跟基线的落差 —— 单拎出来，因为这是最常问的
  const vsBase = d.envs.filter((e) => e !== d.baselineEnv).map((e) => {
    const v = d.vsBaseline[e] || { drop: 0, changed: 0 };
    const pct = Math.round((v.drop / max) * 100);
    return `<div class="df-base-row">
      <span class="df-pair"><b>${esc(d.baselineEnv)}</b><span class="df-vs">↔</span><b>${esc(e)}</b></span>
      <span class="df-bar"><i style="width:${pct}%"></i></span>
      <span class="df-n"><b>${v.drop}</b> 个键不一样</span>
      <span class="df-ch">值不同 ${v.changed}</span>
    </div>`;
  }).join('');

  const detail = state.driftPair ? state.driftDetail : null;
  const detailBlock = detail ? `
    <div class="df-detail">
      <div class="df-detail-h">
        <b>${esc(detail.envA)}</b> <span class="muted">↔</span> <b>${esc(detail.envB)}</b>
        <span class="muted">${detail.totals.onlyA + detail.totals.onlyB} 个键不一样</span>
        <button class="icon-btn" data-act="drift-close" style="margin-left:auto">${IC.x}</button>
      </div>
      ${detail.totals.sharedSecret ? `<div class="df-shared">
        ${KEYICON} 有 <b>${detail.totals.sharedSecret}</b> 个密钥被这两个环境共用 ——
        密钥文件是共享的一份，轮换密码会<b>同时</b>波及两边。
      </div>` : ''}
      ${detail.components.length ? detail.components.map((c) => `
        <div class="df-comp">
          <div class="df-comp-h"><b>${esc(c.name)}</b>
            ${c.onlyA.length ? `<span class="df-tag">${esc(detail.envA)} 多 ${c.onlyA.length}</span>` : ''}
            ${c.onlyB.length ? `<span class="df-tag">${esc(detail.envB)} 多 ${c.onlyB.length}</span>` : ''}
            ${c.changed.length ? `<span class="df-tag val">值不同 ${c.changed.length}</span>` : ''}
            ${c.sharedSecret && c.sharedSecret.length ? `<span class="df-tag sec">共用密钥 ${c.sharedSecret.length}</span>` : ''}
          </div>
          ${c.onlyA.length ? `<div class="df-keys">
            <span class="df-dir">只在 ${esc(detail.envA)}</span>
            ${c.onlyA.map((k) => `<code>${esc(k)}</code>`).join('')}</div>` : ''}
          ${c.onlyB.length ? `<div class="df-keys">
            <span class="df-dir">只在 ${esc(detail.envB)}</span>
            ${c.onlyB.map((k) => `<code>${esc(k)}</code>`).join('')}</div>` : ''}
          ${c.changed.length ? `<div class="df-keys">
            <span class="df-dir">值不同</span>
            ${c.changed.map((k) => `<code>${esc(k)}</code>`).join('')}</div>` : ''}
          ${c.sharedSecret && c.sharedSecret.length ? `<div class="df-keys">
            <span class="df-dir">共用密钥</span>
            ${c.sharedSecret.map((k) => `<code>${esc(k)}</code>`).join('')}</div>` : ''}
        </div>`).join('') : '<div class="empty">这两个环境一模一样</div>'}
    </div>` : '';

  return `
    <div class="page-head">
      <h1 class="page-title">落差</h1>
      <span class="page-sub">环境两两之间的差距 —— 不只跟基线比</span>
    </div>
    <div class="ov-stats">
      <div class="ov-stat"><b>${s.envs}</b><span>个环境</span></div>
      <div class="ov-stat"><b>${s.pairs}</b><span>对组合</span></div>
      <div class="ov-stat${s.drifted ? ' warn' : ''}"><b>${s.drifted}</b><span>对有落差</span></div>
      ${s.worst ? `<div class="ov-stat"><b>${s.worst.drop}</b><span>最大落差</span></div>` : ''}
    </div>
    ${d.baselineEnv && vsBase ? `
      <div class="section-title">跟基线 <code>${esc(d.baselineEnv)}</code> 比
        <span class="muted" style="font-weight:400">这是最常问的那个</span></div>
      <div class="card card-pad"><div class="df-list">${vsBase}</div></div>` : ''}
    <div class="section-title">两两落差
      <span class="muted" style="font-weight:400">从大到小</span></div>
    <div class="card card-pad">
      <div class="df-list">${ranked}</div>
      <div class="muted" style="font-size:11.5px;margin-top:10px">
        「键不一样」= 一边有、一边没有 —— 值得管。
        「值不同」= 都有，只是值不一样 —— 通常正常（dev 就该连 127.0.0.1）。
      </div>
    </div>
    ${detailBlock}`;
}

/** 载入落差矩阵。 */
async function loadDrift() {
  try {
    state.drift = await api('GET', '/api/drift');
  } catch (e) { toast(e.message, 'err'); }
  if (state.view === 'drift') render();
}

/** 点开一对环境的落差明细。 */
async function openDriftPair(a, b) {
  state.driftPair = `${a}|${b}`;
  state.driftDetail = null;
  render();
  try {
    const q = new URLSearchParams({ a, b });
    state.driftDetail = await api('GET', `/api/drift/diff?${q}`);
  } catch (e) { toast(e.message, 'err'); }
  render();
}

// ---------------------------------------------------------------- 视图：体检

/**
 * 体检报告：把散在各处的问题收到一张纸上。
 *
 * 为什么要单独一页：
 *   悬空引用在「检查」命令里，密码复用在凭据页，缺口在覆盖矩阵，漂移在总览徽章上 ——
 *   你得先知道该去哪儿找，才找得到。现在一页看完。
 *
 * 每条问题都能点一下直接跳到该修的地方 —— 不做「只读报告」那种没用的事。
 */
function viewDoctor() {
  const d = state.doctor;
  if (!d) return '<div class="empty">正在体检…</div>';
  // 注意：**空对象是真值**，所以 `d.summary || {...}` 的兜底永远不生效。
  // 加载失败时 summary 是 {}，数字会渲染成 undefined。
  const s = {
    high: d.summary?.high || 0,
    mid: d.summary?.mid || 0,
    low: d.summary?.low || 0,
    total: d.summary?.total || 0,
  };

  const KIND = {
    dangling: '悬空引用', orphan: '孤儿密钥', reuse: '密码复用',
    gap: '没记全', drift: '漂移', empty: '空环境',
  };

  const groups = [
    { key: 'high', label: '要处理', hint: '这些会让连接直接失败' },
    { key: 'mid', label: '要留意', hint: '不马上出事，但迟早要收拾' },
    { key: 'low', label: '顺手看看', hint: '整理一下会更清楚' },
  ].map((g) => {
    const list = d.issues.filter((i) => i.severity === g.key);
    if (!list.length) return '';
    return `<div class="section-title">${g.label}
      <span class="muted" style="font-weight:400">${list.length} 个 · ${g.hint}</span></div>
      <div class="card card-pad doc-group">
        ${list.map((i) => `
          <div class="doc-row ${i.severity}">
            <span class="doc-dot"></span>
            <div class="doc-main">
              <div class="doc-title">
                ${esc(i.title)}
                <span class="doc-kind">${esc(KIND[i.kind] || i.kind)}</span>
              </div>
              <div class="doc-detail">${esc(i.detail)}</div>
              ${(i.where || []).length ? `<div class="doc-where">
                ${i.where.map((w) => `<button class="doc-chip" data-act="doc-go"
                  data-slug="${esc(w.slug)}" data-env="${esc(w.env)}">
                  ${esc(w.name)}<span class="muted">/${esc(w.env)}</span>${w.key ? `·${esc(w.key)}` : ''}
                </button>`).join('')}
              </div>` : ''}
            </div>
          </div>`).join('')}
      </div>`;
  }).join('');

  return `
    <div class="page-head">
      <h1 class="page-title">体检</h1>
      <span class="page-sub">整个仓库有什么不对劲的</span>
      <button class="btn" style="margin-left:auto" data-act="doctor-reload">${IC["refresh-cw"]} 重新体检</button>
    </div>
    <div class="ov-stats">
      <div class="ov-stat${s.high ? ' danger' : ''}"><b>${s.high}</b><span>要处理</span></div>
      <div class="ov-stat${s.mid ? ' warn' : ''}"><b>${s.mid}</b><span>要留意</span></div>
      <div class="ov-stat"><b>${s.low}</b><span>顺手看看</span></div>
    </div>
    ${groups || `<div class="card card-pad"><div class="empty">
      <b>一切正常</b>
      没有悬空引用、没有复用密码、没有没记全的环境，也没有漂移。
    </div></div>`}`;
}

async function loadDoctor() {
  try {
    state.doctor = await api('GET', '/api/doctor');
  } catch (e) {
    state.doctor = { issues: [], summary: {} };
    toast(e.message, 'err');
  }
  if (state.view === 'doctor') render();
}

// ---------------------------------------------------------------- 视图：凭据台账

const SCHEMES = ['', 'redis', 'mysql', 'postgres', 'mongodb', 'kafka', 'elasticsearch',
  'rabbitmq', 'nginx', 'http', 'https', 'amqp', 'ftp', 'ssh'];

function viewCredentials() {
  const c = state.creds;
  const q = c.q.trim().toLowerCase();
  const items = c.items.filter((it) => {
    if (!q) return true;
    return [it.name, it.env, it.label, it.scheme, it.host.value, it.user.value, it.notes]
      .filter(Boolean).join(' ').toLowerCase().includes(q);
  });

  const rows = items.map((it) => {
    const addr = it.host.value
      ? `${it.host.value}${it.port.value ? `:${it.port.value}` : ''}`
      : '<span class="muted">—</span>';
    const pwdCell = it.password.isSecret
      ? `<span class="mono">${esc((state.creds.revealed || {})[`${it.slug}::${it.env}::${it.label}`]
        || it.password.masked || '••••••••')}</span>`
      : (it.password.value ? `<span class="mono">${esc(it.password.value)}</span>` : '<span class="muted">—</span>');
    const missing = it.host.missing ? ' <span class="badge danger" title="变量不在 env 里了">缺变量</span>' : '';
    return `<tr>
      <td class="c-name">${esc(it.name)}</td>
      <td>${esc(it.env)}</td>
      <td>${esc(it.label)}</td>
      <td class="mono">${addr}${missing}</td>
      <td class="mono">${it.user.value ? esc(it.user.value) : '<span class="muted">—</span>'}</td>
      <td>${pwdCell}</td>
      <td class="a">
        <button class="act" data-act="cred-uri" data-slug="${esc(it.slug)}" data-env="${esc(it.env)}"
          data-label="${esc(it.label)}" title="复制连接串">${IC.copy}</button>
        ${it.password.isSecret ? `<button class="act" data-act="cred-reveal" data-slug="${esc(it.slug)}"
          data-env="${esc(it.env)}" data-label="${esc(it.label)}" title="显示密码">${IC.eye}</button>` : ''}
        <button class="act" data-act="cred-edit" data-slug="${esc(it.slug)}" data-env="${esc(it.env)}"
          data-label="${esc(it.label)}" title="编辑">${IC.pencil}</button>
        <button class="act danger" data-act="cred-del" data-slug="${esc(it.slug)}" data-env="${esc(it.env)}"
          data-label="${esc(it.label)}" title="删除">${IC["trash-2"]}</button>
      </td>
    </tr>`;
  }).join('');

  const groups = c.groups;
  const reuseBlock = groups.length ? `
    <div class="section-title">密码复用 <span class="muted" style="font-weight:400">${groups.length} 组</span></div>
    <div class="card card-pad">
      ${groups.map((g) => `<div class="reuse-row">
        <span class="mono reuse-fp">${esc(g.fingerprint)}</span>
        <span>同一个密码用在 <b>${g.count}</b> 个地方</span>
        <span class="muted">${g.refs.map((r) => `<span class="mono">${esc(r)}</span>`).join(' · ')}</span>
        <span class="muted">${g.places.map((p) => esc(`${p.name}/${p.env}`)).join('、')}</span>
      </div>`).join('')}
      <div class="muted" style="font-size:11.5px;margin-top:8px">
        复用不一定是错，但轮换密码时这些地方要一起改。</div>
    </div>` : '';

  // 密钥清单：名字 + 掩码 + 用在哪几处。改名也在这里做。
  const secretRows = (c.secrets || []).map((s) => {
    const renaming = c.renaming && c.renaming.from === s.key;
    const places = s.places || [];
    return `<div class="sec-row${renaming ? ' editing' : ''}">
      <span class="mono sec-key">${esc(s.key)}</span>
      <span class="mono sec-mask">${esc(s.masked || '••••••••')}</span>
      <span class="muted sec-used">${
        places.length
          ? `用在 ${places.length} 处：${places.map((p) => esc(`${p.name}/${p.env}·${p.key}`)).join('、')}`
          : '<b>没有任何地方引用它</b>'}</span>
      ${renaming ? `
        <input class="cell" id="sec-rename-input" value="${esc(c.renaming.to || '')}"
          placeholder="新名字" style="width:200px">
        <button class="btn sm primary" data-act="sec-rename-ok">改名</button>
        <button class="btn sm" data-act="sec-rename-cancel">取消</button>`
        : `<button class="btn sm" data-act="sec-rename" data-key="${esc(s.key)}">改名</button>`}
    </div>`;
  }).join('');

  const secretBlock = `
    <div class="section-title">密钥 <span class="muted" style="font-weight:400">${(c.secrets || []).length} 个 · 只显示名字，值在密钥文件里</span></div>
    <div class="card card-pad">
      ${secretRows || '<div class="muted">密钥文件里还没有任何条目。</div>'}
      ${(c.secrets || []).length ? `<div class="muted" style="font-size:11.5px;margin-top:10px">
        改名会把**所有引用它的地方**一起改（每个环境记一版历史）。
        密钥文件是所有环境共享的一份，所以只改名字才是「跨环境搬得动」的那种变更。</div>` : ''}
    </div>`;

  const impactBlock = state.impact ? viewSecretImpact() : '';
  const lineageBlock = state.lineage ? viewLineage() : '';

  return `
    <div class="page-head">
      <h1 class="page-title">凭据</h1>
      <span class="page-sub">所有中间件的地址、账号、密码</span>
      <span style="margin-left:auto;display:flex;gap:8px">
        <button class="btn" data-act="comp-new">${IC.plus} 新建组件</button>
        <button class="btn primary" data-act="cred-new">${IC.plus} 记录一条连接</button>
      </span>
    </div>
    <div class="toolbar">
      <input type="search" id="cred-q" data-act="cred-q" placeholder="过滤组件 / 条目 / 地址 / 用户名"
        value="${esc(c.q)}" style="width:280px">
      <span class="muted" style="margin-left:auto;font-size:12px">${items.length} 条</span>
    </div>
    <div class="card">
      <div class="table-wrap">
        <table class="grid">
          <thead><tr>
            <th>组件</th><th>环境</th><th>条目</th><th>地址</th><th>用户</th><th>密码</th><th></th>
          </tr></thead>
          <tbody>${rows || `<tr><td colspan="7"><div class="empty">
            <b>${c.items.length ? '没有符合条件的条目' : '还没有记录任何连接'}</b>
            ${c.items.length ? '换个关键词试试' : '点右上角「记录一条连接」，把地址和账号密码填进来'}
          </div></td></tr>`}</tbody>
        </table>
      </div>
    </div>
    ${reuseBlock}
    ${secretBlock}
    ${impactBlock}
    ${lineageBlock}`;
}

/**
 * 密钥影响面：改一个密钥，会波及哪些地方。
 *
 * 密钥文件是所有环境共享的一份 —— 正常引用会自动跟着变。
 * 但**抄进连接串的密码**不会跟着变：
 *   · 还指着**当前**密码 —— 现在能用，但脆
 *   · 还指着**过去**的密码 —— 已经坏了（这是真正要报的）
 */
function viewSecretImpact() {
  const d = state.impact;
  if (!d) return '';
  const list = d.secrets || [];
  const stale = list.filter((s) => s.embeddedOld.length);
  const frag = list.filter((s) => s.embeddedNow.length && !s.embeddedOld.length);

  if (!stale.length && !frag.length) {
    return '';
  }

  const block = (s, kind) => {
    const places = kind === 'old' ? s.embeddedOld : s.embeddedNow;
    const title = kind === 'old'
      ? `⚠ 这几处还指着 <b>${esc(s.ref)}</b> 的<b>旧密码</b>`
      : `这几处把 <b>${esc(s.ref)}</b> 的密码<b>抄进了值里</b>`;
    const note = kind === 'old'
      ? '密钥已经轮换过了 —— 这几处连不上，而且没有任何地方会提醒你。'
      : '密钥文件是所有环境共享的一份，密码一改这些地方<b>不会</b>跟着变。';
    return `<div class="si-block ${kind}">
      <div class="si-h">${title}</div>
      <div class="si-note">${note}</div>
      ${places.map((p) => `<div class="si-place">
        <b>${esc(p.name)}</b> / ${esc(p.env)} 的 <code>${esc(p.key)}</code>
      </div>`).join('')}
    </div>`;
  };

  return `
    <div class="section-title">密钥影响面
      <span class="muted" style="font-weight:400">改密码之前先看一眼这些</span></div>
    <div class="card card-pad">
      ${stale.map((s) => block(s, 'old')).join('')}
      ${frag.map((s) => block(s, 'now')).join('')}
    </div>`;
}

/**
 * 密钥世系 —— 一个密钥名的家谱。
 *
 * 改名是跨文件的手术，做完之后很容易忘掉「这个新名字是从哪个旧名字来的」。
 * 这里把那条链摆出来，顺带指出**哪些旧名字还悬着**（还有人引用，但名字已经被改走了）。
 */
function viewLineage() {
  const d = state.lineage;
  if (!d) return '';
  const list = d.lineages || [];
  if (!list.length) {
    return `<div class="section-title">密钥世系</div>
      <div class="card card-pad"><div class="muted">
        还没有改名记录 —— 密钥世系是改名的历史，没有改名就没有世系。
      </div></div>`;
  }

  const rows = list.map((l) => {
    const chain = [];
    for (const a of l.ancestors) chain.push(a.name);
    chain.push(l.name);
    for (const d2 of l.descendants) chain.push(d2.name);
    const chainHtml = chain.map((n, i) =>
      `${i ? '<span class="lg-arrow">→</span>' : ''}<span class="lg-name${n === l.name ? ' self' : ''}">${esc(n)}</span>`
    ).join('');
    const places = l.current.places || [];
    return `<div class="lg-row${l.dangling ? ' warn' : ''}">
      <div class="lg-chain">${chainHtml}</div>
      <div class="lg-meta">
        ${l.dangling
          ? '<span class="badge danger">旧名还悬着</span>'
          : l.alive
            ? '<span class="badge ok">在用</span>'
            : '<span class="badge">已不用</span>'}
        <span class="muted">${
          places.length
            ? places.map((p) => esc(`${p.name}/${p.env}`)).join('、')
            : '没有地方引用它'}</span>
        ${l.history.last ? `<span class="muted">最后出现在 ${
          esc(String(l.history.last.at || '').slice(0, 10))}</span>` : ''}
      </div>
    </div>`;
  }).join('');

  const dangling = d.summary?.dangling || 0;
  return `
    <div class="section-title">密钥世系
      <span class="muted" style="font-weight:400">${d.summary?.withLineage || 0} 个名字改过名</span></div>
    <div class="card card-pad">
      ${rows}
      ${dangling ? `<div class="tp-warn" style="margin:12px 0 0">
        <div class="tp-warn-h">⚠ ${dangling} 个旧名字还被人引用着</div>
        <div class="muted" style="font-size:12px">改名的时候漏了地方 —— 那些引用指向一个已经不存在的名字。</div>
      </div>` : ''}
    </div>`;
}

async function loadCredentials() {
  try {
    const [c, r, s, ln, im] = await Promise.all([
      api('GET', '/api/credentials'),
      api('GET', '/api/secrets/reuse'),
      api('GET', '/api/secrets'),
      api('GET', '/api/lineage'),
      api('GET', '/api/secret-impact'),
    ]);
    state.creds.items = c.items;
    state.creds.groups = r.groups;
    state.creds.secrets = s.items || [];
    state.lineage = ln;
    state.impact = im;
    state.creds.loaded = true;
    if (state.view === 'credentials') render();
  } catch (e) { toast(e.message, 'err'); }
}

/** 录入 / 编辑一条连接。 */
async function openEntryForm(slug, env, label) {
  const rows = state.creds.items;
  const comps = (state.comps || []).map((c) => [c.slug, c.name]);
  for (const r of state.rows) if (!comps.some((c) => c[0] === r.slug)) comps.push([r.slug, r.name]);
  const envs = [...new Set(state.rows.map((r) => r.env))];
  if (!envs.length) envs.push('prod');
  const cur = label ? rows.find((r) => r.slug === slug && r.env === env && r.label === label) : null;
  const s = slug || (state.rows[0] && state.rows[0].slug) || (comps[0] && comps[0][0]) || '';
  const e = env || (state.rows.find((r) => r.slug === s) || {}).env || envs[0];

  // 从 .env 导入来的变量名往往不是标准命名 —— 打开表单时按名字猜一下，
  // 让你看到「这条连接其实用的是哪个变量」
  let envVars = [];
  try {
    const d = await api('GET', `/api/components/${encodeURIComponent(s)}/envs/${encodeURIComponent(e)}`);
    envVars = d.vars || [];
  } catch { /* 环境还没建好 */ }
  const guess = (hints) => {
    const hit = envVars.filter((v) => hints.some((h) => v.key.toUpperCase().includes(h)));
    return hit.length === 1 ? hit[0] : null;
  };
  const gHost = guess(['HOST', 'ADDR', 'ADDRESS', 'ENDPOINT', 'SERVER', 'BROKER', 'URL', 'URI']);
  const gPort = guess(['PORT']);
  const gUser = guess(['USER', 'USERNAME', 'ACCOUNT', 'LOGIN']);
  const gPwd = guess(['PASSWORD', 'PASSWD', 'PWD']);

  state.creds.form = {
    slug: cur ? cur.slug : s,
    env: cur ? cur.env : e,
    label: cur ? cur.label : (label || '默认'),
    isNew: !cur,
    scheme: cur ? cur.scheme : '',
    host: cur ? (cur.host.value || '') : (gHost ? gHost.value : ''),
    port: cur ? (cur.port.value || '') : (gPort ? gPort.value : ''),
    user: cur ? (cur.user.value || '') : (gUser ? gUser.value : ''),
    password: '',
    notes: cur ? cur.notes : '',
    secret: true,
    guessed: !cur ? {
      host: gHost ? gHost.key : '',
      port: gPort ? gPort.key : '',
      user: gUser ? gUser.key : '',
      password: gPwd ? gPwd.key : '',
    } : {},
  };

  openModal(`
    <div class="modal-head"><h3>${cur ? '编辑连接条目' : '记录一条连接'}</h3></div>
    <div class="modal-body">
      <div class="form-grid">
        <label>组件
          <select data-act="ef-comp">
            ${comps.map(([sl, nm]) => `<option value="${esc(sl)}" ${sl === state.creds.form.slug ? 'selected' : ''}>
              ${esc(nm)}</option>`).join('')}
          </select>
        </label>
        <label>环境
          <select data-act="ef-env">
            ${envs.map((en) => `<option value="${esc(en)}" ${en === state.creds.form.env ? 'selected' : ''}>
              ${esc(en)}</option>`).join('')}
          </select>
        </label>
        <label>条目名
          <input type="text" data-act="ef-label" value="${esc(state.creds.form.label)}" placeholder="默认 / root / 只读">
        </label>
        <label>协议
          <select data-act="ef-scheme">
            ${SCHEMES.map((sc) => `<option value="${esc(sc)}" ${sc === state.creds.form.scheme ? 'selected' : ''}>
              ${esc(sc || '（不限）')}</option>`).join('')}
          </select>
        </label>
        <label>地址
          <input type="text" data-act="ef-host" value="${esc(state.creds.form.host)}" placeholder="10.0.3.11 或 redis.example.com">
        </label>
        <label>端口
          <input type="text" data-act="ef-port" value="${esc(state.creds.form.port)}" placeholder="6379">
        </label>
        <label>用户名
          <input type="text" data-act="ef-user" value="${esc(state.creds.form.user)}" placeholder="app">
        </label>
        <label>密码
          <input type="password" data-act="ef-password" value="" placeholder="${cur ? '留空表示不改' : '密码'}">
        </label>
        <label class="full">备注
          <input type="text" data-act="ef-notes" value="${esc(state.creds.form.notes)}" placeholder="主缓存 / 只读账号">
        </label>
      </div>
      <label class="switch-row ${state.creds.form.secret ? 'on' : ''}" style="margin-top:4px">
        <input type="checkbox" data-act="ef-secret" ${state.creds.form.secret ? 'checked' : ''}>
        <span><b>密码存到密钥文件</b><br><span class="d">环境变量里只留 <span class="mono">@secret:KEY</span> 引用</span></span>
      </label>
      <div class="inline-note" style="margin-top:10px" id="ef-preview"></div>
    </div>
    <div class="modal-foot">
      <button class="btn" data-act="modal-close">取消</button>
      <button class="btn primary" data-act="ef-save">保存</button>
    </div>`);
  updateEntryPreview();
}

/** 预览这次保存会写入哪些环境变量。 */
function updateEntryPreview() {
  const f = state.creds.form;
  const box = $('#ef-preview');
  if (!f || !box) return;
  const compName = (state.rows.find((r) => r.slug === f.slug) || {}).name
    || (state.comps || []).find((c) => c.slug === f.slug)?.name || f.slug;
  const base = String(compName).replace(/[^A-Za-z0-9]/g, '').toUpperCase() || 'CONN';
  const suffix = String(f.label || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  const prefix = suffix ? `${base}_${suffix}` : base;
  const g = f.guessed || {};
  const nameOf = (role, sfx) => g[role] || `${prefix}_${sfx}`;
  const lines = [];
  if (f.host) lines.push(`${nameOf('host', 'HOST')}=${f.host}`);
  if (f.port) lines.push(`${nameOf('port', 'PORT')}=${f.port}`);
  if (f.user) lines.push(`${nameOf('user', 'USER')}=${f.user}`);
  if (f.password) lines.push(`${nameOf('password', 'PASSWORD')}=${f.secret ? `@secret:${nameOf('password', 'PASSWORD')}` : '（明文）'}`);
  const reused = Object.values(g).filter(Boolean);
  box.innerHTML = (reused.length
    ? `已识别现有变量：<span class="mono">${reused.map(esc).join('、')}</span>（直接复用，不新建）<br>`
    : '') + (lines.length
    ? `将写入 <b>${esc(f.env)}</b> 的环境变量：<br><span class="mono">${lines.map(esc).join('<br>')}</span>`
    : '填地址、端口、用户或密码中的任意一项即可。');
}

async function saveEntry() {
  const f = state.creds.form;
  if (!f) return;
  const body = {
    label: f.label,
    scheme: f.scheme,
    host: f.host,
    port: f.port,
    user: f.user,
    notes: f.notes,
  };
  if (f.password) {
    body.password = f.password;
    if (!f.secret) body.plainPassword = true;
  }
  try {
    await api('POST',
      `/api/components/${encodeURIComponent(f.slug)}/envs/${encodeURIComponent(f.env)}/entries`, body);
    closeModal();
    state.creds.form = null;
    await loadCredentials();
    await loadComponents();
    toast('已保存', 'ok');
  } catch (e) { toast(e.message, 'err'); }
}

// ---------------------------------------------------------------- 视图：生命线

/**
 * 生命线：把**一个变量**摊成一条线。
 *
 * 组件视图回答「redis 的 dev 长什么样」，
 * 但用户真正卡住的时候，问的其实是**变量**：
 *
 *   「REDIS_PASSWORD 是什么时候第一次出现的？」
 *   「这个变量只在 prod 有 —— 什么时候加的？」
 *   「同名变量在几个中间件里，值是不是其实不一样？」
 *
 * 所以这一页给两个正交的视角：
 *   · 并排 —— 现在长什么样（谁有、谁没有、谁的值不一样）
 *   · 生命线 —— 怎么变的（出生 / 变化 / 消失）
 *
 * 密钥只显示引用名。「两个实例的密码是不是同一个」在**服务端**比完，
 * 只回一个分组号 —— 既不漏信息，也不外泄明文。
 */
const LF_OPS = {
  add:    { glyph: '+', text: '出现了' },
  set:    { glyph: '~', text: '值变了' },
  rotate: { glyph: '⟳', text: '密码轮换了' },
  del:    { glyph: '−', text: '被删了' },
};

function lfOp(e) { return LF_OPS[e.op] || LF_OPS.set; }

function viewLifeline() {
  const lf = state.lf;
  const modes = `
    <div class="lf-modes">
      <button class="chip${lf.mode === 'one' ? ' on' : ''}" data-act="lf-mode" data-mode="one">${IC["git-branch"]} 一个变量</button>
      <button class="chip${lf.mode === 'matrix' ? ' on' : ''}" data-act="lf-mode" data-mode="matrix">${IC["layout-grid"]} 所有变量</button>
    </div>`;
  const head = `
    <div class="page-head">
      <h1 class="page-title">变量</h1>
      <span class="page-sub">${lf.mode === 'one'
        ? '一个变量的一生 —— 什么时候冒出来的、改过几次、在哪些环境'
        : '所有变量 × 所有环境 —— 谁在哪儿有，谁漏了'}</span>
      <span style="margin-left:auto">${modes}</span>
    </div>`;
  if (lf.mode === 'matrix') return head + viewVarMatrix();
  return head + viewLifelineOne();
}

/** 变量矩阵：行是变量，列是环境。 */
function viewVarMatrix() {
  const m = state.vm;
  if (!m) return '<div class="card card-pad"><div class="empty">正在算变量矩阵…</div></div>';
  const s = {
    vars: m.summary?.vars || 0,
    components: m.summary?.components || 0,
    envs: m.summary?.envs || 0,
    withGaps: m.summary?.withGaps || 0,
    onlyOneEnv: m.summary?.onlyOneEnv || 0,
    everywhere: m.summary?.everywhere || 0,
    secrets: m.summary?.secrets || 0,
  };
  const f = state.vmFilter;
  const rows = m.rows.filter((r) => {
    if (f === 'gap') return r.gaps > 0;
    // 「只在一个环境」= 只在 1 个环境出现过。
    // **不管有没有缺口都算** —— REDIS_TIMEOUT 只在 dev 有、prod/test 都缺，
    // 它既是缺口，也是「只在一个环境」。两个视角都得能筛出来。
    if (f === 'one') return r.envs === 1;
    if (f === 'covered') return r.gaps === 0 && r.envs === m.envs.length;
    if (f === 'secret') return r.secret;
    return true;
  });

  const filters = [
    ['all', `全部 ${s.vars}`],
    ['gap', `有缺口 ${s.withGaps}`],
    ['one', `只在一个环境 ${s.onlyOneEnv}`],
    ['covered', `全都覆盖 ${s.everywhere}`],
    ['secret', `含密钥 ${s.secrets}`],
  ].map(([k, label]) => `<button class="chip${f === k ? ' on' : ''}"
    data-act="vm-filter" data-filter="${k}">${f === k ? '✓ ' : ''}${esc(label)}</button>`).join('');

  const body = rows.map((r) => {
    const cells = m.envs.map((e) => {
      const c = r.cells[e] || { relevant: 0, present: 0, items: [], missing: [] };
      const cls = c.relevant === 0 ? 'none'
        : c.missing.length ? 'gap'
          : c.present ? 'full' : 'empty';
      const items = c.items.map((it) => `<span class="vm-item" data-act="lf-open"
        data-slug="${esc(it.slug)}" data-env="${esc(it.env)}"
        title="${esc(it.name)} / ${esc(e)}${it.isSecret ? ` · 密钥 ${esc(it.secretRef)}` : ''}">${esc(it.name)}</span>`).join('');
      // 归属组件里有这个环境、却缺这个变量的 —— 那才是真缺口
      const miss = c.missing.map((it) => `<span class="vm-gap" data-act="lf-open"
        data-slug="${esc(it.slug)}" data-env="${esc(e)}"
        title="${esc(it.name)} 有 ${esc(e)} 环境，但缺这个变量">${esc(it.name)} 缺</span>`).join('');
      return `<td class="vm-cell ${cls}">${items}${miss}${
        !items && !miss ? '<span class="vm-none">—</span>' : ''}</td>`;
    }).join('');
    const pct = r.denom ? Math.round((r.instances / r.denom) * 100) : 0;
    return `<tr${r.gaps ? ' class="has-gap"' : ''}>
      <th class="vm-rowhead">
        <button class="vm-key" data-act="vm-open-lf" data-key="${esc(r.key)}"
          title="看这个变量的生命线">${esc(r.key)}</button>
        ${r.secret ? `<span class="vm-sec" title="含密钥引用">${KEYICON}</span>` : ''}
        ${r.gaps ? `<span class="vm-gapflag" title="有 ${r.gaps} 处缺失">缺 ${r.gaps}</span>` : ''}
      </th>
      ${cells}
      <td class="vm-cov">
        <span class="vm-bar${r.gaps ? ' warn' : ''}"><i style="width:${pct}%"></i></span>
        <span class="muted">${r.instances}/${r.denom}</span>
      </td>
    </tr>`;
  }).join('');

  return `
    <div class="ov-stats">
      <div class="ov-stat"><b>${s.vars}</b><span>个变量</span></div>
      <div class="ov-stat"><b>${s.components}</b><span>个组件</span></div>
      <div class="ov-stat"><b>${s.envs}</b><span>个环境</span></div>
      <div class="ov-stat${s.withGaps ? ' warn' : ''}"><b>${s.withGaps}</b><span>有缺口</span></div>
      <div class="ov-stat${s.onlyOneEnv ? ' warn' : ''}"><b>${s.onlyOneEnv}</b><span>只在一个环境</span></div>
      <div class="ov-stat"><b>${s.secrets}</b><span>含密钥</span></div>
    </div>
    <div class="toolbar">
      ${filters}
      <span class="muted" style="margin-left:auto;font-size:12px">${rows.length} 行</span>
    </div>
    <div class="card">
      <div class="table-wrap">
        <table class="vm-grid">
          <thead><tr>
            <th class="vm-rowhead">变量</th>
            ${m.envs.map((e) => {
              const n = m.components.filter((c) => c.envs.includes(e)).length;
              return `<th class="vm-colhead">${esc(e)}<span class="vm-colcount">${n} 个组件</span></th>`;
            }).join('')}
            <th class="vm-covhead">覆盖</th>
          </tr></thead>
          <tbody>${body || `<tr><td colspan="${m.envs.length + 2}"><div class="empty">
            没有符合条件的变量</div></td></tr>`}</tbody>
        </table>
      </div>
      <div class="mx-legend">
        <span><i class="vm-full"></i>都有</span>
        <span><i class="vm-gapc"></i>缺（归属组件里有这个环境，却没这个变量）</span>
        <span><i class="vm-empty"></i>不归它管（这个环境里没这个变量该有的组件）</span>
        <span style="margin-left:auto">点变量名看它的生命线 · 点组件名打开那个实例</span>
      </div>
    </div>`;
}

async function loadVarMatrix() {
  try {
    state.vm = await api('GET', '/api/varmatrix');
  } catch (e) {
    state.vm = null;
    toast(e.message, 'err');
  }
  if (state.view === 'lifeline') render();
}

function viewLifelineOne() {
  const lf = state.lf;
  const d = lf.data;

  const picker = `
    <div class="lf-pick">
      <span class="lf-ico">${IC["git-branch"]}</span>
      <input id="lf-q" class="lf-input" data-act="lf-q" autocomplete="off" spellcheck="false"
        placeholder="变量名，例如 REDIS_PASSWORD" value="${esc(lf.q)}">
      ${lf.key ? '<button class="icon-btn" data-act="lf-clear" title="换一个变量">' + IC.x + '</button>' : ''}
      <div class="lf-menu" id="lf-menu" hidden></div>
    </div>`;

  const head = '';

  if (!lf.key) {
    const quick = lf.keys.slice(0, 36).map((k) => `
      <button class="chip" data-act="lf-pick" data-key="${esc(k.key)}"
        title="${k.gone ? '现在已经删掉了 —— 历史里还查得到'
          : `${k.instances} 个实例引用它${k.secret ? ' · 含密钥' : ''}`}">
        <span class="mono">${esc(k.key)}</span>
        <span class="muted">${k.gone ? '已删' : k.instances}</span>
      </button>`).join('');
    return `${head}${picker}
      <div class="card card-pad">
        <div class="lf-blank">
          <b>${lf.loading ? '正在找变量…' : '先挑一个变量'}</b>
          <div class="muted">在上面输入变量名，或者点一个现成的。</div>
          <div class="lf-quick">${quick || '<span class="muted">仓库里还没有任何变量</span>'}</div>
        </div>
      </div>`;
  }

  if (!d) {
    return `${head}${picker}<div class="card card-pad"><div class="empty">正在找 ${esc(lf.key)}…</div></div>`;
  }

  const s = d.summary;
  const laneOf = (slug, env) => d.lanes.find((l) => l.slug === slug && l.env === env);

  // 撞名的格子：同一个环境里、跨组件值不一样的那几个
  const clashSet = new Set();
  for (const c of s.clashes || []) {
    for (const comp of c.components) clashSet.add(`${c.env}::${comp.group}`);
  }

  // ---- 现在长什么样（广度）
  const nowCells = d.now.map((r) => {
    const lane = laneOf(r.slug, r.env);
    const val = !r.present
      ? '<span class="lf-none">没有这个变量</span>'
      : r.isSecret
        ? `<span class="lf-secret">${KEYICON} ${esc(r.secretRef)}</span>`
        : `<span class="mono lf-val">${esc(r.value)}</span>`;
    const changes = lane ? lane.events.filter((e) => e.op === 'set' || e.op === 'rotate').length : 0;
    const foot = !r.present
      ? '<span class="muted">从来没出现过</span>'
      : `${lane && lane.firstSeen ? `从 ${fmtTime(lane.firstSeen)} 就在` : '已经在'}${changes ? ` · 改过 ${changes} 次` : ''}`;
    const clash = r.present && clashSet.has(`${r.env}::${r.group}`);
    return `<div class="lf-cell${r.present ? '' : ' absent'}${clash ? ' clash' : ''}" data-act="lf-open"
      data-slug="${esc(r.slug)}" data-env="${esc(r.env)}" title="打开这个实例">
      <div class="lf-cell-top"><span class="lf-cell-comp">${esc(r.name)}</span>
        <span class="lf-cell-env">${esc(r.env)}</span></div>
      <div class="lf-cell-val">${val}</div>
      <div class="lf-cell-foot">${foot}</div>
    </div>`;
  }).join('');

  // 同名不同值：**只报跨组件的** —— 同一组件 dev/prod 值不同是正常的
  const alert = (s.clashes || []).map((c) => `
    <div class="lf-alert">
      <b>⚠ ${esc(c.env)} 环境里，这个变量在 ${c.components.length} 个组件上有 ${c.groups} 种不同的值</b>
      <span class="muted">${c.components.map((x) => esc(x.name)).join(' · ')}
        —— 确认一下是不是复制粘贴完忘了改</span>
    </div>`).join('');

  // ---- 生命线（时间）
  const times = d.events.map((e) => e.at).filter(Boolean)
    .map((x) => new Date(x).getTime()).filter((n) => Number.isFinite(n));
  const t0 = times.length ? Math.min(...times) : Date.now();
  const t1 = times.length ? Math.max(...times) : t0;
  const span = Math.max(1, t1 - t0);

  const lanes = d.lanes
    .filter((l) => (lf.onlyChanged ? l.events.length : true))
    .map((l) => {
      const nodes = l.events.map((e, i) => {
        if (!e.at) return '';
        const op = lfOp(e);
        const pos = Math.max(0, Math.min(100, ((new Date(e.at).getTime() - t0) / span) * 100));
        const opened = lf.node && lf.node.slug === l.slug && lf.node.env === l.env && lf.node.idx === i;
        const title = `${op.text} · ${fmtTime(e.at)}${e.version ? ` · ${e.version}` : ''}${e.summary ? ` · ${e.summary}` : ''}`;
        return `<button class="lf-node op-${e.op}${opened ? ' on' : ''}" style="left:${pos.toFixed(2)}%"
          data-act="lf-node" data-slug="${esc(l.slug)}" data-env="${esc(l.env)}" data-idx="${i}"
          title="${esc(title)}"><span>${op.glyph}</span></button>`;
      }).join('');
      const idx = lf.node && lf.node.slug === l.slug && lf.node.env === l.env ? lf.node.idx : -1;
      const detail = idx >= 0 && l.events[idx] ? lfNodeDetail(l.events[idx], d.key) : '';
      const changes = l.events.filter((e) => e.op === 'set' || e.op === 'rotate').length;
      return `<div class="lf-lane${l.present ? '' : ' absent'}">
        <div class="lf-lane-id">
          <span class="lf-lane-comp">${esc(l.name)}</span>
          <span class="lf-lane-env">${esc(l.env)}</span>
          ${l.present ? '' : '<span class="lf-flag">没有</span>'}
        </div>
        <div class="lf-track"><div class="lf-line"></div>${nodes}</div>
        <div class="lf-lane-meta">${changes ? `改过 ${changes} 次` : '没改过'}${
          l.truncated ? ` · 只看了最近 ${l.scanned} 版` : ''}</div>
        ${detail}
      </div>`;
    }).join('');

  const evRows = d.events.map((e) => {
    const op = lfOp(e);
    return `<div class="lf-ev" data-act="lf-open" data-slug="${esc(e.slug)}" data-env="${esc(e.env)}">
      <span class="lf-ev-time">${esc(fmtTime(e.at))}</span>
      <span class="lf-ev-op op-${e.op}">${op.glyph}</span>
      <span class="lf-ev-what"><b>${esc(e.name)}</b>/${esc(e.env)}</span>
      <span class="lf-ev-note">${esc(op.text)}${e.rotated ? '（引用名没变，真实值变了）' : ''}</span>
      <span class="lf-ev-sum muted">${esc(e.summary || '')}</span>
    </div>`;
  }).join('');

  return `${head}${picker}
    <div class="lf-strip">
      <div class="lf-metric"><b>${s.present}</b><span>个实例有它</span></div>
      ${s.absent ? `<div class="lf-metric warn"><b>${s.absent}</b><span>个实例没有</span></div>` : ''}
      <div class="lf-metric"><b>${s.components}</b><span>个组件</span></div>
      <div class="lf-metric"><b>${s.changes}</b><span>次改动</span></div>
      ${s.rotations ? `<div class="lf-metric warn"><b>${s.rotations}</b><span>次密码轮换</span></div>` : ''}
      <div class="lf-metric"><b>${s.groups}</b><span title="几个实例里，这个变量现在有几个不同的值。跨环境不同是正常的。">种值</span></div>
      <div class="lf-metric"><b>${s.firstAt ? fmtTime(s.firstAt) : '—'}</b><span>第一次出现</span></div>
    </div>
    ${alert}
    <div class="lf-sec-head"><span class="lf-sec-t">现在长这样</span>
      <span class="muted">同一个变量在各个实例里的当前值 · 点一块打开那个实例</span></div>
    <div class="lf-now">${nowCells}</div>
    <div class="lf-sec-head"><span class="lf-sec-t">它是怎么变的</span>
      <span class="muted">每个实例一条生命线 · 点节点看细节</span>
      <button class="chip${lf.onlyChanged ? ' on' : ''}" data-act="lf-only-changed">${
        lf.onlyChanged ? '✓ ' : ''}只看有改动的</button>
    </div>
    <div class="lf-lanes">${lanes || '<div class="empty">没有可显示的实例</div>'}</div>
    <div class="lf-sec-head"><span class="lf-sec-t">事件流</span>
      <span class="muted">${d.events.length} 条 · 新的在上</span></div>
    <div class="lf-events">${evRows || '<div class="empty">这个变量还没有变更记录</div>'}</div>`;
}

/** 展开一个节点：这一版到底把这个变量怎么了。 */
function lfNodeDetail(e, key) {
  const val = (v, ref) => {
    if (v !== null && v !== undefined) return `<span class="mono">${esc(v)}</span>`;
    if (ref) return `<span class="mono lf-secret">${KEYICON} ${esc(ref)}</span>`;
    return '<span class="muted">（没有）</span>';
  };
  const op = lfOp(e);
  return `<div class="lf-nd">
    <div class="lf-nd-head">
      <span class="mono lf-nd-ver">${esc(e.version || '当前')}</span>
      <span class="lf-nd-time">${esc(e.at ? fmtTime(e.at) : '当前工作副本 · 还没进历史')}</span>
      <span class="lf-nd-sum muted">${esc(e.summary || '')}</span>
      <button class="act" data-act="lf-open" data-slug="${esc(e.slug || '')}"
        data-env="${esc(e.env || '')}" title="打开这个实例">→</button>
    </div>
    <div class="lf-nd-row">
      <span class="lf-nd-op op-${e.op}">${op.glyph}</span>
      <span class="mono lf-nd-k">${esc(key)}</span>
      ${val(e.from, e.fromRef)}
      <span class="lf-nd-arrow">→</span>
      ${val(e.to, e.toRef)}
      ${e.rotated ? '<span class="badge warn">真实值也变了</span>' : ''}
    </div>
  </div>`;
}

/** 变量名的下拉清单。 */
function renderLfMenu() {
  const menu = $('#lf-menu');
  if (!menu) return;
  if (!state.lf.menuOpen) { menu.hidden = true; return; }
  const q = state.lf.q.trim().toLowerCase();
  const hits = state.lf.keys
    .filter((k) => !q || k.key.toLowerCase().includes(q))
    .slice(0, 40);
  menu.hidden = false;
  menu.innerHTML = hits.length ? hits.map((k) => `
    <button class="lf-menu-item${k.key === state.lf.key ? ' cur' : ''}"
      data-act="lf-pick" data-key="${esc(k.key)}">
      <span class="mono">${esc(k.key)}</span>
      <span class="muted">${k.gone ? '已删除' : `${k.instances} 个实例`}${k.secret ? ' · 密钥' : ''}</span>
    </button>`).join('')
    : '<div class="lf-menu-empty muted">没有叫这个的变量</div>';
}

/** 打开某个变量的生命线。 */
async function openLifeline(key) {
  state.lf.key = key;
  state.lf.q = key;
  state.lf.node = null;
  state.lf.menuOpen = false;
  state.lf.mode = 'one';
  state.view = 'lifeline';
  render();
  try {
    if (!state.lf.keys.length) {
      const data = await api('GET', '/api/lifeline/keys');
      state.lf.keys = data.keys || [];
    }
  } catch { /* 清单拿不到不影响主线 */ }
  await loadLifeline(key);
}

async function loadLifeline(key) {
  state.lf.loading = true;
  try {
    state.lf.data = await api('GET', `/api/lifeline/${encodeURIComponent(key)}`);
  } catch (e) {
    state.lf.data = null;
    toast(e.message, 'err');
  }
  state.lf.loading = false;
  if (state.view === 'lifeline') render();
}

async function loadLifelineKeys() {
  try {
    const data = await api('GET', '/api/lifeline/keys');
    state.lf.keys = data.keys || [];
  } catch (e) { toast(e.message, 'err'); }
  if (state.view === 'lifeline') render();
}

// ---------------------------------------------------------------- 视图：拓扑

/**
 * 拓扑 —— 谁连着谁。
 *
 * 别的页面都是**表**：组件表、变量表、矩阵。
 * 表能说「谁有什么」，说不清「谁依赖谁」。
 *
 * 这里换一种图形：节点是组件，边是**真的连上**了 ——
 * 一条边的意思是「这个连接串里的地址，就是那个组件的地址」。
 *
 * 边的来源是**值**，不是配置：两个 .env 文件里的
 * `redis://10.0.3.11:6379/0` 和 `REDIS_HOST=10.0.3.11`
 * 字面上毫无关系，但它们指的是同一个东西。工具读得出来。
 *
 * 交互上刻意避开了「列表 + 弹窗」：
 *   · 悬停节点 → 只亮它相关的边，其余淡出（一眼看清谁跟谁有关）
 *   · 点节点 → 右边浮出它的关系与变量
 *   · 点变量 → 「谁会跟着断」—— 改这个值的影响面
 */

const TOPO_KIND = {
  host: '地址', port: '端口', user: '用户名', db: '库名', credential: '凭据',
};
const TOPO_CONF = { strong: '强', medium: '中', weak: '弱' };
const TOPO_TYPE = { cache: '缓存', db: '数据库', app: '应用', mq: '队列', proxy: '代理' };

/** 环境颜色 —— 配置里写的是颜色名，这里翻成 CSS 变量。 */
const TOPO_ENV_COLOR = {
  red: 'var(--danger)', green: 'var(--ok)', yellow: 'var(--warn)',
  blue: 'var(--accent)', purple: 'var(--accent)',
};

function topoEnvColor(env) {
  const c = (state.config?.envs || []).find((e) => e.name === env);
  return TOPO_ENV_COLOR[c?.color] || 'var(--text-3)';
}

/**
 * 布局：分层，从左到右。
 *
 * 方向是「**谁依赖谁**」：
 *   最左边 = 最下游（依赖别人的）；
 *   最右边 = 最上游（被依赖的）。
 * 箭头一路向右指 —— 「app-gateway → Redis」，
 * 一眼就是「网关连着 redis」。
 *
 * 层号是后端算的（被依赖的在 0 层），这里把层号**倒着**排成列。
 * 孤立的组件（跟谁都没关系）单独占最右一列，
 * 别让它们混在有关系的节点里。
 */
function topoLayout(t) {
  const COL_W = 250, NODE_W = 176, NODE_H = 58, GAP_Y = 26, PAD = 24;
  const groups = new Map();
  for (const c of t.components) {
    if (c.role === 'isolated') continue;
    const key = c.layer;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(c);
  }
  // 层号大的（最下游）排最左
  const keys = [...groups.keys()].sort((a, b) => b - a);
  const isolated = t.components.filter((c) => c.role === 'isolated');

  const positions = new Map();
  let maxRows = 0;
  const place = (list, col, gapBefore = 0) => {
    maxRows = Math.max(maxRows, list.length);
    list.forEach((c, i) => {
      positions.set(c.slug, {
        x: PAD + gapBefore + col * COL_W,
        y: PAD + i * (NODE_H + GAP_Y),
        node: c,
      });
    });
  };
  keys.forEach((k, col) => {
    place(groups.get(k).sort((a, b) => a.name.localeCompare(b.name, 'zh')), col);
  });
  // 孤立的单独一列，跟有关系的隔开一点
  if (isolated.length) {
    const col = keys.length;
    const gapBefore = 40;
    place(isolated.sort((a, b) => a.name.localeCompare(b.name, 'zh')), col, gapBefore);
  }

  const cols = keys.length + (isolated.length ? 1 : 0);
  return {
    positions,
    width: PAD * 2 + Math.max(0, cols - 1) * COL_W + NODE_W + (isolated.length ? 40 : 0),
    height: PAD * 2 + maxRows * (NODE_H + GAP_Y) - GAP_Y,
    NODE_W, NODE_H,
  };
}

/**
 * 把变量级的边归并成「组件之间的线」。
 *
 * 一对组件之间可能有**两种**关系，画成两条线：
 *   · **服务线** —— 连的是同一个服务（地址、端口、用户名、库名）
 *   · **凭据线** —— 还连着对方的密码
 *
 * 分成两条线是有意的：「网关连着 redis」和「网关拿着 redis 的密码」
 * 是两件事，混成一条线就看不出「谁还拿着我的密钥」。
 */
function topoGroups(t) {
  const map = new Map();
  for (const e of t.edges) {
    const kind = e.kind === 'credential' ? 'cred' : 'svc';
    const k = `${kind}|${e.consumer.slug}->${e.provider.slug}`;
    if (!map.has(k)) {
      map.set(k, {
        key: k, lane: kind,
        from: e.consumer.slug, to: e.provider.slug,
        kinds: {}, count: 0, edges: [],
      });
    }
    const g = map.get(k);
    g.count += 1;
    g.kinds[e.kind] = (g.kinds[e.kind] || 0) + 1;
    if (g.edges.length < 30) g.edges.push(e);
  }
  return [...map.values()];
}

/** 一个节点的画法。 */
function topoNode(c, pos, lay) {
  const envs = c.envs || [];
  const dots = envs.map((e, i) =>
    `<circle class="tg-dot" cx="${lay.NODE_W - 16 - (envs.length - 1 - i) * 15}"
      cy="${lay.NODE_H - 13}" r="4.5" fill="${topoEnvColor(e)}">
      <title>${esc(e)}</title></circle>`).join('');
  const typeLabel = TOPO_TYPE[c.type] || c.type || '';
  const inOut = `${c.in ? `←${c.in}` : ''}${c.out ? ` →${c.out}` : ''}`;
  return `<g class="tg-node" data-act="topo-node" data-slug="${esc(c.slug)}"
    transform="translate(${pos.x},${pos.y})">
    <rect class="tg-box" width="${lay.NODE_W}" height="${lay.NODE_H}" rx="11"></rect>
    <text class="tg-name" x="14" y="24">${esc(c.name)}</text>
    <text class="tg-meta" x="14" y="42">${esc(typeLabel || '组件')}</text>
    ${dots}
    <text class="tg-io" x="${lay.NODE_W - 16}" y="24" text-anchor="end">${esc(inOut)}</text>
  </g>`;
}

/** 主视图。 */
function viewTopology() {
  const t = state.topo;
  if (!t) return '<div class="card card-pad"><div class="empty">正在算拓扑…</div></div>';

  const s = {
    components: t.summary?.components || 0,
    variables: t.summary?.variables || 0,
    edges: t.summary?.edges || 0,
    links: t.summary?.links || 0,
    warnings: t.summary?.warnings || 0,
    ambiguous: t.summary?.ambiguous || 0,
  };
  const stats = [
    { n: s.components, l: '组件' },
    { n: s.links, l: '条依赖' },
    { n: s.edges, l: '处引用' },
    { n: s.warnings, l: '处密钥外泄', warn: s.warnings },
    { n: s.ambiguous, l: '处说不准' },
  ].filter((x) => x.n).map((x) =>
    `<div class="ov-stat${x.warn ? ' warn' : ''}"><b>${x.n}</b><span>${x.l}</span></div>`).join('');

  const lay = topoLayout(t);
  const groups = topoGroups(t);

  /** 三次贝塞尔上的一点（用来把徽章放在线**上**，而不是猜个中点）。 */
function bezierAt(t, p0, p1, p2, p3) {
  const u = 1 - t;
  return u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3;
}

const edgeSvg = groups.map((g) => {
    const a = lay.positions.get(g.from);
    const b = lay.positions.get(g.to);
    if (!a || !b) return '';
    // 消费方在左、被依赖的在右 → 线从消费方**右边**出发，落在被依赖方**左边**
    const left = a.x <= b.x ? a : b;
    const right = a.x <= b.x ? b : a;
    const x1 = left.x + lay.NODE_W, y1 = left.y + lay.NODE_H / 2;
    const x2 = right.x, y2 = right.y + lay.NODE_H / 2;
    const cred = g.lane === 'cred';
    // 凭据线从**下方**绕过去 —— 两条线不重叠，一眼分得开
    const bend = cred ? 0.42 : 0.28;
    const ctrl = Math.max(36, (x2 - x1) * bend);
    const c1x = x1 + ctrl, c2x = x2 - ctrl;
    const cls = cred ? 'cred' : 'plain';
    const kinds = Object.entries(g.kinds)
      .map(([k, n]) => `${TOPO_KIND[k]}${n > 1 ? n : ''}`).join(' · ');
    // 徽章放在线**上**（贝塞尔上的点），两条线取不同的 t —— 不叠在一起
    const t = cred ? 0.66 : 0.36;
    const mx = bezierAt(t, x1, c1x, c2x, x2);
    const my = bezierAt(t, y1, y1, y2, y2);
    const arrowId = cred ? 'tg-arrow-cred' : 'tg-arrow';
    return `<g class="tg-edge ${cls}" data-act="topo-edge" data-key="${esc(g.key)}"
      data-from="${esc(g.from)}" data-to="${esc(g.to)}">
      <path class="tg-path" d="M ${x1} ${y1} C ${c1x} ${y1}, ${c2x} ${y2}, ${x2} ${y2}"
        marker-end="url(#${arrowId})"></path>
      <circle class="tg-badge-bg" cx="${mx}" cy="${my}" r="9"></circle>
      <circle class="tg-hit" cx="${mx}" cy="${my}" r="13"></circle>
      <text class="tg-badge" x="${mx}" y="${my + 4}" text-anchor="middle">${g.count}</text>
      <title>${esc(g.from)} → ${esc(g.to)}：${esc(kinds)}</title>
    </g>`;
  }).join('');

  const nodeSvg = t.components.map((c) => {
    const pos = lay.positions.get(c.slug);
    return pos ? topoNode(c, pos, lay) : '';
  }).join('');

  const warn = t.warnings.length ? `
    <div class="tp-warn">
      <div class="tp-warn-h">⚠ 密钥明文写进了连接串</div>
      ${t.warnings.map((w) => `<div class="tp-warn-r">
        <b>${esc(w.name)}</b> / ${esc(w.env)} 的 <code>${esc(w.key)}</code>
        里带着 <b>${esc(w.providerName)}</b> 的密钥 <code>${esc(w.secretRef)}</code>
        <span class="muted">—— 密码出现在 URL 里，导出、日志、报错栈都会带出去</span>
      </div>`).join('')}
    </div>` : '';

  const amb = t.ambiguous.length ? `
    <div class="tp-amb">
      <b>${t.ambiguous.length} 处说不好指向谁</b>
      <span class="muted">同一个地址好几个组件都在用 —— 宁可不说，也不乱连</span>
      ${t.ambiguous.slice(0, 6).map((a) => `<div class="tp-amb-r">
        <code>${esc(a.consumer.slug)}/${esc(a.consumer.env)}</code> 的
        <code>${esc(a.consumer.key)}</code> 指向 <code>${esc(a.host)}</code>，
        候选：${[...new Set(a.candidates.map((c) => c.name))].map(esc).join('、')}
      </div>`).join('')}
    </div>` : '';

  return `
    <div class="ov-stats">${stats}</div>
    ${warn}
    <div class="tp-wrap">
      <div class="tp-canvas">
        <div class="tp-canvas-in">
          <svg class="tg" viewBox="0 0 ${lay.width} ${lay.height}"
            width="${lay.width}" height="${lay.height}" role="img"
            aria-label="组件依赖拓扑图">
            <defs>
              <marker id="tg-arrow" viewBox="0 0 10 10" refX="9" refY="5"
                markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M 0 1 L 9 5 L 0 9 z" class="tg-arrowhead"></path>
              </marker>
              <marker id="tg-arrow-cred" viewBox="0 0 10 10" refX="9" refY="5"
                markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M 0 1 L 9 5 L 0 9 z" class="tg-arrowhead cred"></path>
              </marker>
            </defs>
            ${edgeSvg}
            ${nodeSvg}
          </svg>
        </div>
        <div class="tp-legend">
          <span><i class="tg-sw plain"></i>连的是同一个服务</span>
          <span><i class="tg-sw cred"></i>还拿着对方的密钥</span>
          <span>箭头指向<b>被依赖</b>的那一边</span>
          <span class="muted">悬停节点只看它相关的线 · 点节点看细节</span>
        </div>
      </div>
      <aside class="tp-side">${topoSide()}</aside>
    </div>
    ${amb}`;
}

/** 右边的详情面板。 */
function topoSide() {
  const sel = state.topoSel;
  const t = state.topo;
  if (!sel) {
    const groups = topoGroups(t);
    return `
      <div class="tp-side-h">这张图在说什么</div>
      <p class="tp-side-p">节点是组件，边是<b>真的连上</b>了 ——
        一个连接串里的地址，就是右边那个组件的地址。</p>
      ${groups.length ? `<div class="tp-side-h2">依赖清单</div>
        ${groups.map((g) => {
          const kinds = Object.entries(g.kinds)
            .map(([k, n]) => `${TOPO_KIND[k]}${n > 1 ? ` ×${n}` : ''}`).join('、');
          return `<div class="tp-link ${g.lane === 'cred' ? 'cred' : ''}" data-act="topo-edge"
            data-key="${esc(g.key)}" data-from="${esc(g.from)}" data-to="${esc(g.to)}">
            <b>${esc(g.from)}</b> <span class="muted">${g.lane === 'cred' ? '还拿着' : '依赖'}</span>
            <b>${esc(g.to)}</b>
            <div class="muted" style="font-size:11.5px">${esc(kinds)}</div>
          </div>`;
        }).join('')}` : `<div class="empty">还没有发现任何依赖关系</div>`}`;
  }

  if (sel.kind === 'edge') {
    const g = topoGroups(t).find((x) => x.key === sel.key);
    if (!g) return '<div class="empty">这条依赖已经不在了</div>';
    return `
      <div class="tp-side-h">${esc(g.from)} <span class="muted">依赖</span> ${esc(g.to)}</div>
      <p class="tp-side-p">${g.count} 处引用：</p>
      ${g.edges.map((e) => `<div class="tp-edge-row">
        <div class="tp-edge-a"><code>${esc(e.consumer.slug)}/${esc(e.consumer.env)}</code>
          <code>${esc(e.consumer.key)}</code></div>
        <div class="tp-edge-k">${esc(TOPO_KIND[e.kind] || e.kind)}
          <span class="muted">${esc(TOPO_CONF[e.confidence] || '')}</span></div>
        <div class="tp-edge-b"><code>${esc(e.provider.slug)}/${esc(e.provider.env)}</code>
          <code>${esc(e.provider.key)}</code></div>
      </div>`).join('')}`;
  }

  if (sel.kind === 'var') {
    const im = state.topoImpact;
    return `
      <div class="tp-side-h">${esc(sel.slug)} / ${esc(sel.env)} 的 <code>${esc(sel.key)}</code></div>
      ${!im ? '<div class="empty">正在算影响面…</div>' : `
        <p class="tp-side-p">改这个值，谁会跟着断：</p>
        ${im.direct.length ? `<div class="tp-side-h2">直接依赖（${im.direct.length}）</div>
          ${im.direct.map((d) => `<div class="tp-link">
            <b>${esc(d.name)}</b> / ${esc(d.env)} 的 <code>${esc(d.key)}</code>
          </div>`).join('')}` : '<div class="empty" style="padding:8px 0">没有直接依赖它的东西</div>'}
        ${im.transitive.length ? `<div class="tp-side-h2">间接（${im.transitive.length}）</div>
          ${im.transitive.map((d) => `<div class="tp-link">
            <b>${esc(d.name)}</b> / ${esc(d.env)} 的 <code>${esc(d.key)}</code>
          </div>`).join('')}` : ''}
        ${im.instances.length ? `<div class="tp-side-h2">受影响的实例（${im.instances.length}）</div>
          ${im.instances.map((i) => `<span class="tp-inst">${esc(i.name)} · ${esc(i.env)}</span>`).join('')}` : ''}
      `}`;
  }

  // 节点
  const c = t.components.find((x) => x.slug === sel.slug);
  if (!c) return '<div class="empty">组件不在了</div>';
  const out = t.edges.filter((e) => e.consumer.slug === c.slug);
  const inc = t.edges.filter((e) => e.provider.slug === c.slug);
  const vars = t.nodes.filter((n) => n.slug === c.slug);
  const seenKeys = new Set();
  const varRows = vars.filter((v) => {
    const k = `${v.env}::${v.key}`;
    if (seenKeys.has(k)) return false;
    seenKeys.add(k);
    return true;
  });
  return `
    <div class="tp-side-h">${esc(c.name)}
      <span class="tp-type">${esc(TOPO_TYPE[c.type] || c.type || '组件')}</span></div>
    <div class="tp-envs">${(c.envs || []).map((e) =>
      `<span class="tp-inst" style="border-color:${topoEnvColor(e)}">${esc(e)}</span>`).join('')}</div>
    ${out.length ? `<div class="tp-side-h2">它依赖（${out.length}）</div>
      ${out.map((e) => `<div class="tp-link">
        <b>${esc(e.provider.name)}</b> / ${esc(e.provider.env)}
        <code>${esc(e.provider.key)}</code>
        <span class="muted">${esc(TOPO_KIND[e.kind] || '')}</span>
      </div>`).join('')}` : ''}
    ${inc.length ? `<div class="tp-side-h2">谁依赖它（${inc.length}）</div>
      ${inc.map((e) => `<div class="tp-link">
        <b>${esc(e.consumer.name)}</b> / ${esc(e.consumer.env)}
        <code>${esc(e.consumer.key)}</code>
        <span class="muted">${esc(TOPO_KIND[e.kind] || '')}</span>
      </div>`).join('')}` : ''}
    <div class="tp-side-h2">变量</div>
    ${varRows.map((v) => `<div class="tp-var" data-act="topo-var"
      data-slug="${esc(v.slug)}" data-env="${esc(v.env)}" data-key="${esc(v.key)}">
      <code>${esc(v.key)}</code>
      <span class="muted">${esc(v.env)}</span>
      ${v.secret ? `<span class="tp-key">${KEYICON}</span>` : ''}
      <span class="tp-vw">影响面 →</span>
    </div>`).join('')}`;
}

/**
 * 拓扑图的悬停 —— 悬在节点上，只亮它相关的线。
 *
 * 一张图上七八条边的时候，「谁跟谁有关」得靠眼睛在脑子里连线。
 * 悬停一下就只剩两条线，是把这件事交给眼睛最省事的办法。
 */
let topoHot = null;
function onTopoHover(e) {
  const n = e.target.closest?.('.tg-node');
  const slug = n ? n.dataset.slug : null;
  if (slug === topoHot) return;
  topoHot = slug;
  const svg = $('.tg');
  if (!svg) return;
  for (const g of $$('.tg-edge', svg)) {
    const rel = slug && (g.dataset.from === slug || g.dataset.to === slug);
    g.classList.toggle('on', Boolean(rel));
    g.classList.toggle('dim', Boolean(slug) && !rel);
  }
  for (const g of $$('.tg-node', svg)) {
    g.classList.toggle('on', g.dataset.slug === slug);
    g.classList.toggle('dim', Boolean(slug) && g.dataset.slug !== slug);
  }
}

/** 加载拓扑。 */
async function loadTopology() {
  try {
    const data = await api('GET', '/api/topology');
    state.topo = data;
  } catch (e) { toast(e.message, 'err'); }
  if (state.view === 'overview') render();
}

/** 算影响面。 */
async function loadTopoImpact(slug, env, key) {
  state.topoSel = { kind: 'var', slug, env, key };
  state.topoImpact = null;
  render();
  try {
    const q = new URLSearchParams({ slug, key, env });
    state.topoImpact = await api('GET', `/api/topology/impact?${q}`);
  } catch (e) { toast(e.message, 'err'); }
  render();
}

// ---------------------------------------------------------------- 视图：对比

function viewDiff() {
  const comps = state.rows.map((r) => ({ slug: r.slug, name: r.name }))
    .filter((v, i, a) => a.findIndex((x) => x.slug === v.slug) === i);
  // 默认选一个有多个环境的组件，否则「prod vs prod」是无意义的对比
  const envCount = (slug) => new Set(state.rows.filter((r) => r.slug === slug).map((r) => r.env)).size;
  const multi = comps.find((c) => envCount(c.slug) > 1);
  if (!state.diff.slug && multi) state.diff.slug = multi.slug;
  if (!state.diff.slug && comps.length) state.diff.slug = comps[0].slug;

  const cur = comps.find((c) => c.slug === state.diff.slug);
  const envs = [...new Set(state.rows.filter((r) => r.slug === state.diff.slug).map((r) => r.env))];
  if (!state.diff.a) state.diff.a = envs[0] || null;
  if (!state.diff.b) state.diff.b = envs[1] || envs[0] || null;

  const sel = (kind, list) => `<select data-act="diff-${kind}">
    ${list.map((e) => `<option value="${esc(e)}" ${state.diff[kind] === e ? 'selected' : ''}>${esc(e)}</option>`).join('')}
  </select>`;

  const toolbar = `
    <select data-act="diff-slug" style="min-width:150px">
      ${comps.map((c) => `<option value="${esc(c.slug)}" ${state.diff.slug === c.slug ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
    </select>
    ${sel('a', envs)} <button class="btn sm" data-act="diff-swap" title="交换">${IC["arrow-left-right"]}</button> ${sel('b', envs)}
    <label style="margin-left:10px"><input type="checkbox" data-act="diff-only"
      ${state.diff.onlyDiff ? 'checked' : ''}> 只看差异</label>
    <label><input type="checkbox" data-act="diff-resolve"
      ${state.diff.resolve ? 'checked' : ''}> 按真实值比较密钥</label>
    <button class="btn sm" data-act="diff-run" style="margin-left:auto">对比</button>
    <button class="btn sm" data-act="diff-export">导出差异</button>`;

  let table = '<div class="empty"><b>选好组件和环境后点「对比」</b></div>';
  if (state.diff.rows) {
    const rows = state.diff.rows;
    const diffRows = rows.filter((r) => r.diff);
    const sameRows = rows.filter((r) => !r.diff);
    const shown = state.diff.onlyDiff ? diffRows : rows;
    const cell = (r, side) => {
      const ref = side === 'a' ? r.aRef : r.bRef;
      const val = side === 'a' ? r.a : r.b;
      const present = side === 'a' ? r.inA : r.inB;
      if (!present) return '<td class="v none">—</td>';
      if (ref) return `<td class="v secret">••••  ${esc(ref)}</td>`;
      return `<td class="v">${esc(val ?? '')}</td>`;
    };
    const body = shown.map((r) => `
      <tr class="${r.diff ? 'd' : 'same'}">
        <td class="k">${esc(r.key)}</td>${cell(r, 'a')}${cell(r, 'b')}
      </tr>`).join('');
    const sameBlock = state.diff.onlyDiff && sameRows.length
      ? `<button class="same-toggle" data-act="diff-expand">+ ${sameRows.length} 个相同项（点击展开）</button>` : '';
    const expanded = state.diff.expanded
      ? sameRows.map((r) => `<tr class="same"><td class="k">${esc(r.key)}</td>${cell(r, 'a')}${cell(r, 'b')}</tr>`).join('')
      : '';
    table = `<div class="table-wrap"><table class="diff">
      <thead><tr><th>变量</th><th>${esc(state.diff.a || '')}</th><th>${esc(state.diff.b || '')}</th></tr></thead>
      <tbody>${body}${expanded}</tbody></table>${sameBlock}</div>`;
  }

  return `
    <div class="page-head"><h1 class="page-title">对比</h1>
      <span class="page-sub">两个环境的变量逐行对齐</span></div>
    <div class="diff-toolbar">${toolbar}</div>
    <div class="card">${table}</div>`;
}

// ---------------------------------------------------------------- 视图：导出

function viewExport() {
  const all = state.rows.map((r) => ({ slug: r.slug, name: r.name, env: r.env, type: r.type }));
  const picked = new Set(state.exp.items.map((i) => `${i.slug}::${i.env}`));
  const list = all.map((r) => `
    <label class="pick-item">
      <input type="checkbox" data-act="exp-pick" data-slug="${esc(r.slug)}" data-env="${esc(r.env)}"
        ${picked.has(`${r.slug}::${r.env}`) ? 'checked' : ''}>
      <span>${esc(r.name)}</span><span class="env">${esc(r.env)}</span>
    </label>`).join('');

  const fmts = [
    ['env', '.env', '每项一个 key=value 块'],
    ['compose', 'docker-compose.yml', '生成 services 片段'],
    ['json', 'JSON', '完整清单，便于程序读取'],
    ['markdown', 'Markdown 表格', '交接用；密钥只标注位置，不写明文'],
  ];
  const fmtList = fmts.map(([v, t, d]) => `
    <label class="fmt ${state.exp.format === v ? 'on' : ''}">
      <input type="radio" name="fmt" data-act="exp-fmt" value="${v}"
        ${state.exp.format === v ? 'checked' : ''}>
      <span><span class="t">${esc(t)}</span><br><span class="d">${esc(d)}</span></span>
    </label>`).join('');

  const nSecrets = state.exp.items.length
    ? state.exp.items.reduce((acc, it) => {
        const row = state.rows.find((r) => r.slug === it.slug && r.env === it.env);
        return acc + (row ? row.secretCount : 0);
      }, 0)
    : 0;

  return `
    <div class="page-head"><h1 class="page-title">导出</h1>
      <span class="page-sub">选中要导出的组件与环境</span></div>
    <div class="export-grid">
      <div class="card card-pad">
        <div class="spread" style="margin-bottom:8px">
          <b style="font-size:12.5px">已选 ${state.exp.items.length} 项</b>
          <span><button class="btn sm" data-act="exp-all">全选</button>
            <button class="btn sm" data-act="exp-none">清空</button></span>
        </div>
        <div class="pick-list">${list || '<div class="empty">还没有组件</div>'}</div>
      </div>
      <div>
        <div class="section-title">格式</div>
        <div class="fmt-list">${fmtList}</div>
        <div class="section-title">密钥明文</div>
        <label class="switch-row ${state.exp.includeSecrets ? 'on' : ''}">
          <input type="checkbox" data-act="exp-secrets" ${state.exp.includeSecrets ? 'checked' : ''}>
          <span><b>包含密钥明文</b><br>
            <span class="d">关闭时密钥位置输出 <span class="mono">@secret:KEY</span>。
            ${nSecrets ? `当前选择涉及 ${nSecrets} 个密钥。` : ''}</span></span>
        </label>
        <div class="spread" style="margin-top:14px">
          <button class="btn" data-act="exp-preview">预览</button>
          <button class="btn primary" data-act="exp-run">导出并下载</button>
        </div>
        ${state.exp.preview ? `<pre class="preview">${esc(state.exp.preview)}</pre>` : ''}
      </div>
    </div>`;
}

// ---------------------------------------------------------------- 视图：设置

function viewSettings() {
  const c = state.config || {};
  const si = (c.secretInfo || [])[0] || {};
  return `
    <div class="page-head"><h1 class="page-title">设置</h1></div>
    <div class="section-title">存储</div>
    <div class="card card-pad">
      <div class="kv-row"><label>存储目录</label><span class="mono">${esc(c.storeDir || '')}</span></div>
      <div class="kv-row"><label>基线环境</label>
        <span>${esc(c.baselineEnv || '')} <span class="muted">（漂移状态以它为基准）</span></span></div>
    </div>

    <div class="section-title">密钥文件</div>
    <div class="card card-pad">
      <div class="kv-row"><label>后端</label><span class="mono">${esc(si.detail || '未配置')}</span></div>
      <div class="kv-row"><label>状态</label><span>${si.ok
        ? `<span class="badge ok">可读 · ${esc(si.format)} 格式 · ${si.count} 项</span>`
        : `<span class="badge danger">${esc(si.message || '不可用')}</span>`}</span></div>
      <div class="kv-row"><label>说明</label><span class="muted">
        密钥明文只存在于这个文件里，清单中只存 <span class="mono">@secret:KEY</span> 引用。
        在 <span class="mono">mw.yaml</span> 里修改 <span class="mono">secret.file</span> 即可换成别的文件。
      </span></div>
    </div>

    <div class="section-title">密钥文件结构</div>
    <div class="card card-pad">
      <div id="secret-file-view" class="muted">加载中…</div>
    </div>

    <div class="section-title">环境</div>
    <div class="card card-pad">
      ${(c.envs || []).map((e) => `<div class="kv-row"><label>${esc(e.name)}</label>
        <span class="muted">标识色 ${esc(e.color || '—')}</span></div>`).join('')}
    </div>

    <div class="section-title">外观</div>
    <div class="card card-pad">
      <div class="kv-row"><label>主题</label>
        <select data-act="theme-set" style="max-width:200px">
          ${['auto', 'light', 'dark'].map((t) => `<option value="${t}"
            ${state.theme === t ? 'selected' : ''}>${
              { auto: '跟随系统', light: '亮色', dark: '暗色' }[t]}</option>`).join('')}
        </select></div>
    </div>

    <div class="section-title">变更历史</div>
    <div class="card card-pad">
      <div id="history-stats" class="muted">加载中…</div>
      <div style="margin-top:12px"><button class="btn danger sm" data-act="history-clear">清空全部历史</button></div>
    </div>

    <div class="section-title">审计</div>
    <div class="card card-pad">
      <div id="audit-list" class="muted">加载中…</div>
      <div style="margin-top:12px"><button class="btn danger sm" data-act="audit-clear">清空历史</button></div>
    </div>`;
}

// ---------------------------------------------------------------- 抽屉

async function openDrawer(slug, env) {
  state.drawer = { slug, env };
  state.editing = null;
  state.editingMeta = false;
  state.drawerVersion = null;
  state.drawerVersionVars = null;
  state.drawerVersionDiff = null;
  state.revealedHist = {};
  $('#drawer').hidden = false;
  $('#drawer-scrim').hidden = false;
  document.body.classList.add('drawer-open');
  $('#drawer').innerHTML = '<div class="drawer-body"><span class="muted">加载中…</span></div>';
  try {
    const meta = await api('GET', `/api/components/${encodeURIComponent(slug)}`);
    state.drawerMeta = meta;
    const chosen = env && meta.envs.some((e) => e.env === env)
      ? env : (meta.envs[0] ? meta.envs[0].env : null);
    state.drawer = { slug, env: chosen };
    const detail = chosen
      ? await api('GET', `/api/components/${encodeURIComponent(slug)}/envs/${encodeURIComponent(chosen)}`)
      : null;
    state.drawerVars = detail ? detail.vars : [];
    state.drawerInstance = detail ? detail.instance : null;
    renderDrawer();
    if (chosen) await loadDrawerHistory();
  } catch (e) {
    toast(e.message, 'err');
    closeDrawer();
  }
}

/** 打开抽屉并直接跳到某个历史版本（时间机器 → 看这一版）。 */
async function showVersion(slug, env, id) {
  await openDrawer(slug, env);
  try {
    const v = await api('GET',
      `/api/components/${encodeURIComponent(slug)}/envs/${encodeURIComponent(env)}/versions/${encodeURIComponent(id)}`);
    state.drawerVersion = id;
    state.drawerVersionVars = v.vars;
    state.drawerVersionDiff = null;
    state.revealedHist = {};
    renderDrawer();
  } catch (e) { toast(e.message, 'err'); }
}

/** 拉当前（组件 × 环境）的变更历史与 schema 版本线。 */
async function loadDrawerHistory() {
  const { slug, env } = state.drawer;
  if (!slug || !env) return;
  try {
    const [h, s] = await Promise.all([
      api('GET', `/api/components/${encodeURIComponent(slug)}/envs/${encodeURIComponent(env)}/versions`),
      api('GET', `/api/components/${encodeURIComponent(slug)}/envs/${encodeURIComponent(env)}/schema`),
    ]);
    state.drawerHistory = h;
    state.drawerSchema = s;
    renderDrawer();
  } catch (e) {
    state.drawerHistory = { versions: [], current: {} };
    state.drawerSchema = null;
  }
}

/** 2026-11-29T15:02:33Z → 11-29 15:02 */
function fmtTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function closeDrawer() {
  state.drawer = null;
  state.drawerVars = null;
  state.editing = null;
  state.editingMeta = false;
  document.body.classList.remove('drawer-open');
  $('#drawer').hidden = true;
  $('#drawer-scrim').hidden = true;
  $('#drawer').innerHTML = '';
}

function renderDrawer() {
  const m = state.drawerMeta;
  if (!m) return;
  const envs = m.envs || [];
  const cur = state.drawer.env;

  // 环境标签上的小圆点 —— 和总览表用同一套三态语义
  const dotOf = (st) => (st === 'gap' ? 'gap' : st === 'changed' ? 'changed'
    : st === 'empty' ? 'empty' : 'ok');
  const tabs = envs.map((e) => {
    const n = e.status === 'gap' ? (e.missing || []).length
      : e.status === 'changed' ? (e.changed || []).length : 0;
    const tip = e.status === 'gap' ? `基线有它没有 ${n} 个变量`
      : e.status === 'changed' ? `${n} 个键的值和基线不一样`
        : e.status === 'empty' ? '这个环境还没有变量' : '键和基线一致';
    return `<button class="env-tab ${e.env === cur ? 'on' : ''}" data-act="drawer-env" data-env="${esc(e.env)}">
      <span class="dot ${dotOf(e.status)}" title="${esc(tip)}"></span>${esc(e.env)}
      ${n ? `<span class="muted">${n}</span>` : ''}
    </button>`;
  }).join('');

  const inst = state.drawerInstance || {};
  const envInst = (m.envs || []).find((e) => e.env === state.drawer.env) || {};
  // 元数据就地编辑：不用弹窗，块本身变成表单
  const metaBlock = state.editingMeta
    ? `<div class="meta-form">
        <label>版本<input class="cell" id="mf-version" value="${esc(inst.version || '')}" placeholder="如 7.2.5"></label>
        <label>镜像<input class="cell" id="mf-image" value="${esc(inst.image || '')}" placeholder="如 redis:7.2.5"></label>
        <label>端口<input class="cell" id="mf-ports" value="${esc((inst.ports || []).join(', '))}" placeholder="逗号分隔"></label>
        <label>备注<input class="cell" id="mf-notes" value="${esc(inst.notes || m.notes || '')}"></label>
        <label>类型<input class="cell" id="mf-type" value="${esc(m.type || '')}" placeholder="如 cache"></label>
        <label>标签<input class="cell" id="mf-tags" value="${esc((m.tags || []).join(', '))}" placeholder="逗号分隔"></label>
        <div class="meta-form-actions">
          <button class="btn sm" data-act="drawer-meta-cancel">取消</button>
          <button class="btn sm primary" data-act="drawer-meta-save">保存</button>
        </div>
      </div>`
    : `<dl class="meta-grid">
      <dt>版本</dt><dd class="mono">${esc(inst.version || '—')}</dd>
      <dt>镜像</dt><dd class="mono">${esc(inst.image || '—')}</dd>
      <dt>端口</dt><dd class="mono">${esc((inst.ports || []).join(', ') || '—')}</dd>
      <dt>备注</dt><dd>${esc(inst.notes || m.notes || '—')}</dd>
      <dt>更新</dt><dd class="muted">${esc(inst.updatedAt || '—')}</dd>
    </dl>`;

  const showingVersion = state.drawerVersion;
  const varsToShow = showingVersion ? (state.drawerVersionVars || []) : (state.drawerVars || []);

  const vars = varsToShow.map((v) => {
    const editing = !showingVersion && state.editing && state.editing.key === v.key;
    const revealedVal = showingVersion
      ? (state.revealedHist || {})[v.key]
      : (state.revealed && state.revealed[`${v.key}`]);
    const cell = editing
      ? `<input class="cell" data-act="drawer-edit-input" value="${esc(state.editing.draft)}" autofocus>
         <label class="muted" style="font-size:11px;display:inline-flex;gap:4px;align-items:center;margin-top:3px">
           <input type="checkbox" data-act="drawer-edit-secret" ${state.editing.secret ? 'checked' : ''}> 存到密钥文件
         </label>`
      : `<td class="v ${v.isSecret ? (revealedVal ? 'revealed' : 'secret') : ''}"
             ${showingVersion ? '' : `data-act="drawer-copy" data-key="${esc(v.key)}" data-ref="${esc(v.secretRef || '')}"
             title="点击复制${v.isSecret ? '（密钥）' : ''}"`}>
           ${revealedVal ? esc(revealedVal) : (v.isSecret ? (v.masked || '••••••••') : esc(v.value))}
         </td>`;
    const actions = editing
      ? `<td class="a"><button class="act" data-act="drawer-edit-save" title="保存">${IC.check}</button>
         <button class="act" data-act="drawer-edit-cancel" title="取消">${IC.x}</button></td>`
      : `<td class="a">
           ${v.isSecret ? `<button class="act" data-act="${showingVersion ? 'hist-reveal' : 'drawer-reveal'}"
             data-key="${esc(v.key)}" data-ref="${esc(v.secretRef)}"
             title="${showingVersion ? '显示这一版的明文' : '显示明文'}">${IC.eye}</button>` : ''}
           ${showingVersion ? '' : `<button class="act" data-act="drawer-copy" data-key="${esc(v.key)}" data-ref="${esc(v.secretRef || '')}" title="复制">${IC.copy}</button>
           <button class="act" data-act="drawer-edit" data-key="${esc(v.key)}" title="编辑">${IC.pencil}</button>
           <button class="act danger" data-act="drawer-del" data-key="${esc(v.key)}" title="删除">${IC["trash-2"]}</button>`}
         </td>`;
    return `<tr>
      <td class="k">${esc(v.key)}</td>${cell}${actions}
    </tr>`;
  }).join('');

  $('#drawer').innerHTML = `
    <div class="drawer-head">
      <div style="flex:1">
        <h2 class="drawer-title">${esc(m.name)}</h2>
        <div class="drawer-meta">
          ${m.type ? `<span class="tag">${esc(m.type)}</span>` : ''}
          ${(m.tags || []).map((t) => `<span class="tag">${esc(t)}</span>`).join('')}
          <span class="muted">${esc(m.slug)}</span>
        </div>
      </div>
      <button class="icon-btn" data-act="drawer-close">${IC.x}</button>
    </div>
    <div class="drawer-body">
      ${envs.length ? `<div class="env-tabs-row">
        <div class="env-tabs">${tabs}</div>
        <button class="btn sm" data-act="status-diff" data-slug="${esc(m.slug)}" data-env="${esc(cur)}"
          title="和基线环境比一比，差在哪">${IC["arrow-left-right"]} 与基线的差异</button>
      </div>` : '<div class="empty">还没有环境变量文件</div>'}
      ${metaBlock}
      ${showingVersion ? `<div class="version-banner">
        <span>正在查看历史版本 <b>${esc(showingVersion)}</b>（只读）</span>
        <button class="btn sm" data-act="hist-close">回到当前</button>
      </div>` : ''}
      ${varsToShow.length ? `
        <div class="spread" style="margin-bottom:6px">
          <span class="section-title" style="margin:0">变量 ${showingVersion
            ? `（版本 ${esc(showingVersion)}）` : `(${(state.drawerVars || []).length})`}</span>
          ${showingVersion ? '' : '<button class="btn sm" data-act="drawer-add">' + IC.plus + ' 添加变量</button>'}
        </div>
        <table class="vars">
          <tbody>${vars}</tbody>
        </table>` : ''}
      ${state.drawerVersionDiff ? renderVersionDiffBlock() : ''}
      ${renderHistoryBlock()}
      ${renderSchemaBlock()}
    </div>
    <div class="drawer-foot">
      <button class="btn sm" data-act="drawer-copyall">复制变量表</button>
      <button class="btn sm" data-act="drawer-export">导出此环境</button>
      <button class="btn sm" data-act="drawer-meta">编辑元数据</button>
    </div>`;
}

// ---------------------------------------------------------------- 变更历史

function renderHistoryBlock() {
  const h = state.drawerHistory;
  if (!h) return '';
  const versions = h.versions || [];

  if (!versions.length) {
    return `<div class="section-title">变更历史</div>
      <div class="muted hist-empty">还没有历史记录 —— 改一次就会记下一版，之后随时能回看。</div>`;
  }

  const rows = versions.map((v, i) => {
    const delta = [
      v.added ? `<b class="add">+${v.added}</b>` : '',
      v.removed ? `<b class="del">−${v.removed}</b>` : '',
      v.changed ? `<b class="mod">~${v.changed}</b>` : '',
    ].join('');
    const open = state.drawerHistDiff && state.drawerHistDiff.id === v.id;
    return `<div class="hist-row ${state.drawerVersion === v.id ? 'on' : ''} ${open ? 'open' : ''}"
      data-act="hist-toggle" data-id="${esc(v.id)}">
      <span class="hist-caret">${open ? '▾' : '▸'}</span>
      <span class="mono hist-id">${esc(v.id)}</span>
      <span class="mono hist-time">${esc(fmtTime(v.at))}</span>
      <span class="hist-sum">${esc(v.summary || v.action)}</span>
      <span class="hist-delta">${delta}</span>
      ${v.secretChanged ? `<span class="badge warn" title="这一版动过密钥">${KEYICON}</span>` : ''}
      ${v.recovered ? '<span class="badge" title="索引里缺了这一条，是从磁盘上的快照补回来的">补回</span>' : ''}
      <button class="act" data-act="hist-open" data-id="${esc(v.id)}" title="看那一版长什么样">▤</button>
    </div>${open ? renderHistExpansion(v.id) : ''}`;
  }).join('');

  const drift = h.current && h.current.externallyModified
    ? `<div class="inline-note warn">这个文件被工具之外改过，历史里记的是最后一次由 mw 写入的样子。</div>`
    : '';

  // 索引健康度：索引坏了但快照还在，就得让人看见 —— 不然历史会静悄悄地少掉
  const ih = h.indexHealth || {};
  const health = ih.corrupt
    ? `<div class="inline-note warn">历史索引读不出来（${esc(ih.error || '解析失败')}）。
        已经从磁盘上的 ${ih.onDisk} 个快照补回 ${ih.recovered} 条，版本号继续往后走 —— 旧的快照不会被覆盖。</div>`
    : (ih.recovered
      ? `<div class="inline-note">索引里少了 ${ih.recovered} 条，已从磁盘上的快照补回。</div>`
      : '');

  return `<div class="section-title">变更历史 <span class="muted" style="font-weight:400">${versions.length} 版</span>
    <button class="btn sm" data-act="tm-open" title="在全局时间轴上看所有组件的改动" style="float:right">${IC.history} 时间轴</button>
    <button class="btn sm" data-act="patch-open" data-slug="${esc(state.drawer.slug)}"
      data-env="${esc(state.drawer.env)}" style="float:right;margin-right:6px">推到别的环境</button></div>
    ${drift}
    ${health}
    <div class="hist-list">${rows}</div>
    ${state.drawerVersion ? renderVersionActions() : ''}`;
}

/**
 * 某一版就地展开：这一版**自己**改了什么。
 *
 * 密钥在服务端解算过，这里只拿得到 ref 名字 —— 明文一个字都不回传。
 * 同一个 ref 但值变了（密码轮换）单独标出来，不然看着像「没变」。
 */
function renderHistExpansion(id) {
  const d = state.drawerHistDiff;
  if (!d || d.id !== id) return '';
  if (d.loading) return '<div class="hist-exp"><span class="muted">正在算…</span></div>';
  if (d.error) return `<div class="hist-exp"><span class="muted">${esc(d.error)}</span></div>`;
  const rows = d.data.rows || [];
  if (!rows.length) {
    return '<div class="hist-exp"><span class="muted">这一版没有改动任何键</span></div>';
  }
  const body = rows.map((r) => {
    const op = !r.inA ? 'add' : !r.inB ? 'del' : 'mod';
    const mark = op === 'add' ? '+' : op === 'del' ? '−' : '~';
    let text;
    if (op === 'add') {
      text = r.bRef ? `${KEYICON} ${esc(r.bRef)}` : esc(r.b ?? '（空）');
    } else if (op === 'del') {
      text = r.aRef ? `${KEYICON} ${esc(r.aRef)}` : esc(r.a ?? '（空）');
    } else if (r.isSecret) {
      text = r.aRef === r.bRef
        ? `${KEYICON} ${esc(r.aRef)} <i>值变了</i>`
        : `${KEYICON} ${esc(r.aRef)} <i>→</i> ${KEYICON} ${esc(r.bRef)}`;
    } else {
      text = `${esc(r.a ?? '（空）')} <i>→</i> ${esc(r.b ?? '（空）')}`;
    }
    return `<div class="hx ${op}">
      <span class="hx-op">${mark}</span>
      <span class="hx-k mono">${esc(r.key)}</span>
      <span class="hx-v mono">${text}</span>
    </div>`;
  }).join('');
  const prev = d.data.prevId ? `对比上一版 ${esc(d.data.prevId)}` : '这是第一版，全是新增';
  return `<div class="hist-exp">
    <div class="hist-exp-head">${prev} · ${d.data.rows.length} 处改动</div>
    ${body}
  </div>`;
}

function renderVersionActions() {
  const versions = state.drawerHistory.versions || [];
  const idx = versions.findIndex((v) => v.id === state.drawerVersion);
  const v = versions[idx];
  const prev = versions[idx + 1];   // 列表新的在前，prev 就是「上一版」
  if (!v) return '';
  if (state.rollback) return renderRollbackBand();
  return `<div class="hist-actions">
    ${prev ? `<button class="btn sm" data-act="hist-diff" data-id="${esc(v.id)}" data-prev="${esc(prev.id)}">
      对比上一版</button>` : ''}
    <button class="btn sm" data-act="hist-rollback" data-id="${esc(v.id)}">回滚到这一版</button>
    <button class="btn sm" data-act="patch-open" data-slug="${esc(state.drawer.slug)}"
      data-env="${esc(state.drawer.env)}" data-id="${esc(v.id)}">推到别的环境</button>
    <button class="btn sm" data-act="hist-close">回到当前</button>
  </div>`;
}

/**
 * 回滚沙盘。
 *
 * 关键在于：**密钥文件是全局一份**。
 * 点一下回滚 prod 的某个版本，旧密码就写回密钥文件，
 * dev 和 test 正在用的密码跟着一起变了 —— 而且你不会收到任何提示。
 *
 * 所以回滚之前先把影响面摊开：哪些键会变、哪些密钥会被连带改掉、影响哪些环境。
 * 默认**只回滚配置**，密码要不要一起退回去得明确勾。
 */
function renderRollbackBand() {
  const r = state.rollback;
  if (!r) return '';
  if (!r.preview) return '<div class="inline-note">正在算影响面…</div>';
  const p = r.preview;
  const chips = (p.affectedEnvs || []).map((e) => `<span class="rb-chip">${esc(e)}</span>`).join('');

  const rows = (p.changes || []).map((c) => {
    const from = c.isSecret
      ? (c.fromRef ? `${KEYICON} ${c.fromRef}` : '（没有）')
      : (c.from ?? '（没有）');
    const to = c.isSecret
      ? (c.toRef ? `${KEYICON} ${c.toRef}` : '（删掉）')
      : (c.to ?? '（删掉）');
    let action;
    if (c.removing) action = '将删除';
    else if (c.dangling) action = '将保留（密钥名已不存在）';
    else if (c.isSecret && c.valueDiff) action = r.skipSecrets ? '配置不动·密码不动' : '密码将退回旧值';
    else if (c.isSecret) action = r.skipSecrets ? '配置写入·密码不动' : '将写入';
    else action = '将写入';
    const flag = c.isSecret && c.valueDiff
      ? ' <span class="muted">值和那一版不同</span>' : '';
    return `<tr>
      <td class="mono">${esc(c.key)}${c.isSecret ? ` <span class="muted">${KEYICON}</span>` : ''}</td>
      <td class="mono">${esc(from)}${flag}</td>
      <td class="mono">${esc(to)}</td>
      <td class="muted">${esc(action)}</td>
    </tr>`;
  }).join('');

  const warn = p.secretChanges
    ? `<div class="inline-note warn">
        本版含 <b>${p.secretChanges}</b> 个密钥改动。密钥文件是<b>全局一份</b> ——
        回滚它们会同时改掉 ${chips || '（暂时没有别的环境在用）'}。
      </div>`
    : '<div class="inline-note">这一版没有动密钥 —— 回滚只影响配置。</div>';

  return `<div class="rb-band">
    <div class="rb-head">
      <span class="rb-title">回滚到 ${esc(p.version)}</span>
      <span class="muted">${(p.changes || []).length} 个键会变</span>
    </div>
    ${warn}
    <label class="rb-check">
      <input type="checkbox" data-act="rb-secrets" ${r.skipSecrets ? 'checked' : ''}>
      <span>只回滚配置，不回滚密码</span>
    </label>
    ${p.secretChanges && !r.skipSecrets
      ? `<div class="inline-note warn">会把旧密码写回密钥文件，波及 ${chips}。</div>` : ''}
    <table class="grid compact rb-table">
      <thead><tr><th>变量</th><th>现在</th><th>回滚后</th><th>动作</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="4" class="muted">没有差异</td></tr>'}</tbody>
    </table>
    <div class="rb-actions">
      <button class="btn sm" data-act="rb-cancel">取消</button>
      <button class="btn primary sm" data-act="rb-apply">
        ${r.skipSecrets ? '回滚（只改配置）' : `回滚并改密码（影响 ${(p.affectedEnvs || []).length} 个环境）`}
      </button>
    </div>
  </div>`;
}

/** 打开回滚沙盘 —— 先算影响面，不直接落盘。 */
async function openRollback(id) {
  state.rollback = { id, preview: null, skipSecrets: true };
  renderDrawer();
  try {
    const p = await api('POST',
      `/api/components/${encodeURIComponent(state.drawer.slug)}/envs/${encodeURIComponent(state.drawer.env)}/rollback/preview`,
      { id });
    if (!state.rollback || state.rollback.id !== id) return;
    state.rollback.preview = p;
  } catch (e) {
    state.rollback = null;
    toast(e.message || '算不出影响面', 'warn');
  }
  renderDrawer();
}

/** 真的回滚。 */
async function applyRollback() {
  const r = state.rollback;
  if (!r || !r.preview) return;
  try {
    const json = await api('POST',
      `/api/components/${encodeURIComponent(state.drawer.slug)}/envs/${encodeURIComponent(state.drawer.env)}/rollback`,
      { id: r.id, skipSecrets: r.skipSecrets });
    state.rollback = null;
    state.drawerVersion = null;
    state.drawerVersionVars = null;
    state.drawerVersionDiff = null;
    await refreshDrawerVars();
    await loadDrawerHistory();
    renderDrawer();
    if (json.affectedEnvs && json.affectedEnvs.length) {
      toast(`已回滚到 ${r.id}（记为 ${json.version}）。密码同时改掉了：${json.affectedEnvs.join('、')}`, 'warn');
    } else {
      toast(`已回滚到 ${r.id}（记为 ${json.version}），密码没动`, 'ok');
    }
  } catch (e) {
    toast(e.message || '回滚失败', 'warn');
  }
}

function renderVersionDiffBlock() {
  const d = state.drawerVersionDiff;
  if (!d) return '';
  const diffRows = d.rows.filter((r) => r.diff);
  const cell = (r, side) => {
    if (!r.isSecret) return esc(r[side] ?? '—');
    const ref = r[side === 'a' ? 'aRef' : 'bRef'];
    return ref ? `<span class="mono">${esc(ref)}</span>` : '—';
  };
  return `<div class="version-diff">
    <div class="section-title" style="margin:0">这一版 vs 上一版
      <span class="muted" style="font-weight:400">${d.diffCount} 处不同</span></div>
    <table class="grid compact">
      <thead><tr><th>变量</th><th>${esc(d.from)}</th><th>${esc(d.to)}</th></tr></thead>
      <tbody>${diffRows.map((r) => `<tr>
        <td class="mono">${esc(r.key)}${r.isSecret ? ` <span class="muted">${KEYICON} 值不同</span>` : ''}</td>
        <td class="mono">${cell(r, 'a')}</td>
        <td class="mono">${cell(r, 'b')}</td>
      </tr>`).join('') || '<tr><td colspan="3" class="muted">两版内容完全一致</td></tr>'}</tbody>
    </table>
  </div>`;
}

function renderSchemaBlock() {
  const s = state.drawerSchema;
  if (!s) return '';
  const h = s.history || [];
  const cur = s.current || {};
  return `<div class="section-title">schema / 迁移版本</div>
    <div class="schema-row">
      <input class="cell" id="schema-ver" placeholder="如 v12" value="${esc(cur.schema || '')}">
      <input class="cell" id="schema-note" placeholder="这次改了什么" value="${esc(cur.note || '')}">
      <button class="btn sm" data-act="schema-save">保存</button>
    </div>
    ${h.length ? `<div class="schema-hist">${h.map((x) => `
      <div><span class="mono">${esc(x.from || '—')} → ${esc(x.to || '—')}</span>
        <span class="muted">${esc(x.note || '')}</span>
        <span class="muted mono">${esc(fmtTime(x.at))}</span></div>`).join('')}</div>` : ''}`;
}

// ---------------------------------------------------------------- 跨环境补丁（扇出）

/**
 * 打开补丁工作台。
 *
 * 「prod 改完了，dev/test/staging 都要跟上」—— 这是真实的活。
 * 一个一个目标推，每次都要重看一遍冲突，而且每个目标的冲突点还不一样。
 *
 * 所以这里不做「选一个目标 → 看一堆卡片」，而是摊成一张表：
 * **行 = 改动的键，列 = 目标环境，格子 = 会怎样**。
 *
 *   REDIS_HOST       ● 干净      ● 干净      ◐ 冲突
 *   REDIS_PORT       = 已相同    ● 干净      ● 干净
 *   REDIS_PASSWORD   ● 干净      ● 干净      ● 干净
 *
 * 冲突在格子里点开就地拍板；顶上一排「全用源的 / 全用目标的 / 全跳过」
 * 一次处理所有目标 —— 这才是最常见的诉求。
 *
 * 目标可以是**别的组件**的环境：「Redis 改了地址，Nginx 里写死的
 * upstream 也得跟着改」是同一类活。
 */
async function openPatch(slug, sourceEnv, versionId) {
  const [hist, all] = await Promise.all([
    api('GET', `/api/components/${slug}/envs/${sourceEnv}/versions`),
    api('GET', '/api/components'),
  ]);
  const versions = hist.versions || [];
  if (!versions.length) { toast('这个环境还没有历史版本，先改一次再来', 'warn'); return; }

  const to = versionId && versions.find((v) => v.id === versionId) ? versionId : versions[0].id;
  const pos = versions.findIndex((v) => v.id === to);
  const from = pos >= 0 && pos + 1 < versions.length ? versions[pos + 1].id : '';

  // 目标候选：全仓库的 组件×环境
  const candidates = (all.rows || [])
    .map((r) => ({ slug: r.slug, name: r.name, env: r.env }))
    .filter((c) => !(c.slug === slug && c.env === sourceEnv));

  // 默认目标：同一个组件的其它环境
  const defaults = candidates
    .filter((c) => c.slug === slug)
    .map((c) => ({ slug: c.slug, env: c.env }));

  state.patch = {
    slug,
    sourceEnv,
    fromId: from,
    toId: to,
    versions,
    candidates,
    targets: defaults,
    plan: null,
    resolutions: {},          // { 'slug::env': { 键: 处置 } }
    defaultResolution: null,  // 批量处置：一次拍板所有目标
    sel: null,                // 展开的格子 { slug, env, key }
    pickerOpen: false,
    filter: '',
    busy: false,
  };
  $('#patch-overlay').hidden = false;
  renderPatchControls();
  await loadPatchPlan();
}

/** 目标的唯一标识。 */
function tkey(slug, env) { return `${slug}::${env}`; }

function renderPatchControls() {
  const p = state.patch;
  if (!p) return;
  const opt = (v, sel, label) =>
    `<option value="${esc(v)}"${v === sel ? ' selected' : ''}>${esc(label || v)}</option>`;
  // 区间下拉：from 是「更早的一版」，to 是「要推的那一版」
  $('#patch-from').innerHTML = p.versions.map((v) =>
    opt(v.id, p.fromId, `${v.id} · ${v.summary || v.action}`)).join('');
  $('#patch-to').innerHTML = p.versions.map((v) =>
    opt(v.id, p.toId, `${v.id} · ${v.summary || v.action}`)).join('');

  // 目标 chip —— 它们同时就是矩阵的列头
  $('#patch-targets').innerHTML = p.targets.length
    ? p.targets.map((t) => `<span class="fan-chip">${esc(t.slug === p.slug ? t.env : `${t.slug}/${t.env}`)}
        <button class="fan-x" data-act="patch-target-del" data-slug="${esc(t.slug)}" data-env="${esc(t.env)}" title="拿掉这个目标">${IC.x}</button>
      </span>`).join('')
    : '<span class="muted">还没选目标</span>';

  // 批量处置：最常用的诉求是「全都一样处理」
  $('#patch-bulk').innerHTML = p.targets.length
    ? (p.defaultResolution
      ? `<span class="fan-bulk-on">默认：${esc(pickLabel(p.defaultResolution))}</span>
         <button class="btn sm" data-act="patch-bulk" data-res="">清空</button>`
      : `<button class="btn sm" data-act="patch-bulk" data-res="theirs">全用源的</button>
         <button class="btn sm" data-act="patch-bulk" data-res="ours">全用目标的</button>
         <button class="btn sm" data-act="patch-bulk" data-res="skip">全跳过</button>`)
    : '';

  $('#wb-sub').textContent =
    `${p.slug} / ${p.sourceEnv} 的 ${p.fromId || '空'} → ${p.toId}  ⇒  ${p.targets.length} 个目标`;

  $('#wb-picker').hidden = !p.pickerOpen;
  if (p.pickerOpen) renderPatchPicker();
}

/** 目标选择面板：就地展开的一列，不是弹窗。 */
function renderPatchPicker() {
  const p = state.patch;
  const q = (p.filter || '').trim().toLowerCase();
  const have = new Set(p.targets.map((t) => tkey(t.slug, t.env)));
  const list = p.candidates.filter((c) =>
    !q || `${c.name} ${c.slug} ${c.env}`.toLowerCase().includes(q));
  $('#wb-picker-list').innerHTML = list.length
    ? list.map((c) => {
      const on = have.has(tkey(c.slug, c.env));
      return `<button class="wb-pick-row${on ? ' on' : ''}" data-act="patch-target-toggle" data-slug="${esc(c.slug)}" data-env="${esc(c.env)}">
          <span class="wb-pick-check">${on ? '✓' : ''}</span>
          <span class="wb-pick-name">${esc(c.name)}</span>
          <span class="wb-pick-env mono">${esc(c.env)}</span>
        </button>`;
    }).join('')
    : '<div class="wb-empty">没有匹配的环境</div>';
}

async function loadPatchPlan() {
  const p = state.patch;
  if (!p) return;
  if (!p.targets.length) { p.plan = null; renderPatchPanel(); return; }
  p.busy = true;
  renderPatchPanel();
  try {
    const body = { toId: p.toId, targets: p.targets };
    if (p.fromId) body.fromId = p.fromId;
    const json = await api('POST', `/api/components/${p.slug}/envs/${p.sourceEnv}/patch/fanout/preview`, body);
    p.plan = json;
    // 换区间/换目标后，之前定过的处置要清掉 —— 冲突的键可能都变了
    for (const [tk, res] of Object.entries(p.resolutions)) {
      const t = json.targets.find((x) => tkey(x.slug, x.env) === tk);
      if (!t) { delete p.resolutions[tk]; continue; }
      for (const k of Object.keys(res)) {
        const cell = (t.cells || {})[k];
        if (!cell || cell.status !== 'conflict') delete res[k];
      }
    }
  } catch (e) {
    p.plan = null;
    toast(e.message || '补丁预览失败', 'warn');
  }
  p.busy = false;
  renderPatchPanel();
}

/** 一侧的值怎么显示。密钥只给 ref 名，不给明文。 */
function sideText(side) {
  if (!side) return { text: '（没有）', secret: false };
  if (side.secret) return { text: `${KEYICON} ${side.ref}`, secret: true };
  return { text: side.value, secret: false };
}

/** 矩阵的一个格子：状态 + 目标现在的值。 */
function fanCell(p, row, target) {
  if (target.error) {
    return `<td class="fan-c err" title="${esc(target.error)}"><span class="fan-dot"></span><span class="fan-v">${esc(target.error)}</span></td>`;
  }
  const cell = (target.cells || {})[row.key];
  if (!cell) {
    const cross = target.slug !== p.slug;
    return `<td class="fan-c none"${cross ? ' title="跨组件目标：只搬同名的键"' : ''}>
      <span class="fan-dot"></span><span class="fan-v">${cross ? '不同名' : '—'}</span></td>`;
  }
  const resolved = p.resolutions[tkey(target.slug, target.env)] || {};
  const res = resolved[row.key] || (cell.status === 'conflict' ? '' : 'theirs');
  const ours = cell.ours ? (cell.ours.secret ? `${KEYICON} ${cell.ours.ref}` : cell.ours.display) : '（没有）';
  const cls = cell.status === 'clean' ? 'clean'
    : cell.status === 'noop' ? 'noop'
      : cell.status === 'conflict' ? 'conf' : 'none';
  const lbl = cell.status === 'clean' ? '可应用'
    : cell.status === 'noop' ? '已相同'
      : cell.status === 'conflict' ? (res ? pickLabel(res) : '冲突') : '—';
  // 「已相同」不用再显示一遍值 —— 值和状态是同一件事
  const v = cell.status === 'noop' ? '' : ours;
  return `<td class="fan-c ${cls}" data-act="patch-cell" data-slug="${esc(target.slug)}" data-env="${esc(target.env)}" data-key="${esc(row.key)}">
    <span class="fan-dot"></span>
    ${v ? `<span class="fan-v">${esc(v)}</span>` : ''}
    <span class="fan-lbl">${esc(lbl)}</span>
  </td>`;
}

/** 展开的一行：源的变化 + 每个目标各自的处置。 */
function fanDetail(p, row) {
  const targets = p.plan.targets || [];
  const srcBase = row.base ? (row.base.secret ? `${KEYICON} ${row.base.ref}` : row.base.display) : '（没有）';
  const srcNew = row.theirs ? (row.theirs.secret ? `${KEYICON} ${row.theirs.ref}` : row.theirs.display) : '（删掉）';
  const cols = targets.map((t) => {
    const cell = (t.cells || {})[row.key];
    if (!cell) return '';
    const resolved = p.resolutions[tkey(t.slug, t.env)] || {};
    const res = resolved[row.key] || (cell.status === 'conflict' ? '' : 'theirs');
    const ours = cell.ours ? (cell.ours.secret ? `${KEYICON} ${cell.ours.ref}` : cell.ours.display) : '（没有）';
    const theirs = cell.theirs ? (cell.theirs.secret ? `${KEYICON} ${cell.theirs.ref}` : cell.theirs.display) : '（删掉）';
    const pick = cell.status === 'conflict'
      ? `<div class="wb-pick">
          <button class="pick${res === 'theirs' ? ' on' : ''}" data-act="patch-resolve" data-slug="${esc(t.slug)}" data-env="${esc(t.env)}" data-key="${esc(row.key)}" data-res="theirs">用源的</button>
          <button class="pick${res === 'ours' ? ' on' : ''}" data-act="patch-resolve" data-slug="${esc(t.slug)}" data-env="${esc(t.env)}" data-key="${esc(row.key)}" data-res="ours">用目标的</button>
          <button class="pick${res === 'skip' ? ' on' : ''}" data-act="patch-resolve" data-slug="${esc(t.slug)}" data-env="${esc(t.env)}" data-key="${esc(row.key)}" data-res="skip">跳过</button>
        </div>`
      : `<div class="wb-note muted">${esc(cell.status === 'noop' ? '目标已经和源一样，不用动' : '目标没动过这个键，可以直接改')}</div>`;
    return `<div class="fan-exp-col">
        <div class="fan-exp-t">${esc(t.slug === p.slug ? t.env : `${t.slug}/${t.env}`)}</div>
        <div class="fan-exp-flow">
          <span class="wb-old${cell.ours && cell.ours.secret ? ' sec' : ''}">${esc(ours)}</span>
          <span class="wb-arrow">→</span>
          <span class="wb-new${cell.theirs && cell.theirs.secret ? ' sec' : ''}">${esc(theirs)}</span>
        </div>
        <div class="wb-note muted">${esc(cell.reason || '')}</div>
        ${pick}
      </div>`;
  }).join('');
  return `<tr class="fan-detail-row"><td colspan="${targets.length + 1}">
    <div class="fan-exp">
      <div class="fan-exp-src">
        <span class="muted">源</span>
        <span class="wb-old">${esc(srcBase)}</span>
        <span class="wb-arrow">→</span>
        <span class="wb-new">${esc(srcNew)}</span>
        ${row.warn ? `<span class="wb-warn">⚠ ${esc(row.warn)}</span>` : ''}
      </div>
      <div class="fan-exp-cols">${cols}</div>
    </div>
  </td></tr>`;
}

function renderPatchPanel() {
  const p = state.patch;
  const body = $('#patch-body');
  const stats = $('#patch-stats');
  const applyBtn = $('#patch-apply');
  if (!p) return;

  const reset = (html) => {
    body.innerHTML = html;
    stats.innerHTML = '';
    applyBtn.disabled = true;
    applyBtn.textContent = '应用';
  };

  if (!p.targets.length) {
    reset(`<div class="wb-empty">先选目标环境。<br>
      <span class="muted">补丁是把「源环境这一段区间的改动」搬到别的地方去。点上面的「＋ 加目标」。</span></div>`);
    return;
  }
  if (p.busy && !p.plan) { reset('<div class="wb-empty">正在算…</div>'); return; }
  if (!p.plan) { reset('<div class="wb-empty">算不出补丁。源环境可能还没有历史版本。</div>'); return; }

  const rows = p.plan.rows || [];
  const targets = p.plan.targets || [];

  if (!rows.length) {
    reset(`<div class="wb-empty">这个区间没有改动。<br>
      <span class="muted">换个源区间试试 —— 比如把「从」往更早挪一版。</span></div>`);
    stats.innerHTML = '<span class="muted">没有要改的东西</span>';
    return;
  }

  const head = `<tr>
    <th class="fan-k">改动</th>
    ${targets.map((t) => `<th class="fan-t">${esc(t.slug === p.slug ? t.env : `${t.slug}/${t.env}`)}${
      t.slug === p.slug ? '' : '<span class="fan-cross" title="跨组件目标：只搬同名的键">跨</span>'}</th>`).join('')}
  </tr>`;

  const bodyRows = rows.map((r) => {
    const open = p.sel && p.sel.key === r.key;
    const cells = targets.map((t) => fanCell(p, r, t)).join('');
    return `<tr class="fan-row${open ? ' open' : ''}">
      <th class="fan-k">
        <span class="mono fan-key">${esc(r.key)}</span>
        ${r.kind === 'secret' ? `<span class="badge">${KEYICON}</span>` : ''}
        ${r.op === 'delete' ? '<span class="badge warn">删</span>' : ''}
        ${r.warn ? `<span class="fan-warn" title="${esc(r.warn)}">⚠</span>` : ''}
      </th>
      ${cells}
    </tr>${open ? fanDetail(p, r) : ''}`;
  }).join('');

  body.innerHTML = `<table class="fan"><thead>${head}</thead><tbody>${bodyRows}</tbody></table>`;

  // 汇总：可应用 / 冲突 / 已相同，以及还没拍板的冲突
  let clean = 0; let noop = 0; let conf = 0; let unresolved = 0;
  for (const t of targets) {
    const st = t.stats || {};
    clean += st.clean || 0; noop += st.noop || 0; conf += st.conflict || 0;
    const resolved = p.resolutions[tkey(t.slug, t.env)] || {};
    for (const r of rows) {
      const cell = (t.cells || {})[r.key];
      if (cell && cell.status === 'conflict' && !(resolved[r.key] || p.defaultResolution)) unresolved++;
    }
  }
  const dangling = p.plan.danglingSecrets || [];
  stats.innerHTML = `
    <span class="wb-stat ok">可应用 ${clean}</span>
    ${conf ? `<span class="wb-stat ${unresolved ? 'conf' : 'ok'}">${unresolved ? '冲突待定' : '冲突已定'} ${conf}</span>` : ''}
    ${noop ? `<span class="wb-stat noop">已相同 ${noop}</span>` : ''}
    ${dangling.length ? `<span class="wb-stat conf">⚠ 密钥文件里没有 ${dangling.join('、')}</span>` : ''}
    <span class="muted">${targets.length} 个目标</span>`;

  applyBtn.disabled = unresolved > 0;
  applyBtn.textContent = unresolved
    ? `还有 ${unresolved} 处冲突没定`
    : `推到 ${targets.length} 个环境`;
}

/** 处置方式的中文名。 */
function pickLabel(res) {
  return { theirs: '用源的', ours: '用目标的', skip: '跳过' }[res] || res;
}

async function applyPatchNow() {
  const p = state.patch;
  if (!p || !p.plan) return;
  p.busy = true;
  renderPatchPanel();
  try {
    const body = { toId: p.toId, targets: p.targets, resolutions: p.resolutions };
    if (p.fromId) body.fromId = p.fromId;
    if (p.defaultResolution) body.defaultResolution = p.defaultResolution;
    const json = await api('POST', `/api/components/${p.slug}/envs/${p.sourceEnv}/patch/fanout/apply`, body);
    closePatch();
    const ok = json.results.filter((r) => r.ok);
    const bad = json.results.filter((r) => !r.ok);
    const items = ok.reduce((s, r) => s + r.applied, 0);
    if (bad.length) {
      toast(`推到 ${ok.length} 个环境（${items} 项），${bad.length} 个没推成：`
        + bad.map((r) => `${r.slug}/${r.env} ${r.error}`).join('；'), 'warn');
    } else {
      toast(`已推到 ${ok.length} 个环境（${items} 项改动）`, 'ok');
    }
    await loadComponents();
    if (state.drawer && state.drawer.slug === p.slug) {
      await openDrawer(p.slug, state.drawer.env);
    }
  } catch (e) {
    p.busy = false;
    renderPatchPanel();
    toast(e.message || '应用失败', 'warn');
  }
}

function closePatch() {
  state.patch = null;
  $('#patch-overlay').hidden = true;
}

// ---------------------------------------------------------------- 时间机器

/**
 * 时间机器：一条横轴切时间，泳道切组件。
 *
 * 关键设计：**拖动游标时不发请求**。
 * 时间轴的数据（lanes + events）一次拉回来，客户端自己算「那一刻是哪一版」。
 * 拖起来才不会卡 —— 每一次 mousemove 都打服务端是没法用的。
 *
 * （服务端也有同样的计算，见 src/timeline.js 的 stateAt()，
 *   供 CLI / 其它客户端用；前端复制了 8 行，因为 public/ 是独立的静态目录。）
 */
async function openTimeline() {
  const box = $('#tm-overlay');
  box.hidden = false;
  $('#tm-lanes').innerHTML = '<div class="empty">正在拉时间轴…</div>';
  $('#tm-detail').innerHTML = '';
  $('#tm-events').innerHTML = '';
  let d;
  try {
    d = await api('GET', '/api/timeline');
  } catch (e) {
    toast(e.message, 'err');
    box.hidden = true;
    return;
  }
  const fromMs = Date.parse(d.from);
  const toMs = Date.parse(d.to);
  state.tm = {
    lanes: d.lanes || [],
    events: d.events || [],
    days: d.days || [],
    fromMs,
    toMs,
    span: Math.max(1, toMs - fromMs),
    pos: 1,              // 0 = 最开始，1 = 现在
    sel: null,           // 选中的版本 { slug, env, id }
    drag: false,
    pin: null,           // 钉住的那一刻（ISO）—— 时间对比的起点
    diff: null,          // 钉住之后的对比结果
    diffBusy: false,
  };
  if (!state.tm.lanes.length) {
    $('#tm-lanes').innerHTML = '<div class="empty"><b>还没有任何版本记录</b>改一次东西，时间轴就有内容了</div>';
    $('#tm-sub').textContent = '改一次东西，时间轴就有内容了';
    return;
  }
  renderTimeline();
}

/** 游标所在时刻（毫秒）。 */
function tmNowMs() {
  const tm = state.tm;
  return tm.fromMs + tm.span * tm.pos;
}

function tmStamp(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function tmShortStamp(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function renderTimeline() {
  const tm = state.tm;
  if (!tm) return;

  // ── 刻度：跨度不同，刻度粒度也不同 ──
  // 十分钟的跨度用「天」做刻度就只剩一根线了 —— 那还不如不画。
  const spanMs = tm.span;
  const hours = spanMs / 3600000;
  let stepMs; let mode;
  if (hours < 3) { stepMs = Math.max(60000, Math.round(spanMs / 6 / 60000) * 60000); mode = 'hm'; }
  else if (hours < 48) { stepMs = Math.max(3600000, Math.round(spanMs / 6 / 3600000) * 3600000); mode = 'hm'; }
  else { stepMs = Math.max(86400000, Math.ceil(spanMs / 86400000 / 8) * 86400000); mode = 'day'; }
  const ticks = [];
  for (let t = tm.fromMs; t <= tm.toMs; t += stepMs) ticks.push(t);
  if (tm.toMs - (ticks[ticks.length - 1] || 0) > spanMs * 0.06) ticks.push(tm.toMs);
  const hotDays = new Set(tm.days.map((x) => x.day));
  $('#tm-ticks').innerHTML = ticks.map((t) => {
    const iso = new Date(t).toISOString();
    const d = new Date(t);
    const label = mode === 'day'
      ? iso.slice(5, 10).replace('-', '/')
      : `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    return `<span class="tm-tick${hotDays.has(iso.slice(0, 10)) ? ' hot' : ''}"
      style="left:${((t - tm.fromMs) / tm.span) * 100}%">${esc(label)}</span>`;
  }).join('');

  // ── 泳道 ──
  $('#tm-lanes-count').textContent = `${tm.lanes.length} 条`;
  $('#tm-lanes').innerHTML = tm.lanes.map((lane) => {
    const nodes = lane.versions.map((v) => {
      const ms = Date.parse(v.at);
      const left = ((ms - tm.fromMs) / tm.span) * 100;
      const cls = ['tm-node'];
      if (v.secretChanged) cls.push('secret');
      return `<span class="${cls.join(' ')}" style="left:${left}%"
        data-act="tm-node" data-slug="${esc(lane.slug)}" data-env="${esc(lane.env)}"
        data-id="${esc(v.id)}" title="${esc(v.id + ' · ' + (v.summary || ''))}"></span>`;
    }).join('');
    return `<div class="tm-lane">
      <div class="tm-lane-name">
        <b>${esc(lane.name)}</b><span class="tm-lane-env">${esc(lane.env)}</span>
      </div>
      <div class="tm-lane-track">${nodes}</div>
    </div>`;
  }).join('');

  tmUpdate();
}

/**
 * 游标动了之后的刷新。
 * 泳道的节点只切 class（不重建 DOM），所以拖动是流畅的。
 */
function tmUpdate() {
  const tm = state.tm;
  if (!tm) return;
  const now = tmNowMs();
  const at = new Date(now).toISOString();

  $('#tm-fill').style.width = `${tm.pos * 100}%`;
  $('#tm-handle').style.left = `${tm.pos * 100}%`;
  $('#tm-handle').setAttribute('aria-valuenow', Math.round(tm.pos * 100));
  $('#tm-stamp').textContent = tmStamp(now);
  $('#tm-sub').textContent = tm.pos >= 1
    ? '现在 —— 拖动游标往回看'
    : '拖动游标，看仓库在那一刻长什么样';

  // 节点：过去的填实，未来的空心
  for (const node of $$('#tm-lanes .tm-node')) {
    const lane = tm.lanes.find((l) => l.slug === node.dataset.slug && l.env === node.dataset.env);
    const v = lane && lane.versions.find((x) => x.id === node.dataset.id);
    if (!v) continue;
    node.classList.toggle('past', Date.parse(v.at) <= now);
    node.classList.toggle('sel', Boolean(tm.sel
      && tm.sel.slug === node.dataset.slug
      && tm.sel.env === node.dataset.env
      && tm.sel.id === node.dataset.id));
  }

  // ── 详情面板 ──
  renderTmDetail(now);

  // ── 事件流：只放游标之前发生的 ──
  const upto = tm.events.filter((e) => Date.parse(e.at) <= now);
  const show = upto.slice(-60).reverse();
  $('#tm-events-count').textContent = `${upto.length} 次改动`;
  $('#tm-events').innerHTML = show.length ? show.map((e) => `
    <div class="tm-event" data-act="tm-event" data-slug="${esc(e.slug)}" data-env="${esc(e.env)}"
         data-id="${esc(e.id)}">
      <span class="tm-ev-when">${esc(tmShortStamp(Date.parse(e.at)))}</span>
      <span class="tm-ev-where">${esc(e.name)} <span class="muted">/ ${esc(e.env)}</span></span>
      <span class="tm-ev-what">${esc(e.summary || e.action)}</span>
      <span class="tm-ev-diff">${e.added ? `+${e.added} ` : ''}${e.removed ? `-${e.removed} ` : ''}${e.changed ? `~${e.changed}` : ''}${e.secretChanged ? ' ${KEYICON}' : ''}</span>
    </div>`).join('') : '<div class="empty" style="padding:14px">这一刻之前还没有任何改动</div>';
}

function renderTmDetail(now) {
  const tm = state.tm;
  const box = $('#tm-detail');

  // 钉住了某个时刻 → 先看两个时刻之间的全仓库差异
  if (tm.pin) {
    box.innerHTML = tm.diff ? renderTmDiff(tm.diff)
      : '<div class="muted">正在算差异…</div>';
    return;
  }

  // 选中某个版本 → 显示那一版
  if (tm.sel) {
    const lane = tm.lanes.find((l) => l.slug === tm.sel.slug && l.env === tm.sel.env);
    const v = lane && lane.versions.find((x) => x.id === tm.sel.id);
    if (v) {
      const diffBits = [];
      if (v.added) diffBits.push(`<span class="tm-stat add">+${v.added}</span>`);
      if (v.removed) diffBits.push(`<span class="tm-stat del">-${v.removed}</span>`);
      if (v.changed) diffBits.push(`<span class="tm-stat mod">~${v.changed}</span>`);
      if (v.secretChanged) diffBits.push(`<span class="tm-stat mod">${KEYICON} 密钥</span>`);
      box.innerHTML = `
        <h4>${esc(lane.name)} <span class="muted">/ ${esc(lane.env)}</span></h4>
        <div class="tm-when">${esc(v.id)} · ${esc(tmStamp(Date.parse(v.at)))}</div>
        <div class="tm-stat-row">${diffBits.join('') || '<span class="tm-stat">无变化</span>'}</div>
        <div class="tm-kv">${esc(v.summary || '（没有摘要）')}</div>
        <button class="btn sm" data-act="tm-show" data-slug="${esc(lane.slug)}" data-env="${esc(lane.env)}"
          data-id="${esc(v.id)}">看这一版</button>
        <button class="btn sm" data-act="patch-open" data-slug="${esc(lane.slug)}" data-env="${esc(lane.env)}"
          data-id="${esc(v.id)}">推到别的环境</button>
        <div class="tm-note" style="margin-top:12px">
          这一版之前还有 ${lane.versions.filter((x) => Date.parse(x.at) < Date.parse(v.at)).length} 次改动。</div>`;
      return;
    }
  }

  // 没选中 → 显示「截至此刻」的全局概览
  const states = tm.lanes.map((lane) => {
    let hit = null;
    for (const v of lane.versions) {
      if (Date.parse(v.at) <= now) hit = v; else break;
    }
    return { lane, hit };
  });
  const alive = states.filter((s) => s.hit);
  const touched = alive.filter((s) => s.hit.added || s.hit.removed || s.hit.changed);
  const secretTouched = alive.filter((s) => s.hit.secretChanged);

  box.innerHTML = `
    <h4>截至这一刻</h4>
    <div class="tm-when">${esc(tmStamp(now))}</div>
    <div class="tm-stat-row">
      <span class="tm-stat">${alive.length} 个实例有状态</span>
      ${touched.length ? `<span class="tm-stat mod">${touched.length} 个刚改过</span>` : ''}
      ${secretTouched.length ? `<span class="tm-stat mod">${secretTouched.length} 个动过密钥</span>` : ''}
    </div>
    <div class="tm-note">
      ${alive.length === 0
        ? '这一刻之前什么都还没有。'
        : '点泳道上的圆点看那一版，或点左边的事件跳过去。'}
    </div>
    ${alive.length ? `<div class="tm-kv" style="margin-top:12px">
      ${alive.slice(0, 12).map((s) => `<div>
        <b>${esc(s.lane.name)}</b> <span class="muted">/ ${esc(s.lane.env)}</span>
        <span class="muted">${esc(s.hit.id)}</span>
      </div>`).join('')}
      ${alive.length > 12 ? `<div class="muted">…还有 ${alive.length - 12} 个</div>` : ''}
    </div>` : ''}`;
}

/** 把游标跳到某个时刻（0..1 的位置）。 */
function tmSetPos(pos) {
  const tm = state.tm;
  if (!tm) return;
  tm.pos = Math.max(0, Math.min(1, pos));
  tmUpdate();
  // 钉住了 → 顺带算一下两个时刻之间的差异
  if (tm.pin) tmRefreshDiff();
}

/** 跳到上一次 / 下一次改动。 */
function tmStep(dir) {
  const tm = state.tm;
  if (!tm || !tm.events.length) return;
  const now = tmNowMs();
  const times = tm.events.map((e) => Date.parse(e.at)).sort((a, b) => a - b);
  if (dir < 0) {
    const before = times.filter((t) => t < now - 1000);
    if (!before.length) { tmSetPos(0); return; }
    tmSetPos((before[before.length - 1] - tm.fromMs) / tm.span);
  } else {
    const after = times.filter((t) => t > now + 1000);
    if (!after.length) { tmSetPos(1); return; }
    tmSetPos((after[0] - tm.fromMs) / tm.span);
  }
}

/** 从点击的 x 坐标算出时间位置。 */
function tmPosFromClientX(clientX) {
  const ruler = $('#tm-ruler');
  const rect = ruler.getBoundingClientRect();
  const ratio = (clientX - rect.left) / Math.max(1, rect.width);
  return Math.max(0, Math.min(1, ratio));
}

/**
 * 钉住这一刻 —— 时间对比的起点。
 *
 * 钉住之后，游标每动一次就算一次「从钉住的那一刻到现在，全仓库变了什么」。
 * 这是「上周三到现在改了什么」的答案 —— 范围是整个仓库，不是单个组件。
 */
async function tmPin() {
  const tm = state.tm;
  if (!tm) return;
  if (tm.pin) {
    tm.pin = null;
    tm.diff = null;
    clearTimeout(tmDiffTimer);
    $('#tm-pin').hidden = true;
    $('#tm-pin-btn').classList.remove('on');
    $('#tm-pin-btn').textContent = '📌 钉住这一刻';
    tmUpdate();
    return;
  }
  tm.pin = new Date(tmNowMs()).toISOString();
  const pos = tm.pos;
  $('#tm-pin').hidden = false;
  $('#tm-pin').style.left = `${pos * 100}%`;
  $('#tm-pin-btn').classList.add('on');
  $('#tm-pin-btn').textContent = '📌 取消钉住';
  await tmRefreshDiff();
}

/**
 * 拉「钉住的那一刻 ↔ 当前游标」之间的全仓库差异。
 * 拖动时会连续触发 —— 所以要防抖，而且结果只在版本变化时才重算。
 */
let tmDiffTimer = null;
function tmRefreshDiff() {
  const tm = state.tm;
  if (!tm || !tm.pin) return Promise.resolve();
  clearTimeout(tmDiffTimer);
  const pin = tm.pin;              // 记下这一刻的钉住值
  return new Promise((resolve) => {
    tmDiffTimer = setTimeout(async () => {
      // 等待期间可能已经取消钉住了 —— 那这次结果不该写回去
      if (!state.tm || state.tm.pin !== pin) { resolve(); return; }
      const to = new Date(tmNowMs()).toISOString();
      // 同一个区间就别重算了
      if (tm.diff && tm.diff._to === to && tm.diff._from === tm.pin) {
        renderTmDetail(tmNowMs());
        resolve();
        return;
      }
      try {
        const d = await api('GET',
          `/api/timeline/diff?from=${encodeURIComponent(tm.pin)}&to=${encodeURIComponent(to)}`);
        d._to = to;
        d._from = tm.pin;
        tm.diff = d;
      } catch (e) {
        tm.diff = null;
        toast(e.message, 'err');
      }
      tm.diffBusy = false;
      renderTmDetail(tmNowMs());
      resolve();
    }, 120);
  });
}

function renderTmDiff(d) {
  const mask = '••••••••';
  const show = (v) => {
    if (v === null || v === undefined) return '—';
    if (typeof v === 'string' && v.startsWith('@secret:')) return mask;
    return v;
  };
  if (!d || !d.lanes.length) {
    return `<h4>两个时刻之间</h4>
      <div class="tm-when">${esc(tmStamp(Date.parse(d.from)))} → ${esc(tmStamp(Date.parse(d.to)))}</div>
      <div class="tm-note">这段时间全仓库没有任何改动。</div>`;
  }
  const t = d.totals;
  return `<h4>两个时刻之间</h4>
    <div class="tm-when">${esc(tmStamp(Date.parse(d.from)))} → ${esc(tmStamp(Date.parse(d.to)))}</div>
    <div class="tm-stat-row">
      <span class="tm-stat">${t.lanes} 个实例变了</span>
      ${t.added ? `<span class="tm-stat add">+${t.added}</span>` : ''}
      ${t.removed ? `<span class="tm-stat del">-${t.removed}</span>` : ''}
      ${t.changed ? `<span class="tm-stat mod">~${t.changed}</span>` : ''}
      ${t.secretChanged ? `<span class="tm-stat mod">${KEYICON} ${t.secretChanged}</span>` : ''}
    </div>
    <div class="tm-diff">
      ${d.lanes.map((l) => `
        <div class="tm-diff-lane">
          <div class="tm-diff-head">
            <b>${esc(l.name)}</b><span class="muted">/ ${esc(l.env)}</span>
            <span class="muted">${esc(l.fromId || '新建')} → ${esc(l.toId)}</span>
          </div>
          <div class="tm-diff-rows">
            ${l.rows.map((r) => `
              <div class="tm-diff-row ${r.kind}">
                <span class="mark">${r.kind === 'add' ? '+' : r.kind === 'del' ? '−' : '~'}</span>
                <span class="k">${esc(r.key)}${r.secret ? ' ' + KEYICON : ''}</span>
                <span class="v">
                  ${r.from !== null ? `<span class="old">${esc(show(r.from))}</span> ` : ''}
                  ${r.to !== null ? `<span class="new">${esc(show(r.to))}</span>` : ''}
                </span>
              </div>`).join('')}
          </div>
        </div>`).join('')}
    </div>`;
}

function closeTimeline() {
  state.tm = null;
  $('#tm-overlay').hidden = true;
}

/** 跳到某个版本（事件流点击、泳道点击都走这里）。 */
function tmFocus(slug, env, id) {
  const tm = state.tm;
  if (!tm) return;
  const lane = tm.lanes.find((l) => l.slug === slug && l.env === env);
  const v = lane && lane.versions.find((x) => x.id === id);
  if (!v) return;
  tm.sel = { slug, env, id };
  tmSetPos((Date.parse(v.at) - tm.fromMs) / tm.span);
  tmUpdate();
}

// ---------------------------------------------------------------- 搜索

function openSearch() {
  state.search.open = true;
  state.search.q = '';
  state.search.items = [];
  state.search.idx = 0;
  state.search.data = null;
  $('#search-overlay').hidden = false;
  $('#cmdk-input').value = '';
  renderSearchResults();
  setTimeout(() => $('#cmdk-input').focus(), 10);
}

function closeSearch() {
  state.search.open = false;
  $('#search-overlay').hidden = true;
}

let searchTimer = null;
function onSearchInput() {
  const q = $('#cmdk-input').value;
  state.search.q = q;
  clearTimeout(searchTimer);
  searchTimer = setTimeout(async () => {
    if (!q.trim()) {
      state.search.data = null;
      state.search.items = [];
      renderSearchResults();
      return;
    }
    try {
      const data = await api('GET', `/api/search?q=${encodeURIComponent(q)}`);
      state.search.data = data;
      state.search.items = [
        ...data.vars.map((v) => ({ kind: 'var', ...v })),
        ...data.components.map((c) => ({ kind: 'comp', ...c })),
      ];
      state.search.idx = 0;
      renderSearchResults();
    } catch (e) { toast(e.message, 'err'); }
  }, 100);
}

function renderSearchResults() {
  const box = $('#cmdk-results');
  const items = state.search.items;
  if (!state.search.q.trim()) {
    box.innerHTML = `<div class="cmdk-empty">
      <div>搜组件名、变量名、密钥名 —— 或者直接说人话：</div>
      <div class="cmdk-examples">
        ${['所有 prod 的密码', '所有 MySQL 账号', '复用的密码', '悬空的密钥', 'redis 地址']
          .map((s) => `<button class="cmdk-ex" data-act="cmdk-example" data-q="${esc(s)}">${esc(s)}</button>`)
          .join('')}
      </div>
      <div style="font-size:11.5px;margin-top:10px">↑↓ 选择 · ↵ 复制 · ⌘↵ 打开详情</div>
    </div>`;
    return;
  }
  if (!items.length) {
    box.innerHTML = `<div class="cmdk-empty">没有匹配 “${esc(state.search.q)}” 的内容<br>
      <span style="font-size:11.5px">试试说「所有 prod 的密码」这种话</span></div>`;
    return;
  }
  const varItems = items.filter((i) => i.kind === 'var');
  const compItems = items.filter((i) => i.kind === 'comp');
  let html = '';
  // 回显「我理解成什么了」—— 让用户知道工具是怎么理解这句话的
  const d = state.search.data;
  if (d && d.intent && d.query) {
    const bits = [];
    if (d.query.roles && d.query.roles.length) {
      const names = { password: '密码', user: '账号', host: '地址', port: '端口' };
      bits.push(d.query.roles.map((r) => names[r] || r).join('/'));
    }
    if (d.query.flags && d.query.flags.includes('reuse')) bits.push('复用了的');
    if (d.query.flags && d.query.flags.includes('dangling')) bits.push('悬空的');
    if (d.query.fields && d.query.fields.envs) bits.push('环境 ' + d.query.fields.envs.join('/'));
    if (bits.length) {
      html += `<div class="cmdk-intent">理解成：<b>${esc(bits.join(' · '))}</b>
        <span class="muted">${varItems.length} 个变量</span></div>`;
    }
  }
  let vi = 0;
  if (varItems.length) {
    html += '<div class="cmdk-group">变量 / 密钥</div>';
    html += varItems.map((v) => {
      const idx = vi++;
      const shown = v.isSecret ? (v.masked || '••••••••') : v.value;
      return `<div class="cmdk-item ${idx === state.search.idx ? 'on' : ''}"
        data-act="cmdk-var" data-idx="${idx}" data-slug="${esc(v.slug)}" data-env="${esc(v.env)}"
        data-key="${esc(v.key)}" data-ref="${esc(v.secretRef || '')}" data-value="${esc(v.value ?? '')}">
        <span class="k">${esc(v.key)}</span>
        <span class="where">${esc(v.component)} / ${esc(v.env)}</span>
        <span class="val ${v.isSecret ? 'secret' : ''}">${esc(shown)}</span>
      </div>`;
    }).join('');
  }
  if (compItems.length) {
    html += '<div class="cmdk-group">组件</div>';
    html += compItems.map((c) => {
      const idx = vi++;
      return `<div class="cmdk-item ${idx === state.search.idx ? 'on' : ''}"
        data-act="cmdk-comp" data-idx="${idx}" data-slug="${esc(c.slug)}">
        <span class="k">${esc(c.name)}</span>
        <span class="where">${esc(c.type || '')} ${esc((c.tags || []).join(' '))}</span>
        <span class="val">${esc((c.envs || []).join(' / '))}</span>
      </div>`;
    }).join('');
  }
  box.innerHTML = html;
}

async function searchCopyOrOpen(item, openDetail) {
  if (item.kind === 'comp') {
    closeSearch();
    openDrawer(item.slug, null);
    return;
  }
  if (openDetail) {
    closeSearch();
    openDrawer(item.slug, item.env);
    return;
  }
  if (item.isSecret && item.secretRef) {
    try {
      const r = await api('POST', '/api/secrets/copy',
        { key: item.secretRef, component: item.component, env: item.env });
      if (r.ok) toast(`${item.key} 已复制`, 'ok');
      else {
        await copyText(r.value || '', `${item.key} `);
      }
    } catch (e) { toast(e.message, 'err'); }
  } else {
    await copyText(item.value || '', `${item.key} `);
  }
}

// ---------------------------------------------------------------- 模态

function openModal(html) {
  state.modal = html;
  $('#modal').innerHTML = html;
  $('#modal-overlay').hidden = false;
}
function closeModal() {
  state.modal = null;
  $('#modal-overlay').hidden = true;
  $('#modal').innerHTML = '';
}

// ---------------------------------------------------------------- 导入向导

function importModal() {
  const s = state.imp;
  const steps = ['选择文件', '归属组件', '解析预览', '密钥处理', '完成'];
  const head = `<div class="modal-head"><h3>导入 .env 文件</h3>
    <span class="muted" style="margin-left:auto">步骤 ${s.step + 1} / 5</span></div>`;
  const stepBar = `<div class="steps">${steps.map((t, i) => `
    <div class="step ${i === s.step ? 'on' : (i < s.step ? 'done' : '')}">${i + 1}. ${t}</div>`).join('')}</div>`;

  let body = '';
  let foot = '';

  if (s.step === 0) {
    body = `<div class="drop" id="drop-zone">
        拖入 .env 文件，或
        <label class="btn" style="cursor:pointer">选择文件<input type="file" id="file-input" multiple hidden></label>
        <div class="muted" style="margin-top:8px;font-size:11.5px">支持 .env / .env.* / docker-compose 的 environment 片段</div>
      </div>
      ${s.files.length ? `<div class="section-title">已选 ${s.files.length} 个文件</div>
        ${s.files.map((f, i) => `<div class="kv-row"><label style="width:auto;flex:1" class="mono">${esc(f.name)}</label>
          <span class="muted">${f.content.split('\n').filter((l) => l.trim() && !l.trim().startsWith('#')).length} 行</span>
          <button class="btn sm danger" data-act="imp-remove" data-i="${i}">移除</button></div>`).join('')}` : ''}`;
    foot = `<button class="btn" data-act="modal-close">取消</button>
      <button class="btn primary" data-act="imp-next" ${s.files.length ? '' : 'disabled'}>下一步</button>`;
  } else if (s.step === 1) {
    body = `<div class="section-title">为每个文件指定组件名与环境</div>
      <table class="grid"><thead><tr><th>文件</th><th>组件名</th><th>环境</th></tr></thead><tbody>
      ${s.previews.map((p, i) => `
        <tr><td class="mono">${esc(p.name)}</td>
          <td><input type="text" data-act="imp-comp" data-i="${i}" value="${esc(p.suggestedComponent)}"></td>
          <td><select data-act="imp-env" data-i="${i}">
            ${['prod', 'dev', 'test', 'staging'].map((e) => `<option value="${e}"
              ${p.suggestedEnv === e ? 'selected' : ''}>${e}</option>`).join('')}
          </select></td></tr>`).join('')}
      </tbody></table>`;
    foot = `<button class="btn" data-act="imp-back">上一步</button>
      <button class="btn primary" data-act="imp-parse">解析并预览</button>`;
  } else if (s.step === 2) {
    body = `<div class="section-title">解析结果</div>
      <table class="grid"><thead><tr><th>文件</th><th>组件 / 环境</th><th>变量</th><th>疑似密钥</th><th>异常</th></tr></thead><tbody>
      ${s.previews.map((p, i) => `<tr>
        <td class="mono">${esc(p.name)}</td>
        <td>${esc(p.component)} / ${esc(p.env)}</td>
        <td class="num">${p.varCount}</td>
        <td>${p.secretKeys.length ? `<span class="badge warn">${p.secretKeys.length}</span>` : '<span class="muted">—</span>'}</td>
        <td>${p.duplicateKeys.length ? `<span class="badge danger">重复 ${p.duplicateKeys.length}</span>` : '<span class="muted">—</span>'}</td>
      </tr>`).join('')}
      </tbody></table>
      <div class="inline-note" style="margin-top:12px">
        同名组件会自动归并为「一个组件 + 多个环境」。已存在的同名组件会合并变量（同名键覆盖）。
      </div>`;
    foot = `<button class="btn" data-act="imp-back">上一步</button>
      <button class="btn primary" data-act="imp-next">下一步</button>`;
  } else if (s.step === 3) {
    body = `<div class="section-title">密钥怎么处理？</div>
      <div class="fmt-list">
        ${[['store', '存到密钥文件', '明文写入你配置的密钥文件，清单里只留 @secret:KEY 引用'],
           ['plain', '保持明文在 .env', '值直接写进清单文件，方便但有被提交到 git 的风险'],
           ['skip', '跳过密钥', '不导入疑似密钥的变量']]
          .map(([v, t, d]) => `<label class="fmt ${s.policy === v ? 'on' : ''}">
            <input type="radio" name="pol" data-act="imp-policy" value="${v}" ${s.policy === v ? 'checked' : ''}>
            <span><span class="t">${t}</span><br><span class="d">${d}</span></span></label>`).join('')}
      </div>
      <div class="section-title">将要移动到密钥文件的变量</div>
      <div class="card card-pad" style="max-height:220px;overflow:auto">
        ${s.previews.flatMap((p) => p.secretKeys.map((k) => `
          <div class="kv-row"><label style="width:auto;flex:1" class="mono">${esc(p.component)} / ${esc(p.env)} / ${esc(k)}</label>
          </div>`)).join('') || '<span class="muted">没有识别到疑似密钥</span>'}
      </div>`;
    foot = `<button class="btn" data-act="imp-back">上一步</button>
      <button class="btn primary" data-act="imp-commit">导入</button>`;
  } else {
    body = `<div class="empty"><b>导入完成</b>
      共 ${s.doneCount || 0} 个组件 / ${s.doneEnv || 0} 个环境 / ${s.doneVars || 0} 个变量
      <div style="margin-top:14px"><button class="btn primary" data-act="imp-finish">查看总览</button></div></div>`;
    foot = '';
  }

  openModal(`${head}<div class="modal-body">${stepBar}${body}</div>
    ${foot ? `<div class="modal-foot">${foot}</div>` : ''}`);
}

async function importParse() {
  const files = state.imp.files;
  const data = await api('POST', '/api/import/parse', { files });
  // API 返回 suggestedComponent/suggestedEnv；统一成本地使用的 component/env
  state.imp.previews = data.previews.map((p) => ({
    ...p,
    component: p.component ?? p.suggestedComponent,
    env: p.env ?? p.suggestedEnv,
  }));
}

async function importCommit() {
  const items = state.imp.previews.map((p) => ({
    component: p.component,
    env: p.env,
    secretPolicy: state.imp.policy,
    vars: p.vars.map((v) => ({ key: v.key, value: v.value })),
  }));
  const res = await api('POST', '/api/import/commit', { items });
  state.imp.doneCount = new Set(res.created.map((c) => c.component)).size;
  state.imp.doneEnv = res.created.length;
  state.imp.doneVars = items.reduce((a, i) => a + i.vars.length, 0);
  state.imp.step = 4;
  await loadComponents();
  importModal();
}

// ---------------------------------------------------------------- 事件

function bindGlobal() {
  document.addEventListener('click', onClick);
  document.addEventListener('input', onInput);
  document.addEventListener('change', onChange);
  document.addEventListener('keydown', onKey);
  document.addEventListener('mouseover', onTopoHover);
  $('#search-trigger').addEventListener('click', openSearch);
  $('#drawer-scrim').addEventListener('click', closeDrawer);
  $('#modal-overlay').addEventListener('click', (e) => {
    if (e.target.id === 'modal-overlay') closeModal();
  });
  $('#cmdk-input').addEventListener('input', onSearchInput);
  $('#patch-from').addEventListener('change', onPatchControl);
  $('#patch-to').addEventListener('change', onPatchControl);
  $('#wb-picker-filter').addEventListener('input', (e) => {
    if (!state.patch) return;
    state.patch.filter = e.target.value;
    renderPatchPicker();
  });

  // 时间机器的标尺：按下拖动 = 连续移动游标。
  // 用 pointer 事件，一次搞定鼠标 / 触控 / 触控笔。
  const ruler = $('#tm-ruler');
  ruler.addEventListener('pointerdown', (e) => {
    if (!state.tm) return;
    state.tm.drag = true;
    ruler.setPointerCapture(e.pointerId);
    tmSetPos(tmPosFromClientX(e.clientX));
    e.preventDefault();
  });
  ruler.addEventListener('pointermove', (e) => {
    if (!state.tm || !state.tm.drag) return;
    tmSetPos(tmPosFromClientX(e.clientX));
  });
  const endDrag = (e) => {
    if (!state.tm) return;
    state.tm.drag = false;
    try { ruler.releasePointerCapture(e.pointerId); } catch { /* 已经松开了 */ }
  };
  ruler.addEventListener('pointerup', endDrag);
  ruler.addEventListener('pointercancel', endDrag);
  // 点到刻度文字上也要能拖
  ruler.addEventListener('mousedown', (e) => e.preventDefault());

  loadAudit();
}

/** 工作台顶部的区间下拉：换了就重算补丁。 */
async function onPatchControl(e) {
  const p = state.patch;
  if (!p) return;
  if (e.target.id === 'patch-from') p.fromId = e.target.value;
  else if (e.target.id === 'patch-to') p.toId = e.target.value;
  else return;
  p.sel = null;
  renderPatchControls();
  await loadPatchPlan();
}

async function loadAudit() {
  const box = $('#audit-list');
  if (!box) return;
  try {
    const data = await api('GET', '/api/audit?limit=60');
    if (!data.items.length) { box.innerHTML = '<span class="muted">还没有变更记录</span>'; return; }
    box.innerHTML = `<table class="grid"><tbody>${data.items.map((r) => `
      <tr><td class="muted nowrap">${esc((r.ts || '').slice(5, 16).replace('T', ' '))}</td>
        <td>${esc(r.action)}</td><td>${esc(r.component || '')}</td>
        <td class="muted">${esc(r.env || '')} ${esc(r.key || '')}</td></tr>`).join('')}
      </tbody></table>`;
  } catch {
    box.innerHTML = '<span class="muted">读取失败</span>';
  }
}

async function loadHistoryStats() {
  const box = $('#history-stats');
  if (!box) return;
  try {
    const s = await api('GET', '/api/history/stats');
    box.innerHTML = `
      <div class="kv-row"><label>快照版本</label><span class="mono">${s.versions} 版 / ${s.envs} 个环境</span></div>
      <div class="kv-row"><label>密钥副本</label><span class="mono">${s.secretVersions} 份</span></div>
      <div class="kv-row"><label>存放位置</label><span class="mono" style="font-size:11px">${esc(s.dir)}</span></div>
      <div class="kv-row"><label>密码副本</label><span class="mono" style="font-size:11px">${esc(s.secretDir)}</span></div>
      <div class="muted" style="font-size:11.5px;margin-top:8px">
        环境快照里只有 <span class="mono">@secret:KEY</span> 引用；密码旧值单独存在第二个目录，可整目录删除。</div>`;
  } catch {
    box.innerHTML = '<span class="muted">读取失败</span>';
  }
}

/**
 * 密钥文件的行级结构。
 *
 * 为什么要有这个：用户的密钥文件是他自己的文件，注释、顺序、格式都是他的。
 * 工具改它的时候必须**只动命中的那一行** —— 而「只动了一行」这件事，
 * 光靠承诺没用，得让人看得见。
 *
 * 这里只显示结构：哪一行是注释、哪一行是键。**值一个都不显示**（连注释正文都不给）。
 */
async function loadSecretFile() {
  const box = $('#secret-file-view');
  if (!box) return;
  try {
    const s = await api('GET', '/api/secrets/structure');
    if (!s.ok) {
      box.innerHTML = `<span class="badge danger">${esc(s.message || '读不了')}</span>`;
      return;
    }
    if (!s.lines.length) {
      box.innerHTML = '<span class="muted">文件是空的</span>';
      return;
    }
    const kindLabel = { comment: '注释', kv: '键', blank: '空行', bare: '裸值', other: '其它' };
    const rows = s.lines.map((l) => `<div class="sfl-line">
        <span class="sfl-no">${l.line}</span>
        <span class="sfl-kind ${esc(l.kind)}">${esc(kindLabel[l.kind] || l.kind)}</span>
        ${l.key ? `<span class="mono sfl-key">${esc(l.key)}</span>
          <span class="sfl-mask">${esc(l.mask || '')}</span>` : ''}
      </div>`).join('');
    box.innerHTML = `
      <div class="sfl-sum">
        <span class="badge">${s.lines.length} 行</span>
        <span class="badge">${s.keys || 0} 个键</span>
        <span class="badge">${s.comments || 0} 行注释</span>
        <span class="muted">改密钥时只替换命中的那一行 —— 注释、顺序、格式都不动</span>
      </div>
      <div class="sfl">${rows}</div>`;
  } catch {
    box.innerHTML = '<span class="muted">读取失败</span>';
  }
}

async function onClick(e) {
  const nav = e.target.closest('[data-view]');
  if (nav) {
    state.view = nav.dataset.view;
    render();
    if (state.view === 'settings') { loadAudit(); loadHistoryStats(); loadSecretFile(); }
    if (state.view === 'credentials') loadCredentials();
    if (state.view === 'lifeline') loadLifelineKeys();
    if (state.view === 'matrix') loadMatrix();
    if (state.view === 'drift') loadDrift();
    if (state.view === 'doctor') loadDoctor();
    if (state.view === 'diff' && !state.diff.rows) await runDiff();
    return;
  }

  const el = e.target.closest('[data-act]');
  if (!el) return;
  const act = el.dataset.act;

  // 复选框类：交给 change 事件
  if (['row-select', 'select-all', 'exp-pick', 'diff-only', 'diff-resolve',
       'exp-secrets', 'imp-policy', 'drawer-edit-secret', 'ef-secret', 'rb-secrets'].includes(act)) return;

  // 生命线的变量输入框：点一下就把清单摊开
  if (act === 'lf-q') {
    state.lf.menuOpen = true;
    renderLfMenu();
    return;
  }

  switch (act) {
    case 'theme-toggle': {
      state.theme = state.theme === 'dark' ? 'light' : 'dark';
      localStorage.setItem('mw_theme', state.theme);
      applyTheme();
      return;
    }
    case 'sort': {
      const k = el.dataset.key;
      state.sort = state.sort.key === k
        ? { key: k, dir: -state.sort.dir } : { key: k, dir: 1 };
      render();
      return;
    }
    case 'filter-open': {
      openFilterPopover(el);
      return;
    }
    case 'filter-clear': {
      state.filters = { type: null, tag: null, env: null, status: null, q: '' };
      render();
      return;
    }
    case 'row-open': {
      if (e.target.type === 'checkbox') return;
      openDrawer(el.dataset.slug, el.dataset.env);
      return;
    }
    case 'status-diff': {
      // 点胶囊 —— 差异台从右边滑出来，表格还在
      openBench(el.dataset.slug, el.dataset.env);
      return;
    }
    case 'bench-close': {
      closeBench();
      return;
    }
    case 'bench-add': {
      const g = state.gap;
      if (!g) return;
      const key = el.dataset.key;
      const box = el.closest('.bi');
      const input = box && box.querySelector('.bi-in');
      const val = input ? input.value : benchValueOf(g, key);
      if (g.pending.adds.has(key)) g.pending.adds.delete(key);
      else g.pending.adds.set(key, val);
      renderBench();
      return;
    }
    case 'bench-overwrite': {
      const g = state.gap;
      if (!g) return;
      g.pending.overwrites.add(el.dataset.key);
      renderBench();
      return;
    }
    case 'bench-remove': {
      const g = state.gap;
      if (!g) return;
      const key = el.dataset.key;
      if (g.pending.removes.has(key)) g.pending.removes.delete(key);
      else g.pending.removes.add(key);
      renderBench();
      return;
    }
    case 'bench-reset': {
      const g = state.gap;
      if (!g) return;
      g.pending.adds.clear();
      g.pending.overwrites.clear();
      g.pending.removes.clear();
      renderBench();
      return;
    }
    case 'bench-apply': {
      await applyBench();
      return;
    }
    // ------------------------------------------------ 生命线
    case 'lf-pick': {
      const key = el.dataset.key;
      state.lf.menuOpen = false;
      if (!key) return;
      await openLifeline(key);
      return;
    }
    case 'lf-clear': {
      state.lf.key = null;
      state.lf.q = '';
      state.lf.data = null;
      state.lf.node = null;
      state.lf.menuOpen = false;
      render();
      return;
    }
    case 'lf-node': {
      const { slug, env } = el.dataset;
      const idx = Number(el.dataset.idx);
      const cur = state.lf.node;
      state.lf.node = (cur && cur.slug === slug && cur.env === env && cur.idx === idx)
        ? null : { slug, env, idx };
      render();
      return;
    }
    case 'lf-only-changed': {
      state.lf.onlyChanged = !state.lf.onlyChanged;
      render();
      return;
    }
    case 'lf-open': {
      const { slug, env } = el.dataset;
      if (!slug || !env) return;
      await openDrawer(slug, env);
      return;
    }
    case 'lf-mode': {
      state.lf.mode = el.dataset.mode === 'matrix' ? 'matrix' : 'one';
      if (state.lf.mode === 'matrix' && !state.vm) loadVarMatrix();
      else render();
      return;
    }
    case 'vm-filter': {
      state.vmFilter = el.dataset.filter || 'all';
      render();
      return;
    }
    case 'vm-open-lf': {
      const key = el.dataset.key;
      if (!key) return;
      await openLifeline(key);
      return;
    }
    // ------------------------------------------------ 拓扑
    case 'ov-jump-gap': {
      // 点「缺变量」→ 只看有缺口的组件
      state.filters = { ...state.filters, status: 'gap' };
      render();
      return;
    }
    case 'ov-jump-outdated': {
      state.filters = { ...state.filters, status: 'outdated' };
      render();
      return;
    }
    case 'ov-mode': {
      state.ovMode = el.dataset.mode || 'list';
      state.topoSel = null;
      state.topoImpact = null;
      if (state.ovMode === 'topo' && !state.topo) await loadTopology();
      render();
      return;
    }
    case 'topo-node': {
      const slug = el.dataset.slug;
      state.topoSel = { kind: 'node', slug };
      state.topoImpact = null;
      render();
      return;
    }
    case 'topo-edge': {
      const key = el.dataset.key;
      state.topoSel = { kind: 'edge', key };
      state.topoImpact = null;
      render();
      return;
    }
    case 'topo-var': {
      await loadTopoImpact(el.dataset.slug, el.dataset.env, el.dataset.key);
      return;
    }
    // ------------------------------------------------ 落差矩阵
    case 'drift-pair': {
      await openDriftPair(el.dataset.a, el.dataset.b);
      return;
    }
    case 'drift-close': {
      state.driftPair = null;
      state.driftDetail = null;
      render();
      return;
    }
    // ------------------------------------------------ 自上次以来
    case 'seen-toggle': {
      state.seenOpen = !state.seenOpen;
      render();
      return;
    }
    case 'seen-mark': {
      try {
        state.seen = await api('POST', '/api/seen', {});
        state.seenOpen = false;
        toast('记下了 —— 下次进来就知道改了哪些', 'ok');
      } catch (e) { toast(e.message, 'err'); }
      render();
      return;
    }
    case 'seen-open': {
      const { slug, env } = el.dataset;
      if (!slug || !env) return;
      await openDrawer(slug, env);
      return;
    }
    case 'sel-clear': {
      state.selected.clear();
      render();
      renderSelectionBar();
      return;
    }
    case 'sel-export': {
      state.exp.items = [...state.selected].map((k) => {
        const [slug, env] = k.split('::');
        return { slug, env };
      });
      state.view = 'export';
      render();
      return;
    }
    case 'exp-all': {
      state.exp.items = state.rows.map((r) => ({ slug: r.slug, env: r.env }));
      render();
      return;
    }
    case 'exp-none': {
      state.exp.items = [];
      render();
      return;
    }
    case 'exp-fmt': {
      state.exp.format = el.value;
      state.exp.preview = null;
      render();
      return;
    }
    case 'exp-preview': {
      await doExport(false);
      return;
    }
    case 'exp-run': {
      await doExport(true);
      return;
    }
    case 'diff-slug': return;
    case 'diff-swap': {
      const t = state.diff.a; state.diff.a = state.diff.b; state.diff.b = t;
      state.diff.rows = null;
      render();
      await runDiff();
      return;
    }
    case 'diff-run': await runDiff(); return;
    case 'diff-expand': {
      state.diff.expanded = true;
      render();
      return;
    }
    case 'diff-export': {
      await exportDiff();
      return;
    }
    case 'drawer-close': closeDrawer(); return;
    case 'drawer-env': {
      await openDrawer(state.drawer.slug, el.dataset.env);
      return;
    }
    case 'drawer-copy': {
      await drawerCopy(el.dataset.key, el.dataset.ref);
      return;
    }
    case 'drawer-reveal': {
      await drawerReveal(el.dataset.key, el.dataset.ref);
      return;
    }
    case 'drawer-edit': {
      const v = state.drawerVars.find((x) => x.key === el.dataset.key);
      state.editing = {
        key: v.key,
        draft: v.isSecret ? '' : (v.value || ''),
        secret: v.isSecret,
        originalSecret: v.isSecret,
      };
      renderDrawer();
      const inp = $('.vars input.cell');
      if (inp) { inp.focus(); inp.select(); }
      return;
    }
    case 'drawer-edit-cancel': {
      state.editing = null;
      renderDrawer();
      return;
    }
    case 'drawer-edit-save': {
      await drawerSave();
      return;
    }
    case 'drawer-add': {
      const key = prompt('变量名');
      if (!key) return;
      const value = prompt('值') || '';
      await api('PATCH',
        `/api/components/${encodeURIComponent(state.drawer.slug)}/envs/${encodeURIComponent(state.drawer.env)}`,
        { key, value });
      await refreshDrawerVars();
      return;
    }
    case 'drawer-del': {
      if (!confirm(`删除变量 ${el.dataset.key}？`)) return;
      await api('DELETE',
        `/api/components/${encodeURIComponent(state.drawer.slug)}/envs/${encodeURIComponent(state.drawer.env)}/vars/${encodeURIComponent(el.dataset.key)}`);
      await refreshDrawerVars();
      return;
    }
    case 'drawer-copyall': {
      const text = state.drawerVars.map((v) => `${v.key}=${v.value ?? `@secret:${v.secretRef}`}`).join('\n');
      await copyText(text, '变量表');
      return;
    }
    // ---------------------------------------------------------- 变更历史
    case 'hist-toggle': {
      // 点历史里的某一条 → 就地展开这一版改了什么（不走别处）
      const id = el.dataset.id;
      if (state.drawerHistDiff && state.drawerHistDiff.id === id) {
        state.drawerHistDiff = null;
        renderDrawer();
        return;
      }
      state.drawerHistDiff = { id, loading: true, data: null, error: null };
      renderDrawer();
      try {
        const d = await api('GET',
          `/api/components/${encodeURIComponent(state.drawer.slug)}/envs/${encodeURIComponent(state.drawer.env)}` +
          `/versions/${encodeURIComponent(id)}/diff`);
        if (!state.drawerHistDiff || state.drawerHistDiff.id !== id) return;
        state.drawerHistDiff.loading = false;
        state.drawerHistDiff.data = d;
      } catch (e) {
        if (!state.drawerHistDiff || state.drawerHistDiff.id !== id) return;
        state.drawerHistDiff.loading = false;
        state.drawerHistDiff.error = e.message || '算不出来';
      }
      renderDrawer();
      return;
    }
    case 'hist-open': {
      const id = el.dataset.id;
      try {
        const v = await api('GET',
          `/api/components/${encodeURIComponent(state.drawer.slug)}/envs/${encodeURIComponent(state.drawer.env)}/versions/${encodeURIComponent(id)}`);
        state.drawerVersion = id;
        state.drawerVersionVars = v.vars;
        state.drawerVersionDiff = null;
        state.revealedHist = {};
        renderDrawer();
      } catch (e) { toast(e.message, 'err'); }
      return;
    }
    case 'hist-close': {
      state.drawerVersion = null;
      state.drawerVersionVars = null;
      state.drawerVersionDiff = null;
      state.revealedHist = {};
      renderDrawer();
      return;
    }
    case 'hist-diff': {
      try {
        const d = await api('GET',
          `/api/components/${encodeURIComponent(state.drawer.slug)}/envs/${encodeURIComponent(state.drawer.env)}` +
          `/versions/diff?from=${encodeURIComponent(el.dataset.prev)}&to=${encodeURIComponent(el.dataset.id)}`);
        state.drawerVersionDiff = d;
        renderDrawer();
      } catch (e) { toast(e.message, 'err'); }
      return;
    }
    case 'hist-rollback': {
      await openRollback(el.dataset.id);
      return;
    }
    case 'rb-cancel': {
      state.rollback = null;
      renderDrawer();
      return;
    }
    case 'rb-apply': {
      await applyRollback();
      return;
    }
    case 'hist-reveal': {
      const { key } = el.dataset;
      const ref = el.dataset.ref;
      if (!ref) return;
      try {
        const r = await api('POST', '/api/secrets/history/reveal', {
          slug: state.drawer.slug, env: state.drawer.env, id: state.drawerVersion, key: ref,
        });
        state.revealedHist = { ...(state.revealedHist || {}), [key]: r.value };
        renderDrawer();
        setTimeout(() => {
          if (state.revealedHist && state.revealedHist[key]) {
            delete state.revealedHist[key];
            if (state.drawer) renderDrawer();
          }
        }, 30000);
      } catch (e) { toast(e.message, 'err'); }
      return;
    }
    // ---------------------------------------------------------- 上游版本
    case 'upstream-check': {
      await checkUpstream();
      return;
    }
    // ---------------------------------------------------------- 跨环境补丁
    case 'patch-open': {      const { slug, env, id } = el.dataset;
      try {
        await openPatch(slug, env, id || null);
      } catch (e) { toast(e.message, 'err'); }
      return;
    }
    case 'patch-close': {
      closePatch();
      return;
    }
    case 'patch-resolve': {
      const p = state.patch;
      if (!p) return;
      const { slug, env, key, res } = el.dataset;
      const tk = tkey(slug, env);
      if (!p.resolutions[tk]) p.resolutions[tk] = {};
      p.resolutions[tk][key] = res;
      renderPatchPanel();
      return;
    }
    case 'patch-cell': {
      const p = state.patch;
      if (!p) return;
      const { slug, env, key } = el.dataset;
      const same = p.sel && p.sel.key === key && p.sel.slug === slug && p.sel.env === env;
      p.sel = same ? null : { slug, env, key };
      renderPatchPanel();
      return;
    }
    case 'patch-target-add': {
      const p = state.patch;
      if (!p) return;
      p.pickerOpen = !p.pickerOpen;
      renderPatchControls();
      if (p.pickerOpen) {
        const i = $('#wb-picker-filter');
        if (i) { i.value = ''; i.focus(); }
      }
      return;
    }
    case 'patch-target-close': {
      const p = state.patch;
      if (!p) return;
      p.pickerOpen = false;
      renderPatchControls();
      return;
    }
    case 'patch-target-toggle': {
      const p = state.patch;
      if (!p) return;
      const { slug, env } = el.dataset;
      const i = p.targets.findIndex((t) => t.slug === slug && t.env === env);
      if (i >= 0) {
        p.targets.splice(i, 1);
        delete p.resolutions[tkey(slug, env)];
      } else {
        p.targets.push({ slug, env });
      }
      p.sel = null;
      renderPatchControls();
      await loadPatchPlan();
      return;
    }
    case 'patch-target-del': {
      const p = state.patch;
      if (!p) return;
      const { slug, env } = el.dataset;
      p.targets = p.targets.filter((t) => !(t.slug === slug && t.env === env));
      delete p.resolutions[tkey(slug, env)];
      p.sel = null;
      renderPatchControls();
      await loadPatchPlan();
      return;
    }
    case 'patch-bulk': {
      const p = state.patch;
      if (!p) return;
      p.defaultResolution = el.dataset.res || null;
      renderPatchControls();
      renderPatchPanel();
      return;
    }
    case 'patch-apply': {
      await applyPatchNow();
      return;
    }
    // ---------------------------------------------------------- 密钥改名
    case 'sec-rename': {
      const key = el.dataset.key;
      state.creds.renaming = { from: key, to: '' };
      render();
      const input = $('#sec-rename-input');
      if (input) input.focus();
      return;
    }
    case 'sec-rename-cancel': {
      state.creds.renaming = null;
      render();
      return;
    }
    case 'sec-rename-ok': {
      const r = state.creds.renaming;
      const input = $('#sec-rename-input');
      const to = input ? input.value.trim() : '';
      if (!r) return;
      if (!to) { toast('新名字不能为空', 'warn'); return; }
      if (to === r.from) { toast('新旧名字一样', 'warn'); return; }
      try {
        const res = await api('POST', '/api/secrets/rename', { from: r.from, to });
        state.creds.renaming = null;
        toast(`${r.from} 已改名为 ${to}（${res.affected.length} 处引用一并更新）`, 'ok');
        await loadCredentials();
      } catch (e) { toast(e.message, 'err'); }
      return;
    }
    // ---------------------------------------------------------- 体检
    case 'doctor-reload': {
      await loadDoctor();
      toast('体检完成', 'ok');
      return;
    }
    case 'doc-go': {
      const { slug, env } = el.dataset;
      await openDrawer(slug, env);
      return;
    }
    // ---------------------------------------------------------- 覆盖矩阵
    case 'mx-cell': {
      const { slug, env } = el.dataset;
      await openDrawer(slug, env);
      return;
    }
    case 'mx-comp': {
      // 点组件名 → 只高亮这一行（不跳走，矩阵是整体的）
      const slug = el.dataset.slug;
      state.mxFocus.slug = state.mxFocus.slug === slug ? null : slug;
      render();
      return;
    }
    case 'mx-env': {
      // 点环境名 → 只高亮这一列
      const env = el.dataset.env;
      state.mxFocus.env = state.mxFocus.env === env ? null : env;
      render();
      return;
    }
    case 'mx-toggle-gaps': {
      state.matrixOnlyGaps = !state.matrixOnlyGaps;
      render();
      return;
    }
    // ---------------------------------------------------------- 时间机器
    case 'tm-open': {
      await openTimeline();
      return;
    }
    case 'tm-close': {
      closeTimeline();
      return;
    }
    case 'tm-pin': {
      await tmPin();
      return;
    }
    case 'tm-node':
    case 'tm-event': {
      tmFocus(el.dataset.slug, el.dataset.env, el.dataset.id);
      return;
    }
    case 'tm-show': {
      const { slug, env, id } = el.dataset;
      closeTimeline();
      await openDrawer(slug, env);
      await showVersion(slug, env, id);
      return;
    }
    case 'schema-save': {      const ver = $('#schema-ver');
      const note = $('#schema-note');
      try {
        await api('PATCH',
          `/api/components/${encodeURIComponent(state.drawer.slug)}/envs/${encodeURIComponent(state.drawer.env)}/schema`,
          { schema: ver ? ver.value : '', note: note ? note.value : '' });
        await loadDrawerHistory();
        toast('已记录', 'ok');
      } catch (e) { toast(e.message, 'err'); }
      return;
    }
    case 'drawer-export': {
      state.exp.items = [{ slug: state.drawer.slug, env: state.drawer.env }];
      state.view = 'export';
      closeDrawer();
      render();
      return;
    }
    case 'drawer-meta': {
      state.editingMeta = true;
      renderDrawer();
      const first = $('#mf-version');
      if (first) first.focus();
      return;
    }
    case 'drawer-meta-cancel': {
      state.editingMeta = false;
      renderDrawer();
      return;
    }
    case 'drawer-meta-save': {
      const val = (sel) => {
        const el = $(sel);
        return el ? el.value.trim() : '';
      };
      const splitList = (s) => s.split(',').map((x) => x.trim()).filter(Boolean);
      const slug = encodeURIComponent(state.drawer.slug);
      const env = encodeURIComponent(state.drawer.env);
      try {
        // 实例级：版本 / 镜像 / 端口 / 备注
        await api('PATCH', `/api/components/${slug}/envs/${env}/instance`, {
          version: val('#mf-version'),
          image: val('#mf-image'),
          ports: splitList(val('#mf-ports')),
          notes: val('#mf-notes'),
        });
        // 组件级：类型 / 标签
        await api('PATCH', `/api/components/${slug}`, {
          type: val('#mf-type'),
          tags: splitList(val('#mf-tags')),
        });
        state.editingMeta = false;
        await openDrawer(state.drawer.slug, state.drawer.env);
        await loadComponents();
        render();
        toast('元数据已保存', 'ok');
      } catch (e) { toast(e.message, 'err'); }
      return;
    }
    case 'cmdk-example': {
      const q = el.dataset.q;
      $('#cmdk-input').value = q;
      onSearchInput();
      return;
    }
    case 'cmdk-var': {      const item = state.search.items[Number(el.dataset.idx)];
      await searchCopyOrOpen(item, e.metaKey || e.ctrlKey);
      return;
    }
    case 'cmdk-comp': {
      const item = state.search.items[Number(el.dataset.idx)];
      await searchCopyOrOpen(item, true);
      return;
    }
    case 'import-open': {
      state.imp = { step: 0, files: [], previews: [], policy: 'store' };
      importModal();
      return;
    }
    case 'modal-close': closeModal(); return;
    case 'imp-next': {
      if (state.imp.step === 0) {
        try { await importParse(); } catch (err) { toast(err.message, 'err'); return; }
        state.imp.step = 1;
      } else if (state.imp.step === 1) {
        state.imp.step = 2;
      } else if (state.imp.step === 2) {
        state.imp.step = 3;
      }
      importModal();
      return;
    }
    case 'imp-back': {
      state.imp.step = Math.max(0, state.imp.step - 1);
      importModal();
      return;
    }
    case 'imp-parse': {
      state.imp.step = 2;
      importModal();
      return;
    }
    case 'imp-commit': {
      try { await importCommit(); } catch (err) { toast(err.message, 'err'); }
      return;
    }
    case 'imp-finish': {
      closeModal();
      state.view = 'overview';
      render();
      return;
    }
    case 'imp-remove': {
      state.imp.files.splice(Number(el.dataset.i), 1);
      importModal();
      return;
    }
    case 'audit-clear': {
      if (!confirm('清空全部变更历史？')) return;
      await api('POST', '/api/audit/clear');
      loadAudit();
      return;
    }
    case 'history-clear': {
      if (!confirm('清空全部变更历史？\n\n包括密码旧值副本，会一起删掉，删了就查不到「上次密码是多少」了。')) return;
      await api('POST', '/api/history/clear', {});
      await loadHistoryStats();
      toast('已清空', 'ok');
      return;
    }
    // ---------------------------------------------------------- 凭据台账
    case 'cred-new': {
      openEntryForm();
      return;
    }
    case 'cred-edit': {
      openEntryForm(el.dataset.slug, el.dataset.env, el.dataset.label);
      return;
    }
    case 'ef-save': {
      await saveEntry();
      return;
    }
    case 'cred-del': {
      const { slug, env, label } = el.dataset;
      const dropVars = confirm(
        `删除连接条目「${label}」？\n\n` +
        '确定 = 连同它引用的环境变量一起删掉；\n取消 = 只删条目，变量保留在 env 里。');
      try {
        await api('DELETE',
          `/api/components/${encodeURIComponent(slug)}/envs/${encodeURIComponent(env)}/entries/${encodeURIComponent(label)}`,
          { dropVars });
        await loadCredentials();
        await loadComponents();
        toast('已删除', 'ok');
      } catch (e) { toast(e.message, 'err'); }
      return;
    }
    case 'cred-uri': {
      const it = state.creds.items.find((x) =>
        x.slug === el.dataset.slug && x.env === el.dataset.env && x.label === el.dataset.label);
      if (!it) return;
      let pwd = '';
      if (it.password.isSecret && it.password.ref) {
        try {
          const r = await api('POST', '/api/secrets/reveal', { key: it.password.ref });
          pwd = r.values[it.password.ref] ?? '';
        } catch (e) { toast(e.message, 'err'); return; }
      }
      const scheme = it.scheme || 'x';
      const auth = it.user.value ? `${it.user.value}${pwd ? `:${pwd}` : ''}@` : '';
      const uri = `${scheme}://${auth}${it.host.value || ''}${it.port.value ? `:${it.port.value}` : ''}`;
      await copyText(uri, '连接串');
      return;
    }
    case 'cred-reveal': {
      const it = state.creds.items.find((x) =>
        x.slug === el.dataset.slug && x.env === el.dataset.env && x.label === el.dataset.label);
      if (!it || !it.password.ref) return;
      const k = `${it.slug}::${it.env}::${it.label}`;
      try {
        const r = await api('POST', '/api/secrets/reveal', { key: it.password.ref });
        const v = r.values[it.password.ref];
        if (v === undefined) { toast('密钥不存在', 'err'); return; }
        state.creds.revealed = { ...(state.creds.revealed || {}), [k]: v };
        render();
        setTimeout(() => {
          if (state.creds.revealed && state.creds.revealed[k]) {
            delete state.creds.revealed[k];
            if (state.view === 'credentials') render();
          }
        }, 30000);
      } catch (e) { toast(e.message, 'err'); }
      return;
    }
    case 'comp-new': {
      openModal(`
        <div class="modal-head"><h3>新建组件</h3></div>
        <div class="modal-body">
          <div class="form-grid">
            <label class="full">组件名
              <input type="text" data-act="cf-name" placeholder="redis / kafka / 某某网关">
            </label>
            <label>类型
              <input type="text" data-act="cf-type" placeholder="cache / db / queue">
            </label>
            <label>标签
              <input type="text" data-act="cf-tags" placeholder="核心,基础设施">
            </label>
            <label class="full">备注
              <input type="text" data-act="cf-notes" placeholder="选填">
            </label>
          </div>
          <div class="inline-note" style="margin-top:10px">
            建好之后去「凭据」页记录连接地址和账号密码。</div>
        </div>
        <div class="modal-foot">
          <button class="btn" data-act="modal-close">取消</button>
          <button class="btn primary" data-act="cf-save">创建</button>
        </div>`);
      return;
    }
    case 'cf-save': {
      const name = ($('#cf-name') || {}).value;
      if (!name || !name.trim()) { toast('组件名不能为空', 'err'); return; }
      const type = (($('#cf-type') || {}).value || '').trim();
      const tags = (($('#cf-tags') || {}).value || '').split(/[,，]/).map((s) => s.trim()).filter(Boolean);
      const notes = (($('#cf-notes') || {}).value || '').trim();
      try {
        await api('POST', '/api/components', { name: name.trim(), type, tags, notes });
        closeModal();
        await loadComponents();
        toast(`已创建 ${name.trim()}`, 'ok');
        state.view = 'credentials';
        render();
        await loadCredentials();
      } catch (e) { toast(e.message, 'err'); }
      return;
    }
    default:
  }
}

function onInput(e) {
  const el = e.target.closest('[data-act]');
  if (!el) return;
  const act = el.dataset.act;
  if (act === 'filter-q') {
    state.filters.q = el.value;
    clearTimeout(onInput._t);
    onInput._t = setTimeout(() => render(), 160);
  }
  if (act === 'cred-q') {
    state.creds.q = el.value;
    clearTimeout(onInput._t2);
    onInput._t2 = setTimeout(() => render(), 160);
  }
  if (act === 'imp-comp') {
    state.imp.previews[Number(el.dataset.i)].component = el.value;
  }
  if (act === 'drawer-edit-input' && state.editing) {
    state.editing.draft = el.value;
  }
  if (act === 'bench-input' && state.gap) {
    // 先记着，别急着重画 —— 一重画光标就没了
    state.gap.drafts.set(el.dataset.key, el.value);
  }
  if (act === 'lf-q') {
    state.lf.q = el.value;
    state.lf.menuOpen = true;
    // 清单是就地更新的 —— 不重画整页，光标才不会跳
    renderLfMenu();
  }
  const f = state.creds.form;
  if (f) {
    const map = {
      'ef-label': 'label', 'ef-host': 'host', 'ef-port': 'port',
      'ef-user': 'user', 'ef-password': 'password', 'ef-notes': 'notes',
    };
    if (map[act]) {
      f[map[act]] = el.value;
      updateEntryPreview();
    }
  }
}

async function onChange(e) {
  const el = e.target.closest('[data-act]');
  if (!el) return;
  const act = el.dataset.act;
  switch (act) {
    case 'row-select': {
      if (el.checked) state.selected.add(el.dataset.key);
      else state.selected.delete(el.dataset.key);
      render();
      renderSelectionBar();
      return;
    }
    case 'select-all': {
      const rows = visibleRows();
      if (el.checked) rows.forEach((r) => state.selected.add(rowKey(r)));
      else rows.forEach((r) => state.selected.delete(rowKey(r)));
      render();
      renderSelectionBar();
      return;
    }
    case 'exp-pick': {
      const k = `${el.dataset.slug}::${el.dataset.env}`;
      const idx = state.exp.items.findIndex((i) => `${i.slug}::${i.env}` === k);
      if (el.checked && idx < 0) state.exp.items.push({ slug: el.dataset.slug, env: el.dataset.env });
      if (!el.checked && idx >= 0) state.exp.items.splice(idx, 1);
      render();
      return;
    }
    case 'exp-secrets': {
      state.exp.includeSecrets = el.checked;
      if (el.checked) {
        const n = state.exp.items.reduce((acc, it) => {
          const row = state.rows.find((r) => r.slug === it.slug && r.env === it.env);
          return acc + (row ? row.secretCount : 0);
        }, 0);
        if (!confirm(`将把 ${n} 个密钥的明文写入导出文件。\n请确认文件不会被提交到 git 或放进云同步目录。\n\n继续？`)) {
          el.checked = false;
          state.exp.includeSecrets = false;
        }
      }
      render();
      return;
    }
    case 'exp-fmt': {
      state.exp.format = el.value;
      state.exp.preview = null;
      render();
      return;
    }
    case 'diff-only': {
      state.diff.onlyDiff = el.checked;
      render();
      return;
    }
    case 'rb-secrets': {
      if (!state.rollback) return;
      state.rollback.skipSecrets = el.checked;
      renderDrawer();
      return;
    }
    case 'diff-resolve': {
      state.diff.resolve = el.checked;
      render();
      // 已经对比过一次的话，改了比较方式就自动重跑
      if (state.diff.rows) await runDiff();
      return;
    }
    case 'diff-slug': {
      state.diff.slug = el.value;
      state.diff.rows = null;
      state.diff.a = null; state.diff.b = null;
      render();
      await runDiff();
      return;
    }
    case 'diff-a': {
      state.diff.a = el.value;
      if (state.diff.b === el.value) {
        const other = [...new Set(state.rows.filter((r) => r.slug === state.diff.slug).map((r) => r.env))]
          .find((e) => e !== el.value);
        state.diff.b = other || null;
      }
      state.diff.rows = null;
      render();
      await runDiff();
      return;
    }
    case 'diff-b': {
      state.diff.b = el.value;
      state.diff.rows = null;
      render();
      await runDiff();
      return;
    }
    case 'imp-policy': {
      state.imp.policy = el.value;
      importModal();
      return;
    }
    case 'theme-set': {
      state.theme = el.value;
      localStorage.setItem('mw_theme', state.theme);
      applyTheme();
      return;
    }
    // ---------------------------------------------------------- 凭据台账
    case 'ef-comp': {
      state.creds.form.slug = el.value;
      updateEntryPreview();
      return;
    }
    case 'ef-env': {
      state.creds.form.env = el.value;
      updateEntryPreview();
      return;
    }
    case 'ef-scheme': {
      state.creds.form.scheme = el.value;
      updateEntryPreview();
      return;
    }
    case 'ef-secret': {
      state.creds.form.secret = el.checked;
      updateEntryPreview();
      return;
    }
    case 'drawer-edit-secret': {
      if (state.editing) state.editing.secret = el.checked;
      return;
    }
    default:
  }
}

function onKey(e) {
  // 全局快捷键
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    state.search.open ? closeSearch() : openSearch();
    return;
  }
  if (e.key === 'Escape') {
    if (state.tm) { closeTimeline(); return; }
    if (state.patch) { closePatch(); return; }
    if (state.search.open) { closeSearch(); return; }
    if (state.modal) { closeModal(); return; }
    if (state.lf.menuOpen) { state.lf.menuOpen = false; renderLfMenu(); return; }
    if (state.gap) { closeBench(); return; }
    if (state.drawer) { closeDrawer(); return; }
    closeFilterPopover();
    return;
  }
  // 生命线：输入变量名，回车直接看它
  if (state.view === 'lifeline' && e.key === 'Enter' && e.target && e.target.id === 'lf-q') {
    e.preventDefault();
    const q = state.lf.q.trim();
    if (!q) return;
    const low = q.toLowerCase();
    const hit = state.lf.keys.find((k) => k.key.toLowerCase() === low)
      || state.lf.keys.find((k) => k.key.toLowerCase().includes(low));
    openLifeline(hit ? hit.key : q);
    return;
  }
  // 时间机器：方向键跳改动，Home/End 跳两端
  if (state.tm) {
    if (e.key === 'ArrowLeft') { e.preventDefault(); tmStep(-1); return; }
    if (e.key === 'ArrowRight') { e.preventDefault(); tmStep(1); return; }
    if (e.key === 'Home') { e.preventDefault(); tmSetPos(0); return; }
    if (e.key === 'End') { e.preventDefault(); tmSetPos(1); return; }
  }
  // 工作台里：Ctrl/⌘+Enter 直接应用
  if (state.patch && e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
    e.preventDefault();
    const btn = $('#patch-apply');
    if (btn && !btn.disabled) applyPatchNow();
    return;
  }
  if (state.search.open) {
    const n = state.search.items.length;
    if (e.key === 'ArrowDown' && n) {
      e.preventDefault();
      state.search.idx = (state.search.idx + 1) % n;
      renderSearchResults();
    } else if (e.key === 'ArrowUp' && n) {
      e.preventDefault();
      state.search.idx = (state.search.idx - 1 + n) % n;
      renderSearchResults();
    } else if (e.key === 'Enter' && n) {
      e.preventDefault();
      const item = state.search.items[state.search.idx];
      searchCopyOrOpen(item, e.metaKey || e.ctrlKey);
    }
    return;
  }
  if (state.editing && e.key === 'Enter') {
    e.preventDefault();
    drawerSave();
    return;
  }
  if (state.editing && e.key === 'Escape') {
    state.editing = null;
    renderDrawer();
  }
  // 差异台里：回车 = 把这一条攒进待办
  if (state.gap && e.key === 'Enter' && e.target.classList
      && e.target.classList.contains('bi-in')) {
    e.preventDefault();
    const key = e.target.dataset.key;
    const g = state.gap;
    const val = e.target.value;
    g.drafts.set(key, val);
    if (g.pending.adds.has(key)) g.pending.adds.delete(key);
    else g.pending.adds.set(key, val);
    renderBench();
    focusBenchInput(key);
    return;
  }
}

/** 重画之后把光标还给刚才那个输入框 —— 不然连着改两行就断了。 */
function focusBenchInput(key) {
  const el = document.querySelector(`#bench .bi-in[data-key="${CSS.escape(key)}"]`);
  if (!el) return;
  el.focus();
  const v = el.value;
  el.setSelectionRange(v.length, v.length);
}

async function drawerCopy(key, ref) {
  if (ref) {
    try {
      const r = await api('POST', '/api/secrets/copy', { key: ref });
      if (r.ok) { toast(`${key} 已复制`, 'ok'); return; }
      await copyText(r.value || '', `${key} `);
    } catch (e) { toast(e.message, 'err'); }
  } else {
    const v = state.drawerVars.find((x) => x.key === key);
    await copyText(v ? v.value : '', `${key} `);
  }
}

async function drawerReveal(key, ref) {
  if (!ref) return;
  try {
    const r = await api('POST', '/api/secrets/reveal', { key: ref });
    const val = r.values[ref];
    if (val === undefined) { toast('密钥不存在', 'err'); return; }
    if (!state.revealed) state.revealed = {};
    state.revealed[key] = val;
    renderDrawer();
    setTimeout(() => {
      if (state.revealed && state.revealed[key]) {
        delete state.revealed[key];
        if (state.drawer) renderDrawer();
      }
    }, 30000);
  } catch (e) { toast(e.message, 'err'); }
}

async function drawerSave() {
  const ed = state.editing;
  if (!ed) return;
  const body = { key: ed.key, value: ed.draft };
  if (ed.secret && ed.originalSecret) body.secret = true;
  try {
    await api('PATCH',
      `/api/components/${encodeURIComponent(state.drawer.slug)}/envs/${encodeURIComponent(state.drawer.env)}`,
      body);
    state.editing = null;
    await refreshDrawerVars();
    toast('已保存', 'ok');
  } catch (e) { toast(e.message, 'err'); }
}

async function refreshDrawerVars() {
  const d = await api('GET',
    `/api/components/${encodeURIComponent(state.drawer.slug)}/envs/${encodeURIComponent(state.drawer.env)}`);
  state.drawerVars = d.vars;
  state.drawerInstance = d.instance;
  renderDrawer();
  await loadComponents();
  if (state.view === 'overview') render();
  // 改动过就该多一版 —— 时间线跟着更新
  await loadDrawerHistory();
}

async function runDiff() {
  if (!state.diff.slug) return;
  if (!state.diff.a || !state.diff.b) return;
  try {
    const d = await api('GET',
      `/api/diff?slug=${encodeURIComponent(state.diff.slug)}&a=${encodeURIComponent(state.diff.a)}&b=${encodeURIComponent(state.diff.b)}&resolve=${state.diff.resolve ? 1 : 0}`);
    state.diff.rows = d.rows;
    state.diff.diffCount = d.diffCount;
    state.diff.expanded = false;
    render();
  } catch (e) { toast(e.message, 'err'); }
}

async function doExport(download) {
  if (!state.exp.items.length) { toast('先选几项', 'err'); return; }
  try {
    const d = await api('POST', '/api/export', {
      items: state.exp.items,
      format: state.exp.format,
      includeSecrets: state.exp.includeSecrets,
    });
    if (!download) {
      state.exp.preview = d.content;
      render();
      return;
    }
    const blob = new Blob([d.content], { type: 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = d.filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    toast(`已导出 ${d.filename}`, 'ok');
  } catch (e) { toast(e.message, 'err'); }
}

async function exportDiff() {
  if (!state.diff.rows) { toast('先做一次对比', 'err'); return; }
  const rows = state.diff.rows.filter((r) => r.diff);
  const lines = [`| 变量 | ${state.diff.a} | ${state.diff.b} |`, '| --- | --- | --- |'];
  for (const r of rows) {
    const a = r.aRef ? `•••• ${r.aRef}` : (r.inA ? r.a : '—');
    const b = r.bRef ? `•••• ${r.bRef}` : (r.inB ? r.b : '—');
    lines.push(`| \`${r.key}\` | ${a} | ${b} |`);
  }
  const content = lines.join('\n');
  const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `diff-${state.diff.slug}-${state.diff.a}-vs-${state.diff.b}.md`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

// ---------------------------------------------------------------- 筛选浮层

let popover = null;
function openFilterPopover(anchor) {
  closeFilterPopover();
  const kind = anchor.dataset.kind;
  const options = JSON.parse(anchor.dataset.options || '[]');
  const list = options.map((o) => {
    const value = typeof o === 'string' ? o : o.value;
    const label = typeof o === 'string' ? o : o.label;
    const on = state.filters[kind] === value;
    return `<label class="pick-item"><input type="radio" name="f-${kind}"
      data-act="filter-set" data-kind="${kind}" data-value="${esc(value)}" ${on ? 'checked' : ''}>
      <span>${esc(label)}</span></label>`;
  }).join('');
  popover = document.createElement('div');
  popover.className = 'card';
  popover.style.cssText = 'position:fixed;z-index:70;padding:6px;min-width:170px;box-shadow:var(--shadow-lg)';
  popover.innerHTML = list + `<button class="btn sm" data-act="filter-clear-one"
    data-kind="${kind}" style="width:100%;margin-top:4px">清除</button>`;
  document.body.appendChild(popover);
  const rect = anchor.getBoundingClientRect();
  popover.style.left = `${Math.min(rect.left, innerWidth - 200)}px`;
  popover.style.top = `${rect.bottom + 5}px`;
  setTimeout(() => document.addEventListener('click', outsidePopover, { once: true }), 0);
}
function outsidePopover(e) {
  if (popover && !popover.contains(e.target)) closeFilterPopover();
  else if (popover) document.addEventListener('click', outsidePopover, { once: true });
}
function closeFilterPopover() {
  if (popover) { popover.remove(); popover = null; }
}

// ---------------------------------------------------------------- 拖放导入

document.addEventListener('DOMContentLoaded', () => {
  boot();
  document.addEventListener('dragover', (e) => {
    const dz = $('#drop-zone');
    if (dz) { e.preventDefault(); dz.classList.add('hot'); }
  });
  document.addEventListener('drop', async (e) => {
    const dz = $('#drop-zone');
    if (!dz) return;
    e.preventDefault();
    dz.classList.remove('hot');
    const files = [...(e.dataTransfer?.files || [])];
    await addFiles(files);
  });
  document.addEventListener('change', async (e) => {
    if (e.target.id === 'file-input') {
      await addFiles([...e.target.files]);
    }
  });
});

async function addFiles(files) {
  const text = [];
  for (const f of files) {
    let content = '';
    try { content = await f.text(); } catch { content = ''; }
    text.push({ name: f.name, content });
  }
  state.imp.files.push(...text);
  if (state.imp.step === 0) {
    try { await importParse(); } catch { /* 下一步再解析 */ }
  }
  importModal();
}

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act="filter-set"]');
  if (!el) return;
  state.filters[el.dataset.kind] = el.dataset.value;
  closeFilterPopover();
  render();
});

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act="filter-clear-one"]');
  if (!el) return;
  state.filters[el.dataset.kind] = null;
  closeFilterPopover();
  render();
});
