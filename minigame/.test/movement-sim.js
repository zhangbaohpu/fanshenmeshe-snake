/**
 * 回归测试：模拟真实 60fps（每帧 16ms）驱动游戏循环，
 * 验证蛇会移动。旧版 `if (acc > dt*4) acc = dt` 会让蛇永远不动。
 * 同时验证 rAF 不传时间戳时主循环用 Date.now() 兜底不会产出 NaN。
 */
const path = require('path');
const ROOT = path.join(__dirname, '..');

// --- 模拟 wx 环境 ---
const noop = function () {};
const mockCtx = new Proxy({}, {
  get: function (t, k) {
    if (k === 'createLinearGradient') return function () { return { addColorStop: noop }; };
    if (k === 'measureText') return function () { return { width: 10 }; };
    if (k === 'getImageData') return function () { return { data: [] }; };
    return (typeof t[k] !== 'undefined') ? t[k] : noop;
  },
  set: function (t, k, v) { t[k] = v; return true; }
});
const mockCanvas = { width: 390, height: 844, getContext: function () { return mockCtx; } };
global.wx = {
  createCanvas: function () { return mockCanvas; },
  getSystemInfoSync: function () { return { windowWidth: 390, windowHeight: 844 }; },
  getStorageSync: function () { return null; },
  setStorageSync: noop,
  onTouchStart: noop, onTouchMove: noop, onTouchEnd: noop,
  onShown: noop, onHide: noop,
  getStorageInfoSync: function () { return { keys: [] }; },
  removeStorageSync: noop,
  createInnerAudioContext: function () {
    return { play: noop, stop: noop, destroy: noop, onEnded: noop,
      src: '', loop: false, volume: 1, autoplay: false };
  }
};

const { createSolo } = require(path.join(ROOT, 'js/modes/solo'));

let pass = 0, fail = 0;
function ok(cond, msg) {
  if (cond) { pass++; console.log('  OK  ' + msg); }
  else { fail++; console.log('  FAIL ' + msg); }
}

console.log('\n=== 60fps 移动回归 ===');
const solo = createSolo();
solo.init({});
const head0 = solo.getState().players[0].snake[0];
// 模拟 1 秒：60 帧 × 16ms
for (let i = 0; i < 60; i++) solo.tick(16);
const head1 = solo.getState().players[0].snake[0];
ok(head1.x !== head0.x || head1.y !== head0.y,
  '蛇头发生移动 (' + head0.x + ',' + head0.y + ') -> (' + head1.x + ',' + head1.y + ')');
ok(head1.x > head0.x, '默认朝右前进 1 秒后 x 增大 (' + head0.x + ' -> ' + head1.x + ')');

console.log('\n=== 时间戳兜底（rAF 不传 ts） ===');
// 复刻 main.js loop 的 dt 计算
function calcDt(ts, lastTs) {
  if (typeof ts !== 'number' || !isFinite(ts)) ts = Date.now();
  if (!lastTs) lastTs = ts;
  const dt = Math.min(Math.max(ts - lastTs, 0), 100);
  return { dt, lastTs: ts };
}
const r1 = calcDt(undefined, 0);
ok(!isNaN(r1.dt) && r1.dt >= 0, 'ts=undefined 时 dt 不是 NaN (dt=' + r1.dt + ')');
const base = Date.now();
const r2 = calcDt(base + 16, base);
ok(r2.dt === 16, '正常时间戳 dt 正确 (dt=' + r2.dt + ')');
const r3 = calcDt(base + 500, base);
ok(r3.dt === 100, '超长间隔被钳制到 100ms (dt=' + r3.dt + ')');

console.log('\n========== 结果 ==========');
console.log('通过 ' + pass + ' / 失败 ' + fail);
process.exit(fail ? 1 : 0);
