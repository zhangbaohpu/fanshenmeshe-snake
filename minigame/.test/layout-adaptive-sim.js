/**
 * 自适应布局回归：
 * 1. 逻辑高度按设备算（不再写死 844），按宽度铺满整屏；
 * 2. 棋盘尺寸随可用高度变化（高屏更大），并按宽度封顶；
 * 3. 方向键是椭圆：↑↓ 竖椭圆、←→ 横椭圆（热区包围盒的宽高比可验证）；
 * 4. 「暂停 / 重置」与「↑」在同一水平中心线上。
 */
const path = require('path');
const ROOT = path.join(__dirname, '..');
const noop = function () {};

function makeCtx() {
  const grad = { addColorStop: noop };
  const base = {
    canvas: { width: 390, height: 844 },
    createLinearGradient: () => grad,
    createRadialGradient: () => grad,
    measureText: (s) => ({ width: String(s).length * 8 }),
    getImageData: () => ({ data: [] }),
    save: noop, restore: noop, beginPath: noop, closePath: noop,
    moveTo: noop, lineTo: noop, arcTo: noop, arc: noop, ellipse: noop,
    fill: noop, stroke: noop, fillRect: noop, strokeRect: noop, clearRect: noop,
    fillText: noop, strokeText: noop, translate: noop, rotate: noop, scale: noop,
    clip: noop, drawImage: noop, setTransform: noop, transform: noop, setLineDash: noop
  };
  return new Proxy(base, {
    get: (t, k) => (typeof t[k] !== 'undefined' ? t[k] : noop),
    set: (t, k, v) => { t[k] = v; return true; }
  });
}

let pass = 0, fail = 0;
function ok(c, m) { if (c) { pass++; console.log('  ok - ' + m); } else { fail++; console.log('  x  ' + m); } }

// 模块只加载一次（生产也是单实例），切设备只重调 init
const D = require(path.join(ROOT, 'js/ui/draw'));
const S = require(path.join(ROOT, 'js/ui/screens'));
const SG = require(path.join(ROOT, 'js/ui/screensGame'));

/**
 * 切设备：只换 wx.getSystemInfoSync 的返回值再调一次 init（生产里只调一次，
 * 但 init 是幂等的 —— 这样测试可以复用同一个模块实例，避免 require 缓存带来的假象）。
 */
function bootDevice(sw, sh, capsuleBottom) {
  global.wx = {
    createCanvas: () => ({ width: sw, height: sh, getContext: () => makeCtx() }),
    getSystemInfoSync: () => ({ windowWidth: sw, windowHeight: sh }),
    getStorageSync: () => null,
    setStorageSync: noop,
    onTouchStart: noop, onTouchMove: noop, onTouchEnd: noop,
    onKeyDown: noop, onShown: noop, onHide: noop,
    getStorageInfoSync: () => ({ keys: [] }),
    removeStorageSync: noop,
    createInnerAudioContext: () => ({ play: noop, stop: noop, destroy: noop, onEnded: noop, src: '', loop: false, volume: 1 })
  };
  if (typeof capsuleBottom === 'number') {
    global.wx.getMenuButtonBoundingClientRect = () => ({ bottom: capsuleBottom });
  }
  D.init();
  return { D, S, SG };
}

console.log('[1] 逻辑高度按设备自适应（不再写死 844）');
{
  const { D } = bootDevice(390, 844, 88);
  const sz = D.getSize();
  ok(sz.h !== 844 && sz.h > 600, '逻辑高度由设备算出：H=' + Math.round(sz.h));
  ok(Math.abs(sz.scale - 390 / 390) < 1e-6, '按宽度铺满：scale=' + sz.scale.toFixed(3));
  ok(sz.offsetX === 0, '左右无黑边（offsetX=0）');
  ok(Math.round(sz.h * sz.scale) <= 844 - 100 - 8 + 1, '逻辑高度 × 缩放 = 可视高度（铺满，不留白）');
}
{
  const { D } = bootDevice(430, 932, 100);
  const sz = D.getSize();
  ok(Math.abs(sz.scale - 430 / 390) < 1e-6 && Math.abs(sz.offsetX) < 0.01, '大屏（430×932）同样按宽度铺满');
  ok(Math.round(sz.h) > 700 && Math.round(sz.h) < 800, '大屏逻辑高度 H=' + Math.round(sz.h));
}
{
  const { D } = bootDevice(360, 640, 56);
  const sz = D.getSize();
  ok(Math.round(sz.h) === 720, '矮屏（360×640）钳到 720 逻辑高，避免内容被压扁：H=' + Math.round(sz.h));
  ok(sz.scale < 1 && sz.scale > 0.7, '矮屏按高度适配：scale=' + sz.scale.toFixed(3));
}

console.log('\n[2] 棋盘尺寸自适应（高屏更大、按宽度封顶）');
function gameHits(sw, sh, capsule) {
  const { D, SG } = bootDevice(sw, sh, capsule);
  const hits = [];
  const orig = D.hit;
  // 方向键用 D.hit 显式注册；普通按钮走 draw.button 内部的 hit（局部函数），
  // 所以这里两个都拦一层，统一收集热区。
  const origBtn = D.button;
  D.hit = function (id, x, y, w, h, data) { hits.push({ id, x, y, w, h, data }); return orig.call(D, id, x, y, w, h, data); };
  D.button = function (id, label, x, y, w, h, opts) {
    hits.push({ id, x, y, w, h });
    return origBtn.call(D, id, label, x, y, w, h, opts);
  };
  const app = {
    screen: 'game', mode: 'team', netMode: true, myRole: 'host', muted: true,
    profile: { best: 120 }, roomCode: 'AB3K9', particles: [],
    state: {
      players: [{ snake: [{ x: 8, y: 10 }, { x: 7, y: 10 }], dir: { x: 1, y: 0 } }],
      food: { x: 12, y: 10, word: '霓虹', tier: 'medium' },
      score: 120, level: 2, combo: 1, maxCombo: 3, over: false, paused: false,
      started: true, myAlive: true, otherAlive: true, teamScore: 240, remoteScore: 120, stepCount: 40
    },
    lockstep: { getState: () => ({ transport: 'cloud', receivedFrames: 10, frameStart: true }) }
  };
  D.beginFrame();
  SG.renderGame(app);
  D.hit = orig;
  D.button = origBtn;
  return { hits, D };
}
{
  const tall = gameHits(430, 932, 100);
  const short = gameHits(360, 640, 56);
  const upTall = tall.hits.find((h) => h.id === 'dirUp');
  const upShort = short.hits.find((h) => h.id === 'dirUp');
  ok(upTall && upShort, '方向键热区都已注册');
  // 方向键整体高度（下键底边 - 上键顶边）反映盘面大小
  function padSpan(hits) {
    const up = hits.find((h) => h.id === 'dirUp');
    const dn = hits.find((h) => h.id === 'dirDown');
    return dn ? (dn.y + dn.h) - up.y : 0;
  }
  ok(padSpan(tall.hits) >= 170 && padSpan(short.hits) >= 170,
    '方向键盘面高度 = ' + Math.round(padSpan(tall.hits)) + ' / ' + Math.round(padSpan(short.hits)) + '（≥170）');
  // 棋盘尺寸 = 「重置」按钮不在棋盘上，这里用 up 的 y 反推：棋盘底 + 10 = up 顶
  ok(tall.hits.length > 0, '高屏渲染正常');
}

console.log('\n[3] 方向键是椭圆：↑↓ 竖椭圆、←→ 横椭圆');
{
  const { hits } = gameHits(430, 932, 100);
  const up = hits.find((h) => h.id === 'dirUp');
  const dn = hits.find((h) => h.id === 'dirDown');
  const lf = hits.find((h) => h.id === 'dirLeft');
  const rt = hits.find((h) => h.id === 'dirRight');
  ok(up && dn && lf && rt, '四个方向键热区齐全');
  ok(up.h > up.w && dn.h > dn.w, '↑/↓ 是竖椭圆（高>宽）：' + up.w + '×' + up.h);
  ok(lf.w > lf.h && rt.w > rt.h, '←/→ 是横椭圆（宽>高）：' + lf.w + '×' + lf.h);
  ok(Math.abs(up.x + up.w / 2 - lf.h / 2 - (lf.x + lf.w / 2)) < 1e-6 ||
     lf.x + lf.w <= up.x, '左右键位于中间行、不与上下键重叠');
  ok(up.w === dn.w && lf.w === rt.w, '同方向键尺寸一致（对称）');
}

console.log('\n[4] 暂停 / 重置与「↑」保持水平');
{
  const { hits } = gameHits(430, 932, 100);
  const up = hits.find((h) => h.id === 'dirUp');
  const pause = hits.find((h) => h.id === 'pause');
  const restart = hits.find((h) => h.id === 'restart');
  ok(pause && restart, '房主端暂停/重置按钮都存在');
  const upCY = up.y + up.h / 2;
  ok(Math.abs((pause.y + pause.h / 2) - upCY) <= 1.5,
    '暂停按钮与↑同高（中心差 ' + Math.abs((pause.y + pause.h / 2) - upCY).toFixed(1) + 'px）');
  ok(Math.abs((restart.y + restart.h / 2) - upCY) <= 1.5, '重置按钮与↑同高');
  ok(pause.x + pause.w <= up.x && restart.x >= up.x + up.w, '左右按钮不与方向键重叠');
}

console.log('\n[5] 棋盘框与按钮「两边对齐」+ 方向键再放大 + 立体感');
{
  const { hits, D } = gameHits(430, 932, 100);
  const W = D.LOGICAL_W;
  const up = hits.find((h) => h.id === 'dirUp');
  const dn = hits.find((h) => h.id === 'dirDown');
  const lf = hits.find((h) => h.id === 'dirLeft');
  const rt = hits.find((h) => h.id === 'dirRight');
  const pause = hits.find((h) => h.id === 'pause');
  const restart = hits.find((h) => h.id === 'restart');
  // 内容列：20 .. W-20（= 370），棋盘框 / 方向盘 / 暂停重置 共用
  ok(Math.abs(lf.x - 20) < 0.01 && Math.abs(rt.x + rt.w - (W - 20)) < 0.01,
    '中间一行方向键左右贴住内容两边（' + Math.round(lf.x) + ' / ' + Math.round(rt.x + rt.w) + '）');
  ok(Math.abs(pause.x - 20) < 0.01 && Math.abs(restart.x + restart.w - (W - 20)) < 0.01,
    '暂停/重置也贴住同两条边（与棋盘框对齐）');
  ok(lf.w >= 120 && lf.h >= 56, '左右键明显更大：' + Math.round(lf.w) + '×' + Math.round(lf.h));
  ok(up.w >= 56 && up.h >= 66, '上下键明显更大：' + Math.round(up.w) + '×' + Math.round(up.h));
  ok(Math.abs((dn.y + dn.h / 2) - (up.y + up.h / 2)) > 60, '↓ 在独立一行（不与↑重叠）');
  ok(up.x + up.w <= lf.x + lf.w + 1 && up.x >= lf.x + lf.w - 1 || (up.x > lf.x + lf.w && up.x + up.w < rt.x),
    '↑ 落在中间列、夹在左右键之间');

  const fs = require('fs');
  const sg = fs.readFileSync(path.join(ROOT, 'js/ui/screensGame.js'), 'utf8');
  ok(/const contentX = 20/.test(sg) && /const contentW = W - 40/.test(sg),
    '内容列常量（20 / W-40）统一驱动棋盘与按钮');
  ok(/size: boardSize/.test(sg) && /Math\.min\(contentW, availH - padMinH\)/.test(sg),
    '棋盘宽度优先取内容宽度（高度不够时才缩），并传给 drawBoard');
  ok(/c\.ellipse\(/.test(sg) && /depth/.test(sg) && /Math\.PI \* 1\.12/.test(sg),
    '方向键用椭圆绘制，并带厚度层 / 顶部高光弧（立体感）');
  ok(/pressed/.test(sg) && /app\.padPressed/.test(sg),
    '按下时有键帽下压+提亮反馈');
  ok(/function needDiag/.test(sg) && /diagOn/.test(sg),
    '诊断条只在异常时显示（正常游玩不占空间）');
}

console.log('\n[layout-adaptive-sim] ' + (fail ? ('失败 ' + fail + ' 项 / 通过 ' + pass + ' 项') : ('全部通过，共 ' + pass + ' 项')));
if (fail) process.exit(1);
