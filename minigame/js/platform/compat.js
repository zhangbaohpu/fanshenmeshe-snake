/**
 * 兼容层：让按「微信小游戏」API 编写的核心代码，能在多种运行时里原样运行。
 *  - 原生小游戏（game.js 入口）：wx.createCanvas / onTouch* / rAF 都是原生，install 基本不动。
 *  - WorkBuddy 应用卡预览器：只模拟了部分 API（可能没有 createSelectorQuery），
 *    这里探测到什么用什么，缺的才补，绝不主动调用不存在的方法。
 *  - 真机小程序壳（app.js + pages/index）：用 SelectorQuery 拿 2d canvas 后注入。
 *
 * 仅由小程序壳（app.js / pages/index）加载；原生小游戏入口 game.js 不加载本模块。
 */
var mainCanvas = null;
var mainIssued = false;
var touchHandlers = [];
var installed = false;

function getGlobal() {
  if (typeof globalThis !== 'undefined') return globalThis;
  if (typeof global !== 'undefined') return global;
  return {};
}

function install() {
  if (installed) return;
  installed = true;
  var g = getGlobal();

  if (typeof g.requestAnimationFrame !== 'function') {
    g.requestAnimationFrame = function (cb) {
      return setTimeout(function () { cb(Date.now()); }, 16);
    };
  }
  if (typeof g.cancelAnimationFrame !== 'function') {
    g.cancelAnimationFrame = function (id) { clearTimeout(id); };
  }

  // 触摸：小游戏原生已有全局监听就保留；否则收集回调由页面 bindtouch* 转发
  if (typeof wx.onTouchStart !== 'function') {
    wx.onTouchStart = function (cb) { if (cb) touchHandlers.push(cb); };
  }
  if (typeof wx.onTouchMove !== 'function') {
    wx.onTouchMove = function (cb) { if (cb) touchHandlers.push(cb); };
  }
  if (typeof wx.onTouchEnd !== 'function') {
    wx.onTouchEnd = function (cb) { if (cb) touchHandlers.push(cb); };
  }
}

/**
 * 提供绘制主画布。
 * 优先级：页面注入的 2d node > 运行时已有的 wx.createCanvas()（预览器/小游戏）> 离屏画布。
 * 注意：本函数只在 install 之后、且确实没有原生 createCanvas 时才覆盖 wx.createCanvas。
 */
function ensureCanvasFactory() {
  // 运行时已提供 createCanvas（小游戏或预览器模拟）：原样保留，不覆盖
  if (typeof wx.createCanvas === 'function' && !wx.__snakeCompatFactory) return;

  wx.__snakeCompatFactory = true;
  wx.createCanvas = function () {
    if (mainCanvas && !mainIssued) {
      mainIssued = true;
      return mainCanvas;
    }
    if (mainCanvas) return mainCanvas;
    if (typeof wx.createOffscreenCanvas === 'function') {
      return wx.createOffscreenCanvas({ type: '2d' });
    }
    return null;
  };
}

/** 页面 onReady 拿到 <canvas type="2d"> 节点后注入（仅真机小程序壳路径） */
function setMainCanvas(node) {
  mainCanvas = node;
  mainIssued = false;
  ensureCanvasFactory();
  return node;
}

/** 由页面的 bindtouch* 事件转发给小游戏式全局监听 */
function dispatchTouch(e) {
  var list = touchHandlers.slice();
  for (let i = 0; i < list.length; i++) {
    try { list[i](e); } catch (err) { console.warn('[compat] touch handler error', err); }
  }
}

module.exports = {
  install: install,
  ensureCanvasFactory: ensureCanvasFactory,
  setMainCanvas: setMainCanvas,
  dispatchTouch: dispatchTouch,
  hasQuery: function () { return typeof wx.createSelectorQuery === 'function'; }
};
