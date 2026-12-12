/**
 * Canvas 绘制基础层
 * 小游戏没有 DOM，所有界面用 Canvas 2D 绘制。
 * 采用逻辑坐标系 390x844，按实际屏幕等比缩放居中。
 * 提供：画布初始化、绘制原语、按钮热区注册与命中检测。
 */

const CFG = require('../config');

// 兜底：真机/预览器偶尔会拿到版本不一致的旧代码包（config.js 缺 NEON），
// 导致 beginFrame 读 CFG.NEON.bgDeep 抛 TypeError。CFG 是 require 单例，
// 这里补齐后，所有 require('../config') 的模块都会拿到同一份 NEON。
var FALLBACK_NEON = {
  bgDeep: '#04060E', bgTop: '#0A1426', bgBottom: '#0D0818',
  glowCyan: 'rgba(34,211,238,0.16)',
  glowMagenta: 'rgba(244,114,182,0.13)',
  glowViolet: 'rgba(167,139,250,0.10)',
  violet: '#A78BFA', rose: '#FB7185',
  panelTop: 'rgba(20,31,54,0.94)', panelBottom: 'rgba(9,14,26,0.96)',
  grid: 'rgba(34,211,238,0.055)', gridStrong: 'rgba(34,211,238,0.10)',
  hairline: 'rgba(148,163,184,0.14)', white: '#F8FAFC'
};
if (!CFG.NEON) { CFG.NEON = FALLBACK_NEON; }

const LOGICAL_W = 390;
// 逻辑高度不再写死 844：init() 按设备「可视高度 / 宽度比」重算，
// 让 390 宽的坐标系直接铺满整屏（旧实现取 min(宽比,高比) 会把画面整体缩小并留黑边，
// 真机上手感就是「字小、棋盘小、四周有黑边」）。
let LOGICAL_H = 844;
const MIN_LOGICAL_H = 720;   // 近似 16:9 的下限：再矮就按高度适配，避免内容被压扁
const MAX_LOGICAL_H = 1020;  // 折叠屏/超长屏上限：避免元素间距被拉得过散

let canvas = null;
let ctx = null;
let scale = 1;
let offsetX = 0;
let offsetY = 0;
let hitAreas = [];   // 当前帧的可点击区域 [{id,x,y,w,h,data}]
let nextFrameHits = [];

function init() {
  canvas = (typeof wx.createCanvas === 'function') ? wx.createCanvas() : null;
  if (!canvas || typeof canvas.getContext !== 'function') {
    // 预览器极简环境：连 createCanvas 都不可用时，构造一个最小 2d 上下文兜底，
    // 保证主循环不抛错（画面可能为空，但生命周期完整）。
    const noop = function () {};
    const stubCtx = new Proxy({}, {
      get: function (t, k) {
        if (k === 'createLinearGradient') return function () { return { addColorStop: noop }; };
        if (k === 'measureText') return function () { return { width: 0 }; };
        if (k === 'getImageData') return function () { return { data: [] }; };
        if (k === 'canvas') return canvas;
        return (typeof t[k] !== 'undefined') ? t[k] : noop;
      },
      set: function (t, k, v) { t[k] = v; return true; }
    });
    canvas = { width: 0, height: 0, getContext: function () { return stubCtx; } };
  }
  const info = wx.getSystemInfoSync();
  const sw = info.windowWidth;
  const sh = info.windowHeight;
  canvas.width = sw;
  canvas.height = sh;
  ctx = canvas.getContext('2d');

  // 顶部安全区：避开微信小游戏右上角胶囊（…/关闭），整页下移。
  // 优先读胶囊真实位置；预览器/旧基础库无此 API 时用 56px 兜底。
  let safeTop = 56;
  try {
    if (typeof wx.getMenuButtonBoundingClientRect === 'function') {
      const r = wx.getMenuButtonBoundingClientRect();
      if (r && r.bottom > 0 && r.bottom < sh * 0.4) {
        safeTop = Math.max(safeTop, r.bottom + 12);
      }
    }
  } catch (e) {}
  const safeBottom = 8;
  const availH = Math.max(200, sh - safeTop - safeBottom);
  // 以宽度为基准铺满：390 逻辑宽 → sw 像素，逻辑高度 = 可视高度 / 缩放比。
  const scaleW = sw / LOGICAL_W;
  let logicalH = availH / scaleW;
  if (logicalH < MIN_LOGICAL_H) {
    // 太矮（平板/横屏比例）：退回按高度适配，保持设计比例、可接受上下留白
    logicalH = MIN_LOGICAL_H;
    scale = availH / logicalH;
  } else if (logicalH > MAX_LOGICAL_H) {
    logicalH = MAX_LOGICAL_H;
    scale = availH / logicalH;
  } else {
    scale = scaleW;
  }
  LOGICAL_H = logicalH;
  offsetX = (sw - LOGICAL_W * scale) / 2;
  offsetY = safeTop + (availH - LOGICAL_H * scale) / 2;
  return { canvas, ctx, sw, sh, safeTop, scale, offsetX, offsetY, logicalH };
}

function beginFrame() {
  hitAreas = nextFrameHits;
  nextFrameHits = [];

  // 背景层：设备坐标系，铺满整屏。不做自适应下移/缩放——
  // 用户要求网格全屏，胶囊区域背后也有网格，避免顶部/底部露出纯色边。
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  const W = canvas.width;
  const H = canvas.height;
  ctx.fillStyle = CFG.NEON.bgDeep;
  ctx.fillRect(0, 0, W, H);
  drawBackdrop(W, H);
  drawGrid(W, H);
  drawScanlines(W, H);
  drawScanBeam(W, H);

  // 内容层：逻辑坐标系，整体下移避开右上角胶囊
  ctx.setTransform(scale, 0, 0, scale, offsetX, offsetY);
}

// 背景：竖向渐变 + 三处霓虹光晕（设备像素，铺满全屏）
function drawBackdrop(W, H) {
  const N = CFG.NEON;
  const g = ctx.createLinearGradient(0, 0, 0, H);
  g.addColorStop(0, N.bgTop);
  g.addColorStop(0.55, CFG.COLOR.bg);
  g.addColorStop(1, N.bgBottom);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);

  // 顶部青色光晕、底部品红光晕、中部紫色微光（半径按缩放换算，密度不变）
  ctx.save();
  radialGlow(W * 0.12, -40 * scale, 300 * scale, N.glowCyan);
  radialGlow(W * 0.9, H + 40 * scale, 320 * scale, N.glowMagenta);
  radialGlow(W * 0.5, H * 0.5, 360 * scale, N.glowViolet);
  ctx.restore();
}

function radialGlow(x, y, r, color) {
  const g = ctx.createRadialGradient(x, y, 0, x, y, r);
  g.addColorStop(0, color);
  g.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = g;
  ctx.fillRect(x - r, y - r, r * 2, r * 2);
}

// 全屏网格：步长按缩放换算，视觉密度与逻辑坐标时一致
function drawGrid(W, H) {
  ctx.save();
  ctx.lineWidth = 1;
  const step = Math.max(12, 24 * scale);
  ctx.strokeStyle = CFG.NEON.grid;
  for (let x = 0; x <= W; x += step) {
    ctx.beginPath(); ctx.moveTo(x + 0.5, 0); ctx.lineTo(x + 0.5, H); ctx.stroke();
  }
  for (let y = 0; y <= H; y += step) {
    ctx.beginPath(); ctx.moveTo(0, y + 0.5); ctx.lineTo(W, y + 0.5); ctx.stroke();
  }
  // 每 4 格一条加强线，制造层次
  ctx.strokeStyle = CFG.NEON.gridStrong;
  for (let x = 0; x <= W; x += step * 4) {
    ctx.beginPath(); ctx.moveTo(x + 0.5, 0); ctx.lineTo(x + 0.5, H); ctx.stroke();
  }
  ctx.restore();
}

function drawScanlines(W, H) {
  ctx.save();
  ctx.globalAlpha = 0.10;
  ctx.fillStyle = '#000';
  const step = Math.max(2, Math.round(3 * scale));
  for (let y = 0; y < H; y += step) ctx.fillRect(0, y, W, 1);
  ctx.restore();
}

// 缓慢下移的扫描光带（动态氛围）
function drawScanBeam(W, H) {
  const period = 5200;
  const p = (Date.now() % period) / period;
  const band = 40 * scale;
  const y = p * (H + band * 3) - band * 1.5;
  const g = ctx.createLinearGradient(0, y - band, 0, y + band);
  g.addColorStop(0, 'rgba(34,211,238,0)');
  g.addColorStop(0.5, 'rgba(34,211,238,0.045)');
  g.addColorStop(1, 'rgba(34,211,238,0)');
  ctx.save();
  ctx.fillStyle = g;
  ctx.fillRect(0, y - band, W, band * 2);
  ctx.restore();
}

function endFrame() {}

/** 注册点击热区（逻辑坐标） */
function hit(id, x, y, w, h, data) {
  nextFrameHits.push({ id, x, y, w, h, data });
}

/** 触摸点（屏幕坐标）转逻辑坐标，并做命中检测 */
function pick(touchX, touchY) {
  const lx = (touchX - offsetX) / scale;
  const ly = (touchY - offsetY) / scale;
  for (let i = hitAreas.length - 1; i >= 0; i--) {
    const a = hitAreas[i];
    if (lx >= a.x && lx <= a.x + a.w && ly >= a.y && ly <= a.y + a.h) return a;
  }
  return null;
}

function toLogical(touchX, touchY) {
  return { x: (touchX - offsetX) / scale, y: (touchY - offsetY) / scale };
}

function hitToScreenRect(x, y, w, h) {
  return {
    x: x * scale + offsetX,
    y: y * scale + offsetY,
    w: w * scale,
    h: h * scale
  };
}

// ---------- 绘制原语 ----------

function rr(x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function text(str, x, y, opts) {
  opts = opts || {};
  ctx.save();
  ctx.font = (opts.weight || '400') + ' ' + (opts.size || 12) + 'px ' + (opts.font || '"PingFang SC","Microsoft YaHei",sans-serif');
  ctx.fillStyle = opts.color || CFG.COLOR.text;
  ctx.textAlign = opts.align || 'left';
  ctx.textBaseline = opts.baseline || 'alphabetic';
  if (opts.glow) {
    ctx.shadowColor = opts.glow;
    ctx.shadowBlur = opts.blur || 10;
  }
  if (opts.letterSpacing && ctx.letterSpacing !== undefined) ctx.letterSpacing = opts.letterSpacing + 'px';
  ctx.fillText(str, x, y);
  ctx.restore();
}

function mono(str, x, y, opts) {
  opts = opts || {};
  opts.font = '"SFMono-Regular",Consolas,"Courier New",monospace';
  return text(str, x, y, opts);
}

function rect(x, y, w, h, color) {
  ctx.fillStyle = color;
  ctx.fillRect(x, y, w, h);
}

// 斜切角面板（赛博风格）— 渐变填充 + 顶部高光 + 可选发光描边
function panel(x, y, w, h, opts) {
  opts = opts || {};
  const cut = opts.cut || 10;
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(x + cut, y);
  ctx.lineTo(x + w, y);
  ctx.lineTo(x + w, y + h - cut);
  ctx.lineTo(x + w - cut, y + h);
  ctx.lineTo(x, y + h);
  ctx.lineTo(x, y + cut);
  ctx.closePath();

  if (opts.glow) {
    ctx.shadowColor = opts.glow;
    ctx.shadowBlur = opts.glowBlur || 16;
  }
  // 渐变填充：不传 fill 时用标准霓虹面板渐变
  if (opts.fill) {
    ctx.fillStyle = opts.fill;
  } else {
    const g = ctx.createLinearGradient(x, y, x, y + h);
    g.addColorStop(0, CFG.NEON.panelTop);
    g.addColorStop(1, CFG.NEON.panelBottom);
    ctx.fillStyle = g;
  }
  ctx.fill();
  ctx.shadowBlur = 0;

  if (opts.stroke) {
    ctx.strokeStyle = opts.stroke;
    ctx.lineWidth = opts.lineWidth || 1;
    ctx.stroke();
  }
  // 顶部细高光线，增强玻璃/金属质感
  if (opts.highlight !== false) {
    ctx.beginPath();
    ctx.moveTo(x + cut, y + 0.5);
    ctx.lineTo(x + w - 2, y + 0.5);
    ctx.strokeStyle = 'rgba(226,232,240,.16)';
    ctx.lineWidth = 1;
    ctx.stroke();
  }
  ctx.restore();
}

// 按钮：绘制同时注册热区（primary 主按钮 / magenta 强调 / 默认描边）
function button(id, label, x, y, w, h, opts) {
  opts = opts || {};
  const primary = opts.primary;
  const magenta = opts.magenta;
  const accent = magenta ? CFG.COLOR.magenta : CFG.COLOR.cyan;
  const color = primary ? CFG.NEON.bgDeep : accent;
  const r = opts.radius != null ? opts.radius : 5;

  ctx.save();
  if (primary) {
    // 主按钮：青→品红渐变 + 底部投影 + 双层发光
    ctx.shadowColor = CFG.COLOR.cyan;
    ctx.shadowBlur = 18;
    ctx.shadowOffsetY = 3;
    const g = ctx.createLinearGradient(x, 0, x + w, 0);
    g.addColorStop(0, CFG.COLOR.cyan);
    g.addColorStop(1, CFG.COLOR.magenta);
    ctx.fillStyle = g;
    rr(x, y, w, h, r); ctx.fill();
    ctx.shadowOffsetY = 0;
    ctx.shadowBlur = 0;
    // 顶部高光
    ctx.beginPath();
    ctx.moveTo(x + r, y + 1);
    ctx.lineTo(x + w - r, y + 1);
    ctx.strokeStyle = 'rgba(255,255,255,.5)';
    ctx.lineWidth = 1;
    ctx.stroke();
  } else {
    // 次级按钮：深色玻璃渐变 + 霓虹描边 + 左侧强调色条
    const g = ctx.createLinearGradient(x, y, x, y + h);
    g.addColorStop(0, magenta ? 'rgba(244,114,182,.12)' : 'rgba(34,211,238,.10)');
    g.addColorStop(1, CFG.NEON.panelBottom);
    ctx.fillStyle = g;
    rr(x, y, w, h, r); ctx.fill();
    ctx.shadowBlur = 0;
    ctx.strokeStyle = magenta ? 'rgba(244,114,182,.5)' : 'rgba(34,211,238,.38)';
    ctx.lineWidth = 1;
    ctx.stroke();
    // 左侧发光竖条
    ctx.save();
    ctx.shadowColor = accent; ctx.shadowBlur = 8;
    ctx.fillStyle = accent;
    rr(x + 1, y + h * 0.28, 2.5, h * 0.44, 1.25); ctx.fill();
    ctx.restore();
  }
  ctx.restore();

  text(label, x + w / 2, y + h / 2 + 1, {
    size: opts.size || 12,
    weight: primary ? '800' : '600',
    color,
    align: 'center',
    baseline: 'middle',
    glow: primary ? null : color,
    blur: 6
  });
  hit(id, x, y, w, h, opts.data);
}

// 模式大卡片：渐变 + 巨型编号水印 + 顶部色条 + 箭头
function modeCard(id, num, title, desc, x, y, w, h, magenta) {
  const accent = magenta ? CFG.COLOR.magenta : CFG.COLOR.cyan;
  panel(x, y, w, h, {
    fill: magenta ? 'rgba(244,114,182,.09)' : 'rgba(34,211,238,.10)',
    stroke: magenta ? 'rgba(244,114,182,.5)' : 'rgba(34,211,238,.5)',
    glow: magenta ? 'rgba(244,114,182,.18)' : 'rgba(34,211,238,.18)',
    glowBlur: 20
  });
  // 顶部霓虹色条
  ctx.save();
  ctx.shadowColor = accent; ctx.shadowBlur = 10;
  ctx.fillStyle = accent;
  ctx.fillRect(x + 10, y, w * 0.32, 2);
  ctx.restore();
  // 巨型编号水印（半透明）
  ctx.save();
  ctx.globalAlpha = 0.07;
  ctx.font = '800 76px "SFMono-Regular",Consolas,monospace';
  ctx.fillStyle = accent;
  ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
  ctx.fillText(num.slice(0, 2), x + w - 14, y + h / 2 + 4);
  ctx.restore();

  mono(num, x + 18, y + 28, { size: 9, color: accent, letterSpacing: 2 });
  text(title, x + 18, y + 58, { size: 19, weight: '800', color: CFG.NEON.white, glow: accent, blur: 8 });
  text(desc, x + 18, y + 82, { size: 11, color: CFG.COLOR.muted });
  // 圆形箭头徽标
  ctx.save();
  ctx.shadowColor = accent; ctx.shadowBlur = 10;
  ctx.strokeStyle = accent; ctx.lineWidth = 1.5;
  ctx.beginPath(); ctx.arc(x + w - 30, y + h / 2, 14, 0, Math.PI * 2); ctx.stroke();
  ctx.restore();
  text('→', x + w - 30, y + h / 2 + 1, { size: 15, weight: '700', color: accent, align: 'center', baseline: 'middle' });
  hit(id, x, y, w, h, { mode: magenta ? 'team' : 'solo' });
}

// 顶部返回按钮
function backButton(id, label) {
  button(id, '← ' + (label || '返回'), 20, 18, 100, 30, { size: 10 });
}

function getCtx() { return ctx; }
function getCanvas() { return canvas; }
function getSize() { return { w: LOGICAL_W, h: LOGICAL_H, scale, offsetX, offsetY }; }

module.exports = {
  LOGICAL_W,
  init, beginFrame, endFrame,
  hit, pick, toLogical, hitToScreenRect,
  rr, text, mono, rect, panel, button, modeCard, backButton,
  getCtx, getCanvas, getSize
};

// LOGICAL_H 是运行时算出来的（init 之后才有效），必须用 getter 暴露，
// 否则各模块在 require 时就拿到初始的 844，永远看不到真实高度。
Object.defineProperty(module.exports, 'LOGICAL_H', {
  enumerable: true,
  get: function () { return LOGICAL_H; }
});
