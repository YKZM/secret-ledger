/* 共享渲染：三套皮肤共用同一份结构与数据，只换设计语言 */
(function () {
  var DATA = [
    { name: 'app-gateway', kind: '网关', abbr: 'AP', tone: 'ap', total: 4, envs: {
      prod: { v: 'v1', have: 4, total: 4 },
      dev:  { v: 'v1', have: 4, total: 4, diff: ['GATEWAY_MYSQL_URL', 'GATEWAY_REDIS_URL'] }
    }},
    { name: 'MySQL', kind: '数据库', abbr: 'DB', tone: 'db', total: 5, envs: {
      prod: { v: 'v1', have: 5, total: 5 },
      dev:  { v: 'v1', have: 4, total: 5, miss: ['MYSQL_DATABASE'] }
    }},
    { name: 'Redis', kind: '缓存', abbr: 'RD', tone: 'rd', total: 6, envs: {
      prod: { v: 'v1', have: 5, total: 5 },
      dev:  { v: 'v1', have: 6, total: 5, diff: ['REDIS_HOST', 'REDIS_MAXMEMORY'], extra: ['REDIS_TIMEOUT'] },
      test: { v: 'v1', have: 5, total: 5, diff: ['REDIS_HOST', 'REDIS_MAXMEMORY'] }
    }},
    { name: 'worker', kind: '异步任务', abbr: 'WK', tone: 'wk', total: 2, envs: {
      prod: { v: 'v1', have: 2, total: 2 },
      dev:  { v: 'v1', have: 2, total: 2, diff: ['WORKER_CONCURRENCY', 'WORKER_QUEUE_URL'] }
    }}
  ];

  var ENVS = [{ k: 'prod', base: true }, { k: 'dev' }, { k: 'test' }];

  var CHANGES = [
    { tone: 'warn', icon: 'pencil', name: 'Redis / dev', what: '改了两个变量', vars: 'REDIS_HOST · REDIS_MAXMEMORY', when: '2 小时前' },
    { tone: 'ok',   icon: 'check',  name: 'Redis / test', what: '从 prod 同步',  vars: '3 个变量已对齐', when: '2 小时前' },
    { tone: 'bad',  icon: 'minus',  name: 'MySQL / dev', what: '删了一个变量', vars: 'MYSQL_DATABASE', when: '3 天前' },
    { tone: 'mute', icon: 'pencil', name: 'app-gateway / dev', what: '改了连接串', vars: 'GATEWAY_MYSQL_URL', when: '昨天' }
  ];

  function st(inst) {
    if (!inst) return 'none';
    if (inst.miss && inst.miss.length) return 'miss';
    if ((inst.diff && inst.diff.length) || (inst.extra && inst.extra.length)) return 'diff';
    return 'ok';
  }
  function statusText(inst) {
    var s = st(inst);
    if (s === 'ok') return '一致';
    if (s === 'miss') return '缺 ' + inst.miss.length + ' 个';
    return inst.diff.length + ' 个值不同';
  }
  function hintText(inst) {
    var s = st(inst);
    if (s === 'ok') return inst.total + ' 个变量已对齐';
    if (s === 'miss') return inst.miss.join(' · ');
    var a = (inst.diff || []).slice();
    (inst.extra || []).forEach(function (x) { a.push('+' + x); });
    return a.join(' · ');
  }

  var IC = window.ICONS || {};
  var THEME = document.documentElement.getAttribute('data-theme');
  var THEME_BTN = THEME
    ? '<button class="btn iconbtn" id="themeToggle" title="切换深浅色">' + (THEME === 'dark' ? IC.sun : IC.moon) + '</button>'
    : '';

  function compCell(c) {
    return '<td class="c-comp"><div class="comp">' +
      '<span class="avatar tone-' + c.tone + '">' + c.abbr + '</span>' +
      '<span class="clines"><span class="cname">' + c.name + '</span><span class="ckind">' + c.kind + ' · ' + c.total + ' 变量</span></span>' +
      '</div></td>';
  }

  function envCell(c, e) {
    var inst = c.envs[e.k];
    if (!inst) {
      return '<td class="c-env state-none"><div class="envcell empty"><span class="none-label">未配置</span></div></td>';
    }
    var s = st(inst);
    return '<td class="c-env state-' + s + '"><div class="envcell">' +
      '<div class="meta"><span class="ver">' + inst.v + '</span><span class="count">' + inst.have + '/' + inst.total + '</span></div>' +
      '<div class="status"><i class="dot"></i><span>' + statusText(inst) + '</span></div>' +
      '<div class="hint">' + hintText(inst) + '</div>' +
      '</div></td>';
  }

  function coverCell(c) {
    var states = ENVS.map(function (e) { return st(c.envs[e.k]); });
    var n = states.filter(function (s) { return s !== 'none'; }).length;
    var cls = states.indexOf('miss') >= 0 ? 'bad' : states.indexOf('diff') >= 0 ? 'warn' : 'good';
    var bars = states.map(function (s) { return '<i class="' + s + '"></i>'; }).join('');
    return '<td class="c-cover"><div class="cover ' + cls + '">' + n + ' / 3 环境<div class="bars">' + bars + '</div></div></td>';
  }

  var rows = DATA.map(function (c) {
    return '<tr>' + compCell(c) + ENVS.map(function (e) { return envCell(c, e); }).join('') + coverCell(c) + '</tr>';
  }).join('');

  var head = '<thead><tr><th class="th-comp">组件<span class="th-n">' + DATA.length + '</span></th>' +
    ENVS.map(function (e) {
      return '<th class="th-env"><i class="envdot ' + e.k + '"></i>' + e.k + (e.base ? '<span class="tag-base">基线</span>' : '') + '</th>';
    }).join('') +
    '<th class="th-cover">覆盖</th></tr></thead>';

  var changes = CHANGES.map(function (c) {
    return '<div class="chg"><span class="ic ' + c.tone + '">' + IC[c.icon] + '</span>' +
      '<span class="cline"><span class="t"><b>' + c.name + '</b> ' + c.what + '</span><span class="s">' + c.vars + '</span></span>' +
      '<span class="time">' + c.when + '</span></div>';
  }).join('');

  var html =
    '<header class="topbar">' +
      '<div class="brand"><span class="logo">' + IC.layers + '</span><span class="brandname">中间件</span><span class="path">~/.mw/demo</span></div>' +
      '<nav class="nav">' +
        '<a class="tab active" href="#">' + IC['layout-grid'] + '<span>矩阵</span></a>' +
        '<a class="tab" href="#">' + IC.server + '<span>实例</span></a>' +
        '<a class="tab" href="#">' + IC['heart-pulse'] + '<span>体检</span><span class="badge">4</span></a>' +
        '<a class="tab" href="#">' + IC['key-round'] + '<span>凭据</span></a>' +
        '<a class="tab" href="#">' + IC['git-compare'] + '<span>落差</span></a>' +
        '<a class="tab" href="#">' + IC['columns-2'] + '<span>对比</span></a>' +
      '</nav>' +
      '<div class="actions">' +
        '<button class="btn search">' + IC.search + '<span>搜索</span><kbd>⌘K</kbd></button>' +
        THEME_BTN +
        '<button class="btn">' + IC.upload + '<span>导入 .env</span></button>' +
        '<button class="btn primary">' + IC.plus + '<span>新组件</span></button>' +
      '</div>' +
    '</header>' +
    '<main class="page">' +
      '<div class="page-head">' +
        '<div><h1>矩阵</h1><p>一行一个组件，一列一个环境。空格就是没配。</p></div>' +
        '<div class="legend">' +
          '<span><i class="d-ok"></i>一致</span>' +
          '<span><i class="d-diff"></i>值不同</span>' +
          '<span><i class="d-miss"></i>缺变量</span>' +
          '<span class="sep"></span>' +
          '<span><i class="d-none"></i>未配置</span>' +
        '</div>' +
      '</div>' +
      '<div class="toolbar">' +
        '<button class="fchip">环境<span>3</span></button>' +
        '<button class="fchip">类型<span>3</span></button>' +
        '<button class="fchip">只看有问题<span>5</span></button>' +
        '<span class="tb-right">9 个实例 · 按组件排</span>' +
      '</div>' +
      '<div class="panel"><table class="matrix">' + head + '<tbody>' + rows +
        '<tr class="addrow"><td colspan="5"><button class="addbtn">' + IC.plus + '加一个组件</button></td></tr>' +
      '</tbody></table></div>' +
      '<div class="lower">' +
        '<section class="card">' +
          '<div class="card-head"><h2>最近改动</h2><span class="sub">谁动了哪个变量</span>' +
            '<button class="link">' + IC.history + '时间机器</button></div>' + changes +
        '</section>' +
        '<section class="card base">' +
          '<div class="card-head"><h2>基线</h2><span class="sub">2 小时前记的</span><span class="base-env">prod</span></div>' +
          '<div class="base-body">' +
            '<p>所有「值不同」都是跟 prod 比。想冻结当前状态先记一笔。</p>' +
            '<div class="rows">' +
              '<div class="row"><span>会记下的</span><span>4 组件 · 9 实例</span></div>' +
              '<div class="row"><span>变量总数</span><span>23 个</span></div>' +
              '<div class="row"><span>上次记录</span><span class="muted">从未</span></div>' +
            '</div>' +
            '<div class="acts"><button class="btn primary">记下此刻</button><button class="btn">换基线</button></div>' +
          '</div>' +
        '</section>' +
      '</div>' +
      '<div class="foot">' +
        '<span>4 个组件 · 9 个实例 · 23 个变量</span><span class="foot-sep"></span><span>最后同步 2 小时前</span>' +
        '<span class="foot-acts"><button class="btn">导出 JSON</button><button class="btn">导出 .env</button></span>' +
      '</div>' +
    '</main>';

  document.getElementById('app').innerHTML = html;

  var toggle = document.getElementById('themeToggle');
  if (toggle) {
    toggle.addEventListener('click', function () {
      var next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      toggle.innerHTML = next === 'dark' ? IC.sun : IC.moon;
    });
  }
})();
