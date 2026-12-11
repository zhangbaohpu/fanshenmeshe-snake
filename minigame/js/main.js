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

const D = require('./ui/draw');
const S = require('./ui/screens');
const SG = require('./ui/screensGame');

const app = {
  screen: 'boot',
  mode: 'solo',
  difficulty: CFG.DEFAULT_DIFFICULTY,
  netMode: false,
  myRole: null,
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
  openDataReady: false,
  lockstep: null,          // 帧同步核心层实例
  lockstepReady: false,    // 是否已登录帧同步服务
  transport: 'cloud',      // 'lockstep'（官方帧同步）| 'cloud'（旧事件同步降级）
  lockstepError: ''
};

let lastTs = 0;
let roomWatcher = null;
let roomPollTimer = null;
let roomPollingBusy = false;
let coopSyncTimer = null;
let lastCoopSyncTs = 0;
let coopSyncWarned = false;
let coopStarting = false;
let syncInFlight = false;   // 世界同步在途锁：一次请求没回来前不再发下一条，防止请求堆积导致卡顿
let lastRoomRound = null;
let lastRoomState = null;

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

  // 用户头像昵称：已授权则静默读取；拿到后上报云端供排行榜展示
  UserProfile.setChangeListener((p) => {
    if (!p) return;
    uploadProfile(p);
    syncMyRoomProfile();
  });
  UserProfile.trySilent().then((p) => { if (p) uploadProfile(p); });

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

  // 帧同步服务：登录后即可建/加帧同步房间。
  // 不支持（鸿蒙/低版本）或登录失败时自动降级到旧的云函数事件同步，联机仍可用。
  await initLockstep();

  lastTs = 0;
  requestAnimationFrame(loop);
}

/**
 * 初始化微信官方帧同步服务。
 * 成功 => transport='lockstep'（两端确定性，实时且不卡）；
 * 失败 => transport='cloud'（保留旧事件同步降级路径）。
 */
async function initLockstep() {
  const ls = Lockstep.createLockstep();
  app.lockstep = ls;
  if (!ls.init()) {
    app.lockstepError = '当前环境不支持帧同步（鸿蒙/微信版本过低），已降级为云同步';
    app.transport = 'cloud';
    console.warn('[main]', app.lockstepError);
    return;
  }
  // 帧同步房间人数变化 -> 判定 seat、驱动队友开局
  ls.on('roomInfo', onLockRoomInfo);
  ls.on('broadcast', onLockBroadcast);
  ls.on('disconnect', () => toast('连接中断，正在重连…'));
  ls.on('reconnecting', () => toast('正在重连对局…'));
  ls.on('reconnected', () => toast('已重新连接'));
  ls.on('reconnectFail', () => toast('重连失败，请检查网络'));
  try {
    await ls.login();
    app.lockstepReady = true;
    app.transport = 'lockstep';
    console.log('[main] 帧同步服务已登录');
  } catch (e) {
    app.lockstepError = (e && (e.errMsg || e.message)) || String(e);
    app.transport = 'cloud';
    console.warn('[main] 帧同步登录失败，降级为云同步', e);
  }
}

/** 帧同步房间信息变化：两端确定自己的 seat，队友据此进入对局 */
function onLockRoomInfo(info) {
  const list = (info && (info.memberList || info.members)) || [];
  app.lockMemberCount = list.length;
  if (app.netMode && app.lockstep) {
    const seat = app.lockstep.resolveSeat();
    app.mySeat = seat;
    app.myRole = seat === 0 ? 'host' : 'guest';
    app.peerId = list.length >= 2 ? 'peer' : null;
  }
}

/** 房主广播 START：两端都真正 startGame，才能收到帧 */
async function onLockBroadcast(res) {
  const msg = res && (res.msg || (res.data && res.data.msg));
  if (msg !== 'START') return;
  if (!app.lockstep) return;
  // 兜底：队友若还没轮询到 phase=playing 起局，这里直接补一次。
  // startCoop 用「当前 plugin 是否为 coop_online + 是否 game 页」判定，避免重复重置。
  const needInit = !app.plugin || app.plugin.meta.id !== 'coop_online' || app.screen !== 'game';
  if (needInit) {
    // 先确保拿到回合号（房主云端 startRoom 已把 phase 置 playing）
    await pollRoom(app.roomCode);
    if (app.myRole === 'guest' && (!app.plugin || app.plugin.meta.id !== 'coop_online')) {
      await startCoop(false);
    }
  }
  const seat = app.lockstep.resolveSeat();
  app.mySeat = seat;
  app.myRole = seat === 0 ? 'host' : 'guest';
  app.lockstep.startGame().then(() => {
    console.log('[main] startGame 已调用, seat=' + app.mySeat);
  });
}

function registerModes() {
  Registry.register(createSolo());
  // 联网双人：帧同步确定性版（安卓/iOS，主路径）
  try {
    const coop = require('./modes/coopOnline');
    Registry.register(coop.createCoopOnline());
  } catch (e) {
    console.warn('[main] 帧同步双人插件未加载', e);
  }
  // 联网双人：旧事件同步降级版（鸿蒙/低版本，帧同步不可用时）
  try {
    const legacy = require('./modes/coopOnlineLegacy');
    Registry.register(legacy.createCoopOnlineLegacy());
  } catch (e) {
    console.warn('[main] 云同步降级插件未加载', e);
  }
}

/** 当前联网双人应使用的 mode id */
function coopModeId() {
  return app.transport === 'lockstep' ? 'coop_online' : 'coop_online_legacy';
}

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

  // 游戏结束：先切结算页（毫秒级），持久化全部后台化。
  // 之前在这里串行 await 存档 + 云上报 + 刷新三个云函数，网络慢时结算页要等
  // 几百毫秒到几秒才出现，表现为「游戏结束后卡顿一下」。现在这些操作都放到
  // 后台执行，不阻塞渲染；结算页只依赖同步可得的 lastRecord / profile.best。
  bus.on('onGameOver', (p) => {
    app.lastRecord = p.record;
    // 最高分内存值立即更新，结算页 BEST 不必等后台刷新
    if (app.profile) {
      app.profile.best = Math.max(app.profile.best || 0, p.record.score || 0);
    }
    app.state = app.plugin.getState();
    switchScreen('result');
    // 联网双人：两端各自跑确定性逻辑，全灭时各自走到这里结算自己的对局数据。
    if (app.netMode) {
      if (app.transport === 'lockstep' && app.lockstep) {
        app.lockstep.endGame(); // 结束帧同步对局（幂等）
      } else {
        syncCoopWorld('over'); // 降级：把最后的蛇状态/死亡补报一次（幂等）
        stopCoopSync();
      }
    }
    persistGameOver(p.record);
  });
}

/**
 * 结算持久化：本地存档 + 云端上报 + 数据刷新，全部后台异步执行。
 * 不阻塞结算页渲染；网络再慢也不会让画面卡住。
 */
function persistGameOver(record) {
  (async () => {
    // 1) 本地存档：离线/云失败都不丢
    try {
      await app.adapter.saveRound(record);
    } catch (e) {
      console.warn('[main] 本地存档写入失败', e);
    }
    // 2) 云端上报：写 rounds/players/word_stats
    if (app.cloud && app.cloudReady) {
      try {
        const prof = UserProfile.getProfile();
        const res = await app.cloud.saveRound(record,
          prof ? { nickName: prof.nickName, avatarUrl: prof.avatarUrl } : {});
        app.cloudLastSyncOk = !!(res && res.ok);
        app.cloudLastSyncError = '';
        console.log('[main] 云上报成功', res);
      } catch (e) {
        app.cloudLastSyncOk = false;
        app.cloudLastSyncError = (e && (e.errMsg || e.message)) || String(e);
        console.warn('[main] 云上报失败，本局已存本地', e);
        toast('云端同步失败，已存本地');
      }
    }
    // 3) 写入微信开放数据域（好友榜），让同玩好友榜也有最新成绩
    uploadFriendScore(record.score);

    // 4) 组队局上报组队榜：按成员组累计，同一局两人重复上报也只计一次
    if (record.modeId === 'coop_online' && record.groupKey && record.matchId &&
        app.cloud && app.cloudReady) {
      app.cloud.reportTeamRank({
        groupKey: record.groupKey,
        groupMembers: record.groupMembers,
        teamScore: record.teamScore,
        matchId: record.matchId,
        memberProfiles: app.roomProfiles || {},
        profile: UserProfile.getProfile()
      }).then((res) => {
        console.log('[main] 组队榜上报', res && res.ok ? '成功' : '失败', res && res.error);
      }).catch((e) => console.warn('[main] 组队榜上报失败', e));
    }

    // 5) 后台刷新数据：Canvas 每帧重绘，完成后统计/词云自动更新
    await refreshData();
  })().catch((e) => console.warn('[main] 结算持久化异常', e));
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
  if (navMap[id]) { switchScreen(navMap[id]); return; }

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
    case 'roomStart':
      roomStart(); break;

    case 'dirUp': case 'dirLeft': case 'dirRight': case 'dirDown':
      onDirection(a.data.x, a.data.y); break;
    case 'pause': togglePause(); break;
    case 'resume': togglePause(); break;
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
  if (app.netMode) {
    if (app.transport === 'lockstep' && app.lockstep) {
      // 帧同步：方向码上传，服务端广播给两端，两端在同一帧应用（严格确定性）
      const code = app.plugin.consumePendingCode
        ? app.plugin.consumePendingCode() : 0;
      if (code) app.lockstep.uploadInput(seat, code);
    } else if (app.myRole === 'guest' && app.cloud && app.roomCode) {
      // 降级：旧云函数方向通道
      app.cloud.sendDir(app.roomCode, x, y).catch(() => {});
    }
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
  await loadWordBank();
  app.plugin = plugin;
  bus.emit('__reset'); // 通知系统清状态
  Particles.clear();
  plugin.init(config);
  app.state = plugin.getState();
  switchScreen('game');
  bus.emit('onStart');
}

function restart() {
  if (!app.plugin) return startSolo();
  // 联网局由房主统一发起新回合（round + 1），队友 watch 到后自动重置，
  // 避免队友本地重置后变成 authoritative 导致两端各跑一套逻辑。
  if (app.netMode) {
    if (app.myRole !== 'host') { toast('请等待房主重新开局'); return; }
    return roomStart();
  }
  return startMode('solo', { difficulty: app.difficulty });
}

function togglePause() {
  if (!app.plugin || !app.plugin.setPaused) return;
  app.plugin.setPaused(!app.plugin.isPaused());
  app.state = app.plugin.getState();
}

// ---------- 联网房间（云开发） ----------
function genRoomCode() {
  let s = '';
  for (let i = 0; i < CFG.ROOM.codeLength; i++) {
    s += CFG.ROOM.chars.charAt(Math.floor(Math.random() * CFG.ROOM.chars.length));
  }
  return s;
}

async function createRoom() {
  if (!app.cloud) { toast('云开发未开启，联网双人暂不可用；单人可正常玩'); return; }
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
  switchScreen('room');
  try {
    // 帧同步：先建帧同步房间，拿到 accessInfo 绑定到短码。
    // 失败则退回旧模式（accessInfo 为空，云函数按旧逻辑建普通房间）。
    let lock = null;
    if (app.transport === 'lockstep' && app.lockstep && app.lockstepReady) {
      try {
        const lr = await app.lockstep.createRoom();
        lock = { accessInfo: lr.accessInfo, difficulty: app.difficulty, seat: 0 };
      } catch (e) {
        console.warn('[main] 帧同步建房失败，降级为云同步', e);
        app.transport = 'cloud';
        toast('帧同步暂不可用，已切换为云同步');
      }
    }
    const res = await app.cloud.createRoom(undefined, myDisplayProfile() || {}, lock);
    app.roomCode = res && res.code ? res.code : genRoomCode();
    app.roomProfiles.host = (res && res.hostProfile) || myDisplayProfile() || {};
    // 难度统一用房主云端记录（队友 join 时会拿到一致值）
    app.difficulty = (res && res.difficulty) || app.difficulty;
    app.roomCreating = false;
    watchRoom(app.roomCode);
    syncMyRoomProfile();
    toast('新房间已创建：' + app.roomCode);
  } catch (e) {
    app.roomCreating = false;
    toast('创建房间失败：' + (e.errMsg || e.message || '未知错误'));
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
  const code = app.roomInput || '';
  if (code.length !== CFG.ROOM.codeLength) { toast('请输入 5 位房间号'); return; }
  try {
    const res = await app.cloud.joinRoom(code, myDisplayProfile() || {});
    if (!res || !res.ok) {
      toast('加入失败：' + ((res && res.error) || '房间不存在'));
      return;
    }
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
    // 帧同步：用云端绑定的 accessInfo 加入同一个帧同步房间
    if (app.transport === 'lockstep' && app.lockstep && app.lockstepReady && res.accessInfo) {
      try {
        await app.lockstep.joinRoom(res.accessInfo);
        await app.lockstep.getRoomInfo(); // 拉取成员，判定 seat
      } catch (e) {
        console.warn('[main] 帧同步加房失败，降级为云同步', e);
        app.transport = 'cloud';
        toast('帧同步加入失败，已切换为云同步');
      }
    }
    // 从 0 开始：若加入的是已开局房间，状态轮询会立刻拉起当前回合
    lastRoomRound = 0;
    lastRoomState = null;
    switchScreen('room');
    watchRoom(code);
    syncMyRoomProfile();
    toast('已加入房间');
  } catch (e) {
    toast('加入失败：' + (e.errMsg || e.message || '房间不存在'));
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
  app.roomProfiles = {
    host: snap.hostProfile || {},
    guest: snap.guestProfile || {}
  };
  const members = snap.members || [];
  app.peerId = app.myRole === 'host'
    ? (members.length >= 2 ? 'guest' : null)
    : (snap.hostOpenid || 'host');

  const round = snap.round || 0;
  // 新回合：两端都以本机权威启动自己的蛇（队友不再等房主喂画面）
  if (snap.phase === 'playing' && round > 0 && round !== lastRoomRound) {
    lastRoomRound = round;
    lastAppliedDirTs = 0;
    if (app.myRole === 'guest') startRemoteCoop();
  }

  // 降级模式才应用云端权威世界账本；帧同步模式下状态由两端确定性逻辑产生，
  // 绝不覆盖，否则会引入分叉。
  if (app.transport !== 'lockstep' && snap.world && app.plugin &&
      typeof app.plugin.applyWorld === 'function') {
    const wr = Number(snap.world.round) || 0;
    // 只应用当前回合的世界，避免上一局的迟到数据污染新局
    if (!wr || wr === lastRoomRound) {
      app.plugin.applyWorld(snap.world);
      app.state = app.plugin.getState();
    }
  }
}

/** 队友收到新回合：只启动一次，避免 watch + 轮询重复重置游戏 */
async function startRemoteCoop() {
  if (coopStarting || app.myRole !== 'guest') return;
  coopStarting = true;
  try {
    await startCoop(false);
    // 降级模式：开局期间到达的 world 补一次；帧同步模式不需要（本地已确定性起局）
    if (app.transport !== 'lockstep' && lastRoomState && lastRoomState.world && app.plugin &&
        typeof app.plugin.applyWorld === 'function') {
      app.plugin.applyWorld(lastRoomState.world);
      app.state = app.plugin.getState();
    }
    pollRoom(app.roomCode);
  } finally {
    coopStarting = false;
  }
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
  pollRoom(code); // 立即拉一次：队友刚加入时房主要尽快拿到成员数
  roomPollTimer = setInterval(() => {
    if (!app.roomCode || app.roomCode !== code) { stopRoomPolling(); return; }
    pollRoom(code);
  }, 600);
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
  // 房主开局：先在云端建立世界账本（词池/双蛇/难度），队友轮询到 round 变化后各自本地开局。
  if (app.myRole !== 'host') { toast('只有房主可以开始游戏'); return; }
  if (!app.peerId) {
    await pollRoom(app.roomCode);
    if (!app.peerId) { toast('等待队友加入后再开始'); return; }
  }
  // —— 帧同步模式：两端确定性开局 ——
  // 回合数仍需云端统一分配（保证 seed = 短码#回合 两端一致），
  // 之后词池/蛇/吃词/计分全由两端本地确定性逻辑产生，不再搬云函数快照。
  if (app.transport === 'lockstep' && app.lockstep && app.lockstepReady) {
    try {
      let round = (lastRoomRound || 0) + 1;
      if (app.cloud && app.roomCode) {
        const r = await app.cloud.startRoom(app.roomCode, {
          difficulty: app.difficulty,
          scoreMul: (CFG.DIFFICULTY[app.difficulty] || {}).scoreMul || 1
        });
        if (r && r.ok === false) { toast('开始失败：' + ((r && r.error) || '未知错误')); return; }
        round = (r && r.round) || round;
        // 组队榜所需的组信息：从 startRoom 回包落到 lastRoomState，供 startCoop 读取
        if (r) {
          lastRoomState = Object.assign({}, lastRoomState || {}, {
            groupKey: r.groupKey, members: r.members
          });
        }
      }
      lastRoomRound = round;
      // 房主先本地起局（此时不 startGame），worldInit 只用于云端记账，不再下发
      await startCoop(true, true);
      // 广播 START：两端收到后各自 startGame，帧同步通道真正打开
      await app.lockstep.broadcastStart();
      toast('对局开始');
    } catch (e) {
      toast('开始失败：' + (e.errMsg || e.message || ''));
    }
    return;
  }
  // —— 降级模式：旧云函数事件同步 ——
  if (app.cloud && app.roomCode) {
    // 房主本地先初始化一局，拿到初始词池和两条蛇，作为世界账本初值上传。
    await startCoop(true, true);
    try {
      const st = app.plugin && app.plugin.getState ? app.plugin.getState() : null;
      // snake -> body：云函数 sanitizeSnake 两种字段都兼容，这里统一成 body 更规范。
      const snakeState = (p) => p ? { body: p.snake, dir: p.dir } : null;
      const worldInit = {
        foods: (st && st.foods) || [],
        hostSnake: st && st.players ? snakeState(st.players[0]) : null,
        guestSnake: st && st.players ? snakeState(st.players[1]) : null,
        scoreMul: (CFG.DIFFICULTY[app.difficulty] || {}).scoreMul || 1
      };
      const res = await app.cloud.startRoom(app.roomCode, worldInit);
      if (!res || res.ok === false) {
        toast('开始失败：' + ((res && res.error) || '未知错误'));
        return;
      }
      lastRoomRound = res.round || (lastRoomRound || 0) + 1;
      if (res.world && app.plugin && app.plugin.applyWorld) {
        app.plugin.applyWorld(res.world);
        app.state = app.plugin.getState();
      }
    } catch (e) {
      toast('开始失败：' + (e.errMsg || e.message || ''));
      return;
    }
  } else {
    await startCoop(true, true);
  }
  startCoopSync();
}

/**
 * 世界账本同步：两端都上报「本机蛇 + 吃到的词 + 死亡」，云端仲裁后回传权威世界。
 * 两端都是本地权威（各跑各的蛇），不再有「房主跑、队友旁观」之分。
 */
/**
 * 事件同步（真实时架构）：
 * 画面完全由本机 tick 驱动（两条蛇都本地实时跑），网络只传极小的离散事件——
 * 转向 / 吃词 / 失败 + 低频位置校正。云端仲裁后回传增量事件，本机再应用。
 *
 * 性能要点：
 * - 报文从「整条蛇快照」降到「几个事件」，体积减小一个数量级，云函数事务更快。
 * - syncInFlight 在途锁：同一时刻最多 1 条请求，返回后才发下一条，杜绝堆积。
 * - 有事件立即发（降低转向/吃词延迟）；无事件时低频心跳（拿对方事件 + 校正）。
 */
function syncCoopWorld(tag) {
  if (syncInFlight) return false;
  if (!app.cloud || !app.roomCode || !app.plugin ||
      typeof app.plugin.buildSync !== 'function' ||
      typeof app.plugin.applyWorld !== 'function') return false;
  const hasPending = typeof app.plugin.hasPendingEvents === 'function'
    ? app.plugin.hasPendingEvents() : true;
  // 无事件时心跳间隔放宽到 200ms，减少云函数调用；有事件则每次定时器都尝试发。
  if (tag === 'tick' && !hasPending && Date.now() - lastCoopSyncTs < 200) return false;
  const payload = app.plugin.buildSync();
  payload.round = lastRoomRound;
  syncInFlight = true;
  lastCoopSyncTs = Date.now();
  app.cloud.syncRoom(app.roomCode, payload)
    .then((res) => {
      if (res && res.ok && res.world) {
        if (app.plugin && typeof app.plugin.applyWorld === 'function') {
          app.plugin.applyWorld(res.world);
          app.state = app.plugin.getState();
        }
        coopSyncWarned = false;
      } else if (!coopSyncWarned && res && res.ok === false && res.error !== 'world_not_active') {
        coopSyncWarned = true;
        console.warn('[main] 世界同步被拒绝', res.error);
      }
    })
    .catch((e) => {
      if (!coopSyncWarned) {
        coopSyncWarned = true;
        console.warn('[main] 世界同步失败', e);
      }
    })
    .then(() => { syncInFlight = false; }); // 无论成功失败都解锁，保证下一条能发出
  return true;
}

function startCoopSync() {
  stopCoopSync();
  coopSyncWarned = false;
  syncInFlight = false;
  lastCoopSyncTs = 0;
  syncCoopWorld('start');
  // 120ms 巡检：有事件就发，无事件走 200ms 心跳节流。在途锁保证不堆积。
  coopSyncTimer = setInterval(() => syncCoopWorld('tick'), 120);
}

function stopCoopSync() {
  if (coopSyncTimer) clearInterval(coopSyncTimer);
  coopSyncTimer = null;
  syncInFlight = false;
}

async function startCoop(asHost, startOnly) {
  const isHost = (typeof asHost === 'boolean') ? asHost : (app.myRole === 'host');
  // seed 由「房间短码 + 回合」推导，两端完全一致 => 词池/摆词序列一致（确定性根基）
  const seed = String(app.roomCode || 'FS') + '#' + (lastRoomRound || 1);
  await startMode(coopModeId(), {
    roomId: app.roomCode,
    round: lastRoomRound,
    difficulty: app.difficulty,
    seat: isHost ? 0 : 1,
    seed,
    groupKey: lastRoomState && lastRoomState.groupKey,
    groupMembers: lastRoomState && lastRoomState.members,
    authoritative: true,
    startOnly: !!startOnly
  });

  if (app.transport === 'lockstep' && app.lockstep) {
    // 帧同步：把每个网络帧的输入交给确定性 plugin 推进逻辑。
    // 只注册一次（每次 startCoop 覆盖上一次引用，不会重复叠加）。
    app.lockstep.setLogicHandler((actionList, frameId) => {
      if (!app.plugin || typeof app.plugin.onFrame !== 'function') return;
      app.plugin.onFrame(actionList, 34); // gameTick=33ms，逻辑帧步长用 34 对齐
      app.state = app.plugin.getState();
    });
    return; // 帧同步不需要旧的云函数轮询同步
  }

  // —— 降级模式：旧事件同步 ——
  if (!isHost && lastRoomState && lastRoomState.world &&
      app.plugin && typeof app.plugin.applyWorld === 'function') {
    app.plugin.applyWorld(lastRoomState.world);
    app.state = app.plugin.getState();
  }
  if (!startOnly) startCoopSync();
}

function leaveRoom() {
  if (roomWatcher) { try { roomWatcher.close(); } catch (e) {} roomWatcher = null; }
  stopRoomPolling();
  stopCoopSync();
  if (app.transport === 'lockstep' && app.lockstep && app.lockstep.getState().gameStart) {
    app.lockstep.endGame();
  }
  if (app.lockstep) app.lockstep.reset();
  coopStarting = false;
  lastRoomRound = null;
  lastRoomState = null;
  if (app.cloud && app.myRole) app.cloud.leaveRoom().catch(() => {});
  app.myRole = null; app.peerId = null; app.roomCode = null;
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
  // 原生授权按钮是独立层，不在 Canvas 里，必须跟着页面显隐
  if (UserProfile.isButtonAvailable()) UserProfile.showButton(name === 'home');
}

/**
 * 触发头像昵称授权：必须在用户点击手势中调用 wx.createUserInfoButton，
 * 且按钮覆盖在首页「授权头像」热区上（设备像素坐标）。
 */
function authorizeUser() {
  if (UserProfile.getProfile()) { toast('已获取头像昵称'); return; }
  // 原生授权按钮已经可见时，直接提示用户点它，避免重复创建
  if (UserProfile.isButtonAvailable()) { toast('请点击右上角的「授权头像昵称」按钮'); return; }
  const box = S.userBoxRect();
  const rect = D.hitToScreenRect(box.x, box.y, box.w, box.h);
  UserProfile.requestAuth({
    left: rect.x, top: rect.y, width: rect.w, height: rect.h,
    lineHeight: rect.h
  }).then((p) => {
    if (p) {
      toast('你好，' + p.nickName);
      uploadProfile(p).then(() => refreshRankOnly());
      syncMyRoomProfile(); // 已在房间里则立即同步给队友
    }
  });
}

/** 当前用户可上报的展示资料（去掉无关字段） */
function myDisplayProfile() {
  const p = UserProfile.getProfile();
  return p ? { nickName: p.nickName || '', avatarUrl: p.avatarUrl || '' } : null;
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

/** 只刷新排行榜数据，不打断当前界面 */
function refreshRankOnly() {
  if (!app.cloud || !app.cloudReady) return Promise.resolve();
  return app.cloud.getRank(20).then((rank) => { app.rankList = rank || []; }).catch(() => {});
}

function toast(msg) { app.toastText = msg; app.toastUntil = Date.now() + 1800; }

// ---------- 主循环 ----------
function loop(ts) {
  // 部分真机/调试器的 rAF 回调不传时间戳：ts 为 undefined 会让 dt = NaN，
  // 导致 tick 的 while(acc >= tickMs) 永远不成立，表现为「画面正常但蛇不动」。
  if (typeof ts !== 'number' || !isFinite(ts)) ts = Date.now();
  if (!lastTs) lastTs = ts;
  const dt = Math.min(Math.max(ts - lastTs, 0), 100);
  lastTs = ts;

  // 推进玩法：
  // - 帧同步模式：逻辑推进完全由 lockstep.update() 的消费帧驱动，走确定性 onFrame。
  //   绝不能在这里再调 plugin.tick(dt)，否则两端各按本地时间多推进一步 => 分叉。
  // - 降级/单人：本机按 dt 实时推进。
  if (app.screen === 'game' && app.plugin) {
    if (app.netMode && app.transport === 'lockstep' && app.lockstep) {
      app.lockstep.update();
    } else {
      app.plugin.tick(dt);
    }
    app.state = app.plugin.getState();
  }
  Particles.update(dt);
  app.particles = Particles.get();

  // 绘制
  D.beginFrame();
  render();
  D.endFrame();

  requestAnimationFrame(loop);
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
