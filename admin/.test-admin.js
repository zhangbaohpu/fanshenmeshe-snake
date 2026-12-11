/**
 * 后台管理页逻辑回归：用轻量 DOM 桩执行 index.html 内嵌脚本，
 * 验证演示数据生成、各页面渲染、配置保存不抛错。
 */
const fs = require('fs');
const vm = require('vm');

const html = fs.readFileSync('D:/code/workbuddy/demo001/admin/index.html', 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];

let pass = 0, fail = 0;
function ok(name, fn) {
  try { fn(); console.log('PASS ' + name); pass++; }
  catch (e) { console.log('FAIL ' + name + ' :: ' + e.message); fail++; }
}
function assert(c, m) { if (!c) throw new Error(m || '断言失败'); }

// 轻量 DOM 桩
function makeEl(id) {
  const el = {
    id, _text: '', _html: '', value: '', dataset: {}, _classes: new Set(),
    style: {}, children: [],
    get textContent() { return this._text; }, set textContent(v) { this._text = String(v); },
    get innerHTML() { return this._html; }, set innerHTML(v) { this._html = String(v); },
    classList: {
      add: function (c) { el._classes.add(c); },
      remove: function (c) { el._classes.delete(c); },
      toggle: function (c, on) { if (on === undefined) on = !el._classes.has(c); on ? el._classes.add(c) : el._classes.delete(c); return on; },
      contains: function (c) { return el._classes.has(c); }
    },
    addEventListener: function () {},
    closest: function () { return null; },
    click: function () {},
    querySelectorAll: function () { return []; }
  };
  return el;
}
const els = {};
function getEl(id) { if (!els[id]) els[id] = makeEl(id); return els[id]; }

// 预置 switch 元素
const switches = ['solo', 'coop', 'rank', 'cloud'].map(k => {
  const e = makeEl('sw-' + k); e.dataset.key = k; e._classes.add('on'); return e;
});

const store = {};
const sandbox = {
  console: { log: function () {}, warn: function () {} },
  localStorage: {
    getItem: function (k) { return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null; },
    setItem: function (k, v) { store[k] = String(v); },
    removeItem: function (k) { delete store[k]; }
  },
  Date, Math, JSON, Object, Array, String, Number, Boolean, RegExp, Error,
  setTimeout: function () { return 1; }, clearTimeout: function () {},
  Blob: function () {}, URL: { createObjectURL: function () { return ''; } },
  document: {
    getElementById: getEl,
    querySelectorAll: function (sel) { return sel === '.switch' ? switches : []; },
    createElement: function () { return makeEl('tmp'); },
    body: makeEl('body')
  },
  window: { scrollTo: function () {} }
};
sandbox.window.document = sandbox.document;
vm.createContext(sandbox);

// 脚本内 const 不挂全局：追加导出钩子；async IIFE 需等微任务完成
vm.runInContext(script + '\n;globalThis.__DS = DataSource;', sandbox);

function flush() { return new Promise(function (r) { setImmediate(r); }); }

(async function runTests() {
await flush(); // 等待 async init() 完成演示数据加载与渲染

ok('初始化脚本执行成功（演示数据+全部渲染）', function () {
  assert(sandbox.__DS && sandbox.__DS.data, 'DataSource 应已加载');
});

ok('演示数据规模正确', function () {
  const d = sandbox.__DS.data;
  assert(d && d.players.length === 28, 'players 应为 28');
  assert(d.rounds.length === 60, 'rounds 应为 60');
  assert(d.wordStats.length === 30, 'wordStats 应为 30');
});

ok('核心指标已渲染', function () {
  assert(getEl('k-players').textContent === '28', '总玩家数');
  assert(getEl('k-rounds').textContent === '60', '累计对局');
  assert(Number(getEl('k-dau').textContent) >= 0, 'DAU');
});

ok('趋势图/词云/表格有内容', function () {
  assert(getEl('trendChart').innerHTML.indexOf('polyline') >= 0, '趋势折线');
  assert(getEl('bigCloud').innerHTML.indexOf('<span') >= 0, '词云');
  assert(getEl('wordTable').innerHTML.indexOf('<tr>') >= 0, '词汇表');
  assert(getEl('recentRounds').innerHTML.indexOf('<tr>') >= 0, '最近对局');
  assert(getEl('allRounds').innerHTML.indexOf('<tr>') >= 0, '全部对局');
});

ok('模式分布与时段分布已渲染', function () {
  assert(getEl('modeBars').innerHTML.indexOf('bar-row') >= 0, '模式分布');
  assert(getEl('hourBars').innerHTML.indexOf('bar-row') >= 0, '时段分布');
});

ok('运营配置保存与预览', function () {
  getEl('cfgName').value = '烦什么蛇Pro';
  getEl('cfgNotice').value = '测试公告';
  getEl('cfgPinned').value = '晚风, 夏天';
  sandbox.saveConfig();
  const saved = JSON.parse(store['fanshe_admin_config_v1']);
  assert(saved.displayName === '烦什么蛇Pro', '显示名已存');
  assert(saved.pinned.length === 2, '置顶词已解析');
  assert(getEl('cfgPreview').textContent.indexOf('displayName') >= 0, '预览已更新');
});

ok('配置恢复默认', function () {
  sandbox.resetConfig();
  assert(!store['fanshe_admin_config_v1'], '本地配置已清除');
  assert(getEl('cfgName').value === '烦什么蛇', '表单恢复默认');
});

ok('对局搜索与模式筛选', function () {
  getEl('roundSearch').value = '晚风';
  getEl('roundMode').value = 'solo';
  sandbox.renderRounds();
  assert(getEl('roundCount').textContent.indexOf('共') >= 0, '筛选计数');
});

ok('页面切换', function () {
  sandbox.switchPage('config');
  assert(getEl('pageTitle').textContent === '运营配置', '标题切换');
});

console.log('ADMIN_TEST_RESULT pass=' + pass + ' fail=' + fail);
if (fail > 0) process.exitCode = 1;
})();
