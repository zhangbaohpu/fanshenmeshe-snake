/**
 * 词云绘制引擎
 *
 * 目标风格：参考图那种「中心超大 → 边缘很小」的连续字号、十几种颜色混排、
 * 部分斜排/竖排、密集椭圆云朵状。
 *
 * 关键设计：
 * 1. 布局用确定性随机（按词条文本 hash），同一批词每次布局完全一致，
 *    否则 Canvas 每帧重绘会让词云不停跳动。
 * 2. 布局结果按数据签名缓存，逐帧只做 fillText，不重算碰撞。
 * 3. theme='light' 白底多彩（分享图），theme='dark' 暗底霓虹（游戏内）。
 */

const LIGHT_PALETTE = [
  '#2563EB', '#EA580C', '#059669', '#DC2626', '#7C3AED', '#0891B2',
  '#D97706', '#0D9488', '#DB2777', '#4F46E5', '#65A30D', '#0284C7',
  '#BE123C', '#C2410C', '#1D4ED8', '#9333EA', '#0F766E', '#B45309'
];
const DARK_PALETTE = [
  '#22D3EE', '#F472B6', '#FBBF24', '#A3E635', '#A78BFA', '#FB7185',
  '#38BDF8', '#FB923C', '#34D399', '#C084FC', '#FACC15', '#60A5FA',
  '#F87171', '#2DD4BF', '#818CF8', '#F0ABFC', '#4ADE80', '#FDBA74'
];

const FONT = '"PingFang SC","Microsoft YaHei",sans-serif';
const layoutCache = new Map();

function hashStr(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function seededRandom(seed) {
  let s = seed >>> 0;
  return function () {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function collides(r, placed, pad) {
  for (let i = 0; i < placed.length; i++) {
    const p = placed[i];
    if (!(r.x + r.w + pad < p.x || p.x + p.w + pad < r.x ||
          r.y + r.h + pad < p.y || p.y + p.h + pad < r.y)) return true;
  }
  return false;
}

function computeLayout(ctx, items, x, y, w, h, opts) {
  const theme = opts.theme || 'dark';
  const palette = theme === 'light' ? LIGHT_PALETTE : DARK_PALETTE;
  const maxFs = opts.max || 34;
  const minFs = opts.min || (theme === 'light' ? 11 : 10);
  const pad = opts.pad === undefined ? 0 : opts.pad;

  const sorted = items.slice()
    .filter((it) => it && it.text)
    .sort((a, b) => (Number(b.count) || 1) - (Number(a.count) || 1))
    .slice(0, 80);
  const n = sorted.length;
  const placed = [];
  if (!n) return placed;

  const cx = x + w / 2, cy = y + h / 2;
  const maxSteps = Math.ceil(Math.max(w, h) * 1.2);

  sorted.forEach((it, idx) => {
    // 排名 → 连续字号（幂次让大词更突出，小词更多）
    const t = n <= 1 ? 1 : 1 - idx / (n - 1);
    const fs = Math.round(minFs + Math.pow(t, 2.1) * (maxFs - minFs));
    ctx.font = '700 ' + fs + 'px ' + FONT;
    const tw = ctx.measureText(it.text).width;

    const rnd = seededRandom(hashStr(String(it.text)));
    let angles = [0];
    if (t < 0.82) angles = [0, (rnd() > 0.5 ? 1 : -1) * (18 + rnd() * 28)];
    if (t < 0.45) angles = [0, (rnd() > 0.5 ? 1 : -1) * (25 + rnd() * 40), 90, -90];

    const color = palette[(idx * 7 + String(it.text).length) % palette.length];

    for (let ai = 0; ai < angles.length; ai++) {
      const angle = angles[ai];
      const rad = angle * Math.PI / 180;
      const cr = Math.abs(Math.cos(rad)), sr = Math.abs(Math.sin(rad));
      const bw = tw * cr + fs * sr + 3;
      const bh = tw * sr + fs * cr + 3;
      for (let step = 0; step < maxSteps; step++) {
        const a = step * 0.32;
        const r = 1.5 + step * 0.75;
        const px = cx + Math.cos(a) * r;
        const py = cy + Math.sin(a) * r * 0.72;
        const rect = { x: px - bw / 2, y: py - bh / 2, w: bw, h: bh };
        if (rect.x < x + 2 || rect.y < y + 2 ||
            rect.x + rect.w > x + w - 2 || rect.y + rect.h > y + h - 2) continue;
        if (collides(rect, placed, pad)) continue;
        placed.push({
          text: it.text, fs, color, angle,
          cx: px, cy: py, x: rect.x, y: rect.y, w: bw, h: bh
        });
        return;
      }
    }
    // 所有角度都放不下：跳过该词，不影响其他词
  });
  return placed;
}

function getLayout(ctx, items, x, y, w, h, opts) {
  const sig = JSON.stringify([
    items.map((it) => [it.text, it.count]), x, y, w, h,
    opts.max, opts.min, opts.theme, opts.pad
  ]);
  if (layoutCache.has(sig)) return layoutCache.get(sig);
  const layout = computeLayout(ctx, items, x, y, w, h, opts);
  if (layoutCache.size > 12) layoutCache.clear();
  layoutCache.set(sig, layout);
  return layout;
}

/**
 * 绘制词云
 * @param {CanvasRenderingContext2D} ctx
 * @param {Array} items [{text,count,tier}]
 * @param {number} x @param {number} y @param {number} w @param {number} h
 * @param {object} opts {theme:'light'|'dark', max, min, noBg, bg, pad}
 */
function drawCloudArt(ctx, items, x, y, w, h, opts) {
  opts = opts || {};
  const theme = opts.theme || 'dark';
  if (!opts.noBg) {
    if (theme === 'light') {
      ctx.fillStyle = opts.bg || '#FFFFFF';
      ctx.fillRect(x, y, w, h);
    } else {
      const g = ctx.createLinearGradient(x, y, x, y + h);
      g.addColorStop(0, '#0A1426');
      g.addColorStop(1, '#0D0818');
      ctx.fillStyle = g;
      ctx.fillRect(x, y, w, h);
    }
  }
  const layout = getLayout(ctx, items || [], x, y, w, h, opts);
  layout.forEach((it) => {
    ctx.save();
    ctx.translate(it.cx, it.cy);
    if (it.angle) ctx.rotate(it.angle * Math.PI / 180);
    ctx.font = '700 ' + it.fs + 'px ' + FONT;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    if (theme === 'dark') {
      ctx.shadowColor = it.color;
      ctx.shadowBlur = Math.min(12, it.fs * 0.4);
    }
    ctx.fillStyle = it.color;
    ctx.fillText(it.text, 0, 0);
    ctx.restore();
  });
}

module.exports = { drawCloudArt, LIGHT_PALETTE, DARK_PALETTE };
