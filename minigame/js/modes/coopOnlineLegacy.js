/**
 * ModePlugin：联网双人 —— 旧事件同步降级版
 *
 * 仅当设备不支持微信帧同步（鸿蒙 / 低版本微信）时使用：
 * 两端本地预测推进两条蛇，云函数只传离散事件（转向/吃词/失败），
 * 云端做权威计分仲裁。实时性不如帧同步，但在不支持 LockStep 的设备上可用。
 *
 * 正常的安卓/iOS 走 coopOnline.js（帧同步确定性版）。
 * 本文件是从帧同步改造前的实现保留下来的降级路径。
 */
const CFG = require('../config');
const bus = require('../core/eventBus');
const RoundRecord = require('../core/roundRecord');
const { WORD_MAP, getBank } = require('../data/wordBank');
const FoodLayout = require('../core/foodLayout');

const FOOD_COUNT = 3;

function makePlayer(idx, diff) {
  const len = diff.startLen || 3;
  const one = (idx === 0);
  const snake = [];
  for (let i = 0; i < len; i++) {
    snake.push(one
      ? { x: 8 - i, y: 10 }
      : { x: 12 + i, y: 14 });
  }
  return {
    snake,
    dir: one ? { x: 1, y: 0 } : { x: -1, y: 0 },
    nextDir: one ? { x: 1, y: 0 } : { x: -1, y: 0 },
    alive: true
  };
}

function createCoopOnlineLegacy() {
  let cfg = null;
  let mySeat = 0;
  let myRole = 'host';
  let players = [];
  let foods = [];
  let recentWords = [];
  let score = 0;
  let level = 1;
  let tickMs = CFG.TICK_BASE;
  let diff = CFG.DIFFICULTY[CFG.DEFAULT_DIFFICULTY];
  let combo = 0;
  let maxCombo = 0;
  let lastEatAt = 0;
  let eaten = [];
  let acc = 0;
  let over = false;
  let paused = false;
  let started = false;
  let startTs = 0;
  let world = null;
  let myDead = false;
  let remoteDead = false;
  let teamScore = 0;
  let remoteScore = 0;
  let foodSeq = 0;
  let foodsInitialized = false;
  let pendingEvents = [];
  let lastEventSeq = 0;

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
    players.forEach((p) => (p.snake || []).forEach((s) => { used[s.x + ',' + s.y] = 1; }));
    foods.forEach((f) => (f.cells || []).forEach((c) => { used[c.x + ',' + c.y] = 1; }));
    const word = pickWord();
    const f = FoodLayout.makeFood(word, used, { grid: CFG.GRID });
    f.id = 'f' + (++foodSeq) + '_' + Date.now();
    return f;
  }

  function hitBody(x, y, body) {
    for (let i = 0; i < body.length; i++) {
      if (body[i].x === x && body[i].y === y) return true;
    }
    return false;
  }

  function pushEvent(type, payload) {
    const e = Object.assign({
      eid: myRole + '_' + (++foodSeq) + '_' + Math.random().toString(36).slice(2, 6),
      type
    }, payload || {});
    pendingEvents.push(e);
    if (pendingEvents.length > 40) pendingEvents.shift();
    return e;
  }

  function stepOwn() {
    if (myDead) return;
    const pl = players[mySeat];
    if (!pl || !pl.snake.length) return;
    const head = { x: pl.snake[0].x + pl.nextDir.x, y: pl.snake[0].y + pl.nextDir.y };
    pl.dir = pl.nextDir;
    let willEatIdx = -1;
    for (let i = 0; i < foods.length; i++) {
      if (FoodLayout.foodContains(foods[i], head.x, head.y)) { willEatIdx = i; break; }
    }
    if (head.x < 0 || head.x >= CFG.GRID || head.y < 0 || head.y >= CFG.GRID) return die('wall');
    const bodies = willEatIdx >= 0 ? pl.snake : pl.snake.slice(0, -1);
    if (hitBody(head.x, head.y, bodies)) return die('body');
    const other = players[1 - mySeat];
    if (other && other.alive && other.snake && other.snake.length &&
        hitBody(head.x, head.y, other.snake)) return die('body');
    pl.snake.unshift(head);
    if (willEatIdx >= 0) eatLocal(willEatIdx, head);
    else pl.snake.pop();
  }

  function eatLocal(idx, head) {
    const f = foods[idx];
    const wid = f.word ? f.word.t : '';
    const tier = f.word ? f.word.tier : 'small';
    const tierCfg = CFG.TIER[tier] || CFG.TIER.small;
    const now = Date.now();
    combo = (now - lastEatAt < CFG.COMBO_WINDOW) ? Math.min(combo + 1, CFG.COMBO_MAX) : 1;
    lastEatAt = now;
    if (combo > maxCombo) maxCombo = combo;
    const gained = Math.round(tierCfg.points * combo * (diff.scoreMul || 1));
    score += gained;
    teamScore += gained;
    level = Math.floor(score / CFG.SCORE_PER_LEVEL) + 1;
    tickMs = Math.max(diff.tickMin, diff.tickBase - (level - 1) * diff.tickStep);
    eaten.push(wid);
    bus.emit('onEat', {
      word: wid, tier, points: tierCfg.points, gained, combo, playerId: mySeat,
      x: head ? head.x * CFG.CELL + CFG.CELL / 2 : f.x * CFG.CELL + CFG.CELL / 2,
      y: head ? head.y * CFG.CELL + CFG.CELL / 2 : f.y * CFG.CELL + CFG.CELL / 2
    });
    if (combo > 1) bus.emit('onCombo', { multiplier: combo, playerId: mySeat });
    foods.splice(idx, 1);
    const nf = spawnFood();
    foods.push(nf);
    pushEvent('eat', {
      ateId: f.id, newFood: FoodLayout.foodToState(nf),
      word: wid, tier, gained, combo
    });
  }

  function stepRemote() {
    if (remoteDead) return;
    const pl = players[1 - mySeat];
    if (!pl || !pl.snake || !pl.snake.length) return;
    const d = pl.nextDir || { x: -1, y: 0 };
    const head = { x: pl.snake[0].x + d.x, y: pl.snake[0].y + d.y };
    pl.dir = d;
    if (head.x < 0 || head.x >= CFG.GRID || head.y < 0 || head.y >= CFG.GRID) return;
    pl.snake.unshift(head);
    pl.snake.pop();
  }

  function die(reason) {
    if (myDead) return;
    myDead = true;
    if (players[mySeat]) players[mySeat].snake = [];
    started = false;
    pushEvent('dead', { reason });
  }

  function applyPeerEat(e) {
    const id = String(e.ateId || '');
    if (id) foods = foods.filter((f) => String(f.id) !== id);
    if (!e.ackOnly && e.newFood) {
      const st = FoodLayout.foodFromSnapshot(e.newFood, WORD_MAP);
      if (st) {
        st.id = e.newFood.id || ('peer_' + Math.random().toString(36).slice(2));
        if (!foods.some((f) => String(f.id) === String(st.id))) foods.push(st);
      }
    }
    if (!e.ackOnly) {
      const g = Number(e.gained) || 0;
      remoteScore += g;
      teamScore += g;
      if (e.word) {
        bus.emit('onEat', {
          word: e.word, tier: e.tier || 'small', gained: g, combo: Number(e.combo) || 0,
          playerId: 1 - mySeat, silent: true
        });
      }
    }
  }

  function applyPeerDir(e) {
    if (!e || typeof e.x !== 'number') return;
    const pl = players[1 - mySeat];
    if (!pl) return;
    const d = { x: e.x, y: e.y };
    pl.dir = d;
    pl.nextDir = d;
    if (Array.isArray(e.body) && e.body.length && pl.alive) {
      const remoteHead = e.body[0];
      const myHead = pl.snake[0];
      const drift = myHead && remoteHead
        ? Math.abs(myHead.x - remoteHead.x) + Math.abs(myHead.y - remoteHead.y) : 0;
      if (drift >= 3) pl.snake = e.body.map((s) => ({ x: Number(s.x) || 0, y: Number(s.y) || 0 }));
    }
  }

  function applyWorld(w) {
    if (!w) return;
    world = w;
    if (!foodsInitialized && Array.isArray(w.foods) && w.foods.length) {
      const aligned = w.foods.map((f) => {
        const st = FoodLayout.foodFromSnapshot(f, WORD_MAP);
        if (st) st.id = f.id;
        return st;
      }).filter(Boolean);
      if (aligned.length) foods = aligned;
      foodsInitialized = true;
    }
    const evs = Array.isArray(w.events) ? w.events : [];
    for (let i = 0; i < evs.length; i++) {
      const e = evs[i];
      const seq = Number(e.seq) || 0;
      if (seq <= lastEventSeq) continue;
      lastEventSeq = seq;
      if (e.from === myRole) continue;
      if (e.type === 'dir') applyPeerDir(e);
      else if (e.type === 'eat') applyPeerEat(e);
      else if (e.type === 'dead') {
        remoteDead = true;
        if (players[1 - mySeat]) {
          players[1 - mySeat].snake = [];
          players[1 - mySeat].alive = false;
        }
      }
    }
    if (!remoteDead) {
      const role = mySeat === 0 ? 'host' : 'guest';
      const otherRole = role === 'host' ? 'guest' : 'host';
      const os = w.snakes && w.snakes[otherRole];
      const pl = players[1 - mySeat];
      if (os && Array.isArray(os.body) && os.body.length && pl && pl.snake.length &&
          pl.snake.length === os.body.length) {
        const a = pl.snake[0], b = os.body[0];
        const drift = Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
        if (drift >= 4) {
          pl.snake = os.body.map((s) => ({ x: Number(s.x) || 0, y: Number(s.y) || 0 }));
          if (os.dir) { pl.dir = os.dir; pl.nextDir = os.dir; }
        }
      }
    }
    const ps = w.players || {};
    const mine = ps[myRole];
    if (mine && mine.alive === false && !myDead) die(mine.reason || 'body');
    teamScore = score + remoteScore;
    const confirmed = Object.create(null);
    evs.forEach((e) => { if (e.from === myRole && e.eid) confirmed[e.eid] = 1; });
    pendingEvents = pendingEvents.filter((e) => !confirmed[e.eid]);
    const wasOver = over;
    if (w.phase === 'over') {
      over = true;
      started = false;
      endReason = w.reason || '';
      if (!wasOver) bus.emit('onGameOver', { reason: endReason, record: createRecord() });
    }
  }

  function createRecord() {
    const wp = (world && world.players) || {};
    const perPlayer = ['host', 'guest'].map((role) => {
      const p = wp[role] || {};
      return {
        role,
        score: Number(p.score) || 0,
        maxCombo: Number(p.maxCombo) || 0,
        words: Array.isArray(p.words) ? p.words.slice() : [],
        alive: p.alive !== false
      };
    });
    const auth = wp[myRole] || {};
    const finalScore = typeof auth.score === 'number' ? auth.score : score;
    const finalCombo = typeof auth.maxCombo === 'number' ? auth.maxCombo : maxCombo;
    const finalWords = Array.isArray(auth.words) ? auth.words : eaten;
    return RoundRecord.create({
      modeId: 'coop_online',
      score: finalScore, maxCombo: finalCombo, words: finalWords,
      duration: Math.max(1, Math.round((Date.now() - startTs) / 1000)),
      participants: [],
      roomId: cfg && cfg.roomId ? cfg.roomId : null,
      matchId: cfg && cfg.roomId ? (cfg.roomId + '#' + (cfg.round || 1)) : null,
      difficulty: diff.id,
      teamScore: Number(world && world.score) || teamScore,
      groupKey: (world && world.groupKey) || (cfg && cfg.groupKey) || null,
      groupMembers: (world && world.members) ? world.members.slice()
        : ((cfg && cfg.groupMembers) ? cfg.groupMembers.slice() : []),
      perPlayer
    });
  }

  return {
    meta: {
      id: 'coop_online_legacy', name: '双人组队（云同步）', minPlayers: 2, maxPlayers: 2, network: 'cloud'
    },

    init(config) {
      cfg = config || {};
      mySeat = cfg.seat || 0;
      myRole = mySeat === 0 ? 'host' : 'guest';
      diff = CFG.DIFFICULTY[cfg.difficulty] || CFG.DIFFICULTY[CFG.DEFAULT_DIFFICULTY];
      players = [makePlayer(0, diff), makePlayer(1, diff)];
      recentWords = [];
      score = 0; level = 1; tickMs = diff.tickBase;
      combo = 0; maxCombo = 0; lastEatAt = 0; eaten = [];
      acc = 0; foodSeq = 0;
      over = false; paused = false; started = true; endReason = '';
      startTs = Date.now();
      foods = []; pendingEvents = []; lastEventSeq = 0; world = null;
      foodsInitialized = false;
      myDead = false; remoteDead = false; teamScore = 0; remoteScore = 0;
      if (cfg.world && Array.isArray(cfg.world.foods) && cfg.world.foods.length) {
        foods = cfg.world.foods.map((f) => {
          const st = FoodLayout.foodFromSnapshot(f, WORD_MAP);
          if (st) st.id = f.id;
          return st;
        }).filter(Boolean);
        foodsInitialized = foods.length > 0;
      }
      if (!foods.length) {
        for (let i = 0; i < FOOD_COUNT; i++) foods.push(spawnFood());
      }
    },

    onInput(playerId, input) {
      if (!started || over || paused || myDead) return;
      if (!input || typeof input.x !== 'number') return;
      const idx = (typeof playerId === 'number') ? playerId : mySeat;
      if (idx !== mySeat) return;
      const pl = players[mySeat];
      if (!pl) return;
      if (input.x === -pl.nextDir.x && input.y === -pl.nextDir.y) return;
      if (input.x === pl.nextDir.x && input.y === pl.nextDir.y) return;
      pl.nextDir = { x: input.x, y: input.y };
      pushEvent('dir', { x: input.x, y: input.y });
    },

    tick(dt) {
      if (!started && !myDead || over || paused) return;
      acc += dt;
      let guard = 0;
      while (acc >= tickMs && !over && guard++ < 8) {
        acc -= tickMs;
        stepOwn();
        stepRemote();
      }
    },

    getState() {
      return {
        players: players.map((p, i) => ({
          snake: (p.snake || []).map((s) => ({ x: s.x, y: s.y })),
          dir: { x: p.dir.x, y: p.dir.y },
          alive: i === mySeat ? !myDead : !remoteDead
        })),
        food: FoodLayout.foodToState(foods[0]),
        foods: foods.map((f) => FoodLayout.foodToState(f)),
        score, level, combo, maxCombo,
        eaten: eaten.slice(),
        over, paused, started,
        authoritative: true, mySeat,
        teamScore, myAlive: !myDead, otherAlive: !remoteDead,
        groupKey: (world && world.groupKey) || (cfg && cfg.groupKey) || null,
        remoteScore
      };
    },

    buildSync() {
      const events = pendingEvents.slice(0, 20);
      const pl = players[mySeat];
      return {
        events,
        afterSeq: lastEventSeq,
        snake: (pl && pl.snake.length) ? {
          body: pl.snake.map((s) => ({ x: s.x, y: s.y })),
          dir: { x: pl.dir.x, y: pl.dir.y }
        } : null
      };
    },

    applyWorld,
    hasWorld() { return !!world; },
    hasPendingEvents() { return pendingEvents.length > 0 || !world; },
    settle() { return createRecord(); },
    setPaused(v) { paused = !!v; },
    isPaused() { return paused; },
    isOver() { return over; },

    destroy() {
      players = []; foods = []; eaten = []; world = null;
      pendingEvents = [];
    }
  };
}

module.exports = { createCoopOnlineLegacy };
