/**
 * ModePlugin：联网双人 —— 帧同步确定性逻辑
 *
 * 与旧架构（本地预测 + 云函数事件仲裁）的本质区别：
 * 1. 两端不再各自算、云端仲裁；而是「相同输入 + 相同种子 + 相同逻辑」，
 *    各自跑出完全一致的状态。网络层只转发方向输入（见 js/net/lockstep.js）。
 * 2. 所有随机来源必须是确定性的：词池用种子洗牌、摆词位置用种子 PRNG，
 *    绝不用 Math.random（两端会分叉）。
 * 3. 连击窗口用逻辑步计数，不依赖 Date.now（两端时钟不同步）。
 * 4. 判定顺序固定：每步严格按 seat 0 -> 1 推进，吃词/碰撞/补词顺序两端一致。
 *
 * 玩法与单人 solo.js 完全一致：碰词任意格吃整词、吃词尾巴不动、
 * 撞墙/撞自己/撞队友即淘汰、连击 x2.5s 窗口最高 x5、全灭才结算。
 */
const CFG = require('../config');
const bus = require('../core/eventBus');
const RoundRecord = require('../core/roundRecord');
const { WORD_BANK } = require('../data/wordBank');
const FoodLayout = require('../core/foodLayout');
const { mulberry32, shuffle } = require('../core/prng');

const FOOD_COUNT = 3;

// 与 lockstep.js 的 CTRL 一致。控制帧只在房主 p=0 且 id 匹配时生效。
const CTRL = { PAUSE: 101, RESUME: 102, RESET: 103 };

// 方向码 <-> 向量，与 lockstep.js 的 ACTION 保持一致
const DIR_LIST = [
  { x: 0, y: 0 },   // 0 NONE
  { x: 0, y: -1 },  // 1 UP
  { x: 0, y: 1 },   // 2 DOWN
  { x: -1, y: 0 },  // 3 LEFT
  { x: 1, y: 0 }    // 4 RIGHT
];
function dirToCode(x, y) {
  if (x === 0 && y === -1) return 1;
  if (x === 0 && y === 1) return 2;
  if (x === -1 && y === 0) return 3;
  if (x === 1 && y === 0) return 4;
  return 0;
}

function initialPlayer(seat, diff) {
  const len = diff.startLen || 3;
  const snake = [];
  for (let i = 0; i < len; i++) {
    snake.push(seat === 0
      ? { x: 8 - i, y: 10 }
      : { x: 12 + i, y: 14 });
  }
  const dir = seat === 0 ? { x: 1, y: 0 } : { x: -1, y: 0 };
  return { snake, dir, nextDir: { x: dir.x, y: dir.y }, alive: true };
}

function blankStat() {
  return { score: 0, combo: 0, maxCombo: 0, words: [], lastEatStep: -1 };
}

function createCoopOnline() {
  let cfg = null;
  let mySeat = 0;
  let diff = CFG.DIFFICULTY[CFG.DEFAULT_DIFFICULTY] || CFG.DIFFICULTY.easy;
  let players = [];
  let foods = [];
  let stats = [blankStat(), blankStat()]; // 各自独立的分数/连击/吃词
  let bank = [];        // 本局确定性词池（洗牌后的固定序列）
  let bankPos = 0;      // 下一个要取的词位置
  let hostClientId = 0; // 帧同步房间 owner 的 clientId，控制帧身份校验
  let rnd = null;       // 摆词位置的确定性随机源
  let foodSeq = 0;
  let stepCount = 0;    // 逻辑步号，连击窗口用它
  let acc = 0;          // 帧时间累积器
  let tickMs = 200;
  let level = 1;
  let over = false;
  let paused = false;
  let started = false;
  let endReason = '';
  let myPendingDir = null; // 本机下一次要上传的方向（不直接改状态，等帧同步回灌）

  function comboWindowSteps() {
    return Math.max(2, Math.round(CFG.COMBO_WINDOW / Math.max(1, tickMs)));
  }

  function pickWord() {
    if (!bank.length) bank = shuffle(WORD_BANK, mulberry32(12345));
    // 循环取词，两端 bankPos 推进一致；跨过末尾则重新洗牌一轮（种子随之递增）
    if (bankPos >= bank.length) {
      bank = shuffle(WORD_BANK, mulberry32(1000 + foodSeq));
      bankPos = 0;
    }
    const w = bank[bankPos++];
    return { t: w.t, tier: w.tier };
  }

  function spawnFood() {
    const used = Object.create(null);
    players.forEach((p) => (p.snake || []).forEach((s) => { used[s.x + ',' + s.y] = 1; }));
    foods.forEach((f) => (f.cells || []).forEach((c) => { used[c.x + ',' + c.y] = 1; }));
    const word = pickWord();
    const f = FoodLayout.makeFood(word, used, { grid: CFG.GRID, rnd });
    f.id = 'f' + (++foodSeq);
    return f;
  }

  function hitBody(x, y, body) {
    for (let i = 0; i < body.length; i++) {
      if (body[i].x === x && body[i].y === y) return true;
    }
    return false;
  }

  /** 吃整词：计分/连击/补词，全部确定性（与 solo.eat 同规则） */
  function eatAt(seat, foodIdx, head, silent) {
    const f = foods[foodIdx];
    const wid = f.word ? f.word.t : '';
    const tier = f.word ? f.word.tier : 'small';
    const tierCfg = CFG.TIER[tier] || CFG.TIER.small;
    const st = stats[seat];

    const inWindow = st.lastEatStep >= 0 &&
      (stepCount - st.lastEatStep) <= comboWindowSteps();
    st.combo = inWindow ? Math.min(st.combo + 1, CFG.COMBO_MAX) : 1;
    st.lastEatStep = stepCount;
    if (st.combo > st.maxCombo) st.maxCombo = st.combo;

    const gained = Math.round(tierCfg.points * st.combo * (diff.scoreMul || 1));
    st.score += gained;
    st.words.push(wid);

    if (seat === mySeat && !silent) {
      bus.emit('onEat', {
        word: wid, tier, points: tierCfg.points, gained, combo: st.combo, playerId: seat,
        x: head.x * CFG.CELL + CFG.CELL / 2,
        y: head.y * CFG.CELL + CFG.CELL / 2
      });
      if (st.combo > 1) bus.emit('onCombo', { multiplier: st.combo, playerId: seat });
    } else if (wid) {
      // 队友吃词：飘字静默（音效/词云不重复计入本机存档）
      bus.emit('onEat', {
        word: wid, tier, gained, combo: st.combo, playerId: seat, silent: true,
        x: head.x * CFG.CELL + CFG.CELL / 2,
        y: head.y * CFG.CELL + CFG.CELL / 2
      });
    }

    foods.splice(foodIdx, 1);
    foods.push(spawnFood());
  }

  /** 推进某一条蛇一步；返回是否淘汰 */
  function stepPlayer(seat) {
    const pl = players[seat];
    if (!pl || !pl.alive) return false;
    // 兜底：绝不允许「反向掉头」。方向校验在 onFrame 里已做过（相对已生效方向），
    // 这里再挡一次 —— 反向会让蛇头直接钻进自己身体，表现得就像「点了转向却撞墙」。
    if (pl.nextDir.x === -pl.dir.x && pl.nextDir.y === -pl.dir.y) {
      pl.nextDir = { x: pl.dir.x, y: pl.dir.y };
    }
    const head = { x: pl.snake[0].x + pl.nextDir.x, y: pl.snake[0].y + pl.nextDir.y };
    pl.dir = pl.nextDir;

    let willEatIdx = -1;
    for (let i = 0; i < foods.length; i++) {
      if (FoodLayout.foodContains(foods[i], head.x, head.y)) { willEatIdx = i; break; }
    }

    // 撞墙
    if (head.x < 0 || head.x >= CFG.GRID || head.y < 0 || head.y >= CFG.GRID) {
      return eliminate(seat, 'wall');
    }
    // 撞自己（吃到词时尾巴不动）
    const selfBody = willEatIdx >= 0 ? pl.snake : pl.snake.slice(0, -1);
    if (hitBody(head.x, head.y, selfBody)) return eliminate(seat, 'body');

    // 撞队友：队友存活时碰其任意身格即淘汰（与单人碰身一致）
    const other = players[1 - seat];
    if (other && other.alive && other.snake && other.snake.length &&
        hitBody(head.x, head.y, other.snake)) {
      return eliminate(seat, 'body');
    }

    pl.snake.unshift(head);
    if (willEatIdx >= 0) eatAt(seat, willEatIdx, head, false);
    else pl.snake.pop();
    return false;
  }

  function eliminate(seat, reason) {
    const pl = players[seat];
    if (pl) { pl.alive = false; pl.snake = []; }
    if (!endReason) endReason = reason;
    // 淘汰事件：两端都会执行到这里（确定性），mine 用来区分「我死了」还是「队友死了」，
    // 上层据此给「观战中 / 队友已淘汰」的提示。只在一方首次死亡时通知。
    if (pl) {
      bus.emit('onEliminated', { seat, mine: seat === mySeat, reason });
    }
    return true;
  }

  /** 固定顺序 0 -> 1 推进一个逻辑步（两端完全一致） */
  function stepOnce() {
    stepCount++;
    stepPlayer(0);
    stepPlayer(1);

    // 等级/速度由本机两人总分决定；两端分数一致，故 stepMs 一致
    const team = stats[0].score + stats[1].score;
    level = Math.floor(team / CFG.SCORE_PER_LEVEL) + 1;
    tickMs = Math.max(diff.tickMin, diff.tickBase - (level - 1) * diff.tickStep);

    const allDead = players.every((p) => !p.alive);
    if (allDead && !over) {
      over = true;
      started = false;
      bus.emit('onGameOver', { reason: endReason || 'body', record: createRecord() });
    }
  }

  function createRecord() {
    const perPlayer = [0, 1].map((seat) => ({
      role: seat === 0 ? 'host' : 'guest',
      score: stats[seat].score,
      maxCombo: stats[seat].maxCombo,
      words: stats[seat].words.slice(),
      alive: !!players[seat] && players[seat].alive
    }));
    const mine = stats[mySeat];
    return RoundRecord.create({
      modeId: 'coop_online',
      score: mine.score,
      maxCombo: mine.maxCombo,
      words: mine.words.slice(),
      duration: Math.max(1, Math.round(stepCount * tickMs / 1000)),
      participants: [],
      roomId: cfg && cfg.roomId ? cfg.roomId : null,
      matchId: cfg && cfg.roomId ? (cfg.roomId + '#' + (cfg.round || 1)) : null,
      difficulty: diff.id,
      teamScore: stats[0].score + stats[1].score,
      groupKey: (cfg && cfg.groupKey) || null,
      groupMembers: (cfg && cfg.groupMembers) ? cfg.groupMembers.slice() : [],
      perPlayer
    });
  }

  /** 按当前 cfg 重新初始化整局；房主 RESET 控制帧两端同帧调用 */
  function resetRound(config) {
    cfg = config || {};
    mySeat = cfg.seat || 0;
    hostClientId = Number(cfg.hostClientId) || 0;
    diff = CFG.DIFFICULTY[cfg.difficulty] || CFG.DIFFICULTY[CFG.DEFAULT_DIFFICULTY] || CFG.DIFFICULTY.easy;

    // 确定性起点：同名房间 + 同回合 => 同种子 => 同词池/同摆位
    const seed = cfg.seed || ((String(cfg.roomId || 'FS') + '#' + (cfg.round || 1)));
    rnd = mulberry32(seed);
    bank = shuffle(WORD_BANK, mulberry32(seed));
    bankPos = 0;
    foodSeq = 0;

    players = [initialPlayer(0, diff), initialPlayer(1, diff)];
    stats = [blankStat(), blankStat()];
    foods = [];
    stepCount = 0;
    acc = 0;
    level = 1;
    tickMs = diff.tickBase;
    over = false;
    paused = false;
    started = true;
    endReason = '';
    myPendingDir = null;
    for (let i = 0; i < FOOD_COUNT; i++) foods.push(spawnFood());
  }

  return {
    meta: {
      id: 'coop_online', name: '双人组队', minPlayers: 2, maxPlayers: 2, network: 'lockstep'
    },

    init(config) { resetRound(config); },

    /** 本机方向输入：只记录待上传方向，状态变更等帧同步回灌（严格确定性） */
    onInput(playerId, input) {
      if (over || paused || !started) return;
      const seat = (typeof playerId === 'number') ? playerId : mySeat;
      if (seat !== mySeat) return;
      if (!input || typeof input.x !== 'number' || typeof input.y !== 'number') return;
      const pl = players[mySeat];
      if (!pl || !pl.alive) return;
      // 反向判定必须相对【已经生效的方向】pl.dir，不能相对【待生效方向】pl.nextDir：
      // 同一个逻辑步（200ms）里连点两次时，nextDir 只是中间态 ——
      // 用它判定会把合法转向挡掉，又会放过真正的 180° 掉头，
      // 表现就是「点了转向反而撞墙/撞自己」。
      if (input.x === -pl.dir.x && input.y === -pl.dir.y) return;
      // 与当前待生效方向相同：不必重复上报
      if (input.x === pl.nextDir.x && input.y === pl.nextDir.y) return;
      // 注意：与 pl.dir 相同是合法的 —— 表示「取消刚才那次待转」，需要上报给对端
      myPendingDir = { x: input.x, y: input.y };
    },

    /** 本机待上传的方向码（供 main 交给 lockstep.uploadInput） */
    consumePendingCode() {
      if (!myPendingDir) return 0;
      const code = dirToCode(myPendingDir.x, myPendingDir.y);
      myPendingDir = null;
      return code;
    },

    /**
     * 应用一帧网络输入（由 lockstep 的帧回调驱动）。
     * actionList 里是两端的方向码；按 seat 应用后累计帧时间，够一个 tickMs 就走一步。
     * @param {string[]} actionList
     * @param {number} frameMs 每个网络帧的毫秒数（~33ms）
     */
    onFrame(actionList, frameMs) {
      const actions = [];
      // 先解析成对象：控制帧必须先于方向/步进处理，保证两端同帧生效
      (actionList || []).forEach((raw) => {
        let obj = raw;
        if (typeof raw === 'string') { try { obj = JSON.parse(raw); } catch (e) { return; } }
        if (obj && typeof obj === 'object') actions.push(obj);
      });

      let doReset = false;
      actions.forEach((obj) => {
        if (obj.e === 'CTRL') {
          // 最高权限只在房主：p=0 且 clientId 与建房者一致；队友伪造一律丢弃
          const trusted = obj.p === 0 && hostClientId > 0 && Number(obj.id) === hostClientId;
          if (!trusted) return;
          if (obj.c === CTRL.PAUSE) paused = true;
          else if (obj.c === CTRL.RESUME) paused = false;
          else if (obj.c === CTRL.RESET) doReset = true;
          return;
        }
        const seat = obj.p === 0 ? 0 : 1;
        const code = Number(obj.a) || 0;
        if (!code || !DIR_LIST[code]) return;
        const d = DIR_LIST[code];
        const pl = players[seat];
        if (!pl || !pl.alive) return;
        // 与 onInput 同一套规则：反向相对【已生效方向】判定，两端用同一状态，结果一致。
        // 旧实现相对 nextDir 判定 → 同一逻辑步里「下」之后再来「左」会被放过，
        // 实际生效时就是从「右」直接拐「左」= 180° 掉头，蛇头撞进自己身体。
        if (d.x === -pl.dir.x && d.y === -pl.dir.y) return;
        pl.nextDir = { x: d.x, y: d.y };
      });

      // 重置：同种子重新初始化整局，双方在同帧回到起点，余下输入继续按帧推进
      if (doReset) { resetRound(cfg); return; }
      if (!started || over || paused) return;

      // 帧时间累积 -> 固定步进（两端 tickMs 由相同分数推导，天然一致）
      acc += (typeof frameMs === 'number' ? frameMs : 33);
      let guard = 0;
      while (acc >= tickMs && !over && guard++ < 8) {
        acc -= tickMs;
        stepOnce();
      }
    },

    /** 本地兜底驱动（无帧同步时用于测试/降级）：不等网络，用自己的方向推进 */
    tick(dt) {
      if (!started || over || paused) return;
      acc += dt;
      let guard = 0;
      while (acc >= tickMs && !over && guard++ < 8) {
        acc -= tickMs;
        // 把本机待定方向先落到自己的 nextDir（仅降级路径使用）
        if (myPendingDir) {
          const pl = players[mySeat];
          if (pl && pl.alive) pl.nextDir = { x: myPendingDir.x, y: myPendingDir.y };
          myPendingDir = null;
        }
        stepOnce();
      }
    },

    getState() {
      const my = stats[mySeat];
      const other = stats[1 - mySeat];
      return {
        players: players.map((p) => ({
          snake: (p.snake || []).map((s) => ({ x: s.x, y: s.y })),
          dir: { x: p.dir.x, y: p.dir.y },
          alive: !!p.alive
        })),
        food: FoodLayout.foodToState(foods[0]),
        foods: foods.map((f) => FoodLayout.foodToState(f)),
        score: my.score, level, combo: my.combo, maxCombo: my.maxCombo,
        eaten: my.words.slice(),
        over, paused, started, stepCount,
        authoritative: true, mySeat,
        teamScore: stats[0].score + stats[1].score,
        myAlive: !!(players[mySeat] && players[mySeat].alive),
        otherAlive: !!(players[1 - mySeat] && players[1 - mySeat].alive),
        groupKey: (cfg && cfg.groupKey) || null,
        remoteScore: other.score
      };
    },

    settle() { return createRecord(); },
    setPaused(v) { paused = !!v; },
    isPaused() { return !!paused; },
    isOver() { return !!over; },

    destroy() {
      players = []; foods = []; stats = [blankStat(), blankStat()];
      bank = []; rnd = null; cfg = null;
    }
  };
}

module.exports = { createCoopOnline, CTRL };
