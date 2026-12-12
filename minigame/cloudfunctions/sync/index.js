/**
 * 云函数 sync（云端定帧中转 —— 微信帧同步不可用时的跨平台降级通道）
 * action: probe | begin | push | poll | pull | end
 *
 * 【为什么需要它】
 * 鸿蒙（ohos）真机实测：GameServerManager 的房间/广播/onGameStart 可用，但
 * lockstep 帧引擎不存在 —— uploadFrame 100% 抛 "Cannot read properties of
 * undefined"，官方 reconnect 同样抛错，onSyncFrame 永远收不到帧。
 * 即「鸿蒙 + 安卓」永远无法用微信帧同步联机。本函数提供一条与平台无关的
 * 帧中转通道：云端按时间定帧、客户端轮询取帧，两端拿到完全相同的帧序列，
 * 上层确定性逻辑（种子 + PRNG + 固定逻辑帧）一行都不用改。
 *
 * 【定帧模型（服务端权威）】
 * - 帧号 = floor((serverNow - startAt) / TICK_MS)，由服务端时间唯一确定，
 *   与客户端时钟无关；客户端只负责按自己的节奏消费「服务端已经走过的帧」。
 * - 动作的帧号一律由服务端分配：f = 当前帧 + delay（delay 只能是 1~3）。
 *   客户端请求里带的帧号只作参考（服务端不信任）。
 * - **delay=1 是数学上的安全下限**：服务端先把 to=当前帧 定格，再把本次动作写到
 *   to+delay 帧，所以任何「已经下发过 to 的 pull」都不可能漏掉这个动作；
 *   反之 delay=0 可能与同刻的 pull 抢跑，导致两端帧号不一致。旧版固定 2 帧，
 *   白白多 100ms 输入延迟。
 * - pull 返回 [from, to] 区间内已落库的动作；没有动作的帧由客户端本地补空帧。
 *
 * 【为什么有 probe】
 * 冷启动是「点开始后卡好几秒」的头号原因：sync 云函数在对局外没人调用，第一次
 * begin/pull 要等实例冷启动（真机 1~3s，负载高时更久）。probe 让两端在房间页
 * 就周期性地打热实例（只读内存字段、不写库），顺便把「房主已开局」这件事告诉
 * 队友 —— 队友不必再等 600ms 的房间轮询。
 *
 * 【为什么有 poll】
 * 旧版方向输入走独立 push：一次输入 = 一次云函数往返 + delay 帧。把输入挂到
 * 下一次 poll 请求上（action:'poll' + actions），省掉一整次往返，输入延迟约减半。
 *
 * 鉴权：openid 从微信上下文取；只有房间成员可读写；只有房主可 begin。
 */
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

const ROOM = 'rooms';
// 网络帧粒度：50ms（20fps）。越细，操作被量化到「某一帧」的误差越小，
// 手感越跟手；空帧不落库，所以变细不增加数据库写入量。
const TICK_MS = 50;
const INPUT_DELAY = 1;    // 输入延迟帧数（50ms），1 是安全下限
const MAX_DELAY = 3;      // 客户端可指定 1~3
const MAX_LOG = 1500;     // 动作日志软上限，超出时裁掉最旧的帧
const KEEP_FRAMES = 200;  // 裁剪时保留最近多少帧
const MAX_ACTIONS = 8;    // 单次请求的动作条数上限（防刷）

function currentFrame(startAt, now) {
  return Math.floor((now - startAt) / TICK_MS);
}

function clampDelay(n) {
  const v = Number(n);
  if (!v || !isFinite(v)) return INPUT_DELAY;
  return Math.min(MAX_DELAY, Math.max(1, Math.floor(v)));
}

function cleanActions(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const raw of list.slice(0, MAX_ACTIONS)) {
    let obj = raw;
    if (typeof raw === 'string') {
      try { obj = JSON.parse(raw); } catch (e) { continue; }
    }
    if (!obj || typeof obj !== 'object') continue;
    // 只保留白名单字段，避免把任意数据写进房间文档
    const item = {};
    if (obj.e) item.e = String(obj.e).slice(0, 8);
    if (obj.p !== undefined) item.p = Number(obj.p) === 0 ? 0 : 1;
    if (obj.a !== undefined) item.a = Number(obj.a) || 0;
    if (obj.c !== undefined) item.c = Number(obj.c) || 0;
    if (obj.id !== undefined) item.id = Number(obj.id) || 0;
    out.push(item);
  }
  return out;
}

async function findRoom(code) {
  const res = await db.collection(ROOM).where({ roomId: code, status: 'open' }).get();
  return (res.data && res.data[0]) || null;
}

/** 本回合定帧基准的只读快照（probe / pull 共用） */
function syncSnapshot(cur) {
  if (!cur || !Number(cur.startAt)) {
    return { started: false, round: 0, startAt: 0, tickMs: TICK_MS, inputDelay: INPUT_DELAY };
  }
  return {
    started: !cur.ended,
    ended: !!cur.ended,
    round: Number(cur.round) || 0,
    startAt: Number(cur.startAt),
    tickMs: Number(cur.tickMs) || TICK_MS,
    inputDelay: Number(cur.inputDelay) || INPUT_DELAY
  };
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  if (!OPENID) return { ok: false, error: 'no_openid' };

  const action = event.action;
  const code = String(event.code || '').trim().toUpperCase();
  const now = Date.now();
  const room = await findRoom(code);
  if (!room) return { ok: false, error: 'room_not_found' };
  if ((room.members || []).indexOf(OPENID) < 0) return { ok: false, error: 'not_member' };
  const isHost = room.hostOpenid === OPENID;

  // ---------- probe：预热 + 开局广播（只读，不写库） ----------
  // 客户端在房间页每 500ms 打一次：
  //  1) 让云函数保持热实例（冷启动 1~3s 是开局卡顿主因）；
  //  2) started=true 时带上 round/startAt，队友可立刻起局，不必等房间轮询。
  if (action === 'probe') {
    const snap = syncSnapshot(room.sync);
    return Object.assign({ ok: true, serverNow: now }, snap);
  }

  // ---------- begin：房主开局，写入本回合的定帧基准 ----------
  if (action === 'begin') {
    if (!isHost) return { ok: false, error: 'not_host' };
    const round = Number(event.round) || (room.round || 0) || 1;
    const cur = room.sync;
    // 幂等：同一回合重复 begin（房主兜底自开、看门狗补发）必须复用同一个 startAt，
    // 否则两端帧号基准不同 => 确定性逻辑分叉。
    if (cur && Number(cur.round) === round && !cur.ended && Number(cur.startAt) > 0) {
      return {
        ok: true, reused: true, round, startAt: cur.startAt, tickMs: cur.tickMs || TICK_MS,
        inputDelay: cur.inputDelay || INPUT_DELAY, serverNow: now
      };
    }
    const sync = {
      round, startAt: now, tickMs: TICK_MS, inputDelay: INPUT_DELAY,
      log: [], ended: false, createdAt: now
    };
    await db.collection(ROOM).doc(room._id).update({
      data: { sync, updatedAt: now }
    });
    return {
      ok: true, reused: false, round, startAt: sync.startAt, tickMs: TICK_MS,
      inputDelay: INPUT_DELAY, serverNow: now
    };
  }

  // ---------- push / poll：成员上传动作（方向输入 / 房主控制帧） ----------
  // poll = 一次往返同时「上行动作 + 下行帧」，是客户端的正常路径。
  // push 保留给只想上行的场景（也用作兼容/测试）。
  if (action === 'push' || action === 'poll') {
    const snap = syncSnapshot(room.sync);
    if (!snap.started) {
      // poll 在开局前会被周期性调用：返回 started:false 让客户端继续等，不算错误。
      if (action === 'poll') return Object.assign({ ok: true, serverNow: now }, snap);
      return { ok: false, error: snap.ended ? 'ended' : 'not_started' };
    }
    const round = Number(event.round) || snap.round || 0;
    if (round && snap.round && round !== snap.round) {
      return { ok: false, error: 'round_mismatch' };
    }
    const cur = room.sync;
    const tick = snap.tickMs;
    // 关键：先把 to 定格（= 此刻服务端已走过的帧），再把动作写到 to+delay 之后。
    // 这样本次返回的 frames 里永远不会出现「未来帧」，也不会漏掉刚写入的动作。
    const to = currentFrame(snap.startAt, now);
    const actions = cleanActions(event.actions);
    let assigned = 0;
    if (actions.length) {
      const delay = clampDelay(event.delay);
      // 一次请求里可能带多个方向（玩家快速连点）：必须一条一个帧号、顺延排开。
      // 旧实现把同一批动作全塞进同一帧，后写入的覆盖前面的 —— 表现就是
      // 「点好几下才转方向」（中间那些方向被同一帧吃掉）。逐帧顺延后，
      // 连点会真的转两次，两端也按相同帧号消费，确定性不变。
      const first = to + delay;
      const entries = actions.map((a, i) => ({ f: first + i, a: [a] }));
      assigned = first + actions.length - 1;
      // 原子追加：两端并发推送不会互相覆盖
      await db.collection(ROOM).doc(room._id).update({
        data: { 'sync.log': _.push(entries), updatedAt: now }
      });
      // 日志超限时裁剪最旧的帧（低频操作，容忍极小的并发覆盖窗口）
      const logLen = (cur.log || []).length + entries.length;
      if (logLen > MAX_LOG) {
        const keepFrom = assigned - KEEP_FRAMES;
        const trimmed = (cur.log || []).filter((e) => Number(e.f) >= keepFrom);
        await db.collection(ROOM).doc(room._id).update({
          data: { 'sync.log': trimmed, updatedAt: now }
        }).catch(() => {});
      }
    }
    if (action === 'push') {
      return { ok: true, f: assigned, serverNow: now };
    }
    const from = Math.max(0, Number(event.from) || 0);
    const frames = [];
    if (to >= from) {
      // 稳定排序：同帧动作保持入库顺序，两端一致
      const list = (cur.log || []).filter((e) => Number(e.f) >= from && Number(e.f) <= to);
      list.sort((x, y) => Number(x.f) - Number(y.f));
      list.forEach((e) => frames.push({ f: Number(e.f), a: e.a || [] }));
    }
    return {
      ok: true, started: true, ended: false,
      round: snap.round, startAt: snap.startAt, tickMs: tick,
      inputDelay: snap.inputDelay, serverNow: now,
      to, frames, assigned
    };
  }

  // ---------- pull：只拉帧（兼容旧客户端 / 测试） ----------
  if (action === 'pull') {
    const snap = syncSnapshot(room.sync);
    if (!snap.started) {
      return Object.assign({ ok: true, serverNow: now }, snap);
    }
    const from = Math.max(0, Number(event.from) || 0);
    const to = currentFrame(snap.startAt, now);
    const frames = [];
    if (to >= from) {
      const list = (room.sync.log || []).filter((e) => Number(e.f) >= from && Number(e.f) <= to);
      list.sort((x, y) => Number(x.f) - Number(y.f));
      list.forEach((e) => frames.push({ f: Number(e.f), a: e.a || [] }));
    }
    return {
      ok: true, started: true, ended: false,
      round: snap.round, startAt: snap.startAt, tickMs: snap.tickMs,
      inputDelay: snap.inputDelay, serverNow: now,
      to, frames
    };
  }

  // ---------- end：结束本回合（任一成员） ----------
  if (action === 'end') {
    if (room.sync) {
      await db.collection(ROOM).doc(room._id).update({
        data: { 'sync.ended': true, updatedAt: now }
      });
    }
    return { ok: true, serverNow: now };
  }

  return { ok: false, error: 'unknown_action' };
};
