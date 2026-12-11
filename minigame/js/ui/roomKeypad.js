/**
 * 房间号虚拟键盘（画布内自绘）
 *
 * 为什么不用 wx.showKeyboard：小游戏的系统软键盘会盖住画布下半部分，
 * 而房间号输入框正好在下方；输入回显依赖回调，收起时还可能把值清空，
 * 真机表现为「填了房间号没反应」。这里改为纯 Canvas 键盘，所见即所得、
 * 不弹窗、不弹软键盘，预览器和真机行为一致。
 *
 * 字符全集与 room 云函数一致：ABCDEFGHJKLMNPQRSTUVWXYZ23456789（去 O/0/I/1）
 */
const CFG = require('../config');
const D = require('./draw');

const C = CFG.COLOR;
const N = CFG.NEON;
const ROWS = ['ABCDEFGH', 'JKLMNPQR', 'STUVWXYZ', '23456789'];
const MAX = CFG.ROOM.codeLength;

// 面板几何（逻辑坐标 390x844）
const BOX = { x: 16, y: 196, w: 358, h: 566 };
const SLOT = { y: 276, w: 56, h: 60, gap: 8 };
const KEY = { w: 40, h: 54, gapX: 4, gapY: 62, y0: 356 };

function cx() { return D.getCtx(); }

/** 当前值最多显示 MAX 位；未满的格子用占位符 */
function drawSlots(value) {
  const v = String(value || '');
  const totalW = MAX * SLOT.w + (MAX - 1) * SLOT.gap;
  const sx = (D.LOGICAL_W - totalW) / 2;
  for (let i = 0; i < MAX; i++) {
    const x = sx + i * (SLOT.w + SLOT.gap);
    const filled = i < v.length;
    D.panel(x, SLOT.y, SLOT.w, SLOT.h, {
      cut: 6,
      fill: filled ? 'rgba(34,211,238,.14)' : 'rgba(4,6,14,.9)',
      stroke: filled ? 'rgba(34,211,238,.75)' : 'rgba(244,114,182,.35)',
      highlight: false
    });
    D.text(filled ? v.charAt(i) : '·', x + SLOT.w / 2, SLOT.y + SLOT.h / 2 + 1, {
      size: 26, weight: '800', align: 'center', baseline: 'middle',
      color: filled ? C.cyan : 'rgba(148,163,184,.5)',
      glow: filled ? C.cyan : null, blur: 12
    });
  }
}

/** 单个字符键 */
function drawKey(ch, x, y, w, h) {
  const c = cx();
  c.save();
  D.rr(x, y, w, h, 6);
  const g = c.createLinearGradient(0, y, 0, y + h);
  g.addColorStop(0, 'rgba(30,45,74,.95)');
  g.addColorStop(1, 'rgba(12,19,34,.95)');
  c.fillStyle = g;
  c.shadowColor = 'rgba(34,211,238,.18)'; c.shadowBlur = 8;
  c.fill();
  c.shadowBlur = 0;
  c.strokeStyle = 'rgba(34,211,238,.4)'; c.lineWidth = 1; c.stroke();
  c.restore();
  D.text(ch, x + w / 2, y + h / 2 + 1, {
    size: 20, weight: '700', align: 'center', baseline: 'middle',
    color: N.white, glow: C.cyan, blur: 6
  });
  D.hit('kpChar', x, y, w, h, { ch: ch });
}

function drawFn(id, label, x, y, w, h, color) {
  const c = cx();
  c.save();
  D.rr(x, y, w, h, 8);
  c.fillStyle = 'rgba(8,13,24,.95)';
  c.strokeStyle = color; c.lineWidth = 1; c.stroke();
  c.restore();
  D.text(label, x + w / 2, y + h / 2 + 1, {
    size: 14, weight: '700', align: 'center', baseline: 'middle', color: color
  });
  D.hit(id, x, y, w, h);
}

/** 渲染模态键盘覆盖层（在大厅页之后调用，热区后注册因而优先命中） */
function render(app) {
  const value = app.roomInput || '';
  const c = cx();

  // 半透明遮罩（逻辑坐标，覆盖内容层）
  c.save();
  c.fillStyle = 'rgba(3,5,12,.72)';
  c.fillRect(0, 0, D.LOGICAL_W, D.LOGICAL_H);
  c.restore();

  D.panel(BOX.x, BOX.y, BOX.w, BOX.h, {
    cut: 14,
    fill: 'rgba(9,14,26,.98)',
    stroke: 'rgba(244,114,182,.5)',
    glow: 'rgba(244,114,182,.18)', glowBlur: 30
  });

  D.mono('ROOM CODE // 手动输入', BOX.x + 20, BOX.y + 26, { size: 9, color: C.magenta, letterSpacing: 2 });
  D.text('输入房间号', BOX.x + 20, BOX.y + 52, { size: 20, weight: '800', color: N.white, glow: C.magenta, blur: 10 });
  drawSlots(value);
  D.mono('点选字符 · 队友创建房间后可看到房间号', D.LOGICAL_W / 2, SLOT.y + SLOT.h + 22,
    { size: 9, color: C.muted, align: 'center' });

  // 字符键：每行 8 个
  const rowW = 8 * KEY.w + 7 * KEY.gapX;
  const x0 = (D.LOGICAL_W - rowW) / 2;
  ROWS.forEach((row, r) => {
    const y = KEY.y0 + r * KEY.gapY;
    for (let i = 0; i < row.length; i++) {
      drawKey(row.charAt(i), x0 + i * (KEY.w + KEY.gapX), y, KEY.w, KEY.h);
    }
  });

  // 功能行
  const fy = KEY.y0 + 4 * KEY.gapY + 6;
  const fw = [96, 96, 116];
  const fgap = 10;
  const total = fw[0] + fw[1] + fw[2] + fgap * 2;
  let fx = (D.LOGICAL_W - total) / 2;
  drawFn('kpDel', '删除', fx, fy, fw[0], 50, C.amber); fx += fw[0] + fgap;
  drawFn('kpClear', '清空', fx, fy, fw[1], 50, C.muted); fx += fw[1] + fgap;
  drawFn('kpDone', '完成', fx, fy, fw[2], 50, C.cyan);

  D.mono('已输入 ' + value.length + ' / ' + MAX + ' 位', D.LOGICAL_W / 2, fy + 74,
    { size: 9, color: C.muted, align: 'center' });
}

module.exports = { render, MAX, ROWS };
