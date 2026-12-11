/**
 * ModePlugin：单人行动
 *
 * 只负责玩法规则与状态机，不碰 UI / 存储 / 词云 / 音效。
 * 吃到词时 emit('onEat')，结束时 emit('onGameOver')，由外壳订阅。
 * 这样三期做新玩法时，词云/特效/存档全部自动复用。
 */

const CFG = require('../config');
const bus = require('../core/eventBus');
const RoundRecord = require('../core/roundRecord');
const { getBank } = require('../data/wordBank');
const FoodLayout = require('../core/foodLayout');

function createSolo() {
  let cfg = null;
  let players = [];
  let food = null;
  let recentWords = [];
  let score = 0;
  let level = 1;
  let tickMs = CFG.TICK_BASE;
  let diff = CFG.DIFFICULTY[CFG.DEFAULT_DIFFICULTY] || CFG.DIFFICULTY.easy;
  let combo = 0;
  let maxCombo = 0;
  let lastEatTime = 0;
  let eaten = [];
  let acc = 0;
  let over = false;
  let paused = false;
  let started = false;
  let startTs = 0;
  let destroyed = false;

  function makePlayer() {
    // 蛇初始长度随难度变化：简单 3 节，困难 4 节
    const len = diff.startLen || 3;
    const snake = [];
    for (let i = 0; i < len; i++) snake.push({ x: 8 - i, y: 10 });
    return {
      snake,
      dir: { x: 1, y: 0 },
      nextDir: { x: 1, y: 0 }
    };
  }

  function pickWord() {
    const bank = getBank();
    let pool = bank.filter((w) => recentWords.indexOf(w.t) < 0);
    if (!pool.length) pool = bank;
    const w = pool[Math.floor(Math.random() * pool.length)];
    recentWords.push(w.t);
    if (recentWords.length > 5) recentWords.shift();
    return w;
  }

  function spawnFood() {
    const used = Object.create(null);
    players.forEach((p) => p.snake.forEach((s) => { used[s.x + ',' + s.y] = 1; }));
    const word = pickWord();
    return FoodLayout.makeFood(word, used, { grid: CFG.GRID });
  }

  function eat() {
    const w = food.word;
    const tier = CFG.TIER[w.tier] || CFG.TIER.small;
    const now = Date.now();
    combo = (now - lastEatTime < CFG.COMBO_WINDOW)
      ? Math.min(combo + 1, CFG.COMBO_MAX) : 1;
    lastEatTime = now;
    if (combo > maxCombo) maxCombo = combo;

    const gained = Math.round(tier.points * combo * (diff.scoreMul || 1));
    score += gained;
    level = Math.floor(score / CFG.SCORE_PER_LEVEL) + 1;
    tickMs = Math.max(diff.tickMin, diff.tickBase - (level - 1) * diff.tickStep);

    eaten.push(w.t);
    bus.emit('onEat', {
      word: w.t, tier: w.tier, points: tier.points,
      gained, combo, playerId: 0,
      x: food.x * CFG.CELL + CFG.CELL / 2,
      y: food.y * CFG.CELL + CFG.CELL / 2
    });
    if (combo > 1) bus.emit('onCombo', { multiplier: combo, playerId: 0 });

    food = spawnFood();
  }

  function step() {
    const pl = players[0];
    const head = { x: pl.snake[0].x + pl.nextDir.x, y: pl.snake[0].y + pl.nextDir.y };
    pl.dir = pl.nextDir;

    // 碰到词占用的任意一格即吃到整词
    const willEat = FoodLayout.foodContains(food, head.x, head.y);
    // 撞墙
    if (head.x < 0 || head.x >= CFG.GRID || head.y < 0 || head.y >= CFG.GRID) {
      return finish('wall');
    }
    // 撞身（吃到食物时尾巴不动，否则去掉尾格）
    const bodies = willEat ? pl.snake : pl.snake.slice(0, -1);
    for (let i = 0; i < bodies.length; i++) {
      if (bodies[i].x === head.x && bodies[i].y === head.y) return finish('body');
    }
    pl.snake.unshift(head);
    if (willEat) eat(); else pl.snake.pop();
  }

  function finish(reason) {
    if (over) return;
    over = true;
    started = false;
    const record = createRecord();
    bus.emit('onGameOver', { reason, record });
    return record;
  }

  function createRecord() {
    return RoundRecord.create({
      modeId: 'solo',
      score,
      maxCombo,
      words: eaten,
      duration: Math.max(1, Math.round((Date.now() - startTs) / 1000)),
      participants: cfg && cfg.openid ? [cfg.openid] : [],
      difficulty: diff.id
    });
  }

  return {
    meta: {
      id: 'solo',
      name: '单人行动',
      minPlayers: 1,
      maxPlayers: 1,
      network: 'local'
    },

    init(config) {
      cfg = config || {};
      diff = CFG.DIFFICULTY[cfg.difficulty] || CFG.DIFFICULTY[CFG.DEFAULT_DIFFICULTY] || CFG.DIFFICULTY.easy;
      players = [makePlayer()];
      recentWords = [];
      score = 0;
      level = 1;
      tickMs = diff.tickBase;
      combo = 0;
      maxCombo = 0;
      lastEatTime = 0;
      eaten = [];
      acc = 0;
      over = false;
      paused = false;
      started = true;
      startTs = Date.now();
      food = spawnFood();
    },

    onInput(playerId, input) {
      if (!started || over || paused || playerId !== 0) return;
      if (!input || typeof input.x !== 'number' || typeof input.y !== 'number') return;
      const pl = players[0];
      // 禁止 180 度掉头
      if (input.x === -pl.nextDir.x && input.y === -pl.nextDir.y) return;
      if (input.x === pl.nextDir.x && input.y === pl.nextDir.y) return;
      pl.nextDir = { x: input.x, y: input.y };
    },

    tick(dt) {
      if (!started || over || paused) return;
      // dt 上限由主循环 loop() 钳制在 100ms，这里直接累加即可。
      // 旧版有 `if (acc > dt * 4) acc = dt`，在 60fps 下 acc 到不了 tickMs，
      // 导致蛇永远不动，已移除。
      acc += dt;
      while (acc >= tickMs && !over) {
        acc -= tickMs;
        step();
      }
    },

    getState() {
      return {
        players: players.map((p) => ({
          snake: p.snake.map((s) => ({ x: s.x, y: s.y })),
          dir: { x: p.dir.x, y: p.dir.y }
        })),
        food: FoodLayout.foodToState(food),
        score, level, combo, maxCombo,
        eaten: eaten.slice(),
        over, paused, started, difficulty: diff.id
      };
    },

    settle() {
      return createRecord();
    },

    setPaused(v) { paused = !!v; },
    isPaused() { return paused; },
    isOver() { return over; },

    destroy() {
      destroyed = true;
      players = [];
      food = null;
      eaten = [];
    }
  };
}

module.exports = { createSolo };
