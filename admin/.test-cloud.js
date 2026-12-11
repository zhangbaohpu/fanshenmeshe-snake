// 后台云端模式渲染回归测试：用真实接口数据 + DOM 桩验证渲染不报错
const fs = require('fs');
const vm = require('vm');
const https = require('https');

const html = fs.readFileSync(__dirname + '/index.html', 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];

function jp(params) {
  return new Promise((res, rej) => {
    const API = 'https://cloud1-d1ggzzpwwa3109113-1555987879.ap-shanghai.app.tcloudbase.com/admin';
    const qs = Object.keys(params).map(k => encodeURIComponent(k) + '=' + encodeURIComponent(params[k])).join('&') + '&callback=cb';
    https.get(API + '?' + qs, r => {
      let d = ''; r.on('data', c => d += c); r.on('end', () => {
        const s = d.indexOf('('), e = d.lastIndexOf(')');
        try { res(JSON.parse(d.slice(s + 1, e))); } catch (err) { rej(new Error(d.slice(0, 100))); }
      });
    }).on('error', rej);
  });
}

let pass = 0, fail = 0;
function ok(name, fn) { try { fn(); console.log('  OK  ' + name); pass++; } catch (e) { console.log('  FAIL ' + name + ' :: ' + e.message); fail++; } }

(async () => {
  // 真实云端数据（当前为空）
  const dash = await jp({ action: 'dashboard', token: 'quw6T5zaayHyktaZ', limit: 300 });
  const cfg = await jp({ action: 'configGet', token: 'quw6T5zaayHyktaZ' });

  // DOM 桩
  const els = {};
  function mkEl(id) {
    return els[id] || (els[id] = {
      id, textContent: '', innerHTML: '', value: '', dataset: {}, style: {},
      classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
      appendChild() {}, removeChild() {}, addEventListener() {}, scrollTo() {}, click() {},
      querySelectorAll() { return []; }, querySelector() { return null; }
    });
  }
  const doc = {
    getElementById: mkEl,
    querySelectorAll(sel) {
      if (sel === '.switch') return [];
      return [];
    },
    querySelector(sel) { return mkEl('q_' + sel); },
    createElement() { return mkEl('tmp'); },
    head: { appendChild() {} }
  };
  const sandbox = {
    console, document: doc, window: {}, fetch: () => {},
    localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    setTimeout, clearTimeout, Date, Math, JSON, Promise, encodeURIComponent,
    Blob: function () {}, URL: { createObjectURL() { return ''; } }
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  // 屏蔽 init() 的自动执行，并在末尾导出内部对象
  const bodyOnly = script.replace(/\(async function init\(\)\{[\s\S]*?\}\)\(\);/, '')
    + '\n;window.__exports={DataSource,renderDash,renderCloud,renderRounds,renderConfigPreview,exportData};';
  vm.runInContext(bodyOnly, sandbox);
  const X = sandbox.__exports;
  X.DataSource.data = dash.data;
  X.DataSource.isCloud = true;

  ok('云端 dashboard 结构正确', () => {
    if (!dash.ok || !dash.data) throw new Error('dashboard 返回异常');
    if (!Array.isArray(dash.data.players) || !Array.isArray(dash.data.rounds) || !Array.isArray(dash.data.wordStats)) throw new Error('字段非数组');
  });
  ok('云端 configGet 返回配置', () => {
    if (!cfg.ok || !cfg.config) throw new Error('无配置');
    if (cfg.config.displayName !== '烦什么蛇') throw new Error('displayName 不符');
  });
  ok('空数据 renderDash 不报错', () => X.renderDash());
  ok('空数据 renderCloud 不报错', () => X.renderCloud());
  ok('空数据 renderRounds 不报错', () => X.renderRounds());
  ok('renderConfigPreview 不报错', () => X.renderConfigPreview(cfg.config));
  ok('exportData 数据源标记为 cloud', () => {
    X.exportData();
    if (X.DataSource.isCloud !== true) throw new Error('isCloud 未置位');
  });

  console.log('CLOUD_TEST_RESULT pass=' + pass + ' fail=' + fail);
  if (fail > 0) process.exitCode = 1;
})().catch(e => { console.error('FATAL', e.message); process.exit(1); });
