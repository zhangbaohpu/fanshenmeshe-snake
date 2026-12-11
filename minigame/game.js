/**
 * 烦什么蛇 · 微信小游戏入口
 * 赛博霓虹文字贪吃蛇 · 一期：单人 + 联网双人合作
 */

// 诊断包装：微信开发者工具会把堆栈压缩成 WAGame.js:1，
// 这里把错误正文（message + stack）单独打到 Console，便于定位。
function fatal(tag, e) {
  try {
    var msg = e && (e.stack || e.message || String(e));
    console.error('[SNAKE_FATAL][' + tag + '] ' + msg);
  } catch (_) {}
}

try {
  var Main = require('./js/main');
  if (!Main || typeof Main.start !== 'function') {
    fatal('module', new Error('js/main.js 未导出 start()'));
  } else {
    var ret = Main.start();
    // start() 是 async，内部抛错会变成 rejected promise
    if (ret && typeof ret.then === 'function') {
      ret.catch(function (e) { fatal('start', e); });
    }
  }
} catch (e) {
  fatal('require', e);
  throw e;
}
