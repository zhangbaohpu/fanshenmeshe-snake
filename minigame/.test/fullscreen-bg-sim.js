/* 回归：背景网格铺满设备全屏，游戏内容仍用逻辑坐标下移 */
const assert = require('assert');
let pass = 0;
function ok(cond, msg) { if (!cond) throw new Error('FAIL: ' + msg); console.log('  ok - ' + msg); pass++; }

const fills = [];
const transforms = [];
const strokes = [];
const SW = 390, SH = 844;

const mockCtx = new Proxy({}, {
  get(t, k) {
    if (k === 'createLinearGradient' || k === 'createRadialGradient') {
      return function () { return { addColorStop: function () {} }; };
    }
    if (k === 'measureText') return function () { return { width: 0 }; };
    if (k === 'fillRect') return function (x, y, w, h) { fills.push({ x, y, w, h, fill: t.fillStyle }); };
    if (k === 'setTransform') return function (a, b, c, d, e, f) { transforms.push([a, b, c, d, e, f]); };
    if (k === 'moveTo') return function (x, y) { strokes.push({ x, y }); };
    if (typeof t[k] !== 'undefined') return t[k];
    return function () {};
  },
  set(t, k, v) { t[k] = v; return true; }
});

global.wx = {
  createCanvas: () => ({ width: 0, height: 0, getContext: () => mockCtx }),
  getSystemInfoSync: () => ({ windowWidth: SW, windowHeight: SH }),
  // 模拟胶囊 bottom=92，触发整页下移
  getMenuButtonBoundingClientRect: () => ({ bottom: 92, top: 60, height: 32 })
};

const drawPath = require.resolve('../js/ui/draw.js');
const configPath = require.resolve('../js/config.js');
delete require.cache[drawPath];
delete require.cache[configPath];
const D = require('../js/ui/draw.js');

console.log('[1] init 计算安全区');
const info = D.init();
ok(info.safeTop >= 104, '胶囊 bottom=92 时安全区下移到 >=104');
ok(info.offsetY >= 104, '内容层 offsetY 跟随下移');

console.log('[2] beginFrame 绘制顺序');
fills.length = 0; transforms.length = 0; strokes.length = 0;
D.beginFrame();
ok(transforms[0].join(',') === '1,0,0,1,0,0', '先用设备坐标系画背景');
ok(transforms[transforms.length - 1][0] === info.scale, '最后切回逻辑坐标系画内容');

console.log('[3] 背景铺满全屏');
const deepFill = fills.find((f) => f.fill === '#04060E' && f.x === 0 && f.y === 0);
ok(deepFill, '底色从 (0,0) 开始填充');
ok(deepFill && deepFill.w === SW && deepFill.h === SH, '底色覆盖整个设备屏幕 ' + SW + 'x' + SH);

const backdropFill = fills.find((f) => f.x === 0 && f.y === 0 && f.w === SW && f.h === SH);
ok(backdropFill, '渐变背景同样铺满整屏');

console.log('[4] 网格延伸到屏幕边缘（按步长排列，距边缘不超过一个步长）');
const step = 24 * info.scale;
const maxX = Math.max.apply(null, strokes.map((s) => s.x));
const maxY = Math.max.apply(null, strokes.map((s) => s.y));
ok(maxX >= SW - step, '网格竖线接近屏幕右边缘 (' + maxX.toFixed(1) + ' >= ' + (SW - step).toFixed(1) + ')');
ok(maxY >= SH - step, '网格横线接近屏幕下边缘 (' + maxY.toFixed(1) + ' >= ' + (SH - step).toFixed(1) + ')');

console.log('\n[fullscreen-bg-sim] 全部通过，共 ' + pass + ' 项');
