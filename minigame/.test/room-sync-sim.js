/**
 * 房间管理回归：云函数 create -> join -> get -> start -> get 全流程
 * 帧同步架构下，room 云函数只负责：建/加房、绑定 accessInfo、分配回合、
 * 维护组队榜组信息。蛇/词/计分由两端确定性逻辑产生，云端不再搬运。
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

function makeDb() {
  const cmd = { push: (arr) => ({ __push: arr }), pull: (arr) => ({ __pull: arr }) };
  function applyPatch(doc, data) {
    Object.keys(data).forEach((k) => {
      const v = data[k];
      if (v && typeof v === 'object' && '__push' in v) {
        doc[k] = (doc[k] || []).concat(v.__push);
      } else if (v && typeof v === 'object' && '__pull' in v) {
        doc[k] = (doc[k] || []).filter((x) => v.__pull.indexOf(x) < 0);
      } else {
        doc[k] = v;
      }
    });
  }
  return {
    command: cmd,
    collection() {
      return {
        where(q) {
          return {
            async get() { return { data: Object.keys(store).map((k) => store[k]).filter((d) => matchDoc(d, q)) }; },
            async update({ data }) {
              Object.keys(store).map((k) => store[k]).filter((d) => matchDoc(d, q)).forEach((d) => applyPatch(d, data));
              return { stats: { updated: 1 } };
            }
          };
        },
        async add({ data }) {
          const id = 'doc-' + (++seq);
          store[id] = Object.assign({ _id: id }, data);
          return { _id: id };
        },
        doc(id) {
          return {
            async get() { return { data: store[id] }; },
            async update({ data }) { applyPatch(store[id], data); return { stats: { updated: 1 } }; }
          };
        }
      };
    }
  };
}

const src = fs.readFileSync(path.join(ROOT, 'cloudfunctions/room/index.js'), 'utf8');
const sandbox = {
  exports: {},
  module: { exports: {} },
  require(name) {
    if (name === 'wx-server-sdk') {
      return {
        DYNAMIC_CURRENT_ENV: 'dyn',
        init() {},
        database: makeDb,
        getWXContext() { return { OPENID: currentOpenid }; }
      };
    }
    return require(name);
  },
  console: { log() {}, warn() {} },
  Date, Math, Array, Object, String, Number, JSON
};
vm.createContext(sandbox);
vm.runInContext(src, sandbox, { filename: 'room/index.js' });
const roomFn = sandbox.exports.main;

(async () => {
  console.log('[1] create -> join -> get');
  const created = await roomFn({ action: 'create', profile: { nickName: '房主' } });
  ok(created.ok && /^[A-Z0-9]{5}$/.test(created.code), 'create 返回 5 位房间号');
  ok(typeof created.difficulty === 'string', 'create 返回默认难度');
  const roomId = Object.keys(store)[0];
  ok(store[roomId].round === 0, 'create 初始化 round=0');

  // 帧同步凭证 + 难度绑定（用不同房主，避免关闭上面创建的房间）
  currentOpenid = 'host2-openid';
  const withLock = await roomFn({
    action: 'create', profile: { nickName: 'H2' },
    accessInfo: 'LOCKSTEP-ACCESS-INFO', difficulty: 'hard'
  });
  const lockRoomId = Object.keys(store).find((k) => store[k].roomId === withLock.code);
  ok(store[lockRoomId].accessInfo === 'LOCKSTEP-ACCESS-INFO', 'create 绑定帧同步 accessInfo');
  ok(store[lockRoomId].difficulty === 'hard', 'create 绑定难度供队友统一');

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

  currentOpenid = 'guest-openid';
  const guestStart = await roomFn({ action: 'start', code: created.code });
  ok(!guestStart.ok && guestStart.error === 'not_host', '队友调用 start 被云端拒绝（最高权限归房主）');
  currentOpenid = 'host-openid';

  console.log('[2] start 分配回合 + 组队组信息 -> get');
  const started = await roomFn({
    action: 'start', code: created.code,
    difficulty: 'easy', scoreMul: 2
    // 不再传 foods/snakes：玩法走帧同步，不搬世界账本
  });
  ok(started.ok && started.round === 1, 'start 返回 round=1');
  ok(started.groupKey === 'guest-openid|host-openid', '组标识由成员 openid 排序生成');
  ok(started.members.length === 2, 'start 返回组成员');
  ok(store[roomId].phase === 'playing' && store[roomId].round === 1, 'start 落地 phase=playing / round=1');
  ok(store[roomId].groupKey === 'guest-openid|host-openid', '组标识落地到房间文档');

  currentOpenid = 'guest-openid';
  const guestState = await roomFn({ action: 'get', code: created.code });
  ok(guestState.phase === 'playing' && guestState.round === 1, '队友 get 看到新回合可自动开局');
  ok(guestState.groupKey === 'guest-openid|host-openid', '队友 get 读到相同组标识（组队榜一致）');
  ok(guestState.accessInfo === '' || typeof guestState.accessInfo === 'string', 'get 返回 accessInfo 字段');

  console.log('[3] 非成员不能读房间 / 房间关闭');
  currentOpenid = 'outsider';
  const denied = await roomFn({ action: 'get', code: created.code });
  ok(!denied.ok && denied.error === 'not_member', '非成员 get 被拒绝');

  console.log('[4] 云函数不再有降级同步动作');
  ok(!/action === 'sync'/.test(src), '云函数已移除 sync 事件同步');
  ok(!/action === 'dir'/.test(src), '云函数已移除 dir 方向通道');
  ok(!/eventSeq|w\.events\.push/.test(src), '云函数已移除事件队列');
  ok(!/world\.foods|snakes\.host/.test(src), '云函数不再搬运词池/蛇');
  ok(/action === 'start'/.test(src) && /groupKey/.test(src), '云函数保留回合分配与组信息');

  console.log('[4b] 客户端统一帧同步架构 + 各自记录的代码结构');
  const ca = fs.readFileSync(path.join(ROOT, 'js/adapters/cloudAdapter.js'), 'utf8');
  const main = fs.readFileSync(path.join(ROOT, 'js/main.js'), 'utf8');
  const screens = fs.readFileSync(path.join(ROOT, 'js/ui/screens.js'), 'utf8');
  const coopSrc = fs.readFileSync(path.join(ROOT, 'js/modes/coopOnline.js'), 'utf8');
  const lockstepSrc = fs.readFileSync(path.join(ROOT, 'js/net/lockstep.js'), 'utf8');

  ok(/async getRoom\(code\)/.test(ca), 'cloudAdapter 提供 getRoom');
  ok(!/syncRoom|sendDir/.test(ca), 'cloudAdapter 已移除降级同步方法');
  ok(/function startRoomPolling/.test(main) && /pollRoom\(code\)/.test(main), 'main 有房间状态轮询兜底');
  ok(/function applyRoomState/.test(main), 'watch 与轮询共用状态处理');
  ok(/roomRefresh/.test(screens), '房间页提供手动刷新按钮');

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
  ok(/uploadControl\(code\)/.test(lockstepSrc) && /mySeat !== 0/.test(lockstepSrc),
     '控制帧发送端限制房主 seat 0');
  ok(/broadcast\(msg, extra\)/.test(lockstepSrc) && /Object\.assign\(\{ msg: String\(msg/.test(lockstepSrc),
     '广播 payload 整体透传，msg 之外可带 round 作为 seed 快捷通道');
  ok(/startHeartbeat\(\)/.test(lockstepSrc) && /setInterval\(\(\) =>/.test(lockstepSrc),
     '开局后持续上传心跳帧维持服务端帧节奏（对齐官方 onGameStart）');
  ok(/isAllReady\(\)/.test(lockstepSrc) && /getMembers\(\)/.test(lockstepSrc),
     'lockstep 从官方 memberList 读取双方准备状态');
  ok(/reconnect/.test(lockstepSrc) && /onDisconnect/.test(lockstepSrc), '支持断线重连补帧');
  ok(/setLogicHandler/.test(lockstepSrc) && /update\(\)/.test(lockstepSrc), '帧缓冲按节奏驱动逻辑');
  // 主循环与唯一通道
  ok(/app\.lockstep\.update\(\)/.test(main), '主循环由帧同步驱动');
  ok(/function toggleReady/.test(main) && /isAllReady\(\)/.test(main),
    '官方准备机制：两端 ready 后房主才能开始');
  ok(/app\.lockstep\.broadcastStart\(round\)/.test(main),
    '房主广播 START（带回合号），两端各自立刻 startGame');
  // 决定性：startPercent=0 下房主一人 startGame 即下帧。开帧必须排在广播之前，
  // 且广播 fire-and-forget（不能 await），否则广播卡住=>房主不开帧=>两端都不动。
  const hostOpenIdx = main.indexOf('startFramesForRound(round);', main.indexOf('async function roomStart'));
  const hostBcastIdx = main.indexOf('broadcastStart(round)', main.indexOf('async function roomStart'));
  ok(hostOpenIdx > 0 && hostBcastIdx > 0 && hostOpenIdx < hostBcastIdx,
    '房主开帧排在 START 广播之前（房主点开始立即动，不被广播阻塞）');
  ok(/Promise\.resolve\(app\.lockstep\.broadcastStart\(round\)\)\.catch/.test(main),
    'START 广播 fire-and-forget：广播失败也不影响房主开帧');
  ok(/startFramesForRound\(round\)/.test(main) && /msg !== 'START'/.test(main),
    '收到 START 立即开帧，不 await 云函数往返');
  ok(/requireLockstep/.test(main), '双人入口有帧同步守卫');
  ok(/uploadControl\(Lockstep\.CTRL\.RESET\)/.test(main) && /uploadControl\(code\)/.test(main),
    '房主暂停/继续/重置走控制帧，两端同帧生效');
  ok(/app\.myRole !== 'host'/.test(main), 'main 对队友拦截开始/暂停/重置');
  ok(/function leaveRoom/.test(main) && /app\.lockstep\.leaveRoom\(role\)/.test(main),
    '房主和队友都能退出房间');
  ok(!/transport/.test(main), 'main 已完全移除降级 transport 开关');
  ok(!/coop_online_legacy/.test(main), 'main 不再注册降级模式');

  console.log('[5] 每次创建都是新房间 + 组队榜');
  currentOpenid = 'host-openid';
  const fresh = await roomFn({ action: 'create', profile: { nickName: '房主' } });
  ok(fresh.ok && fresh.code !== created.code, '再次创建生成全新房间号，不复用上一次');
  ok(store[roomId].status === 'closed', '旧房间被关闭，不会被别人加入');
  const rankSrc = fs.readFileSync(path.join(ROOT, 'cloudfunctions/teamRank/index.js'), 'utf8');
  ok(/groupKey/.test(rankSrc) && /totalGames: _.inc\(1\)/.test(rankSrc), '组队榜按组累计局数');
  ok(/reportedMatches/.test(rankSrc), '同一局重复上报幂等');
  const sg = fs.readFileSync(path.join(ROOT, 'js/ui/screensGame.js'), 'utf8');
  ok(/app\.myRole === 'host'/.test(sg) && /等待房主继续/.test(sg), '队友游戏页无暂停/重置/继续入口');
  ok(/D\.button\('roomBack', '退出房间'/.test(sg), '游戏页双方都有退出房间按钮');
  ok(/D\.button\('roomReady'/.test(screens) && /app\.myReady/.test(screens),
     '房间页双方都有准备按钮与准备状态');
  ok(/TEAM SCORE/.test(sg) && /perPlayer/.test(sg), '结算页展示团队总分与各自得分');
  ok(/function renderTeamRank/.test(sg), '组队排行榜页面存在');
  ok(/reportTeamRank/.test(ca) && /getTeamRank/.test(ca), '云适配器提供组队榜接口');

  console.log('\n[room-sync-sim] 全部通过，共 ' + pass + ' 项');
})().catch((e) => { console.error(e); process.exit(1); });
