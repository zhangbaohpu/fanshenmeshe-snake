/**
 * 食物布局：把一个词拆成若干字，横向或竖向占多个格子。
 * 蛇头碰到词占用的任意一格即吃到整词。
 *
 * 设计要点：
 * - 与玩法解耦，solo / coop_online 共用同一套生成与碰撞规则。
 * - 快照只需传 x/y/orient/cells，队友端可重建，保证联网两端一致。
 */

/**
 * 生成一个食物。
 * @param {object} word 词条 {t, tier}
 * @param {object} occupied 被占用的格子 map：{ "x,y": 1 }
 * @param {object} opts { grid, rnd }
 * @returns {object} food { x, y, orient, cells, chars, word }
 */
function makeFood(word, occupied, opts) {
  opts = opts || {};
  const grid = opts.grid || 20;
  const rnd = typeof opts.rnd === 'function' ? opts.rnd : Math.random;
  const text = (word && word.t) || '';
  const chars = Array.from(text);
  const len = Math.max(1, chars.length);

  for (let n = 0; n < 400; n++) {
    const orient = rnd() < 0.5 ? 'h' : 'v';
    const maxX = orient === 'h' ? grid - len : grid - 1;
    const maxY = orient === 'v' ? grid - len : grid - 1;
    if (maxX < 0 || maxY < 0) continue;
    const x = Math.floor(rnd() * (maxX + 1));
    const y = Math.floor(rnd() * (maxY + 1));
    const cells = [];
    let ok = true;
    for (let i = 0; i < len; i++) {
      const cx = orient === 'h' ? x + i : x;
      const cy = orient === 'v' ? y + i : y;
      if (occupied && occupied[cx + ',' + cy]) { ok = false; break; }
      cells.push({ x: cx, y: cy });
    }
    if (ok) return { x, y, orient, cells, chars, word };
  }

  // 兜底：极端情况下放在 (0,0) 单格，保证游戏不中断
  return { x: 0, y: 0, orient: 'h', cells: [{ x: 0, y: 0 }], chars, word };
}

/** 蛇头坐标是否命中食物任意一格 */
function foodContains(food, x, y) {
  if (!food) return false;
  if (Array.isArray(food.cells) && food.cells.length) {
    for (let i = 0; i < food.cells.length; i++) {
      if (food.cells[i].x === x && food.cells[i].y === y) return true;
    }
    return false;
  }
  // 兼容旧结构（单格）
  return food.x === x && food.y === y;
}

/** 从网络快照重建 food（兼容只有 x/y/word 的旧快照） */
function foodFromSnapshot(s, wordMap) {
  if (!s) return null;
  const word = (wordMap && wordMap[s.word]) || { t: s.word || '', tier: s.tier || 'small' };
  const chars = Array.from(word.t || s.word || '');
  const orient = s.orient === 'v' ? 'v' : 'h';
  let cells = s.cells;
  if (!Array.isArray(cells) || !cells.length) {
    cells = chars.map((_, i) => (orient === 'h'
      ? { x: s.x + i, y: s.y }
      : { x: s.x, y: s.y + i }));
  }
  return { x: s.x, y: s.y, orient, cells, chars, word };
}

/** 转成 getState / 快照用的纯数据 */
function foodToState(food) {
  if (!food) return null;
  return {
    id: food.id, // 保留词 id：联网补词/吃词仲裁靠它幂等去重与本地即时确认
    x: food.x, y: food.y,
    word: food.word ? food.word.t : '',
    tier: food.word ? food.word.tier : 'small',
    orient: food.orient,
    cells: food.cells,
    chars: food.chars
  };
}

module.exports = { makeFood, foodContains, foodFromSnapshot, foodToState };
