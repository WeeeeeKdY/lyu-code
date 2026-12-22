/**
 * trace 页面的 UI（静态报告与动态服务共用）。
 *
 *   renderUi({ mode: "static", data: { traces, skipped, total, root } })   → 单个 HTML（数据内嵌）
 *   renderUi({ mode: "dynamic", token: "<可选>" })                          → 前端 fetch /api/traces
 *
 * 设计按 apple-design 那套来（~/.agents/skills/apple-design）：
 *   - 字体：系统字体栈（SF / PingFang），font-optical-sizing: auto；标题负字距+紧行高，正文 0，小标签微正字距
 *   - 材质：侧栏/工具条用 backdrop-filter 半透明材质（更重的材质=结构层，更轻的=交互层），别把浅色叠浅色
 *   - 深度：大面板更强的 blur + 更深阴影；1px 描边只在需要处
 *   - 动效：按下即反馈（:active 100ms），过渡 cubic-bezier(.2,.8,.2,1)；尊重 prefers-reduced-motion / -transparency
 *   - 明暗两套（prefers-color-scheme）；强调色只用在选中/链接上
 * 交互：左侧列表（↑↓ 可走，可搜）、右侧时间线（点开看内容）、顶部「对比 A/B」按步对齐标红第一处分叉。
 */

export function renderUi({ mode, data, token = "" }) {
	const embedded = JSON.stringify(data ?? {}).replace(/</g, "\\u003c");
	return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>lyu trace</title>
<link rel="icon" href="data:,">
<style>
  :root{
    color-scheme: light dark;
    --bg:#f5f5f7; --bg-chrome:rgba(255,255,255,.68); --bg-panel:rgba(255,255,255,.55);
    --bg-code:#ffffff; --stroke:rgba(0,0,0,.08); --stroke-strong:rgba(0,0,0,.14);
    --fg:#1d1d1f; --fg2:#6e6e73; --acc:#007aff;
    --ok:#34c759; --warn:#ff9f0a; --err:#ff3b30; --tool:#5e5ce6;
    --shadow:0 1px 2px rgba(0,0,0,.06),0 10px 28px rgba(0,0,0,.07);
    --radius:12px; --radius-sm:8px;
  }
  @media (prefers-color-scheme: dark){
    :root{
      --bg:#0b0b0c; --bg-chrome:rgba(28,28,30,.72); --bg-panel:rgba(28,28,30,.6);
      --bg-code:#141416; --stroke:rgba(255,255,255,.10); --stroke-strong:rgba(255,255,255,.18);
      --fg:#f5f5f7; --fg2:#98989d; --acc:#0a84ff;
      --ok:#30d158; --warn:#ff9f0a; --err:#ff453a; --tool:#7d7aff;
      --shadow:0 1px 2px rgba(0,0,0,.5),0 14px 36px rgba(0,0,0,.45);
    }
  }
  *{box-sizing:border-box}
  html,body{height:100%}
  body{
    margin:0; background:var(--bg); color:var(--fg);
    font:100%/1.5 -apple-system,BlinkMacSystemFont,"SF Pro Text",system-ui,"PingFang SC","Helvetica Neue",sans-serif;
    font-optical-sizing:auto; -webkit-font-smoothing:antialiased;
  }
  #wrap{display:flex; height:100%}

  /* 左侧：结构层，材质更重 */
  #side{
    width:320px; flex:0 0 320px; display:flex; flex-direction:column; min-height:0;
    background:var(--bg-chrome);
    -webkit-backdrop-filter:blur(30px) saturate(180%); backdrop-filter:blur(30px) saturate(180%);
    border-right:1px solid var(--stroke);
  }
  #sideHead{padding:18px 16px 10px;}
  .eyebrow{font-size:11px; letter-spacing:.06em; text-transform:uppercase; color:var(--fg2); font-weight:600}
  h1{margin:2px 0 0; font-size:22px; font-weight:670; letter-spacing:-.02em; line-height:1.2}
  .sub{color:var(--fg2); font-size:12px; margin-top:4px}
  .search{margin:10px 16px 8px; display:flex; align-items:center; gap:6px;
    background:var(--bg-panel); border:1px solid var(--stroke); border-radius:10px; padding:7px 10px}
  .search input{flex:1; border:0; outline:0; background:transparent; color:var(--fg); font:inherit; font-size:13px}
  .search input::placeholder{color:var(--fg2)}
  #list{flex:1; overflow:auto; padding:4px 8px 16px; min-height:0}
  .item{
    display:block; width:100%; text-align:left; border:0; background:transparent; color:inherit;
    font:inherit; padding:9px 10px; border-radius:10px; cursor:pointer; margin-bottom:2px;
  }
  .item .t1{font-size:13px; font-weight:590; display:flex; gap:6px; align-items:baseline; white-space:nowrap; overflow:hidden; text-overflow:ellipsis}
  .item .t1 .model{color:var(--fg2); font-weight:400; overflow:hidden; text-overflow:ellipsis}
  .item .t2{font-size:12px; color:var(--fg2); margin-top:2px; font-variant-numeric:tabular-nums; white-space:nowrap; overflow:hidden; text-overflow:ellipsis}
  .item:hover{background:var(--bg-panel)}
  .item.on{background:var(--acc); color:#fff}
  .item.on .t2, .item.on .t1 .model{color:rgba(255,255,255,.86)}
  .dot{width:7px; height:7px; border-radius:50%; display:inline-block; flex:0 0 7px}
  .dot.ok{background:var(--ok)} .dot.err{background:var(--err)} .dot.skip{background:var(--fg2)}
  .sideFoot{padding:10px 16px 14px; border-top:1px solid var(--stroke); color:var(--fg2); font-size:11px; line-height:1.45}
  kbd{font:inherit; font-size:11px; border:1px solid var(--stroke-strong); border-radius:4px; padding:0 4px; color:var(--fg2)}

  /* 右侧：内容层 */
  #main{flex:1; overflow:auto; min-width:0; padding:22px 26px 40px}
  .topbar{display:flex; align-items:center; gap:10px; margin-bottom:16px; flex-wrap:wrap}
  .seg{display:inline-flex; background:var(--bg-panel); border:1px solid var(--stroke); border-radius:10px; padding:2px}
  .seg button{border:0; background:transparent; color:var(--fg2); font:inherit; font-size:12.5px; padding:5px 12px; border-radius:8px; cursor:pointer}
  .seg button.on{background:var(--acc); color:#fff; font-weight:590}
  .spacer{flex:1}
  select{font:inherit; font-size:12.5px; color:var(--fg); background:var(--bg-panel); border:1px solid var(--stroke); border-radius:9px; padding:6px 8px}

  .headline{font-size:20px; font-weight:660; letter-spacing:-.015em; line-height:1.25; margin:0}
  .meta{color:var(--fg2); font-size:12.5px; margin-top:4px; font-variant-numeric:tabular-nums}
  .chips{display:flex; gap:8px; flex-wrap:wrap; margin:16px 0 6px}
  .chip{background:var(--bg-panel); border:1px solid var(--stroke); border-radius:10px; padding:8px 12px; min-width:78px}
  .chip b{display:block; font-size:17px; font-weight:640; letter-spacing:-.01em; font-variant-numeric:tabular-nums}
  .chip span{font-size:11px; color:var(--fg2); letter-spacing:.02em}
  h3{font-size:11px; letter-spacing:.06em; text-transform:uppercase; color:var(--fg2); font-weight:600; margin:22px 0 8px}

  /* 时间线：轨道 + 点 */
  .timeline{position:relative; padding-left:18px}
  .timeline:before{content:""; position:absolute; left:5px; top:8px; bottom:8px; width:2px; border-radius:1px; background:var(--stroke-strong); opacity:.6}
  .step{position:relative; background:var(--bg-panel); border:1px solid var(--stroke); border-radius:var(--radius);
    margin-bottom:8px; cursor:pointer}
  .step:before{content:""; position:absolute; left:-17px; top:15px; width:9px; height:9px; border-radius:50%;
    background:var(--tool); box-shadow:0 0 0 3px var(--bg)}
  .step.tool:before{background:var(--warn)} .step.result:before{background:var(--ok)}
  .step.result.err:before,.step.err:before{background:var(--err)}
  .step.err{border-color:rgba(255,59,48,.45)}
  .step .hd{display:flex; align-items:baseline; gap:10px; padding:9px 12px; font-size:12.5px; color:var(--fg2)}
  .step .hd b{color:var(--fg); font-weight:600; font-size:13px}
  .step .hd .num{font-variant-numeric:tabular-nums}
  .step .body{display:none; padding:0 12px 10px}
  .step.open .body{display:block}
  .badge{font-size:10.5px; letter-spacing:.04em; text-transform:uppercase; font-weight:650;
    padding:1px 6px; border-radius:6px; background:rgba(120,120,128,.16); color:var(--fg2)}
  .badge.err{background:rgba(255,59,48,.16); color:var(--err)}
  pre{margin:6px 0 0; padding:10px 12px; background:var(--bg-code); border:1px solid var(--stroke);
    border-radius:var(--radius-sm); font:12px/1.5 ui-monospace,SFMono-Regular,"SF Mono",Menlo,monospace;
    white-space:pre-wrap; word-break:break-word; max-height:320px; overflow:auto}
  pre.think{color:var(--fg2); font-style:italic}

  /* 对比 */
  .cmp{display:flex; gap:14px}
  .cmp>div{flex:1; min-width:0}
  .cmpHead{font-size:12.5px; color:var(--fg2); margin-bottom:6px}
  .cmpHead b{color:var(--fg); font-size:13.5px; letter-spacing:-.01em}
  .row{display:flex; gap:8px; align-items:baseline; font-size:12.5px; padding:6px 9px; border-radius:8px;
    border:1px solid transparent; margin-bottom:3px; cursor:pointer; background:var(--bg-panel)}
  .row .k{font-weight:600}
  .row .n{color:var(--fg2); font-variant-numeric:tabular-nums}
  .row.diff-more{border-color:rgba(255,59,48,.16)}
  .row.diff.first{border-color:rgba(255,59,48,.6); background:rgba(255,59,48,.12); font-weight:600}
  .marker{font-size:11px; letter-spacing:.04em; color:var(--err); font-weight:650; margin:6px 0 3px}
  .row.gap{opacity:.35; background:transparent; cursor:default}
  .row:not(.gap):hover{border-color:var(--stroke-strong)}

  .empty{color:var(--fg2); font-size:13px; padding:24px 0}
  .tokenBox{max-width:460px; margin:48px auto 0}
  .tokenBox .row2{display:flex; gap:8px; margin-top:14px}
  .tokenBox input{flex:1; padding:9px 12px; border-radius:10px; border:1px solid var(--stroke); background:var(--bg-panel); color:var(--fg); font:inherit; font-size:13px; outline:0}
  .tokenBox input:focus{border-color:var(--acc)}
  .btn{border:1px solid var(--stroke); background:var(--bg-panel); color:var(--fg); font:inherit; font-size:13px; padding:9px 16px; border-radius:10px; cursor:pointer}
  .btn.primary{background:var(--acc); border-color:transparent; color:#fff; font-weight:590}
  .err-line{color:var(--err); font-size:13px; padding:10px 0}

  @media (prefers-reduced-motion: no-preference){
    .item,.step,.row,.seg button,.chip{transition:background-color 130ms ease-out,color 130ms ease-out,border-color 130ms ease-out,transform 120ms cubic-bezier(.2,.8,.2,1)}
    .item:active,.seg button:active,.row:not(.gap):active{transform:scale(.985)}
    .step .body{animation:reveal 160ms cubic-bezier(.2,.8,.2,1)}
    @keyframes reveal{from{opacity:0; transform:translateY(-2px)}to{opacity:1; transform:none}}
  }
  @media (prefers-reduced-transparency: reduce){
    #side{background:var(--bg); -webkit-backdrop-filter:none; backdrop-filter:none}
  }
  @media (prefers-contrast: more){
    :root{--stroke:rgba(0,0,0,.35); --stroke-strong:rgba(0,0,0,.6)}
  }
  @media (prefers-color-scheme: dark) and (prefers-contrast: more){
    :root{--stroke:rgba(255,255,255,.45); --stroke-strong:rgba(255,255,255,.7)}
  }
  @media (max-width: 820px){
    #wrap{flex-direction:column} #side{width:auto; flex:0 0 auto; max-height:38vh; border-right:0; border-bottom:1px solid var(--stroke)}
  }
</style>
</head>
<body>
<div id="wrap">
  <aside id="side">
    <div id="sideHead">
      <div class="eyebrow">lyu trace</div>
      <h1>Traces</h1>
      <div class="sub" id="subCount"></div>
    </div>
    <label class="search"><span>⌕</span><input id="q" type="search" placeholder="搜 id / 模型 / 目录" autocomplete="off"></label>
    <div id="list"></div>
    <div class="sideFoot"><kbd>↑</kbd><kbd>↓</kbd> 选 trace · 点一条看时间线 · 顶部「对比」选两条对齐</div>
  </aside>
  <main id="main"></main>
</div>
<script id="data" type="application/json">${embedded}</script>
<script>
(function(){
  var MODE = ${JSON.stringify(mode)};
  var TOKEN_INIT = ${JSON.stringify(token)};
  var qs = new URLSearchParams(location.search).get('token') || '';
  var TOKEN = qs || TOKEN_INIT || (function(){ try { return localStorage.getItem('lyuTraceToken') || ''; } catch(e) { return ''; } })();
  if (qs) { try { localStorage.setItem('lyuTraceToken', qs); } catch(e) {} }

  var D = MODE === 'static' ? JSON.parse(document.getElementById('data').textContent) : null;
  var list = [];      // 列表用的 meta（静态模式由 traces 映射）
  var cur = null;     // 当前选中的 trace id
  var detail = null;  // 当前详情
  var cmpMode = false, cmpA = '', cmpB = '', detA = null, detB = null;
  var openSteps = {};   // "traceId:stepIndex" → true（重绘后要恢复，否则每 5 秒展开的步骤被收起）
  var firstRender = true;
  var query = '';

  function $(t,c){ var e=document.createElement(t); if(c) e.className=c; return e; }
  function esc(s){ return String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }
  function fmtMs(m){ return m==null ? '—' : (m>=1000 ? (m/1000).toFixed(1)+'s' : m+'ms'); }
  function shortDir(p){ return (p||'').split('/').filter(Boolean).slice(-2).join('/') || '—'; }
  function shortId(id){ return (id||'').slice(0,8); }

  function api(p){
    var sep = p.indexOf('?')>=0 ? '&' : '?';
    return fetch(p + (TOKEN ? sep + 'token=' + encodeURIComponent(TOKEN) : ''), { headers: TOKEN ? { authorization:'Bearer ' + TOKEN } : {} })
      .then(function(r){
        if (r.status === 401) throw new Error('401 · 需要 token：在地址后面加 ?token=<启动时打印的 token>（带一次就会记住）');
        if (!r.ok) throw new Error(r.status + ' ' + r.statusText);
        return r.json();
      });
  }

  // 静态模式：数据都在 D 里；动态模式：走 API
  function loadList(){
    if (MODE === 'static') return Promise.resolve(D.traces || []);
    return api('/api/traces').then(function(d){ return d.traces || []; });
  }
  function loadDetail(id){
    if (MODE === 'static') {
      var t = (D.traces||[]).filter(function(x){ return x.id === id; })[0];
      return t ? Promise.resolve(t) : Promise.reject(new Error('no such trace'));
    }
    return api('/api/traces/' + encodeURIComponent(id));
  }

  /** 列表是否真的变了 —— 没变就别重绘（重绘会丢展开状态和滚动位置）。 */
  function listSig(arr){
    return arr.map(function(t){ return t.id + '|' + (t.updatedAt || '') + '|' + (t.entries || 0) + '|' + (t.toolErrors || 0); }).join(',');
  }

  function visible(){
    if (!query) return list;
    var q = query.toLowerCase();
    return list.filter(function(t){
      return (t.id||'').toLowerCase().indexOf(q)>=0 || (t.model||'').toLowerCase().indexOf(q)>=0 || (t.cwd||'').toLowerCase().indexOf(q)>=0;
    });
  }

  function sideList(){
    var side = document.getElementById('list');
    var keepScroll = side.scrollTop;
    side.innerHTML = '';
    var rows = visible();
    document.getElementById('subCount').textContent = list.length + ' 条' + (query ? ' · 匹配 ' + rows.length : '');
    if (!rows.length) {
      var e = $('div','empty'); e.textContent = list.length ? '没有匹配的 trace' : '还没有 trace'; side.appendChild(e); return;
    }
    rows.forEach(function(t){
      var b = $('button', 'item' + (cur === t.id ? ' on' : ''));
      b.type = 'button';
      var bad = t.skipped || (t.toolErrors||0) > 0;
      b.innerHTML =
        '<div class="t1"><span class="dot ' + (bad ? (t.skipped ? 'skip' : 'err') : 'ok') + '"></span>' +
          '<span>' + esc(shortId(t.id)) + '</span>' +
          '<span class="model">' + esc(t.model || '') + '</span></div>' +
        '<div class="t2">' + esc((t.startedAt||'').slice(5,16).replace('T',' ')) + ' · ' + esc(shortDir(t.cwd)) +
          ' · ' + (t.entries||0) + ' 条 · ' + (t.toolCalls||0) + ' 工具 · ' + fmtMs(t.wallMs) + '</div>';
      b.onclick = function(){ cur = t.id; cmpMode = false; loadDetail(cur).then(function(d){ detail = d; render(); }, function(err){ detail = null; renderError(err); }); };
      side.appendChild(b);
    });
    side.scrollTop = keepScroll;
  }

  function stepCard(s, key){
    var d = $('div', 'step ' + s.kind + (s.isError ? ' err' : ''));
    if (key && openSteps[key]) d.classList.add('open');
    var bits = ['<span class="badge' + (s.isError ? ' err' : '') + '">' + esc(s.kind) + '</span>'];
    bits.push('<b>' + esc(s.tool || (s.kind === 'assistant' ? (s.stopReason === 'toolUse' ? 'tool call' : 'reply') : s.kind)) + '</b>');
    if (s.durationMs != null) bits.push('<span class="num">' + fmtMs(s.durationMs) + '</span>');
    if (s.chars != null) bits.push('<span class="num">' + s.chars + ' chars</span>');
    if (s.isError) bits.push('<span class="badge err">error</span>');
    d.innerHTML = '<div class="hd">' + bits.join('') + '</div>';
    var body = $('div', 'body');
    (s.parts || []).forEach(function(p){
      var pre = $('pre', p.kind === 'thinking' ? 'think' : '');
      if (p.kind === 'toolCall') {
        var args = typeof p.args === 'string' ? p.args : JSON.stringify(p.args, null, 2);
        pre.textContent = p.name + '  ' + args;
      } else {
        pre.textContent = p.text || '';
      }
      body.appendChild(pre);
    });
    if (!(s.parts||[]).length) { var pre = $('pre'); pre.textContent = '（没有内容）'; body.appendChild(pre); }
    d.appendChild(body);
    d.onclick = function(){
      d.classList.toggle('open');
      if (key) { if (d.classList.contains('open')) openSteps[key] = true; else delete openSteps[key]; }
    };
    return d;
  }

  function chip(v, k){
    var c = $('div','chip'); c.innerHTML = '<b>' + esc(v) + '</b><span>' + esc(k) + '</span>'; return c;
  }

  function renderDetail(m){
    if (!detail) { var e = $('div','empty'); e.textContent = cur ? '加载中…' : '从左边选一条 trace。'; m.appendChild(e); return; }
    var t = detail;

    var h = $('div');
    h.innerHTML = '<h2 class="headline">' + esc(shortId(t.id)) + ' · ' + esc(t.model || '') + '</h2>' +
      '<div class="meta">' + esc(t.cwd || '') + ' · ' + esc((t.startedAt||'').slice(0,19).replace('T',' ')) +
      ' · ' + esc((t.provider||'') + '/' + (t.model||'')) + '</div>';
    m.appendChild(h);

    var chips = $('div','chips');
    chips.appendChild(chip(t.steps.length, '步数'));
    chips.appendChild(chip(t.toolCalls || 0, '工具调用'));
    chips.appendChild(chip(t.toolErrors || 0, '报错'));
    chips.appendChild(chip(fmtMs(t.wallMs), '总耗时'));
    chips.appendChild(chip(fmtMs(t.modelMs), '模型'));
    chips.appendChild(chip(fmtMs(t.toolMs), '工具'));
    chips.appendChild(chip((t.usage||{}).output || 0, 'out token'));
    chips.appendChild(chip('$' + (((t.usage||{}).cost) || 0).toFixed(4), 'cost'));
    m.appendChild(chips);

    var h3 = $('h3'); h3.textContent = '时间线'; m.appendChild(h3);
    var tl = $('div','timeline');
    t.steps.forEach(function(s){ tl.appendChild(stepCard(s, t.id + ':' + s.i)); });
    if (!t.steps.length) { var e2 = $('div','empty'); e2.textContent = '这条 trace 没有步骤。'; tl.appendChild(e2); }
    m.appendChild(tl);
  }

  function cmpCol(t, other, firstDiff){
    var c = $('div');
    var hd = $('div','cmpHead');
    hd.innerHTML = '<b>' + esc(shortId(t.id)) + '</b> · ' + esc(t.model||'') + ' · ' + t.steps.length + ' 步 · ' + fmtMs(t.wallMs);
    c.appendChild(hd);
    var n = Math.max(t.steps.length, other.steps.length);
    for (var i = 0; i < n; i++) {
      if (i === firstDiff) { var mk = $('div','marker'); mk.textContent = '▼ 第一处分叉'; c.appendChild(mk); }
      var s = t.steps[i], o = other.steps[i];
      var diff = !s || !o || s.kind !== o.kind || (s.tool||'') !== (o.tool||'') || Boolean(s.isError) !== Boolean(o.isError);
      var r = $('div', 'row' + (diff ? (i === firstDiff ? ' diff first' : ' diff-more') : '') + (s ? '' : ' gap'));
      if (s) {
        r.innerHTML = '<span class="n">' + i + '</span><span class="k">' + esc(s.kind) + (s.tool ? ' · ' + esc(s.tool) : '') + '</span>' +
          '<span class="n">' + fmtMs(s.durationMs) + '</span>' + (s.isError ? '<span class="badge err">error</span>' : '');
        (function(ss){ r.onclick = function(){ var root = document.getElementById('main'); root.innerHTML=''; root.appendChild(toolbar()); root.appendChild(stepCard(ss)); }; })(s);
      } else {
        r.innerHTML = '<span class="n">' + i + '</span><span class="k">—</span>';
      }
      c.appendChild(r);
    }
    return c;
  }

  function renderCompare(m){
    if (!detA || !detB) { var e = $('div','empty'); e.textContent = '上面把 A 和 B 都选上，就能按步对齐比较了。'; m.appendChild(e); return; }
    // 第一处分叉：只把这一处强标，后面只弱化，不然满屏红看不出重点
    var n = Math.max(detA.steps.length, detB.steps.length), firstDiff = -1;
    for (var i = 0; i < n && firstDiff < 0; i++) {
      var a = detA.steps[i], b = detB.steps[i];
      if (!a || !b || a.kind !== b.kind || (a.tool||'') !== (b.tool||'') || Boolean(a.isError) !== Boolean(b.isError)) firstDiff = i;
    }
    var box = $('div','cmp');
    box.appendChild(cmpCol(detA, detB, firstDiff));
    box.appendChild(cmpCol(detB, detA, firstDiff));
    m.appendChild(box);
  }

  function toolbar(){
    var bar = $('div','topbar');
    var seg = $('div','seg');
    var b1 = $('button', cmpMode ? '' : 'on'); b1.type='button'; b1.textContent = '时间线';
    var b2 = $('button', cmpMode ? 'on' : ''); b2.type='button'; b2.textContent = '对比 A/B';
    b1.onclick = function(){ cmpMode = false; render(); };
    b2.onclick = function(){ cmpMode = true; render(); };
    seg.appendChild(b1); seg.appendChild(b2);
    bar.appendChild(seg);
    bar.appendChild($('div','spacer'));
    if (cmpMode) {
      ['A','B'].forEach(function(tag){
        var s = document.createElement('select');
        s.innerHTML = '<option value="">选 ' + tag + ' …</option>' + list.map(function(t){
          return '<option value="' + esc(t.id) + '">' + esc(shortId(t.id)) + ' · ' + esc(t.model||'') + ' · ' + esc((t.startedAt||'').slice(5,16)) + '</option>';
        }).join('');
        s.value = tag === 'A' ? cmpA : cmpB;
        s.onchange = function(){
          if (tag === 'A') { cmpA = s.value; detA = null; } else { cmpB = s.value; detB = null; }
          var ps = [];
          if (cmpA && !detA) ps.push(loadDetail(cmpA).then(function(d){ detA = d; }));
          if (cmpB && !detB) ps.push(loadDetail(cmpB).then(function(d){ detB = d; }));
          Promise.all(ps).then(render, render);
        };
        bar.appendChild(s);
      });
    }
    return bar;
  }

  function renderTokenForm(message){
    var m = document.getElementById('main'); m.innerHTML = '';
    var box = $('div','tokenBox');
    var h = $('h2','headline'); h.textContent = '需要访问 token'; box.appendChild(h);
    var p = $('div','meta'); p.textContent = message; box.appendChild(p);
    var row = $('div','row2');
    var input = $('input'); input.type = 'password'; input.placeholder = '粘贴 token（启动 trace-server 时终端里打印的那个）'; input.autocomplete = 'off';
    var btn = $('button','btn primary'); btn.type = 'button'; btn.textContent = '进入';
    function submit(){
      var v = input.value.trim();
      if (!v) { input.focus(); return; }
      TOKEN = v; try { localStorage.setItem('lyuTraceToken', v); } catch(e) {}
      refresh();
    }
    btn.onclick = submit;
    input.addEventListener('keydown', function(ev){ if (ev.key === 'Enter') submit(); });
    row.appendChild(input); row.appendChild(btn); box.appendChild(row);
    var hint = $('div','meta'); hint.style.marginTop = '12px';
    hint.textContent = '也可以直接在地址后面加 ?token=<token>，带一次就会记住（存 localStorage）。';
    box.appendChild(hint);
    m.appendChild(box);
    setTimeout(function(){ try { input.focus(); } catch(e) {} }, 0);
  }

  function renderError(err){
    var msg = String((err && err.message) || err);
    if (msg.indexOf('401') >= 0) {
      renderTokenForm('这个服务的数据要 token 才能看 —— 启动 trace-server 时终端里会打印一行 token。');
      return;
    }
    var m = document.getElementById('main'); m.innerHTML = '';
    var e = $('div','err-line'); e.textContent = msg; m.appendChild(e);
  }

  function render(){
    var root = document.getElementById('main');
    var keepScroll = root.scrollTop;
    sideList();
    root.innerHTML = '';
    root.appendChild(toolbar());
    var body = $('div'); root.appendChild(body);
    if (cmpMode) renderCompare(body); else renderDetail(body);
    root.scrollTop = keepScroll;
    document.documentElement.dataset.renders = String((Number(document.documentElement.dataset.renders) || 0) + 1);
  }

  // 搜索 + 键盘
  document.getElementById('q').addEventListener('input', function(ev){ query = ev.target.value.trim(); sideList(); });
  document.addEventListener('keydown', function(ev){
    if (ev.key !== 'ArrowDown' && ev.key !== 'ArrowUp') return;
    var rows = visible(); if (!rows.length) return;
    var i = rows.findIndex(function(t){ return t.id === cur; });
    i = ev.key === 'ArrowDown' ? Math.min(i + 1, rows.length - 1) : Math.max(i - 1, 0);
    if (i < 0) i = 0;
    cur = rows[i].id; ev.preventDefault();
    loadDetail(cur).then(function(d){ detail = d; render(); }, function(err){ detail = null; renderError(err); });
  });

  function refresh(){
    var prevSig = listSig(list);
    loadList().then(function(arr){
      var sig = listSig(arr);
      list = arr;
      if (!cur && list.length) cur = list[0].id;
      var sel = list.filter(function(x){ return x.id === cur; })[0];
      var stale = !detail || (sel && (detail.__at !== sel.updatedAt || detail.__entries !== sel.entries));
      var must = firstRender || sig !== prevSig;
      if (cur && (stale || must)) {
        loadDetail(cur).then(function(d){
          detail = d; detail.__at = sel && sel.updatedAt; detail.__entries = sel && sel.entries;
          firstRender = false; render();
        }, function(err){ if (!list.length) renderError(err); else { firstRender = false; render(); } });
        return;
      }
      // 什么都没变：不碰 DOM（展开状态、滚动位置都留着）
      if (must) { firstRender = false; render(); }
    }).catch(function(err){ renderError(err); });
  }

  refresh();
  if (MODE === 'dynamic') setInterval(function(){ if (!document.hidden) refresh(); }, 5000);
})();
</script>
</body>
</html>`;
}
