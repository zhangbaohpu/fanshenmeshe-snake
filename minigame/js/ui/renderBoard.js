/**
 * 棋盘 / HUD / 词云 绘制
 * 从网页原型搬来，适配逻辑坐标系与 wx Canvas
 */

const CFG = require('../config');
const D = require('./draw');
const CloudArt = require('./cloudArt');

function rounded(x, y, w, h, r, color, glowColor, glowBlur) {
  const ctx = D.getCtx();
  ctx.save();
  if (glowColor) { ctx.shadowColor = glowColor; ctx.shadowBlur = glowBlur || 8; }
  ctx.fillStyle = color;
  D.rr(x, y, w, h, r);
  ctx.fill();
  ctx.restore();
}

function drawEyes(hx, hy, dir, colors) {
  const ctx = D.getCtx();
  let ex, ey;
  if (dir.x === 1) { ex = [hx + 11, hx + 11]; ey = [hy + 5, hy + 11]; }
  else if (dir.x === -1) { ex = [hx + 5, hx + 5]; ey = [hy + 5, hy + 11]; }
  else if (dir.y === -1) { ex = [hx + 5, hx + 11]; ey = [hy + 5, hy + 5]; }
  else { ex = [hx + 5, hx + 11]; ey = [hy + 11, hy + 11]; }
  ctx.fillStyle = '#F8FAFC';
  for (let i = 0; i < 2; i++) { ctx.beginPath(); ctx.arc(ex[i], ey[i], 2.2, 0, Math.PI * 2); ctx.fill(); }
  ctx.fillStyle = '#04060C';
  for (let j = 0; j < 2; j++) { ctx.beginPath(); ctx.arc(ex[j] + dir.x * 0.5, ey[j] + dir.y * 0.5, 1, 0, Math.PI * 2); ctx.fill(); }
}

/**
 * 绘制棋盘
 * @param {object} state 玩法 getState()
 * @param {Array} particles 粒子数组
 * @param {object} opts {x,y,size,myPlayerIndex}
 */
function drawBoard(state, particles, opts) {
  const ctx = D.getCtx();
  opts = opts || {};
  const BOX = opts.size || 320;
  const x0 = opts.x || (D.LOGICAL_W - BOX) / 2;
  const y0 = opts.y || 0;
  const cell = BOX / CFG.GRID;

  ctx.save();
  // 棋盘底：深色渐变
  const bg = ctx.createLinearGradient(x0, y0, x0, y0 + BOX);
  bg.addColorStop(0, 'rgba(10,20,38,.96)');
  bg.addColorStop(1, 'rgba(6,9,18,.98)');
  ctx.fillStyle = bg;
  ctx.fillRect(x0, y0, BOX, BOX);
  // 网格
  ctx.strokeStyle = CFG.NEON.grid;
  ctx.lineWidth = 0.5;
  for (let i = 0; i <= CFG.GRID; i++) {
    ctx.beginPath(); ctx.moveTo(x0 + i * cell, y0); ctx.lineTo(x0 + i * cell, y0 + BOX); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(x0, y0 + i * cell); ctx.lineTo(x0 + BOX, y0 + i * cell); ctx.stroke();
  }

  // 食物：词按横/竖方向逐格绘制，每格一个字；吃到任意一格即整词。
  // 组队模式可同时存在多个词（state.foods），单人仍兼容单个 state.food。
  const foodList = (Array.isArray(state.foods) && state.foods.length)
    ? state.foods
    : (state.food ? [state.food] : []);
  foodList.forEach((f) => {
    if (!f) return;
    const tier = CFG.TIER[f.tier] || CFG.TIER.small;
    const chars = f.chars || Array.from(f.word || '');
    const cells = f.cells || [{ x: f.x, y: f.y }];
    const fs = Math.min(tier.font, cell - 3);
    const bw = cell - 2, bh = cell - 2;
    for (let i = 0; i < cells.length; i++) {
      const ch = chars[i] || '';
      const cx = x0 + cells[i].x * cell + cell / 2;
      const cy = y0 + cells[i].y * cell + cell / 2;
      ctx.save();
      ctx.shadowColor = tier.color; ctx.shadowBlur = 12;
      ctx.fillStyle = 'rgba(8,13,24,.94)';
      D.rr(ctxX(cx - bw / 2), ctxY(cy - bh / 2), bw, bh, 3); ctx.fill();
      ctx.shadowBlur = 0; ctx.strokeStyle = tier.color; ctx.lineWidth = 1; ctx.stroke();
      ctx.fillStyle = tier.color; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.font = '700 ' + fs + 'px "PingFang SC","Microsoft YaHei",sans-serif';
      ctx.fillText(ch, cx, cy + 1);
      ctx.restore();
    }
  });

  // 蛇
  (state.players || []).forEach((p, idx) => {
    // 组队模式：失败淘汰的玩家蛇从棋盘消失，存活的队友继续玩
    if (p.alive === false || !p.snake || !p.snake.length) return;
    const colors = CFG.SNAKE_COLORS[idx % CFG.SNAKE_COLORS.length];
    for (let s = 1; s < p.snake.length; s++) {
      const seg = p.snake[s];
      rounded(x0 + seg.x * cell + 1, y0 + seg.y * cell + 1, cell - 2, cell - 2, 4, colors.body, colors.body, 8);
    }
    const h = p.snake[0];
    rounded(x0 + h.x * cell + 1, y0 + h.y * cell + 1, cell - 2, cell - 2, 4, colors.head, colors.head, 15);
    drawEyes(x0 + h.x * cell, y0 + h.y * cell, p.dir, colors);
  });

  // 粒子
  (particles || []).forEach((p) => {
    ctx.globalAlpha = Math.max(0, p.life);
    ctx.fillStyle = p.color;
    ctx.fillRect(x0 + p.x, y0 + p.y, 2, 2);
  });
  ctx.globalAlpha = 1;

  // 边框（发光）
  ctx.shadowColor = CFG.COLOR.cyan;
  ctx.shadowBlur = 12;
  ctx.strokeStyle = 'rgba(34,211,238,.55)';
  ctx.lineWidth = 1;
  ctx.strokeRect(x0, y0, BOX, BOX);
  ctx.shadowBlur = 0;
  // 四角装饰角标
  const L = 14, t = 2;
  ctx.fillStyle = CFG.COLOR.cyan;
  // 左上
  ctx.fillRect(x0, y0, L, t); ctx.fillRect(x0, y0, t, L);
  // 右上
  ctx.fillRect(x0 + BOX - L, y0, L, t); ctx.fillRect(x0 + BOX - t, y0, t, L);
  // 左下
  ctx.fillRect(x0, y0 + BOX - t, L, t); ctx.fillRect(x0, y0 + BOX - L, t, L);
  // 右下
  ctx.fillRect(x0 + BOX - L, y0 + BOX - t, L, t); ctx.fillRect(x0 + BOX - t, y0 + BOX - L, t, L);
  ctx.restore();
}

// 内部坐标偏移辅助（绘制食物时用绝对坐标）
function ctxX(v) { return v; }
function ctxY(v) { return v; }

/** HUD 三个数据格 */
function drawHud(score, best, level, y, h) {
  const W = D.LOGICAL_W;
  const H = h || 52;
  const labels = [['SCORE', String(score), CFG.COLOR.cyan], ['BEST', String(best), CFG.COLOR.amber], ['LEVEL', String(level), CFG.COLOR.magenta]];
  const gap = 8;
  const cw = (W - 40 - gap * 2) / 3;
  labels.forEach((it, i) => {
    const x = 20 + i * (cw + gap);
    panelCell(x, y, cw, H, it[1], it[0], it[2]);
  });
}

function panelCell(x, y, w, h, value, label, color) {
  const ctx = D.getCtx();
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(x + 8, y); ctx.lineTo(x + w, y); ctx.lineTo(x + w, y + h - 8);
  ctx.lineTo(x + w - 8, y + h); ctx.lineTo(x, y + h); ctx.lineTo(x, y + 8);
  ctx.closePath();
  const g = ctx.createLinearGradient(0, y, 0, y + h);
  g.addColorStop(0, CFG.NEON.panelTop);
  g.addColorStop(1, CFG.NEON.panelBottom);
  ctx.fillStyle = g; ctx.fill();
  ctx.strokeStyle = 'rgba(34,211,238,.3)'; ctx.lineWidth = 1; ctx.stroke();
  // 顶部高光
  ctx.beginPath(); ctx.moveTo(x + 8, y + 0.5); ctx.lineTo(x + w, y + 0.5);
  ctx.strokeStyle = 'rgba(226,232,240,.18)'; ctx.stroke();
  ctx.restore();
  D.text(value, x + w / 2, y + h * 0.5, { size: Math.round(h * 0.42), weight: '800', color, align: 'center', baseline: 'middle', glow: color, blur: 12 });
  D.mono(label, x + w / 2, y + h * 0.85, { size: 9, color: CFG.COLOR.muted, align: 'center', baseline: 'middle', letterSpacing: 1 });
}

/**
 * 词云绘制（委托给 cloudArt 引擎：连续字号 / 多彩 / 旋转 / 密集椭圆布局）
 * @param {Array} items [{text,count,tier}]
 */
function drawCloud(items, x, y, w, h, opts) {
  CloudArt.drawCloudArt(D.getCtx(), items, x, y, w, h, opts || {});
}

/**
 * 用指定 ctx 画词云（供分享卡片用独立 canvas）
 */
function drawCloudProxy(targetCtx, items, x, y, w, h, opts) {
  CloudArt.drawCloudArt(targetCtx, items, x, y, w, h, opts || {});
}

module.exports = { drawBoard, drawHud, drawCloud, drawCloudProxy };
