/* 全屏 Canvas 页面：兼容两种运行时
 *  1) 完整小程序：用 SelectorQuery 拿 <canvas type="2d"> 节点注入
 *  2) 预览器简化环境：没有 createSelectorQuery 时，直接用 wx.createCanvas() 提供的画布
 */
var compat = require('../../js/platform/compat');
compat.install(); // 预览器可能不执行 app.js，这里确保兜底已安装（幂等）
var started = false;

function boot() {
  if (started) return;
  started = true;
  var Main = require('../../js/main');
  Main.start();
}

Page({
  data: {},

  onReady: function () {
    // 预览器可能没有 createSelectorQuery，先探测再决定走哪条路
    if (typeof wx.createSelectorQuery === 'function') {
      try {
        wx.createSelectorQuery().select('#game').fields({ node: true, size: true })
          .exec(function (res) {
            var canvas = res && res[0] && res[0].node;
            if (canvas) compat.setMainCanvas(canvas);
            boot();
          });
        return;
      } catch (e) {
        console.warn('[index] SelectorQuery 不可用，回退 createCanvas', e);
      }
    }
    // 回退：依赖运行时已有的 wx.createCanvas()（小游戏 / 预览器）
    compat.ensureCanvasFactory();
    boot();
  },

  onTouchStart: function (e) { compat.dispatchTouch(e); },
  onTouchMove: function (e) { compat.dispatchTouch(e); },
  onTouchEnd: function (e) { compat.dispatchTouch(e); }
});
