/**
 * 回归测试：模拟真机拿到「旧版 config.js（缺 NEON）」的代码包，
 * 验证 draw.js 的集中兜底能让 beginFrame 正常运行，不再抛
 * "Cannot read properties of undefined (reading 'bgDeep')"。
 */
const path = require('path');
const Module = require('module');

const BASE = 'D:/code/workbuddy/demo001/minigame';
const configPath = require.resolve(path.join(BASE, 'js/config.js'));
const drawPath = require.resolve(path.join(BASE, 'js/ui/draw.js'));

let pass = 0, fail = 0;
function ok(name, fn) {
  try { fn(); console.log('PASS ' + name); pass++; }
  catch (e) { console.log('FAIL ' + name + ' :: ' + e.message); fail++; }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || '断言失败'); }

// ---- 模拟微信运行时（极简画布） ----
const mockCtx = new Proxy({}, {
  get: function (t, k) {
    if (k === 'createLinearGradient' || k === 'createRadialGradient') {
      return function () { return { addColorStop: function () {} }; };
    }
    if (k === 'measureText') return function () { return { width: 0 }; };
    if (typeof t[k] !== 'undefined') return t[k];
    return function () {};
  },
  set: function (t, k, v) { t[k] = v; return true; }
});
global.wx = {
  createCanvas: function () { return { width: 0, height: 0, getContext: function () { return mockCtx; } }; },
  getSystemInfoSync: function () { return { windowWidth: 390, windowHeight: 844 }; }
};

// ---- 关键：注入「旧版 config」，把 NEON 删掉 ----
const realConfig = require(configPath);
const fakeConfig = Object.assign({}, realConfig);
delete fakeConfig.NEON;
assert(fakeConfig.NEON === undefined, '前置条件：假 config 必须没有 NEON');

const fakeModule = new Module(configPath);
fakeModule.id = configPath;
fakeModule.filename = configPath;
fakeModule.loaded = true;
fakeModule.exports = fakeConfig;
require.cache[configPath] = fakeModule;
delete require.cache[drawPath];

// ---- 加载 draw.js（应触发兜底补丁） ----
const D = require(drawPath);

ok('旧 config 缺 NEON 时 draw.js 自动补齐', function () {
  assert(require(configPath).NEON, 'CFG.NEON 应被补齐');
  assert(require(configPath).NEON.bgDeep === '#04060E', 'bgDeep 默认值应正确');
});

ok('init + beginFrame 不再抛 bgDeep 错误', function () {
  D.init();
  D.beginFrame(); // 真机崩溃点：第 57 行 CFG.NEON.bgDeep
});

ok('backdrop/grid/scan 等依赖 NEON 的原语正常', function () {
  D.beginFrame();
  D.endFrame();
});

console.log('NEON_FALLBACK_RESULT pass=' + pass + ' fail=' + fail);
if (fail > 0) process.exitCode = 1;
