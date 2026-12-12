/**
 * 烦什么蛇 · 主控制器
 * 职责：启动、屏幕路由、输入、游戏循环、事件订阅、存档适配器选择
 * 玩法逻辑在 modes/，外壳不关心具体玩法
 */

const CFG = require('./config');
const bus = require('./core/eventBus');
const Registry = require('./core/modeRegistry');
const RoundRecord = require('./core/roundRecord');

const { createSolo } = require('./modes/solo');
const LocalAdapter = require('./adapters/localAdapter');
const CloudAdapter = require('./adapters/cloudAdapter');

const WordCloud = require('./systems/wordCloud');
const { setDynamicBank, resetBank } = require('./data/wordBank');
const UserProfile = require('./systems/userProfile');
const Particles = require('./systems/particles');
const Audio = require('./systems/audio');
const RoomKeypad = require('./ui/roomKeypad');
const Lockstep = require('./net/lockstep');
const CloudSync = require('./net/cloudSync');

const D = require('./ui/draw');
const S = require('./ui/screens');
const SG = require('./ui/screensGame');

const app = {
  screen: 'boot',
  mode: 'solo',
  difficulty: CFG.DEFAULT_DIFFICULTY,
  netMode: false,
  myRole: null,
  mySeat: 0,
  hostClientId: 0,
  myReady: false,       // 本机是否已准备（官方 ready 状态）
  allReady: false,      // 房间内两端是否都已准备
  memberReady: [false, false], // 官方 memberList 顺序：房主 / 队友
  peerId: null,
  roomCode: null,
  roomInput: '',
  keypadOpen: false,
  roomProfiles: {},   // 房间内成员头像昵称 { host, guest }
  plugin: null,
  state: null,
  profile: { best: 0, totalGames: 0, totalScore: 0, totalWords: 0 },
  myRecords: [],
  globalCloud: [],
  rankList: [],
  teamRankList: [],
  roomCreating: false,
  lastRecord: null,
  particles: [],
  muted: false,
  toastText: '',
  toastUntil: 0,
  adapter: null,
  cloud: null,
  cloudReady: false,
  cloudError: '',
  dataSource: 'local',
  cloudLastSyncOk: null,
  cloudLastSyncError: '',
  teamRankReport: null,     // 组队榜上报结果 {ok, counted, error}，结算页展示用
  inviteRoom: null,         // 分享卡片带来的房间号（query.room）
  inviteState: '',          // '' | 'joining' | 'retry' | 'failed' | 'pending' | 'joined'
  padPressed: '',           // 刚按下的方向键 id（键帽高亮 90ms）
  padPressedUntil: 0,
  diagAlways: false,        // 联机诊断条常显（点左下角版本号切换）
  joinError: '',            // 进房后连接帧通道失败的原因（房间页显示 + 可重试）
  roundSettled: false,      // 本回合是否已结算（主循环兜底用，防重复结算）
  openDataReady: false,
  lockstep: null,          // 当前生效的联机传输实例（帧同步或云端定帧中转，接口一致）
  lockstepReady: false,    // 当前传输是否就绪
  lockstepError: '',
  // 双通道：lockstep = 微信官方帧同步（安卓/iOS，首选、延迟最低）；
  // cloud = 云端定帧中转（鸿蒙原生不支持帧同步时的降级通道，延迟较高）。
  // 房间维度二选一，两端必须一致 —— 由房间成员平台决定（任一端鸿蒙 => 整房走 cloud）。
  transports: { lockstep: null, cloud: null },
  transport: 'lockstep',
  lockstepLoggedIn: false,
  // 本机帧通道被判定不可用（登录帧同步反复失败 / uploadFrame 抛 undefined）：
  // 之后的房间强制走云端，并在云端标记 transportForced，保证两端同一条通道。
  lockstepBroken: false
};

let lastTs = 0;
let roomWatcher = null;
let roomPollTimer = null;
let roomPollingBusy = false;
let coopStartingPromise = null;
let lastRoomRound = null;
let lastRoomState = null;
let lastJoinRes = null;   // 最近一次 joinRoom 的云函数结果（重试帧通道连接时复用）
let frameWatchdogTimer = null;  // 收帧看门狗（开局后迟迟收不到帧时自动重连重开）

function clearFrameWatchdog() {
  if (frameWatchdogTimer) { clearTimeout(frameWatchdogTimer); frameWatchdogTimer = null; }
}

/**
 * 收帧看门狗：开局后 2.5s 还一帧没收到，就自动重连并强制重开本回合的帧会话。
 *
 * 触发场景（真机已复现）：进房顺序调整后，帧通道连接失败不再拦住玩家 ——
 * 队友进了房间页、也点了准备，但 SDK 其实没真正进房；房主开局正常，
 * 队友这边就永远停在第一帧，表现就是「房主正常、苹果那台画面一直不动」。
 */
function armFrameWatchdog(round, attempt) {
  clearFrameWatchdog();
  const tryNo = attempt || 0;
  frameWatchdogTimer = setTimeout(async () => {
    frameWatchdogTimer = null;
    if (app.screen !== 'game' || !app.netMode || !app.lockstep || !round) return;
    const st = app.lockstep.getState() || {};
    if (st.receivedFrames > 0 || st.frameStart) return; // 已在收帧，正常
    console.warn('[main] 收帧看门狗：还没收到帧 attempt=' + tryNo + ' round=' + round, st);
    if (tryNo >= 2) {
      toast('仍未收到队友的帧，请退出房间重新开始');
      return;
    }
    toast(tryNo ? '仍在重连队友…' : '没收到队友的帧，正在重连…');
    try {
      if (app.roomCode) await ensureTransportJoined(app.roomCode, lastJoinRes, true);
    } catch (e) {
      console.warn('[main] 看门狗重连失败', e);
    }
    // 强制重开本回合的帧会话：两种通道都有对应方法，避免被「已经开局」的幂等守卫挡住
    try {
      if (typeof app.lockstep.forceStart === 'function') await app.lockstep.forceStart(round);
      else if (typeof app.lockstep.restart === 'function') await app.lockstep.restart(round);
      else { activeFrameRound = 0; startFramesForRound(round); }
    } catch (e) {
      console.warn('[main] 看门狗重开失败', e);
    }
    armFrameWatchdog(round, tryNo + 1);
  }, tryNo ? 3000 : 2500);
}
let initializedRound = 0;   // 已本地初始化到哪一回合（防 watch/轮询重复重置）
let activeFrameRound = 0;   // 已 startGame 的回合（START 广播幂等）
// 对称开局兜底：房主只广播 START，正常情况下自己也会收到这条广播并在 onBroadcast 里
// startGame（官方 demo 行为）。若广播未回环/丢失，1.5s 后房主自行开帧一次，
// 保证房主不会因为「等自己的广播」而永远不动。
let hostSelfStartTimer = null;
const HOST_SELF_START_MS = (typeof globalThis !== 'undefined' && globalThis.__HOST_SELF_START_MS__) || 1500;

function clearHostSelfStart() {
  if (hostSelfStartTimer) { clearTimeout(hostSelfStartTimer); hostSelfStartTimer = null; }
}

function armHostSelfStart(round) {
  clearHostSelfStart();
  hostSelfStartTimer = setTimeout(() => {
    hostSelfStartTimer = null;
    if (!app.lockstep || !round) return;
    if (activeFrameRound === round) return; // 已在 onBroadcast 里正常开帧
    const st = app.lockstep.getState();
    if (st && (st.gameStart || st.receivedFrames > 0)) return; // 服务端已在下帧
    console.warn('[main] START 广播未回环，房主有限兜底自行开帧 round=' + round);
    startFramesForRound(round);
  }, HOST_SELF_START_MS);
}

// ---------- 启动 ----------
let started = false;
async function start() {
  if (started) return;
  started = true;
  D.init();
  registerModes();
  installSystems();
  bindEvents();
  bindInput();

  // 用户头像昵称：优先从云端恢复（删掉小游戏重进不用重新授权），
  // 其次静默读取老授权。只有「主动授权/静默读到」才回写云端，
  // 「云端恢复」与「头像图片加载完成」仅用于刷新显示，不重复上报。
  UserProfile.setChangeListener((p, source) => {
    if (!p) return;
    if (source === 'auth' || source === 'silent') uploadProfile(p);
    if (source === 'auth' || source === 'cloud-restore') syncMyRoomProfile();
    // 授权按钮常驻后，用户点击直接由原生按钮承接，不再经过 authorizeUser，
    // 所以主动授权的反馈（问候/榜单刷新）统一放在这里。
    if (source === 'auth') {
      toast('你好，' + (p.nickName || ''));
      refreshRankOnly();
    }
  });
  // 授权按钮常驻：启动就建好并盖在右上角徽章上，用户点一次即完成授权。
  // 旧实现是「点热区才建按钮 -> 再点按钮才授权」，导致每次授权都要点两次。
  ensureAuthButton();
  UserProfile.showButton(app.screen === 'home'); // 启动在 boot 页，先隐藏
  // trySilent 内部已 notify('silent') 触发上报，这里不再重复写云端
  UserProfile.trySilent();

  // 先选本地适配器（秒开，不依赖网络）
  app.adapter = LocalAdapter.createLocalAdapter();
  await refreshData();
  const settings = app.adapter.getSettings ? app.adapter.getSettings() : { muted: false };
  app.muted = !!settings.muted;
  Audio.setMuted(app.muted);
  if (settings.difficulty && CFG.DIFFICULTY[settings.difficulty]) {
    app.difficulty = settings.difficulty;
  }

  // 后台尝试云开发；可用则启用云端上报 + 云端读取。
  // 注意：app.adapter 保持 LocalAdapter（本地存档、设置、导出导入都依赖它），
  // 云端能力通过 app.cloud 并行提供，不再替换 adapter。
  try {
    if (typeof wx === 'undefined' || !wx.cloud) {
      app.cloudError = '当前运行环境没有 wx.cloud（请用绑定云开发环境的 AppID 打开工程）';
      console.warn('[main]', app.cloudError);
    } else {
      const cloud = CloudAdapter.createCloudAdapter();
      const ok = await cloud.init();
      if (ok) {
        app.cloud = cloud;
        app.cloudReady = true;
        console.log('[main] 云开发已连接 env=' + CFG.CLOUD_ENV);
        // 老版本只写本地：首次升级时把本地已有对局补传到云端
        await backfillLocalRounds();
        await refreshData();
      } else {
        app.cloudError = 'wx.cloud.init 返回失败';
        console.warn('[main] 云开发不可用：', app.cloudError);
      }
    }
  } catch (e) {
    app.cloudError = (e && (e.errMsg || e.message)) || String(e);
    console.warn('[main] 云开发不可用，使用本地存档', e);
  }

  // 分享邀请：先读分享参数（启动早期读，避免被帧同步登录的慢等待拖掉），
  // 等传输层就绪后再真正处理加入。
  const inviteCode = readLaunchRoomCode();
  registerShowInvite();

  // 帧同步服务：登录后即可建/加帧同步房间（双人联机唯一通道）。
  await initLockstep();

  if (inviteCode) {
    inviteToRoom(inviteCode, 'launch');
  } else if (isShareScene(launchScene())) {
    // 从分享卡片进来但没带房间号：多半是用了微信右上角「转发」（小游戏的系统转发
    // 无法携带 query），或房主没点「邀请好友加入」。明确提示，别让玩家干等。
    toast('这个分享卡片没带房间号，请让房主点「邀请好友加入」重新分享');
    console.warn('[main] 从分享卡片进入但没有 room 参数 scene=' + launchScene());
  }

  lastTs = 0;
  requestAnimationFrame(loop);
}

/**
 * 启动场景值：1007/1008/1044 都是「分享卡片进入」。
 * 小游戏的系统「转发」无法携带 query，所以从卡片进来却拿不到 room 时，
 * 基本可以断定不是用我们的「邀请好友加入」按钮分享的。
 */
function launchScene() {
  try {
    if (typeof wx !== 'undefined' && typeof wx.getLaunchOptionsSync === 'function') {
      return Number((wx.getLaunchOptionsSync() || {}).scene) || 0;
    }
  } catch (e) {}
  return 0;
}
function isShareScene(scene) {
  return scene === 1007 || scene === 1008 || scene === 1044 || scene === 1073 || scene === 1074;
}


/**
 * 解析分享卡片带进来的房间号（query.room=ABCDE）。
 * 只接受长度正确、字符集内的码，避免脏参数把玩家导到一个不存在的房间。
 * 兼容 query 是对象（正常）或字符串（个别平台/调试器会把整串丢过来）两种情况。
 */
function parseRoomQuery(q) {
  if (!q) return '';
  let raw = '';
  if (typeof q === 'string') {
    const m = /(?:^|[?&])room=([A-Za-z0-9]+)/.exec(q);
    raw = m ? m[1] : '';
  } else if (typeof q === 'object') {
    raw = String(q.room || q.roomCode || q.code || '');
  }
  raw = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (raw.length !== CFG.ROOM.codeLength) return '';
  for (let i = 0; i < raw.length; i++) {
    if (CFG.ROOM.chars.indexOf(raw.charAt(i)) < 0) return '';
  }
  return raw;
}

/** 云函数 room 的业务错误码 -> 用户可读提示（分享邀请进房失败时尤其重要） */
function roomErrorText(raw) {
  const e = String(raw || '');
  if (e === 'room_not_found') return '房间不存在或已关闭（请让房主重新建房）';
  if (e === 'room_full') return '房间已满（双人局只能两人）';
  if (e === 'cannot_join_own_room') return '这是你自己创建的房间，请用另一台设备/账号加入';
  if (e === 'bad_code') return '房间号格式不正确';
  if (e === 'need_two_players') return '房间里还没有队友';
  if (e === 'not_member') return '你不在这个房间里';
  return e || '未知原因';
}

/** 冷启动读一次分享房间号（在 start() 早期调用，不受帧同步登录耗时影响） */
function readLaunchRoomCode() {
  if (typeof wx === 'undefined') return '';
  let code = '';
  try {
    if (typeof wx.getLaunchOptionsSync === 'function') {
      code = parseRoomQuery((wx.getLaunchOptionsSync() || {}).query);
    }
  } catch (e) {}
  if (!code) {
    try {
      if (typeof wx.getEnterOptionsSync === 'function') {
        code = parseRoomQuery((wx.getEnterOptionsSync() || {}).query);
      }
    } catch (e) {}
  }
  if (code) console.log('[main] 启动参数带房间号 ' + code);
  return code;
}

/** 小游戏在后台时点分享卡片：走 onShow 再解析一次 */
function registerShowInvite() {
  if (typeof wx === 'undefined' || typeof wx.onShow !== 'function') return;
  try {
    wx.onShow((res) => {
      const c = parseRoomQuery(res && res.query);
      if (c) inviteToRoom(c, 'show');
      else if (isShareScene(Number(res && res.scene) || 0)) {
        toast('这个分享卡片没带房间号，请让房主点「邀请好友加入」重新分享');
      }
    });
  } catch (e) {}
}

/**
 * 收到邀请：切到双人大厅、填入房间号并自动尝试加入。
 * 已经在房间/对局里就不打断，只提示房间号。
 */
function inviteToRoom(code, from) {
  if (!code) return;
  if (!app.cloud) { toast('云开发未开启，无法加入房间 ' + code); return; }
  if (app.roomCode) { toast('你已在房间 ' + app.roomCode + '（邀请码 ' + code + '）'); return; }
  // 单人局进行中：不要静默打断，把房号记下来，回大厅后可加入
  if (app.screen === 'game' && !app.netMode) {
    app.roomInput = code;
    app.inviteRoom = code;
    app.inviteState = 'pending';
    toast('好友邀请：房间 ' + code + '（本局结束后可加入）');
    return;
  }
  app.mode = 'team';
  app.roomInput = code;
  app.inviteRoom = code;
  app.inviteState = 'joining';
  if (app.screen !== 'lobby' && app.screen !== 'room') switchScreen('lobby');
  toast('好友邀请你加入房间 ' + code);
  console.log('[main] 收到房间邀请 room=' + code + ' from=' + from);
  // 让大厅先渲染出新填的房号，再自动加入；失败自动重试一次（真机云函数偶发抖动）
  setTimeout(() => { autoJoinInvite(code); }, 200);
}

/** 邀请自动加入：最多尝试 2 次，状态写进 app.inviteState 供大厅显示 */
async function autoJoinInvite(code) {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (app.roomCode) { app.inviteState = 'joined'; return; }
    if (app.roomInput !== code) { app.inviteState = ''; return; } // 用户改了房号，交给手动
    if (attempt > 0) {
      app.inviteState = 'retry';
      await new Promise((r) => setTimeout(r, 900));
      if (app.roomCode || app.roomInput !== code) return;
    }
    try {
      await joinRoom();
    } catch (e) {
      console.warn('[main] 邀请加入异常', e);
    }
    if (app.roomCode) { app.inviteState = 'joined'; return; }
  }
  app.inviteState = 'failed';
  console.warn('[main] 邀请自动加入失败 room=' + code);
  toast('邀请加入失败，请手动点「加入房间」重试');
}

/**
 * 初始化联机传输层。
 * - lockstep：微信官方帧同步（安卓/iOS 可用）
 * - cloud：云端定帧中转（鸿蒙等帧同步不可用的平台用它兜底，接口完全一致）
 * 单人模式都不依赖；具体用哪条由「房间成员平台」决定（见 useTransport）。
 */
async function initLockstep() {
  const ls = Lockstep.createLockstep();
  app.transports.lockstep = ls;
  const lsOk = ls.init();

  // 云端定帧中转：只要云开发可用就能用，与平台无关
  const cs = CloudSync.createCloudSync({
    call: (name, data) => (app.cloud && app.cloud.call ? app.cloud.call(name, data) : Promise.reject(new Error('云开发不可用')))
  });
  app.transports.cloud = cs;
  const csOk = cs.init();

  if (!lsOk && !csOk) {
    app.lockstepError = '当前环境不支持联机（帧同步与云端通道都不可用）';
    console.warn('[main]', app.lockstepError);
    return;
  }

  bindTransportEvents(ls);
  bindTransportEvents(cs);

  // 默认先用帧同步；鸿蒙等平台在进房间时切到云端通道
  useTransport(lsOk ? 'lockstep' : 'cloud');

  if (lsOk) {
    try {
      await ls.login();
      app.lockstepLoggedIn = true;
      if (app.transport === 'lockstep') app.lockstepReady = true;
      console.log('[main] 帧同步服务已登录');
    } catch (e) {
      app.lockstepError = (e && (e.errMsg || e.message)) || String(e);
      console.warn('[main] 帧同步登录失败', e);
    }
  }
}

/** 两条传输层的事件订阅完全一致（接口面对齐），统一在这里挂 */
function bindTransportEvents(t) {
  if (!t || typeof t.on !== 'function') return;
  // 帧同步房间人数变化 -> 判定 seat、驱动队友开局
  t.on('roomInfo', onLockRoomInfo);
  t.on('broadcast', onLockBroadcast);
  t.on('disconnect', () => toast('连接中断，正在重连…'));
  t.on('reconnecting', () => toast('正在重连对局…'));
  t.on('reconnected', () => toast('已重新连接'));
  t.on('reconnectFail', () => toast('重连失败，请检查网络'));
  // 帧通道整体不可用（鸿蒙实测：uploadFrame 抛 "Cannot read properties of undefined"，
  // 即 SDK 内部 lockstep 引擎不存在）。官方帧同步这条路本机走不通，但云端定帧中转可用：
  // 记下标记，下次建房/加房自动整房切到云端（并让云端把房间标记 transportForced）。
  t.on('frameChannelBroken', (d) => {
    app.lockstepError = 'frameChannelBroken:' + ((d && d.err) || '');
    app.lockstepBroken = true;
    toast('当前设备微信帧同步不可用，会改用云端兼容通道；请退出房间重新创建');
  });
  t.on('startFail', (info) => {
    // 带上 SDK 返回的业务码（如 4014 房间状态异常），真机可直接看到卡在哪。
    const code = (typeof info === 'string' && info.indexOf('errCode=') >= 0)
      ? info.slice(info.indexOf('errCode=')) : '';
    toast('帧同步启动失败' + (code ? ' ' + code : '') + '：请双方重新准备后再开始');
  });
  // SDK 内部帧同步错误（如 stopLockStep:fail）：这类错误一旦出现，底层 UDP 通道
  // 往往已脏，必须让用户知道，而不是静默进入「一端不动」的死局。
  t.on('lockStepError', (msg) => {
    app.lockstepError = String(msg || '帧同步通道异常');
    console.warn('[main] lockStepError', app.lockstepError);
    if (/stoplockstep|undefined|fail/i.test(app.lockstepError)) {
      toast('帧同步通道异常，请退出本局重建房间');
    }
  });
  // SDK 单例脏状态已由 SDK 层 logout→login 自动重建会话并从新建房成功：
  // 用户全程无感，这里只清掉错误标记，不再提示「请退出小游戏重进」。
  t.on('sessionRebuilt', () => {
    app.lockstepError = '';
    console.log('[main] 帧同步会话已自动重建，房间重建成功');
  });
  // 开局看门狗：房主点开始后服务端首帧来得慢，SDK 层【温和补发一次 startGame】
  // （绝不 logout，logout 会把本机踢出帧同步房间、正是"队友动房主动"的根因）。
  // 给用户一个轻提示说明正在补发，避免误以为卡死而反复点开始。
  t.on('startSelfHeal', (d) => {
    console.warn('[main] 开局补发 ' + ((d && d.attempt) || '?') + ' round=' + ((d && d.round) || '?'));
    toast('正在同步对局，请稍候…');
  });
  t.on('startStalled', () => {
    toast('连接不稳定，请退出房间重新进入');
  });
  // SDK 队列调用超时（既不 resolve 也不 reject）：队列已放行，上层会回滚并走兜底。
  // 真机上这是「本地 calls:1 但服务端没开局」的重要证据，必须留痕。
  t.on('sdkTimeout', (d) => {
    app.lockstepError = 'sdk_timeout:' + ((d && d.label) || 'sdk');
    console.warn('[main] SDK 调用超时', d && d.label, '累计', d && d.count);
    if (d && d.label === 'startGame') toast('帧同步启动超时，正在重试…');
  });
  // 云端定帧通道专属：探测到房主已开局（probe 返回 started）。
  // 这是队友「点开始后要好几秒才动」的修复点 —— 不再等 600ms 的房间轮询。
  t.on('roundStarted', (d) => {
    const round = Number(d && d.round) || 0;
    if (!round || !app.netMode || app.myRole !== 'guest' || !app.roomCode) return;
    if (app.screen !== 'room' && app.screen !== 'result' && app.screen !== 'roundCloud' &&
        app.screen !== 'game') return;
    // 已经打到这一回合（或更晚）就不再重开：结算页上的旧回合通告必须忽略，
    // 否则「一局结束」会被拉回棋盘重开同一局。
    if (app.screen !== 'room' && lastRoomRound && round <= lastRoomRound) return;
    console.log('[main] probe：房主已开局 round=' + round + ' seat=' + app.mySeat);
    startRemoteCoop(round);
  });
  // 云端定帧通道专属：服务端回合号与本机不一致（旧实现会静默停止推进 => 本机永久不动）。
  // 以服务端为准重新起局，两端 seed 才会一致。
  t.on('roundChanged', (d) => {
    const round = Number(d && d.round) || 0;
    if (!round || !app.netMode) return;
    console.warn('[main] 云端回合号修正为 ' + round + '（seat=' + app.mySeat + '）');
    adoptServerRound(round);
  });
}

/** 本机平台标识（鸿蒙为 ohos/harmony） */
function myPlatform() {
  try {
    if (typeof wx !== 'undefined' && typeof wx.getDeviceInfo === 'function') {
      const di = wx.getDeviceInfo() || {};
      if (di.platform) return String(di.platform).toLowerCase();
      if (di.system && /harmony/i.test(di.system)) return 'ohos';
    }
  } catch (e) {}
  return '';
}
function isOhosPlatform(p) { return /ohos|harmony/.test(String(p || '')); }

/** 切换当前生效的传输层（两条通道接口一致，业务代码只认 app.lockstep） */
function useTransport(name) {
  const t = app.transports && app.transports[name];
  if (!t) return false;
  app.transport = name;
  app.lockstep = t;
  app.lockstepReady = (name === 'cloud') ? true : !!app.lockstepLoggedIn;
  console.log('[main] 联机通道切换为 ' + name);
  return true;
}

/**
 * 房间入口统一判定本机该走哪条通道（官方帧同步优先，云端只作降级）。
 *
 * 必须每次进房都重新判定：上一局可能因为队友是鸿蒙而整房走了云端，
 * 若不复位，下一局即使双方都是安卓也会继续用延迟更高的云端通道。
 *
 * @returns {boolean} 是否选择云端通道
 */
function chooseTransport(plat) {
  const lsOk = !!(app.transports.lockstep && app.transports.lockstep.isInited());
  const wantCloud = isOhosPlatform(plat) || app.lockstepBroken || !lsOk;
  useTransport(wantCloud ? 'cloud' : 'lockstep');
  if (wantCloud) {
    console.log('[main] 本机走云端通道（原因：' +
      (isOhosPlatform(plat) ? '鸿蒙无帧引擎' : app.lockstepBroken ? '帧通道不可用' : '帧同步不可用') + '）');
  }
  return wantCloud;
}

/** 帧同步登录失败原因 -> 用户可读提示 */
function lockstepErrorText(raw) {
  const msg = String(raw || '');
  // 真机实测：open fail: _code:1,_msg:Host not found (authoritative)
  // = DNS 解析不到微信联机服务器，常见于网络切换/代理/弱网，不是代码问题。
  if (/host not found|_code:1|dns/i.test(msg)) {
    return '联机服务器连不上（网络解析失败），请检查网络后重试';
  }
  if (/timeout|超时/i.test(msg)) return '联机服务器连接超时，请检查网络后重试';
  if (/network|网络/i.test(msg)) return '网络异常，联机服务器连不上';
  return msg || '双人联机需要微信帧同步';
}

/**
 * 双人联机入口守卫：帧同步未就绪时先【重试登录】，仍失败才拦截。
 *
 * 关键：登录失败往往是瞬时的（DNS 解析失败、网络切换、弱网），旧实现只在启动时
 * 登录一次，失败后 lockstepReady 永远为 false —— 用户必须杀掉小游戏重进才能再试。
 * 现在进入双人流程时按需重新 login，最多重试 3 次（间隔递增）。
 */
async function ensureLockstep() {
  // 云端定帧中转不需要登录帧同步服务，只要云开发可用即可
  if (app.transport === 'cloud') {
    if (app.transports.cloud && app.transports.cloud.isInited()) return true;
    toast('云开发未开启，联网双人暂不可用');
    return false;
  }
  if (app.lockstepReady && app.lockstep) return true;
  if (!app.lockstep || !app.lockstep.isInited()) {
    toast(app.lockstepError || '双人联机需要微信帧同步');
    return false;
  }
  const delays = [0, 800, 1600];
  let lastErr = '';
  for (let i = 0; i < delays.length; i++) {
    if (delays[i]) await new Promise((r) => setTimeout(r, delays[i]));
    try {
      await app.lockstep.login();
      app.lockstepReady = true;
      app.lockstepLoggedIn = true;
      app.lockstepError = '';
      app.lockstepBroken = false; // 登录恢复说明官方通道可用，取消强制云端
      console.log('[main] 帧同步服务登录成功（重试第 ' + (i + 1) + ' 次）');
      return true;
    } catch (e) {
      lastErr = (e && (e.errMsg || e.message)) || String(e);
      console.warn('[main] 帧同步登录重试 ' + (i + 1) + ' 失败', e);
    }
  }
  // 官方帧同步登录始终失败（DNS/网络/平台）：有云端定帧中转才降级。
  // 降级必须带 app.lockstepBroken，建房时会请求服务端把房间标记 transportForced=cloud，
  // 否则队友按平台会算出 lockstep，两端各走一条通道连不上。
  if (app.transports.cloud && app.transports.cloud.isInited()) {
    console.warn('[main] 帧同步不可用，降级到云端定帧中转：' + lastErr);
    app.lockstepBroken = true;
    useTransport('cloud');
    return true;
  }
  app.lockstepError = lastErr;
  toast(lockstepErrorText(lastErr));
  return false;
}

/**
 * 双人联机入口守卫（同步版）：传输层未就绪时明确拦截。
 * 建房/加房入口请用 ensureLockstep()（带重试登录与自动降级），这里仅作兜底断言。
 */
function requireLockstep() {
  if (app.transport === 'cloud' && app.transports.cloud && app.transports.cloud.isInited()) return true;
  if (app.lockstepReady && app.lockstep) return true;
  toast(lockstepErrorText(app.lockstepError));
  return false;
}

/** 帧同步房间信息变化：两端确定自己的 seat 与房主 clientId */
function onLockRoomInfo(info) {
  const list = (info && (info.memberList || info.members)) || [];
  app.lockMemberCount = list.length;
  if (app.netMode && app.lockstep) {
    const seat = app.lockstep.resolveSeat();
    app.mySeat = seat;
    app.myRole = seat === 0 ? 'host' : 'guest';
    app.hostClientId = app.lockstep.getHostClientId();
    app.peerId = list.length >= 2 ? 'peer' : null;
    // 官方成员列表带 isReady：房主据此判断能否开始。
    // getMembers() 已按 role 归一为 [房主, 队友]，两端顺序一致，不会串位。
    const members = app.lockstep.getMembers();
    app.allReady = app.lockstep.isAllReady();
    app.memberReady = [!!(members[0] && members[0].isReady), !!(members[1] && members[1].isReady)];
    app.myReady = app.lockstep.isMyReady();
    console.log('[main] 房间成员/准备状态', JSON.stringify(members), 'myReady=' + app.myReady);
  }
}

/**
 * 官方开局模式：双方准备 -> 房主广播 START（只带 msg）-> 两端各自 startGame。
 *
 * 注意：不要再往广播 payload 里塞 round/groupKey 等字段。官方 demo 的
 * onBroadcast 完全忽略 payload，平台也不保证自定义字段透传；上一版自定义
 * PREPARE/READY 握手因此卡住，房主开始后双方都不动。
 * 回合号一律从云函数 getRoom 取（房主 startRoom 已写入）。
 */
async function onLockBroadcast(res) {
  const msg = res && res.msg;
  if (!msg || !app.lockstep || msg !== 'START') return;
  // 收到 START（含房主自己广播的回环）→ 取消房主兜底定时器，走正常对称开帧
  clearHostSelfStart();

  // 关键（对齐官方 demo onBroadcast -> startGame）：收到 START 必须【立刻】调用 startGame，
  // 不能 await 任何云函数往返。官方服务端要两端都各自 startGame 才下帧；
  // 之前队友端先 await fetchRoomRound + await startCoop(内部又要云端取词) 才开帧，
  // 延迟数百毫秒甚至因拿不到回合号直接 return，导致只有房主开了帧 -> 服务端不下帧 -> 两端都不动。
  // 回合号由房主随 START 广播带出（payload 整体透传），队友无需往返即可拿到一致的 seed。

  // 1) 回合号优先用广播携带的值，其次本地已知值，最后兜底 1；绝不因拿不到而 return。
  const broadcastRound = Number(res && res.round) || 0;
  const round = broadcastRound || (lastRoomRound > 0 ? lastRoomRound : 1);
  lastRoomRound = round;

  // 2) 先确保逻辑处理器已注册（startCoop 不再 await 云端取词），随即开帧。
  await ensureCoopRound(round, app.myRole === 'host');
  startFramesForRound(round);
  console.log('[main] START 收到并开帧 seat=' + app.mySeat + ' round=' + round +
    ' fromBroadcast=' + !!broadcastRound);

  // 3) 房主分回合写云端是对的，队友的 round 来自广播已足够；仅无广播回合号时才异步校正。
  if (app.myRole !== 'host' && !broadcastRound) {
    fetchRoomRound().catch(() => {});
  }
}

/** 直接从云函数读回合号，不经过 pollRoom 的 busy 守卫（START 到来时必须拿到） */
async function fetchRoomRound() {
  if (!app.cloud || !app.roomCode) return 0;
  try {
    const res = await app.cloud.getRoom(app.roomCode);
    if (res && res.ok) {
      lastRoomState = res;
      const r = Number(res.round) || 0;
      if (r) { lastRoomRound = r; return r; }
    }
  } catch (e) {
    console.warn('[main] START 后读取回合号失败', e);
  }
  return 0;
}

/** 两端在同一回合才打开帧通道；同回合重复 START 幂等 */
function startFramesForRound(round) {
  if (!app.lockstep || !round) return;
  clearHostSelfStart();
  // 已开局：房间轮询（尤其 600ms 一次的 getRoomInfo）不再需要，停掉避免与帧同步 SDK 抢通道
  stopRoomPolling();
  if (activeFrameRound === round && app.lockstep.getState().gameStart) return;
  activeFrameRound = round;
  app.lockstep.startGame(round).catch((e) => {
    console.warn('[main] startGame 失败', e);
    activeFrameRound = 0;
    // 平台缺帧下行通道（如鸿蒙无 onSyncFrame）：明确告诉用户是设备限制，别让用户反复重试
    const st = app.lockstep.getState();
    const bind = (st && st.bindFailures) || [];
    if (bind.some((b) => /onSyncFrame/.test(b))) {
      toast('当前设备不支持帧同步收帧，双人联机不可用（请换安卓/iOS）');
    } else {
      toast('帧同步启动失败，请双方重新准备后再开始');
    }
  });
  console.log('[main] startGame round=' + round + ' seat=' + app.mySeat);
}

/**
 * 确保本机 plugin 已初始化到指定回合（幂等 + 并发合并）。
 * 返回 true 表示这次真的重新 init 了。
 */
async function ensureCoopRound(round, asHost) {
  const ready = () => initializedRound === round && app.plugin &&
    app.plugin.meta.id === COOP_MODE_ID && app.screen === 'game';
  if (ready()) return false;
  if (coopStartingPromise) {
    try { await coopStartingPromise; } catch (e) {}
    if (ready()) return false;
  }
  coopStartingPromise = (async () => {
    lastRoomRound = round;
    await startCoop(asHost);
    initializedRound = round;
  })();
  try { await coopStartingPromise; return true; }
  finally { coopStartingPromise = null; }
}

function registerModes() {
  Registry.register(createSolo());
  // 联网双人：帧同步确定性版（唯一联机通道）
  const coop = require('./modes/coopOnline');
  Registry.register(coop.createCoopOnline());
}

const COOP_MODE_ID = 'coop_online';

function installSystems() {
  WordCloud.install();
  Particles.install();
  Audio.install();
  // 背景音乐循环播放；音效由事件总线在吃词/连击/结束时触发。
  // 小游戏音频在用户首次交互后可播放，这里先起一次，失败也无妨。
  Audio.startBgm();
}

async function refreshData() {
  // 云端可用时优先展示真实云端数据；云端失败则回退本地存档，保证离线可玩。
  if (app.cloud && app.cloudReady) {
    try {
      const [profile, records, cloudWords, rank, teamRank] = await Promise.all([
        app.cloud.getMyProfile(),
        app.cloud.getMyRecords(20),
        app.cloud.getGlobalCloud(),
        app.cloud.getRank(20).catch(() => []),
        app.cloud.getTeamRank(20).catch(() => [])
      ]);
      app.profile = profile || app.profile;
      app.myRecords = records || [];
      app.globalCloud = cloudWords || [];
      app.rankList = rank || [];
      app.teamRankList = teamRank || [];
      app.dataSource = 'cloud';
      // 从云端 players 恢复已授权头像昵称：删除小游戏后重进无需再次授权。
      // 若本地已有（本次已主动授权/静默读到），云端的旧数据不覆盖它。
      if (!UserProfile.getProfile() && profile && (profile.nickName || profile.avatarUrl)) {
        UserProfile.restoreProfile({ nickName: profile.nickName, avatarUrl: profile.avatarUrl });
      }
      return;
    } catch (e) {
      console.warn('[main] 云端读取失败，回退本地存档', e);
      app.cloudError = (e && (e.errMsg || e.message)) || String(e);
    }
  }
  try {
    app.profile = await app.adapter.getMyProfile();
    app.myRecords = await app.adapter.getMyRecords(20);
    app.globalCloud = await app.adapter.getGlobalCloud();
    app.dataSource = 'local';
  } catch (e) {
    console.warn('[main] 读取数据失败', e);
  }
}

/**
 * 老版本（只写本地）升级到云版本时的一次性补传。
 * 仅当云端个人统计为 0 且本地有对局时执行，避免重复计数。
 * 云函数频率为 1 分钟 5 局，这里最多补传 5 局。
 */
async function backfillLocalRounds() {
  if (!app.cloud || !app.cloudReady) return;
  try {
    const cloudProfile = await app.cloud.getMyProfile();
    if (cloudProfile && (cloudProfile.totalGames || 0) > 0) return;
    const local = await app.adapter.getMyRecords(50);
    if (!local.length) return;
    const list = local.slice().reverse().slice(0, 5); // 老局优先，最多 5 局
    console.log('[main] 云端为空，补传本地对局', list.length);
    let ok = 0;
    for (const r of list) {
      try {
        const res = await app.cloud.saveRound({
          schemaVersion: 1,
          modeId: r.mode || 'solo',
          score: r.score || 0,
          maxCombo: r.maxCombo || 0,
          words: r.words || [],
          duration: r.duration || 0,
          ts: r.ts || Date.now(),
          participants: []
        });
        if (!res || !res.ok) {
          console.warn('[main] 补传被云函数拒绝，停止后续补传', res);
          break;
        }
        ok++;
      } catch (e) {
        console.warn('[main] 补传单局失败，停止后续补传', e);
        break;
      }
    }
    console.log('[main] 本地对局补传完成', ok + '/' + list.length);
  } catch (e) {
    console.warn('[main] 补传检查失败', e);
  }
}

// ---------- 核心事件订阅 ----------
function bindEvents() {
  // 吃到词：累计词云 + 特效 + 音效（系统模块各自订阅，这里只处理存档计数）
  bus.on('onEat', (p) => {
    // 词频即时写入本地存档，中途退出不丢
    try {
      const save = app.adapter.exportSave && app.adapter.exportSave();
      if (save) {
        save.globalCloud[p.word] = (save.globalCloud[p.word] || 0) + 1;
        if (app.adapter.importSave) app.adapter.importSave(save);
      }
    } catch (e) {}
  });

  bus.on('onEliminated', (p) => {
    // 联网双人：一方淘汰只是旁观，不进结算；两人都淘汰才结算（逻辑层保证）
    if (!app.netMode) return;
    if (p && p.mine) toast('你已淘汰 · 观战中，等待队友');
    else toast('队友已淘汰，你继续！');
  });

  // 游戏结束：先切结算页（毫秒级），持久化全部后台化。
  // 之前在这里串行 await 存档 + 云上报 + 刷新三个云函数，网络慢时结算页要等
  // 几百毫秒到几秒才出现，表现为「游戏结束后卡顿一下」。现在这些操作都放到
  // 后台执行，不阻塞渲染；结算页只依赖同步可得的 lastRecord / profile.best。
  bus.on('onGameOver', (p) => settleRound(p && p.record, 'event'));
}

/**
 * 结算（事件驱动 + 状态兜底，幂等）。
 *
 * 只靠 onGameOver 事件有个隐患：事件在「再来一局 / 多局连打」时若因任何原因没被
 * 处理（旧插件实例、异常打断），玩家就会永远停在棋盘上出不来 —— 真机已复现
 * 「重来两局后失败不进结算」。所以主循环里还有一道状态判定：
 * plugin.isOver() 为真就补结算一次；`roundSettled` 保证同一回合只结算一次。
 */
function settleRound(record, source) {
  if (!record) return;
  if (app.roundSettled) return;
  // onGameOver 事件是权威的（只在真正全灭时发出），任何页面都接受；
  // 主循环兜底只允许在棋盘页触发，避免误判把玩家从别的页面拽走。
  if (source === 'loop' && app.screen !== 'game') return;
  app.roundSettled = true;
  clearFrameWatchdog();
  console.log('[main] 结算触发 source=' + (source || 'event') +
    ' mode=' + (record.modeId || '?') + ' score=' + (record.score || 0));

  app.lastRecord = record;
  // 最高分内存值立即更新，结算页 BEST 不必等后台刷新。
  // 单人/组队分开：组队分数只进「组队明细」，不污染个人最高分。
  if (app.profile) {
    if (record.modeId === 'coop_online') {
      app.profile.coopBest = Math.max(app.profile.coopBest || 0, record.score || 0);
    } else {
      app.profile.best = Math.max(app.profile.best || 0, record.score || 0);
    }
  }
  app.cloudLastSyncOk = null;      // 结算页显示「同步中」，完成后变成功/失败
  app.cloudLastSyncError = '';
  app.teamRankReport = null;
  try {
    if (app.plugin) app.state = app.plugin.getState();
  } catch (e) { console.warn('[main] 结算时读状态失败', e); }
  switchScreen('result');
  // 结束共享帧会话：只有房主做，而且延迟 —— 队友先死时若立刻 end，
  // 房主还没收到「队友也死了」的那一两帧，就会永远卡在旁观状态、不进结算。
  if (app.netMode && app.lockstep) {
    if (app.myRole === 'host') scheduleRoundEnd(1800);
    else if (app.lockstep.stopLocal) app.lockstep.stopLocal();
  }
  persistGameOver(record);
}

let roundEndTimer = null;

function clearRoundEnd() {
  if (roundEndTimer) { clearTimeout(roundEndTimer); roundEndTimer = null; }
}

/**
 * 延迟结束本回合的共享帧会话（房主专属）。
 * 目的：给对端留出接收「双双阵亡」那几帧的时间 —— 一端先死时立即 stopLockStep / sync.end
 * 会让另一端永远停在旁观画面，这是「队友失败后房主不进结算」的直接原因。
 */
function scheduleRoundEnd(delayMs) {
  clearRoundEnd();
  const round = lastRoomRound;
  roundEndTimer = setTimeout(() => {
    roundEndTimer = null;
    if (lastRoomRound !== round) return;                 // 已经开了新回合，不要掐掉新会话
    if (app.screen !== 'result' && app.screen !== 'roundCloud') return;
    if (!app.lockstep) return;
    Promise.resolve(app.lockstep.endGame()).catch((e) => {
      console.warn('[main] 延迟结束帧会话失败', e);
    });
  }, delayMs || 1800);
}

/**
 * 结算持久化：本地存档 + 云端上报 + 数据刷新，全部后台异步执行。
 * 不阻塞结算页渲染；网络再慢也不会让画面卡住。
 */
function persistGameOver(record) {
  (async () => {
    // 0) 组队记录的榜单元信息可能缺失：队友端由 probe 抢先起局时，上一份房间状态
    //   还没拉到，cfg.groupKey/groupMembers 会是空 => 组队榜永远上报不上去。
    //    这里用结算时一定已经拿到的 lastRoomState 补齐（缺什么补什么）。
    if (record.modeId === 'coop_online') {
      const snap = lastRoomState || {};
      if (!record.groupKey && snap.groupKey) record.groupKey = snap.groupKey;
      if ((!record.groupMembers || !record.groupMembers.length) && snap.members) {
        record.groupMembers = snap.members.slice();
      }
      if (!record.matchId && app.roomCode) {
        record.matchId = app.roomCode + '#' + (lastRoomRound || 1);
      }
    }

    // 1) 本地存档：离线/云失败都不丢
    try {
      await app.adapter.saveRound(record);
    } catch (e) {
      console.warn('[main] 本地存档写入失败', e);
    }
    // 2) 云端上报：写 rounds/players/word_stats
    if (app.cloud && app.cloudReady) {
      try {
        // 未授权时用默认身份上报，但带上 isDefault 标记 —— 云端不会用它覆盖真实昵称
        const disp = UserProfile.getDisplayProfile ? UserProfile.getDisplayProfile() : UserProfile.getProfile();
        const isDefault = UserProfile.isDefaultIdentity ? UserProfile.isDefaultIdentity() : false;
        const profArg = disp ? {
          nickName: disp.nickName || '', avatarUrl: disp.avatarUrl || '', isDefault
        } : {};
        const res = await app.cloud.saveRound(record, profArg);
        app.cloudLastSyncOk = !!(res && res.ok);
        app.cloudLastSyncError = res && res.ok ? '' : String((res && res.error) || 'save_failed');
        console.log('[main] 云上报', app.cloudLastSyncOk ? '成功' : '失败', res);
      } catch (e) {
        app.cloudLastSyncOk = false;
        app.cloudLastSyncError = (e && (e.errMsg || e.message)) || String(e);
        console.warn('[main] 云上报失败，本局已存本地', e);
        toast('云端同步失败，已存本地');
      }
    } else {
      app.cloudLastSyncOk = false;
      app.cloudLastSyncError = 'cloud_off';
    }
    // 3) 写入微信开放数据域（好友榜），让同玩好友榜也有最新成绩
    uploadFriendScore(record.score);

    // 4) 组队局上报组队榜：按成员组累计，同一局两人重复上报也只计一次。
    //    必须 await 后再刷新，否则榜单页读到的是上报之前的空列表（「组队榜空的」根因之一）。
    if (record.modeId === 'coop_online' && app.cloud && app.cloudReady) {
      if (!record.groupKey || !record.matchId) {
        app.teamRankReport = { ok: false, error: 'missing_group' };
        console.warn('[main] 组队榜未上报：缺少 groupKey/matchId', record.groupKey, record.matchId);
      } else {
        try {
          const tr = await app.cloud.reportTeamRank({
            groupKey: record.groupKey,
            groupMembers: record.groupMembers,
            teamScore: record.teamScore,
            matchId: record.matchId,
            // key 必须是 openid（云函数按成员 openid 取昵称头像），不能是 host/guest
            memberProfiles: buildMemberProfilesByOpenid(),
            profile: (function () {
              const disp = UserProfile.getDisplayProfile
                ? UserProfile.getDisplayProfile() : UserProfile.getProfile();
              if (!disp) return null;
              return {
                nickName: disp.nickName || '',
                avatarUrl: disp.avatarUrl || '',
                isDefault: UserProfile.isDefaultIdentity ? UserProfile.isDefaultIdentity() : false
              };
            })()
          });
          app.teamRankReport = {
            ok: !!(tr && tr.ok), counted: !!(tr && tr.counted),
            error: (tr && tr.error) || ''
          };
          console.log('[main] 组队榜上报', app.teamRankReport);
        } catch (e) {
          app.teamRankReport = { ok: false, error: (e && (e.errMsg || e.message)) || String(e) };
          console.warn('[main] 组队榜上报失败', e);
        }
      }
    }

    // 5) 后台刷新数据：Canvas 每帧重绘，完成后统计/词云/组队榜自动更新
    await refreshData();
  })().catch((e) => console.warn('[main] 结算持久化异常', e));
}

/**
 * 组队榜上报用的成员资料：按 openid 作 key（云函数按 openid 查成员），
 * 角色 → openid 的映射来自房间状态（hostOpenid + members）。
 */
function buildMemberProfilesByOpenid() {
  const out = {};
  const snap = lastRoomState || {};
  const profs = app.roomProfiles || {};
  const host = snap.hostOpenid || '';
  const members = snap.members || [];
  const guest = members.find((m) => m && m !== host) || '';
  if (host && profs.host) out[host] = profs.host;
  if (guest && profs.guest) out[guest] = profs.guest;
  return out;
}

/** 把最高分写入微信开放数据域，供同玩好友榜展示（失败不影响游戏） */
function uploadFriendScore(score) {
  if (typeof wx === 'undefined' || typeof wx.setUserCloudStorage !== 'function') return;
  try {
    wx.setUserCloudStorage({
      KVDataList: [{ key: 'score', value: JSON.stringify(Number(score) || 0) }],
      success: () => console.log('[main] 好友榜成绩已同步'),
      fail: (e) => console.warn('[main] 好友榜同步失败', e)
    });
  } catch (e) {
    console.warn('[main] 好友榜同步异常', e);
  }
}

// ---------- 输入 ----------
function bindInput() {
  wx.onTouchStart((e) => {
    const t = e.touches && e.touches[0];
    if (!t) return;
    handleTap(t.clientX, t.clientY);
  });

  // 键盘仅开发者工具可用
  if (typeof wx.onKeyDown === 'function') {
    const KEY = {
      ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0],
      KeyW: [0, -1], KeyS: [0, 1], KeyA: [-1, 0], KeyD: [1, 0]
    };
    wx.onKeyDown((e) => {
      const dir = KEY[e.key] || KEY[e.code];
      if (dir && app.screen === 'game') onDirection(dir[0], dir[1]);
    });
  }
}

function handleTap(tx, ty) {
  const a = D.pick(tx, ty);
  if (!a) return;
  // 首次触摸后音频上下文解锁，补一次 BGM + 按钮轻响
  Audio.startBgm();
  Audio.play('click');
  const id = a.id;

  // 虚拟键盘：覆盖层热区最后注册、pick 倒序命中优先，这里处理输入
  if (id === 'kpChar') {
    const ch = a.data && a.data.ch;
    if (ch && app.roomInput.length < CFG.ROOM.codeLength) app.roomInput += ch;
    return;
  }
  if (id === 'kpDel') { app.roomInput = app.roomInput.slice(0, -1); return; }
  if (id === 'kpClear') { app.roomInput = ''; return; }
  if (id === 'kpDone') { closeKeypad(); return; }
  if (app.keypadOpen) return; // 键盘打开时屏蔽底层其他按钮

  // 全局导航
  const navMap = {
    bootEnter: 'home', howBack: 'home', rankBack: 'home', teamRankBack: 'home',
    globalCloudBack: 'home', dataCenterBack: 'home',
    resultBack: 'home', roundCloudBack: 'home', lobbyBack: 'home'
  };
  if (navMap[id]) {
    // 无论房主还是队友，离开对局/结算页都退出房间
    if (navMap[id] === 'home' && app.netMode) leaveRoom();
    switchScreen(navMap[id]);
    return;
  }

  switch (id) {
    case 'how': switchScreen('how'); break;
    case 'rank': switchScreen('rank'); break;
    case 'teamRank': switchScreen('teamRank'); break;
    case 'globalCloud': switchScreen('globalCloud'); break;
    case 'dataCenter': switchScreen('dataCenter'); break;

    case 'modeSolo':
      app.mode = 'solo'; app.netMode = false; switchScreen('lobby'); break;
    case 'modeTeam':
      app.mode = 'team'; app.netMode = true; switchScreen('lobby'); break;

    case 'diffEasy': case 'diffHard':
      app.difficulty = (id === 'diffHard') ? 'hard' : 'easy';
      if (app.adapter.setSettings) app.adapter.setSettings({ difficulty: app.difficulty });
      break;

    case 'lobbyStart':
      startSolo(); break;

    case 'createRoom':
      createRoom(); break;
    case 'roomInput':
      inputRoomCode(); break;
    case 'joinRoom':
      joinRoom(); break;
    case 'roomBack':
      leaveRoom(); switchScreen('lobby'); break;
    case 'roomRefresh':
      pollRoom(app.roomCode); toast('已刷新连接状态'); break;
    case 'roomRetryJoin':
      // 帧通道连接失败后重试（iOS 首次 joinRoom 偶发「房间未就绪」）
      if (!app.roomCode) { toast('请先加入房间'); break; }
      toast('正在重连房间…');
      ensureTransportJoined(app.roomCode, lastJoinRes, true);
      break;
    case 'roomInvite':
      shareRoom(); break;
    case 'teamRankRefresh':
      // 榜单页手动刷新（上报是异步的，刚打完一局时列表可能还没拉到）
      refreshData().then(() => toast('榜单已刷新')).catch(() => toast('刷新失败，请检查网络'));
      break;
    case 'dcRerollName':
      // 未授权时换一个默认昵称（已授权则以微信资料为准）
      if (UserProfile.isDefaultIdentity && UserProfile.isDefaultIdentity()) {
        const id = UserProfile.rerollIdentity();
        toast('新昵称：' + id.nickName);
        syncMyRoomProfile();
      } else {
        toast('正在使用微信头像昵称，点右上角可更新');
      }
      break;
    case 'roomReady':
      toggleReady(); break;
    case 'roomStart':
      roomStart(); break;

    case 'dirUp': case 'dirLeft': case 'dirRight': case 'dirDown':
      // 按键反馈：点亮 90ms（立体键帽按下去的观感）
      app.padPressed = a.id;
      app.padPressedUntil = Date.now() + 90;
      onDirection(a.data.x, a.data.y); break;
    case 'diagToggle':
      app.diagAlways = !app.diagAlways;
      toast(app.diagAlways ? '诊断条：常显' : '诊断条：仅异常时显示');
      break;
    case 'pause': case 'resume': togglePause(); break;
    case 'restart': restart(); break;

    case 'sound':
      app.muted = !app.muted;
      Audio.setMuted(app.muted);
      if (app.adapter.setSettings) app.adapter.setSettings({ muted: app.muted });
      break;

    case 'resultCloud': switchScreen('roundCloud'); break;
    case 'resultRetry': restart(); break;
    case 'roundRetry': restart(); break;
    case 'roundToGlobal': switchScreen('globalCloud'); break;
    case 'globalShare': makeShareCard(); break;

    case 'userAuth': authorizeUser(); break;

    case 'dcExport': exportSave(); break;
    case 'dcImport': importSave(); break;
    case 'dcClear': clearSave(); break;
  }
}

function onDirection(x, y) {
  if (!app.plugin || app.screen !== 'game') return;
  const seat = app.netMode ? (app.myRole === 'host' ? 0 : 1) : 0;
  const st = app.plugin.getState();
  const dir = st.players && st.players[seat] && st.players[seat].dir;
  // 只在方向真正改变时响（同向/掉头不会触发），避免连点刷音效
  if (dir && (dir.x !== x || dir.y !== y) && !(dir.x === -x && dir.y === -y)) {
    bus.emit('onTurn');
  }
  app.plugin.onInput(seat, { x, y });
  if (app.netMode && app.lockstep) {
    // 帧同步：方向码上传，服务端广播给两端，两端在同一帧应用（严格确定性）
    const code = app.plugin.consumePendingCode
      ? app.plugin.consumePendingCode() : 0;
    if (code) app.lockstep.uploadInput(seat, code);
  }
  app.state = app.plugin.getState();
}

// ---------- 玩法启动 ----------
function startSolo() {
  return startMode('solo', { difficulty: app.difficulty });
}

/**
 * 每局开始从云端 word_bank 随机抽一批词作为本局词池。
 * 失败则回退打包在本地的离线词库，保证断网也能玩。
 */
async function loadWordBank() {
  if (!app.cloud || !app.cloudReady) return;
  try {
    const words = await app.cloud.getWords(40);
    if (setDynamicBank(words)) {
      console.log('[main] 本局词池已更新，共 ' + words.length + ' 条（云端随机）');
    } else {
      console.warn('[main] 云端词池为空，本局使用本地词库');
      resetBank();
    }
  } catch (e) {
    console.warn('[main] 云端取词失败，本局使用本地词库', e);
    resetBank();
  }
}

async function startMode(id, config) {
  const plugin = Registry.get(id);
  if (!plugin) { toast('玩法未加载: ' + id); return; }
  // 联网双人用固定种子洗本地词库（coopOnline 内部 mulberry32(seed)），
  // 不能等云端取词：一是拖慢队友 startGame 导致服务端不下帧，二是动态词池破坏两端一致性。
  if (id !== COOP_MODE_ID) await loadWordBank();
  app.plugin = plugin;
  bus.emit('__reset'); // 通知系统清状态
  app.roundSettled = false; // 新回合重新允许结算
  Particles.clear();
  plugin.init(config);
  app.state = plugin.getState();
  switchScreen('game');
  bus.emit('onStart');
}

function restart() {
  if (!app.plugin) return startSolo();
  if (app.netMode) {
    // 最高权限：只有发起人（房主）能重置/再来一局
    if (app.myRole !== 'host') { toast('只有房主可以重置游戏'); return; }
    const over = app.plugin.isOver && app.plugin.isOver();
    // 结算页的「再来一局」= 新回合（round + 1），走云端分配 + 开局握手。
    // 必须给出即时反馈 + 兜底 catch：否则任何一步早退或异常都表现成「点了没反应」。
    if (over || app.screen === 'result' || app.screen === 'roundCloud') {
      toast('正在开下一局…');
      return Promise.resolve(roomStart()).catch((e) => {
        console.warn('[main] 再来一局失败', e);
        toast('开局失败：' + ((e && (e.errMsg || e.message)) || '请重试'));
      });
    }
    // 对局中的「重置」= 同一回合回到起点，控制帧让两端同帧复位
    const st = app.lockstep && app.lockstep.getState();
    if (st && st.gameStart && app.lockstep.uploadControl(Lockstep.CTRL.RESET)) {
      toast('本局已重置');
      return;
    }
    // 帧通道还没建立（例如上一局 START 失败）：不要卡死，直接重新开一局
    toast('帧同步未连接，正在重新开局');
    return roomStart();
  }
  return startMode('solo', { difficulty: app.difficulty });
}

function togglePause() {
  if (!app.plugin || !app.plugin.setPaused) return;
  if (app.netMode) {
    // 最高权限：暂停/继续也是房主控制帧，队友本地无入口、收到后被动同步
    if (app.myRole !== 'host') { toast('只有房主可以暂停/继续'); return; }
    const next = !app.plugin.isPaused();
    const code = next ? Lockstep.CTRL.PAUSE : Lockstep.CTRL.RESUME;
    const st = app.lockstep && app.lockstep.getState();
    if (st && st.gameStart && app.lockstep.uploadControl(code)) return;
    toast('对局尚未开始，请双方准备后由房主重新开始');
    return;
  }
  app.plugin.setPaused(!app.plugin.isPaused());
  app.state = app.plugin.getState();
}

// ---------- 联网房间（云开发） ----------
/** 官方准备机制：两端都 ready 后，房主才能开始（对应官方 demo room.js） */
let readyToggling = false;
async function toggleReady() {
  if (!app.netMode || !app.lockstep || !requireLockstep()) return;
  if (readyToggling) return; // 防连点：一次 ready 请求未回前忽略后续点击
  // 帧通道还没连上（iOS 进房偶发）：先重连，成功后再继续准备
  if (app.joinError && app.roomCode) {
    toast('正在重连房间…');
    const ok = await ensureTransportJoined(app.roomCode, lastJoinRes, true);
    if (!ok) return;
  }
  const next = !app.myReady;
  readyToggling = true;
  app.lockstep.ready(next).then(() => {
    // 服务端已确认，本机立即显示目标状态；稍后再回拉纠正，
    // 避免 updateReadyStatus 尚未生效时立刻回拉读到旧值把状态又翻回去。
    app.myReady = next;
    setTimeout(() => { app.lockstep.getRoomInfo(); }, 400);
  }).catch(() => {
    toast('准备状态同步失败，请重试');
  }).then(() => {
    readyToggling = false;
  });
}

function genRoomCode() {
  let s = '';
  for (let i = 0; i < CFG.ROOM.codeLength; i++) {
    s += CFG.ROOM.chars.charAt(Math.floor(Math.random() * CFG.ROOM.chars.length));
  }
  return s;
}

async function createRoom() {
  if (!app.cloud) { toast('云开发未开启，联网双人暂不可用；单人可正常玩'); return; }
  const plat = myPlatform();
  // 官方帧同步优先：只有鸿蒙（无帧引擎）/ 本机帧通道被判定坏掉 / 帧同步根本没初始化
  // 才走云端降级通道；每次进房重新判定，避免上一局的云端通道被带进新房间。
  chooseTransport(plat);
  // 帧同步未登录时先重试登录（登录失败多为瞬时网络/DNS 问题），避免一次失败永久卡死
  if (!(await ensureLockstep())) return;
  // ensureLockstep 可能因为登录彻底失败而降级到云端：这时必须让房间也强制云端
  // （否则队友按平台会算出 lockstep，两端各走一条通道连不上）。
  const forceCloud = app.transport === 'cloud';
  // 先切页显示「正在创建全新房间」，云函数往返期间不卡在旧页面。
  // 每次都建新房间：绝不复用上一次的房间号。
  app.roomCreating = true;
  app.roomCode = '';
  app.myRole = 'host';
  app.netMode = true;
  app.mode = 'team';
  app.peerId = null;
  app.roomProfiles = { host: myDisplayProfile() || {}, guest: {} };
  lastRoomRound = 0;
  lastRoomState = null;
  initializedRound = 0;
  activeFrameRound = 0;
  app.myReady = false;
  app.allReady = false;
  app.memberReady = [false, false];
  app.mySeat = 0;
  app.hostClientId = 0;
  switchScreen('room');
  try {
    // 先建传输层房间，拿到 accessInfo 绑定到 5 位短码（云端定帧通道没有 accessInfo）。
    const lr = await app.lockstep.createRoom();
    app.mySeat = 0;
    app.hostClientId = lr.clientId || app.lockstep.getHostClientId();
    // 不自动 ready：双方需各自点「准备」，与官方 demo 一致
    const lock = {
      accessInfo: lr.accessInfo, difficulty: app.difficulty, seat: 0,
      platform: plat, forceCloud
    };
    const res = await app.cloud.createRoom(undefined, myDisplayProfile() || {}, lock);
    app.roomCode = res && res.code ? res.code : genRoomCode();
    // 云端通道需要绑定房间短码（帧号中转、准备状态都走它）
    if (app.transport === 'cloud' && app.lockstep.bindRoom) {
      app.lockstep.bindRoom(app.roomCode, true);
    }
    app.lockstep.getRoomInfo(); // 拉取房间成员，初始化准备状态显示
    app.roomProfiles.host = (res && res.hostProfile) || myDisplayProfile() || {};
    // 难度统一用房主云端记录（队友 join 时会拿到一致值）
    app.difficulty = (res && res.difficulty) || app.difficulty;
    app.roomCreating = false;
    watchRoom(app.roomCode);
    syncMyRoomProfile();
    toast('新房间已创建：' + app.roomCode);
  } catch (e) {
    app.roomCreating = false;
    const msg = (e && (e.errMsg || e.message)) || String(e);
    // SDK 层已对 stopLockStep/undefined 这类脏状态做过 logout→login 会话重建并
    // 自动重试一次建房；走到这里说明自动恢复也失败了，才提示用户重启小游戏。
    if (/stoplockstep|lockstep|undefined/i.test(msg)) {
      app.lockstepError = msg;
      toast('帧同步通道异常，请完全退出小游戏后重新进入');
      console.warn('[main] createRoom SDK 状态异常，会话重建后仍失败', e);
    } else {
      toast('创建房间失败：' + msg);
    }
    switchScreen('lobby');
  }
}

function inputRoomCode() {
  // 画布内虚拟键盘：不弹系统软键盘（会盖住下方输入框、回显不稳），
  // 也不弹模态框。所见即所得，预览器/真机行为一致。
  app.keypadOpen = true;
}

function closeKeypad() { app.keypadOpen = false; }

async function joinRoom() {
  // 虚拟键盘打开时，「加入房间」按钮被遮罩屏蔽，正常不会走到这里；保险收起
  if (app.keypadOpen) closeKeypad();
  if (!app.cloud) { toast('云开发未开启，联网双人暂不可用'); return; }
  const plat = myPlatform();
  chooseTransport(plat);
  if (!(await ensureLockstep())) return;
  const code = app.roomInput || '';
  if (code.length !== CFG.ROOM.codeLength) { toast('请输入 5 位房间号'); return; }
  let res = null;
  try {
    // 本机若只能走云端（鸿蒙 / 帧通道坏掉 / 登录降级），要让房间也强制云端：
    // 否则房主那边按平台会算出 lockstep，两端各走一条通道直接连不上。
    const forceCloud = app.transport === 'cloud';
    res = await app.cloud.joinRoom(code, myDisplayProfile() || {}, plat, forceCloud);
  } catch (e) {
    const msg = (e && (e.errMsg || e.message)) || String(e);
    app.joinError = msg;
    toast('加入失败：' + msg);
    console.warn('[main] joinRoom 云函数异常', e);
    return;
  }
  if (!res || !res.ok) {
    const err = String((res && res.error) || 'room_not_found');
    app.joinError = roomErrorText(err);
    toast('加入失败：' + roomErrorText(err));
    console.warn('[main] joinRoom 失败', code, err, res);
    return;
  }
  // 通道必须两端一致：房主判定过云端（transportForced）或任一方是鸿蒙 => 整房云端。
  // 以服务端结论为准，本机平台只作兜底。
  const wantCloud = res.transport === 'cloud' || res.transportForced === true ||
    isOhosPlatform(plat) || isOhosPlatform(res.hostPlatform);
  if (wantCloud && app.transport !== 'cloud') useTransport('cloud');

  // ===== 关键顺序：云函数已经把我算进房间了，先进房间页再连帧通道 =====
  // 旧实现在这里先 await SDK 进房 / getRoomInfo，iOS 上任何一步慢或失败都会
  // 停在双人大厅 —— 那里没有「准备」按钮，表现就是「加了房间号却不能开始」。
  app.roomCode = code;
  app.myRole = 'guest';
  app.mySeat = 1;
  app.netMode = true; // 队友端同样强制置位，否则方向输入会被当单人模式丢掉
  app.mode = 'team';
  app.peerId = res && res.hostOpenid ? res.hostOpenid : 'host';
  app.roomProfiles = {
    host: (res && res.hostProfile) || {},
    guest: myDisplayProfile() || {}
  };
  // 难度统一用房主的，保证两端确定性逻辑一致
  app.difficulty = (res && res.difficulty) || app.difficulty;
  // 不自动 ready：队友进房后自己点「准备」
  lastRoomRound = 0;
  lastRoomState = null;
  initializedRound = 0;
  activeFrameRound = 0;
  app.myReady = false;
  app.allReady = false;
  app.memberReady = [false, false];
  app.joinError = '';
  lastJoinRes = res;
  switchScreen('room');
  watchRoom(code);
  syncMyRoomProfile();
  toast('已加入房间');
  // 帧通道连接放到房间页之后，失败会在房间页显示原因 + 重试按钮
  await ensureTransportJoined(code, res);
}

/** 进房后连接帧通道：可重试；失败不把玩家赶出房间页，只在房间里提示并允许重试 */
async function ensureTransportJoined(code, res, isRetry) {
  const joined = res || lastJoinRes || {};
  try {
    if (app.transport === 'cloud') {
      // 云端定帧中转：不需要 accessInfo，绑定房间短码即可
      await app.lockstep.joinRoom();
      if (app.lockstep.bindRoom) app.lockstep.bindRoom(code, false);
    } else {
      // 帧同步：用云端绑定的 accessInfo 加入同一个帧同步房间
      if (!joined.accessInfo) throw new Error('房间帧同步信息丢失，请让房主重建房间');
      await app.lockstep.joinRoom(joined.accessInfo);
    }
    await app.lockstep.getRoomInfo(); // 拉取成员，判定 seat / 房主 clientId
    app.mySeat = app.lockstep.resolveSeat();
    app.hostClientId = app.lockstep.getHostClientId();
    app.joinError = '';
    if (app.screen === 'room') refreshLockRoomReady();
    console.log('[main] 帧通道已连接 room=' + code + ' transport=' + app.transport);
    return true;
  } catch (e) {
    const msg = (e && (e.errMsg || e.message)) || String(e);
    app.joinError = msg;
    console.warn('[main] 进房后连接帧通道失败', e);
    if (!isRetry) {
      // 自动重试一次：iOS 首次 joinRoom 偶发返回「房间未就绪」
      setTimeout(() => {
        if (app.roomCode === code && app.joinError) ensureTransportJoined(code, joined, true);
      }, 1200);
    } else {
      toast('连接帧通道失败：' + msg + '（可在房间页点「重试连接」）');
    }
    return false;
  }
}

let lastAppliedDirTs = 0;

/**
 * 统一处理房间状态（watch 回调与云函数轮询都走这里）。
 * 不再依赖客户端 watch —— room 文档由云函数写入，客户端读/watch 权限异常时
 * 不会有 onChange。云函数 get 轮询是唯一可信通道。
 */
function applyRoomState(snap) {
  if (!snap) return;
  lastRoomState = snap;
  // 队友可能晚于建房加入，且平台可能与房主不同：只要房间判定要走云端定帧中转，
  // 房主这边也要跟着切（两端必须同一条通道）。只在房间页切换，避免对局中换通道。
  const wantCloud = snap.transport === 'cloud' ||
    isOhosPlatform(snap.hostPlatform) || isOhosPlatform(snap.guestPlatform) ||
    isOhosPlatform(myPlatform());
  if (wantCloud && app.transport !== 'cloud' && app.screen === 'room' && app.roomCode) {
    useTransport('cloud');
    if (app.lockstep.bindRoom) app.lockstep.bindRoom(app.roomCode, app.myRole === 'host');
  }
  app.roomProfiles = {
    host: snap.hostProfile || {},
    guest: snap.guestProfile || {}
  };
  const members = snap.members || [];
  app.peerId = app.myRole === 'host'
    ? (members.length >= 2 ? 'guest' : null)
    : (snap.hostOpenid || 'host');

  const round = snap.round || 0;
  // 新回合：队友按云端状态补起局；房主自己走 roomStart，不用轮询重置
  if (snap.phase === 'playing' && round > 0 && app.myRole === 'guest' && round !== initializedRound) {
    lastAppliedDirTs = 0;
    startRemoteCoop(round);
  }

  // 状态完全由两端确定性逻辑产生；云端世界账本不再下发，避免引入分叉。
}

/** 队友收到新回合：起局 + 开帧（广播丢失时的轮询兜底，幂等守卫防重复） */
async function startRemoteCoop(round) {
  if (app.myRole !== 'guest' || !round) return;
  lastRoomRound = round;
  await ensureCoopRound(round, false);
  // START 广播是 fire-and-forget，可能丢失；轮询兜底必须也能开帧，
  // 否则队友起了局却没有帧通道。startFramesForRound 有幂等守卫，安全。
  startFramesForRound(round);
}

/**
 * 服务端回合号与本机不同时，按服务端回合号重新起局（两端 seed 必须一致）。
 * 云端定帧通道的传输层会先清空帧状态再抛 roundChanged，这里负责把 plugin 也重建成
 * 同一个回合 —— 只清帧不重建 plugin 会让两端词池/摆位 seed 不同，直接分叉。
 */
async function adoptServerRound(round) {
  if (!round || !app.netMode || !app.roomCode) return;
  if (app.screen !== 'room' && app.screen !== 'game' &&
      app.screen !== 'result' && app.screen !== 'roundCloud') return;
  lastRoomRound = round;
  await ensureCoopRound(round, app.myRole === 'host');
  startFramesForRound(round);
}

/** 经云函数拉房间状态（不依赖客户端数据库读/watch 权限） */
async function pollRoom(code) {
  if (!app.cloud || !code || roomPollingBusy) return;
  roomPollingBusy = true;
  try {
    const res = await app.cloud.getRoom(code);
    if (res && res.ok) applyRoomState(res);
    else if (res && !res.ok) console.warn('[main] 房间状态读取失败', res.error);
  } catch (e) {
    console.warn('[main] 房间状态轮询失败', e);
  } finally {
    roomPollingBusy = false;
  }
}

function startRoomPolling(code) {
  stopRoomPolling();
  refreshLockRoomReady(); // 立即拉一次帧同步房间信息（准备状态的唯一来源）
  pollRoom(code); // 云函数房间短码状态：队友刚加入时房主要尽快拿到成员数
  roomPollTimer = setInterval(() => {
    if (!app.roomCode || app.roomCode !== code) { stopRoomPolling(); return; }
    // 已进入对局：轮询（尤其 getRoomInfo）会与帧同步 SDK 抢通道，必须停掉。
    // 队友若丢了 START 广播，靠的是「还在房间页时」的这套轮询兜底，开局后不再需要。
    if (app.screen !== 'room') { stopRoomPolling(); return; }
    refreshLockRoomReady();
    pollRoom(code);
  }, 600);
}

/** 准备状态来自帧同步房间成员（官方 memberList），必须定期主动回拉；
 *  onRoomInfoChange 在真机上并非每次都及时触发，单靠回调会「点了不更新」。 */
function refreshLockRoomReady() {
  if (!app.netMode || !app.lockstep || app.screen !== 'room') return;
  // 帧同步取房间信息在「还没真正进房」时会 reject，这里吞掉：
  // 进房顺序调整后（先进房间页、再连帧通道）第一次轮询就可能早于 join，
  // 不 catch 会变成 unhandled rejection。
  Promise.resolve(app.lockstep.getRoomInfo()).catch((e) => {
    console.warn('[main] getRoomInfo 失败（稍后重试）', e && (e.errMsg || e.message));
  });
}

function stopRoomPolling() {
  if (roomPollTimer) clearInterval(roomPollTimer);
  roomPollTimer = null;
}

function watchRoom(code) {
  if (roomWatcher) { try { roomWatcher.close(); } catch (e) {} roomWatcher = null; }
  if (app.cloud && app.cloud.watchRoom) {
    roomWatcher = app.cloud.watchRoom(code, (snap) => applyRoomState(snap));
  }
  startRoomPolling(code);
}

async function roomStart() {
  // 官方开局顺序：两端 ready -> 房主 cloud 分回合 -> 本地起局 -> 广播 START
  // -> 两端收到 START 后各自 startGame（只传 msg，不塞自定义字段）。
  if (app.myRole !== 'host') { toast('只有房主可以开始游戏'); return; }
  // 开局前按房间成员平台最后判定一次通道：队友可能是后加入的鸿蒙机，
  // 此时整房必须走云端定帧中转（帧同步在鸿蒙上根本收发不了帧）。
  const snap = lastRoomState || {};
  const wantCloud = snap.transport === 'cloud' ||
    isOhosPlatform(snap.hostPlatform) || isOhosPlatform(snap.guestPlatform) ||
    isOhosPlatform(myPlatform());
  if (wantCloud && app.transport !== 'cloud') {
    useTransport('cloud');
    if (app.lockstep.bindRoom) app.lockstep.bindRoom(app.roomCode, true);
  }
  if (!requireLockstep()) return;
  // 队友是否还在房间：以最近一次房间状态为准（app.peerId 可能是上一局留下的旧值），
  // 否则会走进「点了开始却什么都没发生」的分支。
  const memberCount = ((lastRoomState && lastRoomState.members) || []).length;
  if (memberCount < 2) {
    await pollRoom(app.roomCode);
    const n2 = ((lastRoomState && lastRoomState.members) || []).length;
    if (n2 < 2) { toast('队友不在房间，请等队友加入后再开始'); return; }
  }
  app.peerId = 'peer';
  // 上一回合的共享帧会话若还开着（结算后 1.8s 才 end，用户可能更快点了再来一局），
  // 先结束它 —— 否则新回合会撞上「服务端已在下帧」而被跳过，整局不动。
  clearRoundEnd();
  if (lastRoomRound && app.lockstep && app.lockstep.endGame) {
    await Promise.resolve(app.lockstep.endGame()).catch((e) => {
      console.warn('[main] 开局前结束上一回合失败（继续）', e);
    });
  }
  // ready 校验只对第一局有意义：结算页点「再来一局」时双方都还在房间里等着，
  // 再卡「双方都要点准备」会出现「点了没反应」（云端通道尤其明显）。
  const rematch = app.screen === 'result' || app.screen === 'roundCloud' || (lastRoomRound || 0) > 0;
  if (!rematch) {
    // 取房间信息失败不要让开局流程直接挂掉：isAllReady 会基于上一次快照判断
    await Promise.resolve(app.lockstep.getRoomInfo()).catch((e) => {
      console.warn('[main] roomStart 取房间信息失败，沿用上次快照', e && (e.errMsg || e.message));
      return null;
    });
    if (!app.lockstep.isAllReady()) {
      toast('请等双方都点「准备」后再开始');
      return;
    }
  }
  try {
    let round = (lastRoomRound || 0) + 1;
    if (app.cloud && app.roomCode) {
      try {
        const r = await app.cloud.startRoom(app.roomCode, {
          difficulty: app.difficulty,
          scoreMul: (CFG.DIFFICULTY[app.difficulty] || {}).scoreMul || 1
        });
        if (r && r.ok === false) {
          console.warn('[main] startRoom 返回失败，用本地回合号继续开局', r.error);
        } else if (r) {
          round = r.round || round;
          lastRoomState = Object.assign({}, lastRoomState || {}, {
            groupKey: r.groupKey, members: r.members, round, transport: r.transport
          });
          // 服务端在开局时按双方平台判定的通道为准（双保险）
          if (r.transport === 'cloud' && app.transport !== 'cloud') {
            useTransport('cloud');
            if (app.lockstep.bindRoom) app.lockstep.bindRoom(app.roomCode, true);
          }
        }
      } catch (e) {
        // 云端记录失败不影响开局：seed 用本地回合号，两端从广播取同一个值即可。
        console.warn('[main] startRoom 异常，用本地回合号继续开局', e);
      }
    }

    // ===== 对称开局（对齐官方 demo）：房主只广播 START，两端各自 startGame =====
    // 官方 demo 的开局路径是完全对称的：房主点击开始后只 broadcastInRoom(START)，
    // 两端都在 onBroadcast 里各自调用 startGame()。上一版让房主「立刻自己 startGame
    // + 再广播」，两端路径不一致：真机上房主这次调用可能排在房间轮询/SDK 队列后面
    // 发不出去（本地 calls:1 但服务端没开局），而队友收到广播后正常开帧 ——
    // 正是「队友动、房主不动」的形态。现在房主不再抢跑：
    //   1) 本地起局（无网络等待）；
    //   2) 停掉房间轮询，别再和帧同步抢 SDK 通道；
    //   3) 广播 START，两端在 onBroadcast 里对称开帧；
    //   4) 广播未回环/丢失时，1.5s 后房主有限兜底自行开帧一次。
    await ensureCoopRound(round, true);   // 仅本地起局（无网络等待）
    stopRoomPolling();
    armHostSelfStart(round);
    Promise.resolve(app.lockstep.broadcastStart(round)).catch((e) => {
      // 广播失败只影响队友及时起局（队友还有 600ms 轮询兜底），房主有 1.5s 自开兜底。
      console.warn('[main] START 广播失败（房主有本地兜底）', e);
    });
    console.log('[main] 房主已广播 START（等待两端在 onBroadcast 对称开帧）round=' + round +
      ' seat=' + app.mySeat);
    toast('对局开始');
  } catch (e) {
    toast('开始失败：' + (e.errMsg || e.message || ''));
  }
}

async function startCoop(asHost, startOnly) {
  const isHost = (typeof asHost === 'boolean') ? asHost : (app.myRole === 'host');
  // seed 由「房间短码 + 回合」推导，两端完全一致 => 词池/摆词序列一致（确定性根基）
  const seed = String(app.roomCode || 'FS') + '#' + (lastRoomRound || 1);
  await startMode(COOP_MODE_ID, {
    roomId: app.roomCode,
    round: lastRoomRound,
    difficulty: app.difficulty,
    seat: isHost ? 0 : 1,
    seed,
    hostClientId: app.hostClientId || (app.lockstep && app.lockstep.getHostClientId()) || 0,
    groupKey: lastRoomState && lastRoomState.groupKey,
    groupMembers: lastRoomState && lastRoomState.members,
    authoritative: true,
    startOnly: !!startOnly
  });

  // 把每个网络帧的输入交给确定性 plugin 推进逻辑。
  // 只注册一次（每次 startCoop 覆盖上一次引用，不会重复叠加）。
  app.lockstep.setLogicHandler((actionList, frameId) => {
    if (!app.plugin || typeof app.plugin.onFrame !== 'function') return;
    // 帧时长取当前传输层的权威值：帧同步 gameTick=33ms（用 34 对齐），
    // 云端定帧中转默认 100ms —— 逻辑步长由 plugin 内部 tickMs 决定，两端一致即可。
    const fm = (app.lockstep.getState && app.lockstep.getState().frameMs) || 34;
    app.plugin.onFrame(actionList, fm);
    app.state = app.plugin.getState();
  });

  // 收帧看门狗：开局后迟迟收不到帧就自动重连 + 强制重开（队友端最常见）
  armFrameWatchdog(lastRoomRound || 1, 0);
}

function leaveRoom() {
  clearFrameWatchdog();
  clearRoundEnd();
  if (roomWatcher) { try { roomWatcher.close(); } catch (e) {} roomWatcher = null; }
  stopRoomPolling();
  clearHostSelfStart();
  activeFrameRound = 0;
  initializedRound = 0;
  coopStartingPromise = null;
  app.roundSettled = false;
  app.roomCreating = false;
  if (app.lockstep) {
    const st = app.lockstep.getState();
    const role = app.myRole === 'host' ? 'host' : 'guest';
    // 只调 leaveRoom，不再额外调 endGame：
    // onGameOver 已经调用过 endGame 结束帧同步；官方 demo 离房也只调
    // ownerLeaveRoom/memberLeaveRoom。对同一 lockstep 实例 stop 两次会触发
    // stopLockStep:fail undefined → SDK 单例脏 → 重建房间报错（真机已复现）。
    // endGame() 现已在 SDK 层做成幂等，这里从调用方再去掉一处，双保险。
    // leaveRoom 内部按「串行队列 → 离房 → 队尾 reset」顺序完成，不在此处提前 reset。
    if (st.accessInfo) app.lockstep.leaveRoom(role); // 其内部在队尾完成 reset
    else { if (st.gameStart) app.lockstep.endGame(); app.lockstep.reset(); } // 无房间可离
  }
  lastRoomRound = null;
  lastRoomState = null;
  if (app.cloud && app.myRole) app.cloud.leaveRoom().catch(() => {});
  app.myRole = null; app.peerId = null; app.roomCode = null;
  app.mySeat = 0; app.hostClientId = 0;
  app.inviteRoom = null; app.inviteState = '';
  app.myReady = false; app.allReady = false; app.memberReady = [false, false];
  app.netMode = false;
}

// ---------- 存档管理 ----------
function exportSave() {
  if (!app.adapter.exportSave) { toast('当前存档不支持导出'); return; }
  const data = app.adapter.exportSave();
  const fs = wx.getFileSystemManager();
  const path = wx.env.USER_DATA_PATH + '/fanshenme_save.json';
  try {
    fs.writeFileSync(path, JSON.stringify(data, null, 2), 'utf8');
    wx.shareFileMessage ? wx.shareFileMessage({ filePath: path }) : toast('备份已保存到本地');
  } catch (e) {
    toast('导出失败');
  }
}

function importSave() {
  wx.chooseMessageFile({
    count: 1,
    type: 'file',
    extension: ['json'],
    success: (res) => {
      const f = res.tempFiles && res.tempFiles[0];
      if (!f) return;
      const fs = wx.getFileSystemManager();
      try {
        const txt = fs.readFileSync(f.path, 'utf8');
        const data = JSON.parse(txt);
        if (app.adapter.importSave && app.adapter.importSave(data)) {
          refreshData().then(() => toast('存档已导入'));
        } else toast('不是有效的存档文件');
      } catch (e) { toast('文件格式错误'); }
    }
  });
}

function clearSave() {
  wx.showModal({
    title: '清空存档',
    content: '最高分、词云和对局历史都会被删除，且不可恢复。确定继续？',
    success: async (res) => {
      if (res.confirm) {
        await app.adapter.deleteMyData();
        await refreshData();
        toast('存档已清空');
      }
    }
  });
}

function makeShareCard() {
  const card = wx.createCanvas();
  card.width = 640; card.height = 800;
  const c = card.getContext('2d');
  c.setTransform(2, 0, 0, 2, 0, 0);
  // 保留原来的赛博深色底，只升级词云本身（连续字号 / 多色 / 斜排竖排 / 密集云朵）
  const g = c.createLinearGradient(0, 0, 320, 400);
  g.addColorStop(0, '#0B1224'); g.addColorStop(1, '#070A12');
  c.fillStyle = g; c.fillRect(0, 0, 320, 400);
  c.fillStyle = '#E2E8F0'; c.font = '800 22px sans-serif'; c.textAlign = 'center';
  c.fillText('烦什么蛇 // 词云核心', 160, 44);
  c.fillStyle = '#7C8AA5'; c.font = '10px monospace';
  c.fillText('NEON WORD SNAKE · 这一路吃掉的文字', 160, 64);
  RB().drawCloudProxy(c, app.globalCloud, 16, 84, 288, 250, { theme: 'dark', max: 44, noBg: true });
  let total = 0; app.globalCloud.forEach((it) => { total += it.count; });
  c.fillStyle = '#22D3EE'; c.font = '11px monospace';
  c.fillText('累计 ' + total + ' 次 · ' + app.globalCloud.length + ' 种文字', 160, 356);
  // 导出分享图：两条导出路径互备 + 相册权限引导 + Console 诊断日志。
  // 小游戏优先用 canvas.toTempFilePath；wx.canvasToTempFilePath 仅作兼容。
  function showResult(title, content) {
    // 模态弹窗用户一定能看到，避免 1.8 秒 toast 一闪而过被误认为「没反应」
    if (typeof wx.showModal === 'function') {
      wx.showModal({ title: title, content: content, showCancel: false });
    } else {
      toast(title + '：' + content);
    }
  }

  function saveToAlbum(filePath) {
    console.log('[SHARE] 开始存相册 filePath=', filePath);
    if (typeof wx.saveImageToPhotosAlbum !== 'function') {
      console.warn('[SHARE] saveImageToPhotosAlbum 不可用');
      showResult('无法保存', '当前环境不支持保存到相册，可截图保存');
      return;
    }
    function guideToSetting(detail) {
      if (typeof wx.openSetting === 'function') {
        wx.showModal({
          title: '需要相册权限',
          content: (detail ? '保存失败：' + detail + '\n' : '') + '请在设置里开启「保存到相册」后重试',
          success: function (r) { if (r.confirm) wx.openSetting(); }
        });
      } else {
        showResult('保存失败', detail || '请检查系统相册权限');
      }
    }
    function doSave() {
      wx.saveImageToPhotosAlbum({
        filePath: filePath,
        success: function () {
          console.log('[SHARE] 存相册成功');
          showResult('已保存', '分享图已存入系统相册');
        },
        fail: function (err) {
          console.warn('[SHARE] 存相册失败', err);
          var detail = (err && err.errMsg) ? err.errMsg : String(err || '未知错误');
          // 隐私政策未声明/未弹窗（errno 1025/1026 或 errMsg 含 privacy/mp）→ 后台配置问题
          if (detail.indexOf('privacy') >= 0 || detail.indexOf('mp') >= 0 ||
              detail.indexOf('errno') >= 0 && /1025|1026|104/.test(detail)) {
            showResult('需先完成隐私配置',
              '请在微信公众平台后台：① 设置→用户隐私保护指引 声明「相册(仅写入)」用途 ② 基本设置→隐私授权弹窗 开启官方弹窗');
            return;
          }
          guideToSetting(detail);
        }
      });
    }
    // 微信 2023 起相册写入属隐私接口：调用前需用户同意隐私保护指引。
    // 有 getPrivacySetting 时先拉起隐私授权，同意后再存；老基础库直接存。
    function ensurePrivacy(next) {
      if (typeof wx.getPrivacySetting !== 'function' ||
          typeof wx.requirePrivacyAuthorize !== 'function') {
        next(); // 老基础库无隐私接口，直接存
        return;
      }
      wx.getPrivacySetting({
        success: function (res) {
          if (res && res.needAuthorization) {
            console.log('[SHARE] 需要先同意隐私政策');
            wx.requirePrivacyAuthorize({
              success: function () { console.log('[SHARE] 隐私政策已同意'); next(); },
              fail: function () {
                console.warn('[SHARE] 用户未同意隐私政策');
                showResult('未同意隐私政策', '需在隐私弹窗中同意后才能保存图片');
              }
            });
          } else {
            next(); // 已同意或无授权
          }
        },
        fail: function () { next(); }
      });
    }
    // 注意：wx.authorize 现在已无法拉起 scope.writePhotosAlbum 授权框（会直接 fail）。
    // 流程：先过隐私政策授权 → 再查相册权限 → 从未授权/已授权则直接存（首次会自动弹系统授权框），
    // 被拒绝过(authSetting=false) 才弹窗引导去设置页。
    if (typeof wx.getSetting === 'function') {
      wx.getSetting({
        success: function (res) {
          var auth = res && res.authSetting ? res.authSetting['scope.writePhotosAlbum'] : null;
          if (auth === false) {
            // 曾明确拒绝：必须先弹窗（用户手势触发），再 openSetting 才合规
            guideToSetting('相册权限已被拒绝');
          } else {
            // 先同意隐私政策，再存（存接口首次会自己弹系统相册授权框）
            ensurePrivacy(doSave);
          }
        },
        fail: function () { ensurePrivacy(doSave); }
      });
    } else {
      ensurePrivacy(doSave);
    }
  }

  function makeExportOpts(failHandler) {
    return {
      type: 'png',
      x: 0, y: 0, width: 640, height: 800, destWidth: 640, destHeight: 800,
      success: function (res) {
        console.log('[SHARE] 导出成功', res && res.tempFilePath);
        if (res && res.tempFilePath) saveToAlbum(res.tempFilePath);
        else failHandler(new Error('no tempFilePath'));
      },
      fail: failHandler
    };
  }

  function tryWxApi(failHandler) {
    if (typeof wx.canvasToTempFilePath !== 'function') {
      failHandler(new Error('no export api'));
      return;
    }
    console.log('[SHARE] 走 wx.canvasToTempFilePath');
    var o = makeExportOpts(failHandler);
    o.canvas = card;
    wx.canvasToTempFilePath(o);
  }

  function allFailed(err) {
    console.warn('[SHARE] 所有导出路径均失败', err);
    showResult('生成失败', '图片导出失败，请重试或截图保存');
  }

  if (typeof card.toTempFilePath === 'function') {
    console.log('[SHARE] 走 canvas.toTempFilePath');
    card.toTempFilePath(makeExportOpts(function (err) {
      console.warn('[SHARE] 实例方法导出失败，回退 wx API', err);
      tryWxApi(allFailed);
    }));
  } else {
    tryWxApi(allFailed);
  }
}

// 延迟引入避免循环依赖
function RB() { return require('./ui/renderBoard'); }

// ---------- 屏幕路由 ----------
function switchScreen(name) {
  app.screen = name;
  // 离开大厅时收起虚拟键盘（房间号输入只在 lobby 用）
  if (name !== 'lobby') app.keypadOpen = false;
  // 原生授权按钮是独立层，不在 Canvas 里，必须跟着页面显隐。
  // 按钮常驻：每次切页重新对齐位置（分辨率/旋转可能变化），再按页面决定显隐。
  ensureAuthButton();
  UserProfile.showButton(name === 'home');
}

/**
 * 触发头像昵称授权。
 *
 * 授权按钮现在是**常驻**的（启动时 ensureAuthButton 建好，覆盖在右上角徽章上），
 * 用户点一下徽章就直接落在原生按钮上 => 一次点击完成授权。
 * 这里的 canvas 热区只是兜底：按钮不可用时再尝试创建一次。
 */
function ensureAuthButton() {
  const box = S.userBoxRect();
  const rect = D.hitToScreenRect(box.x, box.y, box.w, box.h);
  UserProfile.ensureButton({
    left: rect.x, top: rect.y, width: rect.w, height: rect.h,
    lineHeight: rect.h
  });
}

function authorizeUser() {
  // 按钮常驻时，用户点击已经由原生按钮承接，这里不会走到；
  // 走到说明按钮创建失败或被销毁，补建一次并等待结果。
  if (UserProfile.isButtonAvailable()) return;
  const box = S.userBoxRect();
  const rect = D.hitToScreenRect(box.x, box.y, box.w, box.h);
  UserProfile.requestAuth({
    left: rect.x, top: rect.y, width: rect.w, height: rect.h,
    lineHeight: rect.h
  }).then((p) => {
    if (p) {
      toast('你好，' + p.nickName);
      // 主动授权走 notify('auth') 已上报云端；这里只刷新榜单
      refreshRankOnly();
      syncMyRoomProfile(); // 已在房间里则立即同步给队友
    }
  });
}

/**
 * 当前用户可上报的展示资料（去掉无关字段）。
 * 未授权时用默认身份（随机昵称），队友/房间里就不会再看到「匿名」。
 */
function myDisplayProfile() {
  const p = UserProfile.getDisplayProfile ? UserProfile.getDisplayProfile() : UserProfile.getProfile();
  if (!p) return null;
  const isDefault = UserProfile.isDefaultIdentity ? UserProfile.isDefaultIdentity() : false;
  return {
    nickName: p.nickName || '',
    avatarUrl: p.avatarUrl || '',
    isDefault
  };
}

/** 把用户授权的头像昵称上报云端 players（异步、失败不打断游戏） */
function uploadProfile(p) {
  if (!app.cloud || !app.cloudReady || !p) return Promise.resolve(false);
  return app.cloud.updateProfile({ nickName: p.nickName, avatarUrl: p.avatarUrl })
    .then((res) => !!(res && res.ok))
    .catch((e) => { console.warn('[main] 头像昵称上报失败', e); return false; });
}

/** 进入房间后同步自己的展示资料到房间记录（授权可能晚于创建/加入） */
function syncMyRoomProfile() {
  if (!app.cloud || !app.cloudReady || !app.roomCode) return;
  const p = myDisplayProfile();
  if (!p || (!p.nickName && !p.avatarUrl)) return;
  app.cloud.updateRoomProfile(app.roomCode, p)
    .then((res) => { if (res && res.ok) console.log('[main] 房间资料已同步', res.field); })
    .catch((e) => console.warn('[main] 房间资料同步失败', e));
}

/**
 * 把房间号分享给微信好友：对方点卡片会带着 query.room 直接进房（见 handleLaunchInvite）。
 * 小游戏的主动分享必须由用户手势触发，所以只能在按钮里调用。
 */
function shareRoom() {
  if (!app.roomCode) { toast('房间还没创建好'); return; }
  const code = app.roomCode;
  if (typeof wx === 'undefined' || typeof wx.shareAppMessage !== 'function') {
    toast('当前环境不支持分享，请把房间号 ' + code + ' 发给好友');
    return;
  }
  try {
    wx.shareAppMessage({
      title: '我在「烦什么蛇」开了房间 ' + code + '，进来一起双人刷词！',
      query: 'room=' + code
    });
    toast('已发起分享 · 房间号 ' + code);
  } catch (e) {
    console.warn('[main] 分享失败', e);
    toast('分享失败，请把房间号 ' + code + ' 发给好友');
  }
}

/** 只刷新排行榜数据，不打断当前界面 */
function refreshRankOnly() {
  if (!app.cloud || !app.cloudReady) return Promise.resolve();
  return app.cloud.getRank(20).then((rank) => { app.rankList = rank || []; }).catch(() => {});
}

function toast(msg) { app.toastText = msg; app.toastUntil = Date.now() + 1800; }

// ---------- 主循环 ----------
function loop(ts) {
  // 整个循环体包 try/catch：任何一处抛错（玩法/渲染/网络回调）都只丢掉这一帧，
  // 绝不能把 requestAnimationFrame 链断掉 —— 断了就是「画面卡死、也没法结算」。
  try {
    stepLoop(ts);
  } catch (e) {
    console.warn('[main] 主循环异常（已跳过本帧，继续渲染）', e);
  }
  requestAnimationFrame(loop);
}

function stepLoop(ts) {
  // 部分真机/调试器的 rAF 回调不传时间戳：ts 为 undefined 会让 dt = NaN，
  // 导致 tick 的 while(acc >= tickMs) 永远不成立，表现为「画面正常但蛇不动」。
  if (typeof ts !== 'number' || !isFinite(ts)) ts = Date.now();
  if (!lastTs) lastTs = ts;
  const dt = Math.min(Math.max(ts - lastTs, 0), 100);
  lastTs = ts;

  // 推进玩法：
  // - 联机双人：逻辑推进完全由 lockstep.update() 的消费帧驱动，走确定性 onFrame。
  //   绝不能在这里再调 plugin.tick(dt)，否则两端各按本地时间多推进一步 => 分叉。
  // - 单人：本机按 dt 实时推进。
  if (app.screen === 'game' && app.plugin) {
    if (app.netMode && app.lockstep) {
      app.lockstep.update();
    } else {
      app.plugin.tick(dt);
    }
    app.state = app.plugin.getState();
    // 结算兜底：事件（onGameOver）万一丢了，也不让玩家卡在棋盘上出不来。
    // 约束：联网双人 + 真的打完过（stepCount>0）+ 未结算过，避免开局瞬间误判。
    const st = app.state || {};
    if (app.netMode && st.over && !st.started && (st.stepCount || 0) > 0 && !app.roundSettled) {
      settleRound(app.plugin.settle ? app.plugin.settle() : null, 'loop');
    }
  }
  Particles.update(dt);
  app.particles = Particles.get();

  // 绘制
  D.beginFrame();
  render();
  D.endFrame();
}

function render() {
  switch (app.screen) {
    case 'boot': S.renderBoot(app); break;
    case 'home': S.renderHome(app); break;
    case 'lobby':
      S.renderLobby(app);
      if (app.keypadOpen) RoomKeypad.render(app);
      break;
    case 'room': S.renderRoom(app); break;
    case 'how': S.renderHow(app); break;
    case 'game': SG.renderGame(app); break;
    case 'result': SG.renderResult(app); break;
    case 'roundCloud': SG.renderRoundCloud(app); break;
    case 'globalCloud': SG.renderGlobalCloud(app); break;
    case 'rank': SG.renderRank(app); break;
    case 'teamRank': SG.renderTeamRank(app); break;
    case 'dataCenter': SG.renderDataCenter(app); break;
    default: S.renderBoot(app); break;
  }
  // 版本戳：两台手机表现不一致时先比这个。分享卡片打开的是线上/体验版，
  // 而开发者工具扫码打开的是开发版 —— 版本不同会表现为「一边有准备按钮、一边没有」。
  if (CFG.VERSION) {
    D.mono('v' + CFG.VERSION, 8, D.LOGICAL_H - 6,
      { size: 7, color: 'rgba(124,138,165,.45)' });
    // 点左下角版本号：切换「诊断条常显」（默认只在异常时自动出现）
    if (app.netMode) D.hit('diagToggle', 0, D.LOGICAL_H - 18, 120, 20);
  }
  drawToast();
}

function drawToast() {
  if (!app.toastText || Date.now() > app.toastUntil) return;
  const W = D.LOGICAL_W;
  const tw = Math.min(W - 40, app.toastText.length * 12 + 32);
  D.panel((W - tw) / 2, 120, tw, 36, { fill: 'rgba(7,10,18,.96)', stroke: 'rgba(244,114,182,.6)', cut: 4 });
  D.text(app.toastText, W / 2, 143, { size: 11, color: CFG.COLOR.magenta, align: 'center' });
}

module.exports = { start, app, switchScreen };
