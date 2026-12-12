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
    '房主广播 START（带回合号），两端各自在 onBroadcast 里 startGame');
  // 对称开局（对齐官方 demo）：房主点击开始后【只广播】，不自己抢跑 startGame；
  // 两端都在 onBroadcast 里各自开帧。上一版「房主立刻 startGame + 再广播」两端路径
  // 不一致，真机上房主那次调用可能发不出去（本地 calls:1 但服务端没开局），
  // 表现正是「队友动、房主不动」。
  const rsIdx = main.indexOf('async function roomStart');
  const rsEnd = main.indexOf('async function startCoop', rsIdx);
  const roomStartSrc = main.slice(rsIdx, rsEnd > 0 ? rsEnd : rsIdx + 4000);
  ok(!/startFramesForRound\(round\)/.test(roomStartSrc),
    '房主 roomStart 内不再直接抢跑开帧（两端对称，都走 onBroadcast）');
  ok(/armHostSelfStart\(round\)/.test(main) && /HOST_SELF_START_MS/.test(main),
    '广播未回环/丢失时房主有限兜底自行开帧一次');
  ok(/Promise\.resolve\(app\.lockstep\.broadcastStart\(round\)\)\.catch/.test(main),
    'START 广播 fire-and-forget：广播失败也不阻塞房主');
  ok(/stopRoomPolling\(\)/.test(main) &&
    /if \(app\.screen !== 'room'\) \{ stopRoomPolling\(\); return; \}/.test(main),
    '开局后停止房间轮询（getRoomInfo 不再与帧同步 SDK 抢通道）');
  ok(/startFramesForRound\(round\)/.test(main) && /msg !== 'START'/.test(main),
    '收到 START 立即开帧，不 await 云函数往返');
  ok(/requireLockstep/.test(main), '双人入口有帧同步守卫');
  // 真机实测：登录报 open fail: _code:1,_msg:Host not found (authoritative)
  // 属于瞬时 DNS/网络问题，绝不能「一次失败就永久卡死」，必须可重试。
  ok(/async function ensureLockstep/.test(main) && /await ensureLockstep\(\)/.test(main),
    '建房/加房入口走 ensureLockstep：帧同步未登录时按需重试登录');
  ok(/app\.lockstep\.login\(\)/.test(main) && /帧同步登录重试/.test(main),
    '登录失败会重试（最多 3 次，间隔递增），不再是启动时一次定生死');
  ok(/host not found/i.test(main) && /网络解析失败/.test(main),
    'DNS 类错误翻译成用户可读提示，不再直接甩 SDK 原文');
  ok(!/鸿蒙\/低版本微信/.test(main), '不再把帧同步不可用归因于鸿蒙（官方已支持）');
  ok(/uploadControl\(Lockstep\.CTRL\.RESET\)/.test(main) && /uploadControl\(code\)/.test(main),
    '房主暂停/继续/重置走控制帧，两端同帧生效');
  ok(/app\.myRole !== 'host'/.test(main), 'main 对队友拦截开始/暂停/重置');
  ok(/function leaveRoom/.test(main) && /app\.lockstep\.leaveRoom\(role\)/.test(main),
    '房主和队友都能退出房间');
  // 通道策略已按真机结论调整：鸿蒙的微信帧同步帧引擎不存在（uploadFrame 必抛
  // undefined），「鸿蒙 + 安卓」永远联不上，因此重新引入一条与平台无关的云端定帧中转
  // （js/net/cloudSync.js + cloudfunctions/sync），由房间成员平台决定整房走哪条。
  // 但绝不能退回早期的「本地预测 + 云函数事件仲裁」降级模式 —— 那会破坏确定性。
  ok(/require\('\.\/net\/cloudSync'\)/.test(main) && /function useTransport/.test(main),
    'main 按房间成员平台在帧同步与云端定帧中转之间切换（两端必须同一条通道）');
  ok(/isOhosPlatform/.test(main), '按平台判定通道（鸿蒙 => 云端定帧中转）');
  ok(!/coop_online_legacy/.test(main), 'main 不再注册早期的降级模式');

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

  console.log('[9] 再来一局 / 暂停 / 重置');
  ok(/const rematch = app\.screen === 'result'/.test(main),
    '结算页「再来一局」不再卡「双方都要点准备」（ready 只管第一局）');
  ok(/正在开下一局/.test(main) && /Promise\.resolve\(roomStart\(\)\)\.catch/.test(main),
    '再来一局有即时反馈，异常会 toast 而不是静默「没反应」');
  ok(/队友不在房间，请等队友加入后再开始/.test(main),
    '队友不在房间时明确提示（而不是走进静默分支）');
  ok(/uploadControl\(Lockstep\.CTRL\.RESET\)/.test(main) && /Lockstep\.CTRL\.PAUSE/.test(main),
    '对局中「重置 / 暂停」仍走房主控制帧（两端同帧生效）');
  const coopSrc2 = fs.readFileSync(path.join(ROOT, 'js/modes/coopOnline.js'), 'utf8');
  ok(/obj\.c === CTRL\.PAUSE/.test(coopSrc2) && /doReset/.test(coopSrc2),
    '玩法层处理 PAUSE/RESUME/RESET 控制帧');

  console.log('[10] 分享邀请加入房间');
  ok(/wx\.shareAppMessage/.test(main) && /query: 'room=' \+ code/.test(main),
    '房间页分享带 query.room（对方点卡片直接进房）');
  ok(/function parseRoomQuery/.test(main) && /getLaunchOptionsSync/.test(main) &&
     /wx\.onShow/.test(main),
    '启动 / 热启动都会解析分享参数（冷启动 + 后台点卡片）');
  ok(/function readLaunchRoomCode/.test(main) && /function registerShowInvite/.test(main),
    '分享参数在启动早期读取（不被帧同步登录的慢等待拖掉）');
  ok(/\(\?:\^\|\[\?&\]\)room=/.test(main), '兼容 query 是字符串形式（部分平台会整串丢过来）');
  ok(/function autoJoinInvite/.test(main) && /attempt < 2/.test(main),
    '邀请自动加入会重试一次（真机云函数偶发抖动）');
  ok(/app\.inviteState/.test(screens), '大厅显示邀请加入状态（截图可定位卡在哪一步）');
  ok(/function inviteToRoom/.test(main) && /joinRoom\(\)/.test(main),
    '收到邀请后切到双人大厅、填好房号并自动加入');
  ok(/CFG\.ROOM\.codeLength/.test(main) && /CFG\.ROOM\.chars\.indexOf/.test(main),
    '分享房号做长度与字符集校验，脏参数不会把玩家导去不存在的房');
  ok(/case 'roomInvite'/.test(main) && /shareRoom\(\)/.test(main), '「邀请好友」按钮已接线');
  ok(/app\.screen === 'game' && !app\.netMode/.test(main),
    '单人局进行中收到邀请不打断，只记下房号（回大厅可加入）');
  ok(/D\.button\('roomInvite'/.test(screens), '房间页渲染「邀请好友加入」按钮');
  // 小游戏的系统「转发」菜单不能携带 query，开了反而会分享出没有房间号的卡片
  ok(!/showShareMenu/.test(main), '不启用系统转发菜单（它带不了房间号），只走「邀请好友加入」按钮');
  ok(/function isShareScene/.test(main) && /这个分享卡片没带房间号/.test(main),
    '从分享卡片进入但没带房间号时给出明确提示');

  console.log('[11] 结算兜底：事件丢了也要能进结算页（再来两局不进结算的回归）');
  ok(/function settleRound/.test(main) && /app\.roundSettled/.test(main),
    '结算收敛到幂等的 settleRound（同一回合只结算一次）');
  ok(/settleRound\(app\.plugin\.settle \? app\.plugin\.settle\(\) : null, 'loop'\)/.test(main),
    '主循环在 over 为真时补结算（onGameOver 事件丢失也能进结算页）');
  ok(/st\.over && !st\.started && \(st\.stepCount \|\| 0\) > 0/.test(main),
    '兜底条件要求「真的打完过」，避免开局瞬间误判结算');
  ok(/try \{\s*stepLoop\(ts\);\s*\} catch \(e\)/.test(main) && /function stepLoop\(ts\)/.test(main),
    '主循环包 try/catch：任何一帧抛错都不再断掉 rAF 链（断链会表现为卡死+无法结算）');
  ok(/function loop\(ts\)[\s\S]{0,500}requestAnimationFrame\(loop\)/.test(main),
    'requestAnimationFrame 在 try/catch 之外重新排程');
  ok(/app\.roundSettled = false/.test(main), '新回合/离房会重置结算标记');

  console.log('[12] 进房顺序：先到房间页（准备按钮可见），再连帧通道');
  const joinBody = main.slice(main.indexOf('async function joinRoom'),
    main.indexOf('async function ensureTransportJoined'));
  ok(joinBody.indexOf("switchScreen('room')") >= 0 &&
     joinBody.indexOf('ensureTransportJoined(') >
       joinBody.indexOf("switchScreen('room')"),
    'joinRoom 先切房间页再连帧通道（iOS 连不上也不会停在没有准备按钮的大厅）');
  ok(/app\.joinError/.test(main) && /app\.joinError/.test(screens),
    '帧通道连接失败的原因显示在房间页');
  ok(/case 'roomRetryJoin'/.test(main) && /D\.button\('roomRetryJoin'/.test(screens),
    '房间页提供「重试连接」入口');
  ok(/function ensureTransportJoined/.test(main) && /if \(!isRetry\)/.test(main),
    '帧通道连接失败会自动重试一次');
  ok(/app\.joinError && app\.roomCode/.test(main) && /async function toggleReady/.test(main),
    '点「准备」时若帧通道未连上，会先重连再继续');

  console.log('[13] 版本戳：两台手机版本不一致时一眼可见');
  const cfgSrc = fs.readFileSync(path.join(ROOT, 'js/config.js'), 'utf8');
  ok(/const VERSION = '/.test(cfgSrc) && /VERSION/.test(cfgSrc),
    'config 暴露客户端版本号');
  ok(/CFG\.VERSION/.test(main), '每帧左下角绘制版本戳（截图即可判断是否旧包）');

  console.log('[14] 收帧看门狗：开局后收不到帧自动重连 + 强制重开');
  ok(/function armFrameWatchdog/.test(main) && /armFrameWatchdog\(lastRoomRound/.test(main),
    '开局后自动武装收帧看门狗');
  ok(/st\.receivedFrames > 0 \|\| st\.frameStart/.test(main),
    '已经在收帧就不打扰（只处理真正收不到帧的情况）');
  ok(/forceStart/.test(main) && /typeof app\.lockstep\.restart === 'function'/.test(main),
    '重开优先用 forceStart（帧同步）/ restart（云端），跳过「已开局」幂等守卫');
  ok(/forceStart\(round\) \{/.test(lockstepSrc) && /restart\(round\) \{/.test(
    fs.readFileSync(path.join(ROOT, 'js/net/cloudSync.js'), 'utf8')),
    '两条通道都提供了强制重开方法');
  ok(/tryNo >= 2/.test(main) && /仍未收到队友的帧/.test(main),
    '看门狗最多重试 2 次，之后明确提示退出重开');
  ok(/clearFrameWatchdog\(\)/.test(main), '结算/离房会解除看门狗');

  console.log('[15] 结算时不要抢先结束共享帧会话（队友先死 → 房主卡旁观）');
  const settleBody = main.slice(main.indexOf('function settleRound'),
    main.indexOf('let roundEndTimer'));
  ok(/app\.myRole === 'host'\) scheduleRoundEnd/.test(settleBody),
    '只有房主结束共享帧会话，而且是延迟执行');
  ok(/stopLocal/.test(settleBody) && !/app\.lockstep\.endGame\(\)/.test(settleBody),
    '队友端只本地停轮询（stopLocal），不再立刻 endGame 掐断对端帧流');
  ok(/function scheduleRoundEnd/.test(main) && /lastRoomRound !== round/.test(main) &&
     /app\.screen !== 'result'/.test(main),
    '延迟结束带守卫：已开新回合 / 已离开结算页就不再结束');
  ok(/clearRoundEnd\(\)/.test(main), '离房与开局前会清掉待执行的延迟结束');
  ok(/stopLocal\(\) \{/.test(fs.readFileSync(path.join(ROOT, 'js/net/cloudSync.js'), 'utf8')),
    '云端通道提供 stopLocal（队友本地停轮询，不结束共享会话）');
  ok(/开局前结束上一回合失败/.test(main),
    '房主再来一局前先结束上一回合（避免新回合被「已在下帧」短路）');

  console.log('\n[room-sync-sim] 全部通过，共 ' + pass + ' 项');
})().catch((e) => { console.error(e); process.exit(1); });
