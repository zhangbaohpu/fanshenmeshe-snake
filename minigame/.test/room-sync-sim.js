/**
 * 房间同步回归：云函数 create -> join -> get -> start -> get 全流程
 * 重点验证：队友加入后房主能拿到 memberCount=2，开局 round 递增且清空旧快照。
 * 运行：node .test/room-sync-sim.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
let pass = 0;
function ok(cond, msg) {
  assert.ok(cond, 'FAIL: ' + msg);
  console.log('  ok - ' + msg);
  pass++;
}

// ---- 内存版 wx-server-sdk：模拟 CloudBase 数据库 ----
const store = Object.create(null);
let seq = 0;
let currentOpenid = 'host-openid';

function matchDoc(doc, query) {
  return Object.keys(query).every((k) => {
    const q = query[k];
    if (k === 'members') return Array.isArray(doc.members) && doc.members.indexOf(q) >= 0;
    return doc[k] === q;
  });
}
function applyPatch(doc, patch) {
  Object.keys(patch).forEach((k) => {
    const v = patch[k];
    if (v && v.__op === 'push') {
      doc[k] = (doc[k] || []).concat(v.value);
    } else if (v && v.__op === 'pull') {
      doc[k] = (doc[k] || []).filter((x) => v.value.indexOf(x) < 0);
    } else {
      doc[k] = v;
    }
  });
}
const cmd = {
  push: (arr) => ({ __op: 'push', value: arr }),
  pull: (arr) => ({ __op: 'pull', value: arr })
};
const db = {
  command: cmd,
  collection() {
    return {
      async add({ data }) {
        const _id = 'room-' + (++seq);
        store[_id] = Object.assign({ _id }, data);
        return { _id };
      },
      where(query) {
        return {
          async get() {
            return { data: Object.keys(store).map((k) => store[k]).filter((d) => matchDoc(d, query)) };
          },
          async update() {
            Object.keys(store).forEach((k) => { if (matchDoc(store[k], query)) applyPatch(store[k], {}); });
            return { stats: { updated: 0 } };
          }
        };
      },
      doc(id) {
        return {
          async update({ data }) {
            if (store[id]) applyPatch(store[id], data);
            return { stats: { updated: store[id] ? 1 : 0 } };
          }
        };
      }
    };
  }
};
const fakeCloud = {
  DYNAMIC_CURRENT_ENV: 'dynamic',
  init() {},
  database: () => db,
  getWXContext: () => ({ OPENID: currentOpenid })
};

const src = fs.readFileSync(path.join(ROOT, 'cloudfunctions/room/index.js'), 'utf8');
const sandbox = {
  require: (name) => (name === 'wx-server-sdk' ? fakeCloud : require(name)),
  exports: {},
  console,
  Date,
  Math
};
vm.createContext(sandbox);
vm.runInContext(src, sandbox);
const roomFn = sandbox.exports.main;

(async () => {
  console.log('[1] create -> join -> get');
  currentOpenid = 'host-openid';
  const created = await roomFn({ action: 'create', profile: { nickName: '房主' } });
  ok(created.ok && /^[A-Z2-9]{5}$/.test(created.code), 'create 返回 5 位房间号');
  const roomId = Object.keys(store)[0];
  ok(store[roomId].round === 0, 'create 初始化 round=0');

  currentOpenid = 'guest-openid';
  const joined = await roomFn({
    action: 'join', code: created.code.toLowerCase(),
    profile: { nickName: '队友' }
  });
  ok(joined.ok && joined.hostProfile.nickName === '房主', 'join 成功并带回房主资料');

  currentOpenid = 'host-openid';
  const hostState = await roomFn({ action: 'get', code: created.code });
  ok(hostState.ok && hostState.memberCount === 2, '房主 get 看到 2 名成员（开始按钮可显示）');
  ok(hostState.phase === 'waiting' && hostState.round === 0, '未开局时 phase=waiting / round=0');

  console.log('[2] start 建立世界账本 -> get');
  const food = { id: 'f1', x: 5, y: 5, word: '晚风', tier: 'small', orient: 'h', cells: [{ x: 5, y: 5 }], chars: ['晚', '风'] };
  const started = await roomFn({
    action: 'start', code: created.code, scoreMul: 2, foods: [food],
    hostSnake: { body: [{ x: 8, y: 10 }], dir: { x: 1, y: 0 } },
    guestSnake: { body: [{ x: 12, y: 14 }], dir: { x: -1, y: 0 } }
  });
  ok(started.ok && started.round === 1, 'start 返回 round=1');
  ok(started.world && started.world.phase === 'playing', 'start 返回世界账本');
  ok(store[roomId].world && store[roomId].world.foods.length === 1, '世界账本落地到房间文档');
  ok(store[roomId].world.scoreMul === 2, '世界账本记录难度倍率');
  ok(started.world.groupKey === 'guest-openid|host-openid', '组标识由成员 openid 排序生成');
  ok(started.world.members.length === 2, '世界账本记录组成员');
  ok(store[roomId].snapshot === null && store[roomId].guestDir === null, 'start 清空旧快照与方向');

  currentOpenid = 'guest-openid';
  const guestState = await roomFn({ action: 'get', code: created.code });
  ok(guestState.phase === 'playing' && guestState.round === 1, '队友 get 看到新回合可自动开局');
  ok(guestState.world && guestState.world.foods.length === 1, '队友 get 读到世界账本（蛇与词能动）');

  console.log('[2b] 两端各自 sync 离散事件，云端仲裁共享世界 + 各自统计');
  // 房主吃到词 f1，补新词 f2（事件协议）
  const newFood = { id: 'f2', x: 9, y: 9, word: '星河', tier: 'big', orient: 'h', cells: [{ x: 9, y: 9 }], chars: ['星', '河'] };
  currentOpenid = 'host-openid';
  const hostSync = await roomFn({
    action: 'sync', code: created.code, round: 1, afterSeq: 0,
    snake: { body: [{ x: 6, y: 5 }, { x: 5, y: 5 }], dir: { x: 1, y: 0 } },
    events: [
      { eid: 'h_dir_1', type: 'dir', x: 1, y: 0 },
      { eid: 'h_eat_1', type: 'eat', ateId: 'f1', word: '晚风', tier: 'small', newFood }
    ]
  });
  ok(hostSync.ok, '房主 sync 被接受');
  ok(hostSync.world.players.host.score === 20, '房主吃词得分写入自己名下（small 10*1*倍率2）');
  ok(hostSync.world.players.guest.score === 0, '房主吃词不影响队友得分');
  ok(hostSync.world.score === 20, '团队总分累加');
  ok(hostSync.world.foods.some((f) => f.id === 'f2'), '补词进入共享词池');
  ok(hostSync.events && hostSync.events.some((e) => e.type === 'eat' && e.from === 'host'),
    '回传增量事件带 from=host，供队友端同步');
  // 幂等：重复上报同一词不重复计分
  const dup = await roomFn({
    action: 'sync', code: created.code, round: 1,
    events: [{ eid: 'h_eat_1_dup', type: 'eat', ateId: 'f1' }]
  });
  ok(dup.ok && dup.world.players.host.score === 20, '重复吃词幂等，不重复得分');

  // 队友吃到 f2，得分只记队友
  currentOpenid = 'guest-openid';
  const guestSync = await roomFn({
    action: 'sync', code: created.code, round: 1, afterSeq: 0,
    snake: { body: [{ x: 10, y: 9 }], dir: { x: -1, y: 0 } },
    events: [{ eid: 'g_eat_1', type: 'eat', ateId: 'f2', word: '星河', tier: 'big' }]
  });
  ok(guestSync.ok, '队友 sync 被接受（不再是旁观者）');
  ok(guestSync.world.players.guest.score === 60, '队友吃 big 词得分写入自己名下（30*1*2）');
  ok(guestSync.world.players.host.score === 20, '队友吃词不覆盖房主得分');
  ok(guestSync.world.score === 80, '团队总分 = 20+60');

  // 失败只淘汰本人：队友撞墙出局，房主继续玩，整局不结束
  const died = await roomFn({
    action: 'sync', code: created.code, round: 1,
    events: [{ eid: 'g_dead_1', type: 'dead', reason: 'wall' }]
  });
  ok(died.ok && died.world.phase === 'playing', '队友失败后整局仍在进行');
  ok(died.world.players.guest.alive === false, '失败的玩家标记为淘汰');
  ok(died.world.snakes.guest === null, '淘汰玩家的蛇从棋盘消失');
  ok(died.world.deadRoles.indexOf('guest') >= 0, '记录已淘汰玩家');
  ok(died.events.some((e) => e.type === 'dead' && e.from === 'guest'), '失败事件广播给另一端');

  // 淘汰者再上报吃词不生效
  const deadEat = await roomFn({
    action: 'sync', code: created.code, round: 1,
    events: [{ eid: 'g_eat_2', type: 'eat', ateId: 'f2' }]
  });
  ok(deadEat.ok && deadEat.world.score === 80, '已淘汰玩家不能再吃词加分');

  currentOpenid = 'host-openid';
  const aliveState = await roomFn({ action: 'get', code: created.code });
  ok(aliveState.world.phase === 'playing', '房主 get 看到游戏仍在继续');
  ok(aliveState.world.players.host.alive === true, '房主仍在场');

  // 最后一名玩家失败 → 全员出局 → 整局结束
  const lastDied = await roomFn({
    action: 'sync', code: created.code, round: 1,
    events: [{ eid: 'h_dead_1', type: 'dead', reason: 'body' }]
  });
  ok(lastDied.ok && lastDied.world.phase === 'over' && lastDied.world.overBy === 'host',
    '最后一名玩家失败后整局结束');
  const overState = await roomFn({ action: 'get', code: created.code });
  ok(overState.world.phase === 'over', '另一端 get 读到结束态，两端同时结算');

  console.log('[2c] 初始蛇兼容 snake 字段（房主开局看不到队友的根因）');
  currentOpenid = 'host-openid';
  // 客户端 getState().players[i] 传的是 {snake:[...]}，云函数必须也能解析，
  // 否则 world.snakes 为空 → 两端都只看到自己的蛇。
  const freshRoom = await roomFn({ action: 'create', profile: { nickName: 'H' } });
  currentOpenid = 'guest-openid';
  await roomFn({ action: 'join', code: freshRoom.code, profile: { nickName: 'G' } });
  currentOpenid = 'host-openid';
  const started2 = await roomFn({
    action: 'start', code: freshRoom.code,
    hostSnake: { snake: [{ x: 8, y: 10 }, { x: 7, y: 10 }], dir: { x: 1, y: 0 } },
    guestSnake: { snake: [{ x: 12, y: 14 }, { x: 13, y: 14 }], dir: { x: -1, y: 0 } }
  });
  ok(started2.ok && started2.world.snakes.host.body.length === 2, '用 snake 字段上传，房主蛇仍有 2 节');
  ok(started2.world.snakes.guest.body.length === 2, '用 snake 字段上传，队友蛇仍有 2 节（对方可见）');

  console.log('[3] 非成员不能读房间');
  currentOpenid = 'outsider';
  const denied = await roomFn({ action: 'get', code: freshRoom.code });
  ok(!denied.ok && denied.error === 'not_member', '非成员 get 被拒绝');

  console.log('[4] 客户端兜底代码存在');
  const ca = fs.readFileSync(path.join(ROOT, 'js/adapters/cloudAdapter.js'), 'utf8');
  const main = fs.readFileSync(path.join(ROOT, 'js/main.js'), 'utf8');
  const screens = fs.readFileSync(path.join(ROOT, 'js/ui/screens.js'), 'utf8');
  ok(/async getRoom\(code\)/.test(ca), 'cloudAdapter 提供 getRoom');
  ok(/action === 'get'/.test(src), 'room 云函数提供 get 动作');
  ok(/action === 'sync'/.test(src) && /role = room\.hostOpenid === OPENID/.test(src), 'sync 按 openid 区分两端');
  ok(/eventSeq/.test(src) && /w\.events\.push/.test(src), '云端按 seq 分配并广播增量事件');
  ok(/function startRoomPolling/.test(main) && /pollRoom\(code\)/.test(main), 'main 有云函数轮询兜底');
  ok(/function applyRoomState/.test(main), 'watch 与轮询共用状态处理');
  ok(/roomRefresh/.test(screens), '房间页提供手动刷新按钮');

  console.log('[4b] 帧同步确定性架构 + 各自记录的代码结构');
  const coopSrc = fs.readFileSync(path.join(ROOT, 'js/modes/coopOnline.js'), 'utf8');
  const lockstepSrc = fs.readFileSync(path.join(ROOT, 'js/net/lockstep.js'), 'utf8');
  // 帧同步：两端本地各跑确定性逻辑，只靠输入还原，不搬蛇快照/不云端仲裁
  ok(/onFrame\(actionList/.test(coopSrc), '帧驱动入口 onFrame（每帧应用两端输入）');
  ok(/consumePendingCode/.test(coopSrc), '只上传方向码，网络报文极小');
  ok(/stepPlayer\(0\)[\s\S]*stepPlayer\(1\)/.test(coopSrc), '固定顺序 0->1 推进（确定性根基）');
  ok(/mulberry32|shuffle/.test(coopSrc) && /seed/.test(coopSrc), '词池/摆词用种子确定性生成');
  const coopCodeOnly = coopSrc.split('\n').filter((l) => !/^\s*(\*|\/\/|\/\*)/.test(l)).join('\n');
  ok(!/Math\.random\s*\(/.test(coopCodeOnly), '逻辑不含 Math.random（无分叉源）');
  ok(/matchId/.test(coopSrc), '对局记录带 matchId');
  ok(/teamScore/.test(coopSrc) && /perPlayer/.test(coopSrc), '记录团队总分与各自数据');
  ok(/players\.every\(\(p\) => !p\.alive\)/.test(coopSrc), '只有全员出局才结算');
  // 帧同步核心层：官方 GameServerManager 封装 + 断线重连
  ok(/getGameServerManager/.test(lockstepSrc), '封装 wx.getGameServerManager');
  ok(/onSyncFrame/.test(lockstepSrc) && /uploadFrame/.test(lockstepSrc), '收帧与上传输入');
  ok(/reconnect/.test(lockstepSrc) && /onDisconnect/.test(lockstepSrc), '支持断线重连补帧');
  ok(/setLogicHandler/.test(lockstepSrc) && /update\(\)/.test(lockstepSrc), '帧缓冲按节奏驱动逻辑');
  // 主循环：帧同步模式由 lockstep.update 驱动
  ok(/app\.lockstep\.update\(\)/.test(main), '主循环由帧同步驱动');
  ok(/broadcastStart\(\)/.test(main), '房主广播 START，两端各自 startGame');
  // 降级路径仍在（帧同步不可用时用云同步）
  ok(/transport = 'cloud'/.test(main) && /startCoopSync\(\)/.test(main), '保留云同步降级路径');

  console.log('[5] 每次创建都是新房间 + 组队榜');
  currentOpenid = 'host-openid';
  const fresh = await roomFn({ action: 'create', profile: { nickName: '房主' } });
  ok(fresh.ok && fresh.code !== created.code, '再次创建生成全新房间号，不复用上一次');
  ok(store[roomId].status === 'closed', '旧房间被关闭，不会被别人加入');
  const rankSrc = fs.readFileSync(path.join(ROOT, 'cloudfunctions/teamRank/index.js'), 'utf8');
  ok(/groupKey/.test(rankSrc) && /totalGames: _.inc\(1\)/.test(rankSrc), '组队榜按组累计局数');
  ok(/reportedMatches/.test(rankSrc), '同一局重复上报幂等');
  const sg = fs.readFileSync(path.join(ROOT, 'js/ui/screensGame.js'), 'utf8');
  ok(/TEAM SCORE/.test(sg) && /perPlayer/.test(sg), '结算页展示团队总分与各自得分');
  ok(/function renderTeamRank/.test(sg), '组队排行榜页面存在');
  ok(/reportTeamRank/.test(ca) && /getTeamRank/.test(ca), '云适配器提供组队榜接口');

  console.log('\n[room-sync-sim] 全部通过，共 ' + pass + ' 项');
})().catch((e) => { console.error(e); process.exit(1); });
