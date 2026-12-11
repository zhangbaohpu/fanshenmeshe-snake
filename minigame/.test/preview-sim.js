/**
 * 预览器极简环境模拟：验证 app.js + pages/index + main.start 能完整跑起来，
 * 且不会调用预览器未实现的 createSelectorQuery。
 */
const path = require('path');
const root = path.resolve(__dirname, '..');

const store = {};
const touches = [];
// 预览器提供的 canvas：有 width/height/getContext，但没有 createSelectorQuery
function makeCtx() {
  return new Proxy({}, {
    get(t, k) {
      if (k === 'createLinearGradient') return () => ({ addColorStop() {} });
      if (k === 'measureText') return () => ({ width: 0 });
      if (k === 'getImageData') return () => ({ data: [] });
      return (typeof t[k] !== 'undefined') ? t[k] : () => {};
    },
    set(t, k, v) { t[k] = v; return true; }
  });
}
global.wx = {
  getStorageSync: (k) => store[k],
  setStorageSync: (k, v) => { store[k] = v; },
  getSystemInfoSync: () => ({ windowWidth: 390, windowHeight: 844 }),
  createCanvas: () => ({ width: 0, height: 0, getContext: () => makeCtx() }),
  cloud: null
  // 刻意不提供 createSelectorQuery / onTouchStart / requestAnimationFrame
};

let pageDef = null;
global.Page = (def) => { pageDef = def; };
global.App = () => {};
delete global.requestAnimationFrame;
delete global.cancelAnimationFrame;

let fail = 0;
function ok(c, m) { if (!c) { fail++; console.log('  x ' + m); } else console.log('  v ' + m); }

console.log('\n[1] app.js 安装兜底');
require(path.join(root, 'app.js'));
ok(typeof global.requestAnimationFrame === 'function', 'rAF 兜底已安装');
ok(typeof wx.onTouchStart === 'function', 'onTouchStart 兜底已安装');

console.log('\n[2] pages/index 注册');
require(path.join(root, 'pages/index/index.js'));
ok(!!pageDef && typeof pageDef.onReady === 'function', 'Page 已注册含 onReady');

console.log('\n[3] onReady 在无 createSelectorQuery 环境启动');
let threw = null;
try { pageDef.onReady(); } catch (e) { threw = e; }
ok(!threw, 'onReady 不抛错' + (threw ? ' :: ' + threw.message : ''));

console.log('\n[4] 触摸事件转发');
let touched = false;
wx.onTouchStart(() => { touched = true; });
try { pageDef.onTouchStart({ touches: [{ clientX: 10, clientY: 10 }] }); } catch (e) {}
ok(touched, '触摸回调被转发');

console.log('\n========== 结果 ==========');
console.log(fail === 0 ? '全部通过' : ('失败 ' + fail));
process.exit(fail === 0 ? 0 : 1);
