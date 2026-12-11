/**
 * 云函数 room（一期联网双人）
 * action: create | join | get | sync | dir | leave | start
 *
 * 鉴权：
 *  - openid 从微信上下文取，不信前端传参
 *  - 只有房间内成员能同步/发方向
 *  - 房主（members[0]）才能 start
 *  - 禁止自己加入自己房间
 *  - 房间 2 小时无状态变更自动过期（TTL）
 */
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

const ROOM = 'rooms';
const CODE_LEN = 5;
const CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 剔除易混字符
const TTL_MS = 2 * 60 * 60 * 1000;

// —— 世界账本：共享玩法规则（与客户端 config 保持一致）——
const COMBO_WINDOW = 2500;
const COMBO_MAX = 5;
const POINTS = { small: 10, medium: 20, big: 30 };
const MAX_FOODS = 8;
const FOOD_COUNT = 3;

function blankPlayer() {
  return { score: 0, combo: 0, maxCombo: 0, words: [], eatenIds: [], lastEatAt: 0, alive: true };
}
function sanitizeFood(f) {
  if (!f || typeof f.word !== 'string' || !f.word) return null;
  const cells = Array.isArray(f.cells) && f.cells.length
    ? f.cells.slice(0, 8).map((c) => ({ x: Number(c.x) || 0, y: Number(c.y) || 0 })) : [];
  return {
    id: typeof f.id === 'string' ? f.id.slice(0, 40) : ('f' + Math.random().toString(36).slice(2)),
    x: Number(f.x) || 0, y: Number(f.y) || 0,
    word: f.word.slice(0, 8),
    tier: POINTS[f.tier] ? f.tier : 'small',
    orient: f.orient === 'v' ? 'v' : 'h',
    cells: cells.length ? cells : [{ x: Number(f.x) || 0, y: Number(f.y) || 0 }],
    chars: Array.isArray(f.chars) ? f.chars.slice(0, 8) : Array.from(f.word.slice(0, 8))
  };
}
function sanitizeSnake(s) {
  // 兼容两种字段：客户端 getState().players[i] 用 snake，buildSync()/旧协议用 body。
  // 之前只读 body，房主开局上传的 {snake:[...]} 被判成空蛇，队友端因此看不到对方蛇。
  const raw = s && (Array.isArray(s.body) ? s.body : (Array.isArray(s.snake) ? s.snake : []));
  const body = (raw || []).slice(0, 40)
    .map((p) => ({ x: Number(p.x) || 0, y: Number(p.y) || 0 }));
  const dir = (s && s.dir) || { x: 1, y: 0 };
  return {
    body,
    dir: { x: Number(dir.x) || 0, y: Number(dir.y) || 0 }
  };
}

function genCode() {
  let s = '';
  for (let i = 0; i < CODE_LEN; i++) s += CHARS.charAt(Math.floor(Math.random() * CHARS.length));
  return s;
}

// 前端授权的展示资料，只保留头像昵称，做长度/协议清洗后存入房间。
// 头像昵称是用户主动授权的展示信息，用于同房间内双方互认。
function cleanProfile(p) {
  p = p || {};
  let nickName = typeof p.nickName === 'string'
    ? p.nickName.replace(/[\x00-\x1F\x7F]/g, '').trim().slice(0, 20) : '';
  let avatarUrl = typeof p.avatarUrl === 'string' ? p.avatarUrl.trim().slice(0, 500) : '';
  if (avatarUrl && !/^https:\/\//.test(avatarUrl)) avatarUrl = '';
  return { nickName, avatarUrl };
}

async function findByCode(code) {
  const res = await db.collection(ROOM).where({ roomId: code, status: 'open' }).get();
  return (res.data && res.data[0]) || null;
}

exports.main = async (event, context) => {
  const { OPENID } = cloud.getWXContext();
  if (!OPENID) return { ok: false, error: 'no openid' };
  const action = event.action;
  const now = Date.now();

  if (action === 'create') {
    const hostProfile = cleanProfile(event.profile);
    // 用户要求：每次点「创建房间」都必须是一间新房间，绝不能把上次的房间拉出来。
    // 旧房主还 open 的房间直接关掉，避免旧房间号继续被别人加入。
    // 关闭旧房间不参与主流程等待，避免拖慢创建速度。
    try {
      const stale = await db.collection(ROOM).where({ hostOpenid: OPENID, status: 'open' }).get();
      if (stale.data && stale.data.length) {
        stale.data.forEach((r) => {
          db.collection(ROOM).doc(r._id).update({ data: { status: 'closed', updatedAt: now } }).catch(() => {});
        });
      }
    } catch (e) { console.warn('[room] 关闭旧房间失败', e); }
    let code = genCode();
    // 查重：5 位 32 进制随机码碰撞概率极低，最多试 3 次，避免多次串行查库造成卡顿
    for (let i = 0; i < 3 && await findByCode(code); i++) code = genCode();
    // 帧同步：房主先向微信帧同步服务建房间拿到 accessInfo，绑定在本短码房间上。
    // 队友凭短码 join 时取回 accessInfo，即可加入同一个帧同步房间。
    // 老版本（不支持帧同步）不传该字段，行为保持原样。
    const accessInfo = typeof event.accessInfo === 'string' ? event.accessInfo.slice(0, 500) : '';
    const difficulty = (event.difficulty === 'hard' || event.difficulty === 'easy')
      ? event.difficulty : 'easy';
    await db.collection(ROOM).add({
      data: {
        roomId: code,
        status: 'open',
        hostOpenid: OPENID,
        members: [OPENID],
        phase: 'waiting',
        round: 0,
        snapshot: null,
        hostProfile,
        guestProfile: { nickName: '', avatarUrl: '' },
        accessInfo,      // 帧同步房间凭证（仅成员可通过 get 读取）
        difficulty,      // 房主难度，队友加入时统一采用，保证两端确定性一致
        createdAt: now,
        updatedAt: now,
        expireAt: now + TTL_MS
      }
    });
    return { ok: true, code, hostProfile, difficulty };
  }

  if (action === 'join') {
    const code = String(event.code || '').trim().toUpperCase();
    if (code.length !== CODE_LEN) return { ok: false, error: 'bad_code' };
    const room = await findByCode(code);
    if (!room) return { ok: false, error: 'room_not_found' };
    if (room.hostOpenid === OPENID) return { ok: false, error: 'cannot_join_own_room' };
    if (room.members.length >= 2 && room.members.indexOf(OPENID) < 0) {
      return { ok: false, error: 'room_full' };
    }
    const guestProfile = cleanProfile(event.profile);
    const patch = { updatedAt: now, expireAt: now + TTL_MS };
    if (guestProfile.nickName || guestProfile.avatarUrl) patch.guestProfile = guestProfile;
    if (room.members.indexOf(OPENID) < 0) {
      patch.members = _.push([OPENID]);
    }
    await db.collection(ROOM).doc(room._id).update({ data: patch });
    return {
      ok: true, code, hostOpenid: room.hostOpenid,
      hostProfile: room.hostProfile || { nickName: '', avatarUrl: '' },
      // 帧同步：队友拿 accessInfo 加入同一个帧同步房间；难度统一用房主的
      accessInfo: room.accessInfo || '',
      difficulty: room.difficulty || 'easy'
    };
  }

  // 客户端读/watch 权限受限时的兜底：成员通过云函数拉房间状态。
  // 房主用它判断是否已有队友、是否显示「开始游戏」按钮；
  // 队友用它拿到 phase/round，决定是否自动开局。
  if (action === 'get') {
    const code = String(event.code || '').trim().toUpperCase();
    if (code.length !== CODE_LEN) return { ok: false, error: 'bad_code' };
    const room = await findByCode(code);
    if (!room) return { ok: false, error: 'room_not_found' };
    if (room.members.indexOf(OPENID) < 0) return { ok: false, error: 'not_member' };
    return {
      ok: true,
      code: room.roomId,
      status: room.status,
      phase: room.phase || 'waiting',
      round: room.round || 0,
      members: (room.members || []).slice(),
      memberCount: (room.members || []).length,
      hostOpenid: room.hostOpenid,
      hostProfile: room.hostProfile || { nickName: '', avatarUrl: '' },
      guestProfile: room.guestProfile || { nickName: '', avatarUrl: '' },
      accessInfo: room.accessInfo || '',
      difficulty: room.difficulty || 'easy',
      groupKey: room.groupKey || '',
      snapshot: room.snapshot || null,
      world: room.world || null,
      guestDir: room.guestDir || null,
      updatedAt: room.updatedAt || 0
    };
  }

  // 成员随时更新自己在房间里的展示资料（授权可能晚于进入房间）
  if (action === 'profile') {
    const code = String(event.code || '').toUpperCase();
    const room = await findByCode(code);
    if (!room) return { ok: false, error: 'room_not_found' };
    if (room.members.indexOf(OPENID) < 0) return { ok: false, error: 'not_member' };
    const prof = cleanProfile(event.profile);
    const field = room.hostOpenid === OPENID ? 'hostProfile' : 'guestProfile';
    await db.collection(ROOM).doc(room._id).update({
      data: { [field]: prof, updatedAt: now, expireAt: now + TTL_MS }
    });
    return { ok: true, field, profile: prof };
  }

  if (action === 'start') {
    const code = String(event.code || '').toUpperCase();
    const room = await findByCode(code);
    if (!room) return { ok: false, error: 'room_not_found' };
    if (room.hostOpenid !== OPENID) return { ok: false, error: 'not_host' };
    if (room.members.length < 2) return { ok: false, error: 'need_two_players' };
    const round = (room.round || 0) + 1;
    // 世界账本：房主开局上传初始词池/蛇/难度，云端成为唯一权威来源。
    const rawFoods = Array.isArray(event.foods) ? event.foods.slice(0, MAX_FOODS) : [];
    const foods = rawFoods.map(sanitizeFood).filter(Boolean);
    const scoreMul = Number(event.scoreMul) === 2 ? 2 : 1;
    // 组标识：成员 openid 排序后拼接。同一组成员无论用哪个房间号都是同一组；
    // 一个用户可以属于不同组；同组可以反复开局累计数。
    const members = (room.members || []).slice().sort();
    const groupKey = members.join('|');
    const host = blankPlayer();
    const guest = blankPlayer();
    const world = {
      round,
      phase: 'playing',
      scoreMul,
      foods,
      groupKey,
      members,
      snakes: {
        host: sanitizeSnake(event.hostSnake || { body: [{ x: 8, y: 10 }], dir: { x: 1, y: 0 } }),
        guest: sanitizeSnake(event.guestSnake || { body: [{ x: 12, y: 14 }], dir: { x: -1, y: 0 } })
      },
      players: { host, guest }, // 各自独立统计，alive=false 表示已失败淘汰
      score: 0, // 团队共享总分 = 两人得分之和，实时累加
      overBy: null,
      reason: '',
      deadRoles: [],
      eventSeq: 0,   // 全局事件序号：每条离散事件分配一个递增 seq
      events: [],    // 增量事件队列（转向/吃词/失败），裁剪保留最近若干条
      updatedAt: now
    };
    // 帧同步模式下不再下发 world，但组队榜仍需要 groupKey/members，
    // 故把这两个字段提到房间顶层，两端 get 都能拿到（get 已返回 groupKey/members）。
    await db.collection(ROOM).doc(room._id).update({
      data: {
        phase: 'playing',
        round,
        world,
        groupKey,
        members,          // 已排序的 openid 列表，供组队榜上报
        snapshot: null,   // 兼容旧字段
        guestDir: null,
        updatedAt: now,
        expireAt: now + TTL_MS
      }
    });
    return { ok: true, round, world, groupKey, members };
  }

  // 轻量事件同步：两端各自本地实时跑两条蛇，网络只传离散事件（转向/吃词/失败）。
  // 云函数只做「权威计分仲裁 + 事件广播」，不再每 100ms 搬整条蛇的位置——
  // 这正是以前"两个人玩很卡""队友蛇不动"的根因。
  if (action === 'sync') {
    const code = String(event.code || '').toUpperCase();
    const room = await findByCode(code);
    if (!room) return { ok: false, error: 'room_not_found' };
    if (room.members.indexOf(OPENID) < 0) return { ok: false, error: 'not_member' };
    const role = room.hostOpenid === OPENID ? 'host' : 'guest';
    const w = room.world;
    if (!w || w.phase !== 'playing' || Number(event.round) !== Number(w.round)) {
      return { ok: false, error: 'world_not_active', world: w || null };
    }

    const me = w.players[role] || (w.players[role] = blankPlayer());
    if (typeof me.alive !== 'boolean') me.alive = true; // 兼容旧账本
    w.deadRoles = Array.isArray(w.deadRoles) ? w.deadRoles : [];
    if (typeof w.eventSeq !== 'number') w.eventSeq = 0;
    if (!Array.isArray(w.events)) w.events = [];
    me.eatenIds = me.eatenIds || [];

    // 本次上报的离散事件
    const incoming = Array.isArray(event.events) ? event.events.slice(0, 20) : [];
    // 回传给两端的权威事件（带全局 seq + 发出者 role）
    const outbound = [];

    for (let k = 0; k < incoming.length; k++) {
      const ev = incoming[k] || {};
      const type = ev.type;
      const seq = ++w.eventSeq;

      if (type === 'dir') {
        // 转向：只需记录方向，队友按它在本机预测推进，画面零延迟
        if (me.alive && typeof ev.x === 'number' && typeof ev.y === 'number') {
          const s = w.snakes[role] || (w.snakes[role] = { body: [], dir: { x: 1, y: 0 } });
          s.dir = { x: Number(ev.x) || 0, y: Number(ev.y) || 0 };
        }
        outbound.push({ seq, from: role, type: 'dir', eid: ev.eid, x: ev.x, y: ev.y });

      } else if (type === 'eat') {
        if (me.alive) {
          const ateId = String(ev.ateId || '');
          // 幂等：同一词不重复计分（先到先得）
          const already = ateId && me.eatenIds.indexOf(ateId) >= 0;
          const fi = ateId ? w.foods.findIndex((f) => f && f.id === ateId) : -1;
          if (!already && fi >= 0) {
            const food = w.foods[fi];
            w.foods.splice(fi, 1);
            me.eatenIds.push(ateId);
            // 权威连击与计分，规则与单人一致（tier.points × combo × 难度倍率）
            me.combo = (now - (me.lastEatAt || 0) < COMBO_WINDOW)
              ? Math.min((me.combo || 0) + 1, COMBO_MAX) : 1;
            me.lastEatAt = now;
            if (me.combo > (me.maxCombo || 0)) me.maxCombo = me.combo;
            const gain = Math.round((POINTS[food.tier] || POINTS.small) * me.combo * (w.scoreMul || 1));
            me.score = (me.score || 0) + gain;
            me.words = me.words || [];
            me.words.push(food.word);
            w.score = (w.score || 0) + gain;
            // 补词（客户端本地已即时补，这里同步权威词池，按 id 去重）
            if (ev.newFood && w.foods.length < MAX_FOODS) {
              const nf = sanitizeFood(ev.newFood);
              if (nf && !w.foods.some((x) => x && x.id === nf.id)) w.foods.push(nf);
            }
            // 权威结果广播给两端：队友据此即时移除旧词、补新词、累加分数
            outbound.push({
              seq, from: role, type: 'eat', ateId, eid: ev.eid,
              word: food.word, tier: food.tier, gained: gain,
              combo: me.combo, newFood: sanitizeFood(ev.newFood)
            });
          }
          // 重复/无效吃词：不给对端广播，但回一条确认让本机清 pending（避免无限重传）
          else {
            outbound.push({ seq, from: role, type: 'eat', ateId, eid: ev.eid, ackOnly: true });
          }
        }
      } else if (type === 'dead') {
        if (me.alive && w.phase === 'playing') {
          me.alive = false;
          me.diedAt = now;
          w.snakes[role] = null; // 淘汰后蛇消失
          if (w.deadRoles.indexOf(role) < 0) w.deadRoles.push(role);
          if (!w.reason) w.reason = typeof ev.reason === 'string' ? ev.reason.slice(0, 20) : 'body';
          const hostDead = w.players.host && w.players.host.alive === false;
          const guestDead = w.players.guest && w.players.guest.alive === false;
          if (hostDead && guestDead) {
            w.phase = 'over';
            w.overBy = role; // 最后出局的人
          }
        }
        const reason = typeof ev.reason === 'string' ? ev.reason.slice(0, 20) : 'body';
        outbound.push({ seq, from: role, type: 'dead', eid: ev.eid, reason });
      }
    }

    // 低频位置校正：仅在存活时更新权威蛇，用于新端加入/重连，不参与渲染节奏
    if (event.snake && me.alive) w.snakes[role] = sanitizeSnake(event.snake);

    // 事件只回传「调用方还没看到」的增量 + 刚产生的事件，控制报文大小。
    // 用 afterSeq 过滤历史，保留最近 END_EVENT_LIMIT 条兜底。
    const EVENT_LIMIT = 60;
    const afterSeq = Number(event.afterSeq) || 0;
    for (let i = 0; i < outbound.length; i++) {
      w.events.push(outbound[i]);
    }
    if (w.events.length > 200) w.events = w.events.slice(-200);
    const eventsForCaller = w.events.filter((e) => (e.seq || 0) > afterSeq).slice(-EVENT_LIMIT);
    w.updatedAt = now;

    await db.collection(ROOM).doc(room._id).update({
      data: {
        world: w,
        snapshot: {
          tick: now, snakes: w.snakes, foods: w.foods,
          score: w.score, phase: w.phase, over: w.phase === 'over'
        },
        updatedAt: now,
        expireAt: now + TTL_MS
      }
    });
    return { ok: true, world: w, events: eventsForCaller };
  }

  if (action === 'dir') {
    const code = String(event.code || '').toUpperCase();
    const room = await findByCode(code);
    if (!room) return { ok: false, error: 'room_not_found' };
    if (room.members.indexOf(OPENID) < 0) return { ok: false, error: 'not_member' };
    // 队友的方向存在 room.guestDir，房主轮询/读取；用字段记录
    await db.collection(ROOM).doc(room._id).update({
      data: {
        guestDir: { x: Number(event.x) || 0, y: Number(event.y) || 0, ts: now },
        updatedAt: now,
        expireAt: now + TTL_MS
      }
    });
    return { ok: true };
  }

  if (action === 'leave') {
    const res = await db.collection(ROOM).where({ members: OPENID, status: 'open' }).get();
    const rooms = res.data || [];
    for (const room of rooms) {
      if (room.hostOpenid === OPENID) {
        // 房主离开 → 关闭房间
        await db.collection(ROOM).doc(room._id).update({
          data: { status: 'closed', updatedAt: now }
        });
      } else {
        await db.collection(ROOM).doc(room._id).update({
          data: { members: _.pull([OPENID]), updatedAt: now }
        });
      }
    }
    return { ok: true };
  }

  return { ok: false, error: 'unknown_action' };
};
