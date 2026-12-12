/**
 * 帧同步核心层（适配烦什么蛇 · CommonJS）
 *
 * 参考微信官方 minigame-lockstep-demo 的 gameserver.js，去掉 PIXI/主题依赖，
 * 只保留房间 + 帧同步 + 断线重连能力。
 *
 * 关键约定：
 * - 服务端只转发操作指令，两端用「相同输入 + 相同 seed + 相同逻辑」推进，
 *   天然一致，不需要云端仲裁蛇的位置/吃词/得分。
 * - 每帧 actionList 是字符串数组，元素为 JSON：{"p":seat,"a":dirCode}
 *   p=0 房主 / 1 队友；a=方向码（见 ACTION）。
 * - 逻辑帧由本层按官方帧节奏驱动，业务层只实现确定性 step。
 */

// 方向码：尽量小，方便 MTU
const ACTION = { NONE: 0, UP: 1, DOWN: 2, LEFT: 3, RIGHT: 4 };
// 房主控制码：走同一条可靠帧通道，保证两端在同一帧生效（暂停/继续/重置）
const CTRL = { PAUSE: 101, RESUME: 102, RESET: 103 };
const DIR_OF = {
  0: { x: 0, y: 0 }, 1: { x: 0, y: -1 }, 2: { x: 0, y: 1 },
  3: { x: -1, y: 0 }, 4: { x: 1, y: 0 }
};
function codeOf(x, y) {
  if (x === 0 && y === -1) return ACTION.UP;
  if (x === 0 && y === 1) return ACTION.DOWN;
  if (x === -1 && y === 0) return ACTION.LEFT;
  if (x === 1 && y === 0) return ACTION.RIGHT;
  return ACTION.NONE;
}

/** 当前环境是否支持帧同步（鸿蒙 ohos 不支持 LockStep） */
function isSupported() {
  return typeof wx !== 'undefined' && typeof wx.getGameServerManager === 'function';
}

function createLockstep() {
  const handlers = Object.create(null);
  function on(evt, fn) {
    (handlers[evt] || (handlers[evt] = [])).push(fn);
    return () => off(evt, fn);
  }
  function off(evt, fn) {
    const arr = handlers[evt];
    if (!arr) return;
    const i = arr.indexOf(fn);
    if (i >= 0) arr.splice(i, 1);
  }
  function emit(evt, payload) {
    const arr = handlers[evt];
    if (!arr || !arr.length) return;
    arr.slice().forEach((fn) => { try { fn(payload); } catch (e) { console.error('[lockstep] handler error ' + evt, e); } });
  }

  let server = null;
  let inited = false;
  let accessInfo = '';
  let selfClientId = 0;
  let hostClientId = 0;
  let mySeat = 0;
  let roomInfo = null;
  let gameStart = false;
  let frameStart = false;
  let reconnecting = false;
  let reconnectMaxFrameId = 0;
  let isDisconnect = false;
  let isLogout = false;
  let isConnected = true;
  // 关键（真机「重建房间报 stopLockStep」根因）：微信 SDK 的 endGame 内部会执行
  // stopLockStep。若对局结束时服务端 onGameEnd 已到达（SDK 内部已 stop 一次），
  // 业务层 onGameOver 又调一次 endGame，就会对同一实例 stop 第二次 →
  // stopLockStep:fail undefined → 单例脏 → 下次 createRoom 抛
  // Cannot read properties of undefined (reading 'stopLockStep')。
  // 用本标志保证「服务端 onGameEnd」与「主动 endGame」两条路径只 stop 一次。
  let sdkGameEnded = false;
  let sessionRebuildCount = 0; // 诊断：SDK 会话重建（logout+login）次数

  // 帧缓冲：与官方一致，先缓存再按节奏消费，抗网络抖动
  const frames = [];
  let frameInterval = 34;      // 1000/fps，fps 由 game.json gameTick 决定（33ms≈30fps）
  let frameJitter = 2;         // 缓冲帧数
  let startTime = 0;
  let currFrameIndex = 0;
  let svrFrameIndex = 0;
  let hasSetStart = false;
  let activeRound = 0;      // 当前已 startGame 的回合，避免 START 重复触发
  let logicHandler = null;
  let heartbeatTimer = null; // 开局后持续上传心跳帧，维持服务端帧节奏（对齐官方 demo onGameStart）
  let heartbeatCount = 0;
  let receivedFrames = 0;    // 诊断：累计收到的服务端帧数
  let lockStepError = '';    // 诊断：SDK 内部帧同步错误（onLockStepError / 生命周期异常）
  let serverStarted = false; // 诊断：onGameStart 真正到达（服务端已开局下帧），区别于本地调用过 startGame
  let startErrCode = 0;      // 诊断：startGame 返回的业务码（0=成功，如 4014=状态异常）
  let startCallCount = 0;    // 诊断：startGame 实际调用次数（幂等守卫是否挡住重试）
  // 开局看门狗：startGame 返回成功但服务端首帧来得慢时（真机 UDP 首帧常慢于 3s），
  // 温和补发一次 startGame（startPercent=0 下幂等安全），帮服务端重新推一次帧节奏。
  // 【本轮根因·重要】绝不能在这里 logout/login：微信 SDK 的 logout 会把本机踢出
  // 帧同步房间，队友先收到帧、看门狗被解除、连接完好，房主却因 logout 掉线 →
  // 正好表现成"队友动、房主不动"。logout 只应留给 createRoom 命中 stopLockStep
  // 脏状态的自愈（那时还没进房间），开局阶段一律不碰会话。
  let startWatchdogTimer = null;
  let startRetryCount = 0;
  let lastHealRound = 0;       // 最近一次补发针对的回合：重发该回合时不重置计数
  // 6 秒无帧才补发（给真机 UDP 首帧留足时间，避免误判后补发）。可用全局覆盖以便测试快进。
  const START_WATCHDOG_MS = (typeof globalThis !== 'undefined' && globalThis.__START_WATCHDOG_MS__) || 6000;
  const START_MAX_RETRY = 2;

  /**
   * 房间生命周期串行队列（关键修复）。
   * 微信 GameServerManager 底层是一套 UDP 帧同步引擎：endGame 会触发内部的
   * stopLockStep。若在 stopLockStep 尚未完成时又并发调用 leaveRoom / createRoom，
   * SDK 内部状态机会错乱——官方社区已知现象是 stopLockStep:fail undefined，
   * 之后新一局「上传帧要等好几秒才收到帧」（一端画面不动），再重建房间时
   * 直接抛 Cannot read properties of undefined (reading 'stopLockStep')。
   * 因此 createRoom / joinRoom / startGame / endGame / leaveRoom 必须严格串行，
   * 上一个 Promise 落地后才发起下一个。高频的 uploadFrame 不进此队列。
   */
  let sdkTail = Promise.resolve();
  function sdkChain(fn) {
    const next = sdkTail.then(fn, fn); // 上一步失败也继续，不让队列卡死
    sdkTail = next.catch(() => {});
    return next;
  }

  let hSyncFrame = null, hRoomInfo = null, hGameStart = null, hGameEnd = null;
  let hBroadcast = null, hDisconnect = null, hLogout = null;
  let hNetwork = null, hShow = null, hLockError = null;

  /**
   * 统一房间信息解析：官方两种来源结构不同，必须都还原成含 memberList 的裸对象。
   * - onRoomInfoChange 回调：{ memberList: [...] }（裸对象）
   * - getRoomInfo() 返回：  { data: { roomInfo: { memberList: [...] } } }
   * 之前只取 res.data，导致 getRoomInfo 结果多套一层 roomInfo -> memberList 读空，
   * 表现就是「点准备后双方状态全变回未准备」。
   */
  function normalizeRoomInfo(res) {
    if (!res) return null;
    if (Array.isArray(res.memberList) || Array.isArray(res.members)) return res;
    if (res.data) {
      if (res.data.roomInfo) return res.data.roomInfo;
      if (Array.isArray(res.data.memberList) || Array.isArray(res.data.members)) return res.data;
    }
    return null;
  }

  function bindServerEvents() {
    hSyncFrame = onSyncFrame.bind(null);
    hRoomInfo = (res) => { roomInfo = normalizeRoomInfo(res); emit('roomInfo', roomInfo); };
    // 只有 onGameStart 真正到达，才证明服务端已开局并开始下帧；
    // startGame() 返回成功只是「本地发起」，两者必须区分，否则 recv:0 时诊断会误报 start:1 假象。
    hGameStart = () => { gameStart = true; serverStarted = true; sdkGameEnded = false; stopStartWatchdog(); startHeartbeat(); emit('gameStart'); };
    // 服务端已结束对局：SDK 内部已经执行过 stopLockStep，标记下来防止重复 stop。
    hGameEnd = () => { gameStart = false; frameStart = false; activeRound = 0; sdkGameEnded = true; stopHeartbeat(); emit('gameEnd'); };
    // 官方 onBroadcast 只依赖"收到广播"这一事件本身（demo 里直接 startGame）。
    // 这里做宽松解析，兼容 payload 被平台包成 {data:{msg}} 或直接字符串的情况。
    hBroadcast = (res) => {
      let msg = '';
      let round = 0;
      if (typeof res === 'string') msg = res;
      else if (res) {
        msg = res.msg || (res.data && (typeof res.data === 'string' ? res.data : res.data.msg)) || '';
        const src = (res.round !== undefined) ? res : (res.data || {});
        round = Number(src.round) || 0;
      }
      emit('broadcast', { msg, round, raw: res });
    };
    hLogout = () => {
      isLogout = true;
      // 官方要求：收到 onLogout 后需自行选择合适时机重新 login 重连回服务器。
      // 旧代码只标记不重连，房间服务连接就此断掉，之后 startGame 返回成功却
      // 永远不下帧。这里立即重连（无房间时只 login，有房间时 login+reconnect）。
      console.warn('[lockstep] onLogout，自动重连房间服务');
      doReconnect();
    };
    hLockError = (res) => {
      // SDK 内部帧同步错误（如 stopLockStep:fail undefined）。这类错误一旦出现，
      // 底层 UDP 通道往往已脏，后续新局会卡顿；必须记录并在诊断条暴露。
      let text = '';
      if (typeof res === 'string') text = res;
      else if (res) text = res.errMsg || res.msg || res.message || JSON.stringify(res);
      lockStepError = String(text || 'lockStepError');
      console.warn('[lockstep] onLockStepError', lockStepError);
      emit('lockStepError', lockStepError);
    };
    hDisconnect = (res) => {
      isDisconnect = true;
      emit('disconnect', res || {});
      // 对局中断线：立即尝试重连，靠 maxFrameId 补帧
      if (gameStart && res && res.type === 'game') doReconnect();
    };
    try {
      server.onSyncFrame(hSyncFrame);
      server.onRoomInfoChange(hRoomInfo);
      server.onGameStart(hGameStart);
      server.onGameEnd(hGameEnd);
      server.onBroadcast(hBroadcast);
      server.onDisconnect(hDisconnect);
      server.onLogout(hLogout);
      // onLockStepError 在部分低版本基础库不存在，放最后单独兜底，
      // 避免它缺失导致前面几个监听都没绑上。
      if (typeof server.onLockStepError === 'function') {
        server.onLockStepError(hLockError);
      }
    } catch (e) { console.warn('[lockstep] bind events failed', e); }
  }

  /**
   * 开局后持续上传心跳帧。对齐官方 demo：onGameStart 后用 setInterval 每秒 uploadFrame，
   * 让服务端帧循环保持活跃；心跳帧没有方向码(a)，业务 onFrame 会安全忽略，不影响确定性。
   */
  function startHeartbeat() {
    if (heartbeatTimer) return;
    heartbeatTimer = setInterval(() => {
      if (!gameStart) { stopHeartbeat(); return; }
      try {
        server.uploadFrame({
          actionList: [JSON.stringify({ e: 'HB', id: selfClientId, c: ++heartbeatCount })]
        });
      } catch (e) { /* 心跳失败不影响逻辑，下一拍重试 */ }
    }, 1000);
  }

  function stopHeartbeat() {
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
  }

  function onSyncFrame(res) {
    if (!res) return;
    // 收到真实帧即证明服务端已开局，停掉看门狗避免多余自愈
    stopStartWatchdog();
    svrFrameIndex = res.frameId || 0;
    receivedFrames++;
    frames.push(res);
    if (frames.length > frameJitter) frameStart = true;
    if (!hasSetStart) {
      // 以第一帧为基准建立本地时钟，两端帧号推进完全一致
      startTime = Date.now() - frameInterval;
      hasSetStart = true;
    }
    if (reconnecting && res.frameId >= reconnectMaxFrameId) {
      reconnecting = false;
      startTime = Date.now() - frameInterval * reconnectMaxFrameId;
      emit('reconnected');
    }
  }

  function doReconnect() {
    if (!server) return;
    // 房间服务掉线（onLogout）且还没进房间：只需 login 重连回服务器（官方要求）。
    // 旧代码在这里直接 return，导致 onLogout 后再也连不上，后续 startGame 返回
    // 成功却不下帧。
    if (!accessInfo) {
      Promise.resolve(server.login()).then(() => { isLogout = false; emit('reconnected'); })
        .catch((e) => emit('reconnectFail', e));
      return;
    }
    const task = isLogout
      ? server.login().then(() => server.reconnect({ accessInfo }))
      : server.reconnect({ accessInfo });
    Promise.resolve(task).then((res) => {
      isDisconnect = false;
      isLogout = false;
      reconnectMaxFrameId = (res && res.maxFrameId) || svrFrameIndex;
      reconnecting = true;
      emit('reconnecting');
    }).catch((e) => emit('reconnectFail', e));
  }

  /** 停掉开局看门狗 */
  function stopStartWatchdog() {
    if (startWatchdogTimer) { clearTimeout(startWatchdogTimer); startWatchdogTimer = null; }
  }

  /**
   * 开局看门狗：startGame 成功后等待服务端真正下帧（onGameStart / onSyncFrame）。
   * 若超时仍未下帧，只【温和补发】一次 startGame——清本地标志绕过幂等，直接
   * 再调一次 server.startGame()（startPercent=0 下服务端会重新推帧节奏）。
   *
   * 【绝不 logout】上一次实现在这里做 logout→login 重建会话，结果把本机踢出
   * 帧同步房间：队友先收到帧解除了自己的看门狗、连接完好继续跑；房主端却被
   * logout 断开，再也收不到帧——正是"队友动、房主不动"的直接制造者。
   * 会话重建只保留给 createRoom 遇到 stopLockStep 脏状态的场景（还没进房间）。
   */
  function armStartWatchdog(round) {
    stopStartWatchdog();
    startWatchdogTimer = setTimeout(() => {
      startWatchdogTimer = null;
      // 已经收到帧或已在推进：说明开局成功，无需补发
      if (serverStarted || receivedFrames > 0 || frameStart) return;
      if (!inited || !accessInfo || !gameStart) return;
      if (startRetryCount >= START_MAX_RETRY) {
        console.warn('[lockstep] 开局补发已达上限(' + startRetryCount + ')，仍无帧');
        emit('startStalled', { round });
        return;
      }
      startRetryCount++;
      lastHealRound = round; // 标记这是针对该回合的补发，重发时不重置计数
      console.warn('[lockstep] 开局看门狗：startGame 后 ' + START_WATCHDOG_MS +
        'ms 无帧，温和补发 startGame（第 ' + startRetryCount + ' 次，不 logout、保持连接）');
      emit('startSelfHeal', { round, attempt: startRetryCount });
      // 只清本地开帧标志绕过幂等守卫，保持房间服务与 UDP 连接原样。
      gameStart = false;
      activeRound = 0;
      serverStarted = false;
      frameStart = false;
      frames.length = 0;
      // 直接补发，不走 rebuildSession（logout 会把本机踢出房间）
      Promise.resolve(api.startGame(round))
        .catch((e) => console.warn('[lockstep] 补发 startGame 失败', e));
    }, START_WATCHDOG_MS);
  }

  function bindWxEvents() {
    if (typeof wx === 'undefined') return;
    if (typeof wx.onNetworkStatusChange === 'function') {
      hNetwork = (res) => {
        const connected = !!(res && res.isConnected);
        if (connected && !isConnected) doReconnect();
        isConnected = connected;
      };
      wx.onNetworkStatusChange(hNetwork);
    }
    if (typeof wx.onShow === 'function') {
      hShow = () => { if (isDisconnect || isLogout) doReconnect(); };
      wx.onShow(hShow);
    }
  }

  const api = {
    ACTION, CTRL, DIR_OF, codeOf,
    on, off,
    isSupported,

    init() {
      if (!isSupported()) {
        emit('unsupported');
        return false;
      }
      if (inited) return true;
      try {
        server = wx.getGameServerManager();
        bindServerEvents();
        bindWxEvents();
        inited = true;
        return true;
      } catch (e) {
        console.warn('[lockstep] init failed', e);
        emit('unsupported');
        return false;
      }
    },

    isInited() { return inited; },

    /** 登录帧同步服务；失败则业务层应降级到旧同步 */
    login() {
      if (!inited) return Promise.reject(new Error('lockstep_not_inited'));
      return Promise.resolve(server.login()).then((res) => {
        // 若上次有未结束的对局，给出提示（由业务层决定是否重连）
        if (typeof server.getLastRoomInfo === 'function') {
          return Promise.resolve(server.getLastRoomInfo()).then((last) => {
            const info = last && last.data && last.data.roomInfo;
            if (info) emit('lastRoom', { roomInfo: info, accessInfo: last.data.accessInfo });
            return res;
          }).catch(() => res);
        }
        return res;
      });
    },

    /**
     * 会话重建（自愈核心）：微信 SDK 单例一旦因重复 stopLockStep 变脏，
     * 官方恢复手段是重新建立游戏服务会话（等价于小游戏重启后重新 login）。
     * 依次 logout → login，清掉 SDK 内部残留的 lockstep 引擎状态。
     * 放进串行队列，排在前面所有生命周期调用之后。
     */
    rebuildSession() {
      if (!inited) return Promise.resolve(null);
      sessionRebuildCount++;
      console.log('[lockstep] rebuildSession #' + sessionRebuildCount + ' (logout→login)');
      return sdkChain(() => Promise.resolve(typeof server.logout === 'function' ? server.logout() : null))
        .then(() => sdkChain(() => Promise.resolve(server.login())))
        .then((res) => { sdkGameEnded = false; return res; })
        .catch((e) => { console.warn('[lockstep] rebuildSession fail', e); return null; });
    },

    /** 创建房间：返回 accessInfo（交给业务层映射到 5 位短码） */
    createRoom() {
      if (!inited) return Promise.reject(new Error('lockstep_not_inited'));
      // 进串行队列：确保上一次 endGame/leaveRoom 的 stopLockStep 已彻底落地。
      const doCreate = () => sdkChain(() => Promise.resolve(server.createRoom({
        maxMemberNum: 2,
        startPercent: 0,
        needUserInfo: true   // 与官方 demo 一致：memberList 带 isReady/role，供双方准备状态判断
      })));
      return doCreate().then((res) => {
        const data = (res && res.data) || {};
        accessInfo = data.accessInfo || '';
        selfClientId = data.clientId || 0;
        hostClientId = selfClientId; // 建房者就是帧同步房间 owner
        mySeat = 0; // 房主固定 seat 0
        lockStepError = ''; // 新房间开始，清掉上一局遗留的 SDK 错误
        sdkGameEnded = false;
        return { accessInfo, clientId: selfClientId, seat: 0 };
      }).catch((e) => {
        // 自愈：stopLockStep/undefined 是 SDK 单例脏状态的已知信号。
        // 不再让用户「完全退出小游戏重进」——这里用官方会话重建（logout→login）
        // 清掉脏状态后自动重试一次建房，用户全程无感。
        const msg = (e && (e.errMsg || e.message)) || String(e);
        if (!/stoplockstep|lockstep|undefined/i.test(msg)) {
          lockStepError = msg;
          emit('lockStepError', msg);
          throw e;
        }
        console.warn('[lockstep] createRoom 命中 SDK 脏状态，尝试会话重建后重试：' + msg);
        return api.rebuildSession().then(() => doCreate()).then((res) => {
          const data = (res && res.data) || {};
          accessInfo = data.accessInfo || '';
          selfClientId = data.clientId || 0;
          hostClientId = selfClientId;
          mySeat = 0;
          lockStepError = '';
          sdkGameEnded = false;
          emit('sessionRebuilt', { reason: msg });
          return { accessInfo, clientId: selfClientId, seat: 0, recovered: true };
        }).catch((e2) => {
          // 重建后仍失败，才把明确的 SDK 错误透出给业务层提示
          const msg2 = (e2 && (e2.errMsg || e2.message)) || String(e2);
          lockStepError = msg2;
          emit('lockStepError', msg2);
          console.warn('[lockstep] createRoom 会话重建后仍失败：' + msg2);
          throw e2;
        });
      });
    },

    /** 加入房间：accessInfo 由业务层通过 5 位短码从云端换取 */
    joinRoom(code) {
      if (!inited) return Promise.reject(new Error('lockstep_not_inited'));
      return sdkChain(() => Promise.resolve(server.joinRoom({ accessInfo: code }))).then((res) => {
        const data = (res && res.data) || {};
        accessInfo = code;
        selfClientId = data.clientId || 0;
        lockStepError = '';
        return { clientId: selfClientId, accessInfo };
      });
    },

    /** 根据房间成员判定本机 seat：房主(owner) = 0，加入者 = 1 */
    resolveSeat() {
      const list = (roomInfo && (roomInfo.memberList || roomInfo.members)) || [];
      if (!list.length) return mySeat;
      const owner = list.find((m) => m && m.role === 1) || list[0];
      if (owner && owner.clientId) hostClientId = owner.clientId;
      const me = list.find((m) => m && m.clientId === selfClientId);
      if (me) {
        // 官方 role：owner=1；房主恒为成员列表首位
        mySeat = (me.role === 1) ? 0 : 1;
      } else {
        mySeat = (owner && owner.clientId === selfClientId) ? 0 : 1;
      }
      return mySeat;
    },

    getHostClientId() { return hostClientId || selfClientId || 0; },
    isHost() { return mySeat === 0; },

    /**
     * 官方 memberList：两端都 isReady 房主才能开始（见官方 demo room.js）。
     * role=1 是房主(owner)、role=0 是队友(partner)；memberList 在两个端上的顺序
     * 不保证一致，所以对外统一按 role 归一到 [房主, 队友]，杜绝准备状态串位。
     */
    getMembers() {
      const list = (roomInfo && (roomInfo.memberList || roomInfo.members)) || [];
      const mapped = list.map((m) => ({
        clientId: m && m.clientId,
        role: m && m.role,
        isReady: !!(m && m.isReady),
        nickName: m && (m.nickName || m.nickname) || ''
      }));
      const owner = mapped.find((m) => m.role === 1);
      const partner = mapped.find((m) => m.role === 0) ||
        mapped.find((m) => !owner || m.clientId !== owner.clientId);
      const ordered = [];
      if (owner) ordered.push(owner);
      if (partner) ordered.push(partner);
      // 未知 role 的成员补在后面，保证不丢数据
      mapped.forEach((m) => {
        if (ordered.indexOf(m) < 0) ordered.push(m);
      });
      return ordered;
    },

    isAllReady() {
      const list = this.getMembers();
      return list.length >= 2 && list.every((m) => m.isReady);
    },

    /** 本机准备状态：按 clientId 匹配，不依赖数组顺序 */
    isMyReady() {
      const list = (roomInfo && (roomInfo.memberList || roomInfo.members)) || [];
      const me = list.find((m) => m && m.clientId === selfClientId);
      return !!(me && me.isReady);
    },

    getRoomInfo() {
      if (!inited) return Promise.resolve(null);
      return Promise.resolve(server.getRoomInfo()).then((res) => {
        const info = normalizeRoomInfo(res);
        roomInfo = info;
        emit('roomInfo', info);
        return info;
      });
    },

    /** 两端都需 ready，房主才能开始 */
    ready(isReady) {
      if (!inited || !accessInfo) return Promise.resolve(null);
      return Promise.resolve(server.updateReadyStatus({ accessInfo, isReady: !!isReady }));
    },

    /**
     * 房间广播：payload 对象会整体透传给对端 onBroadcast 回调（官方 demo 正是靠
     * res.msg 判断 START，证明整个对象可达）。带少量确定性参数（round 等）可省去
     * 队友一次云函数往返。注意：只作为 seed 的快捷通道，不做握手状态机——
     * 真正开帧仍靠「两端各自 startGame」，不依赖对方是否收到参数。
     */
    broadcast(msg, extra) {
      if (!inited) return Promise.resolve(null);
      const payload = Object.assign({ msg: String(msg || '') }, extra || {});
      return Promise.resolve(server.broadcastInRoom(payload));
    },

    broadcastStart(round) { return api.broadcast('START', round ? { round: Number(round) } : null); },

    /**
     * 建房 startPercent=0：官方语义「只要有一个人调用 startGame 服务端就下帧」。
     * 所以房主点开始时调一次即可开帧，不必等队友；队友收到 START 也各调一次（幂等）。
     * round 相同则幂等，避免 START 广播 + 本地兜底重复重置帧缓冲。
     */
    startGame(round) {
      if (!inited) return Promise.resolve(null);
      const r = Number(round) || 0;
      if (r && activeRound === r && gameStart) return Promise.resolve(null);
      // 全新回合（非自愈重发）清零重试计数与自愈标记
      if (r !== lastHealRound) { startRetryCount = 0; lastHealRound = 0; }
      activeRound = r;
      gameStart = true;
      serverStarted = false; // 新回合等待 onGameStart 到达才置真
      frameStart = false;
      frames.length = 0;
      currFrameIndex = 0;
      hasSetStart = false;
      receivedFrames = 0;
      // 服务端 startGame 失败必须回滚本地标志，否则后续 uploadInput/重置
      // 会被误判为"帧同步未连接"，且幂等守卫不再重试。
      // 进串行队列：一般不会与房间生命周期并发，但保证 startGame 不会插在
      // 上一次 endGame/leaveRoom 中间（真机快速点「开始」时可能发生）。
      startCallCount++;
      return sdkChain(() => Promise.resolve(server.startGame())).then((res) => {
        // server.startGame() 可能以 errCode 形式返回业务失败（如 4014：房间状态异常）。
        // 旧代码不检查 errCode，导致本地 gameStart=true、开始心跳，但服务端根本没下帧，
        // 诊断显示 start:1 假象而 recv:0 —— 正是本次「房主画面不动」的误导源头。
        const ec = res && res.errCode !== undefined ? Number(res.errCode) : 0;
        if (ec !== 0) {
          startErrCode = ec;
          gameStart = false;
          frameStart = false;
          activeRound = 0;
          stopHeartbeat();
          emit('startFail', 'errCode=' + ec);
          console.warn('[lockstep] startGame errCode=' + ec + ' round=' + r + ' seat=' + mySeat);
          return res;
        }
        startErrCode = 0;
        startHeartbeat(); // 本地确认已发起，立即开始心跳（onGameStart 事件到达时会幂等复用）
        // 武装看门狗：若 N ms 内服务端仍未真正下帧，触发会话重建自愈。
        // 收到 onGameStart 或第一帧时会自动解除（见 hGameStart / onSyncFrame）。
        if (!serverStarted && receivedFrames === 0) armStartWatchdog(r);
        console.log('[lockstep] startGame ok round=' + r + ' seat=' + mySeat + ' res=' +
          (res && res.errCode !== undefined ? 'errCode=' + res.errCode : 'ok'));
        return res;
      }).catch((e) => {
        gameStart = false;
        frameStart = false;
        activeRound = 0;
        stopHeartbeat();
        emit('startFail', e);
        console.warn('[lockstep] startGame fail', e);
        throw e;
      });
    },

    /** 上传一帧输入：actionList = [{p, a}] */
    uploadInput(seat, dirCode) {
      if (!inited || !gameStart) return false;
      try {
        server.uploadFrame({
          actionList: [JSON.stringify({ p: seat, a: dirCode })]
        });
        return true;
      } catch (e) { console.warn('[lockstep] uploadFrame failed', e); return false; }
    },

    /**
     * 房主控制指令：暂停/继续/重置。
     * 只有 seat 0（建房者）能发；带 hostClientId，两端在同一帧校验后执行。
     */
    uploadControl(code) {
      if (!inited || !gameStart || mySeat !== 0) return false;
      try {
        server.uploadFrame({
          actionList: [JSON.stringify({ p: 0, id: hostClientId || selfClientId, e: 'CTRL', c: code })]
        });
        return true;
      } catch (e) { console.warn('[lockstep] uploadControl failed', e); return false; }
    },

    /**
     * 结束对局（串行）。返回 Promise 供业务层等待内部 stopLockStep 真正落地。
     * 之前这里是 fire-and-forget：endGame 还没完成就 leaveRoom/createRoom，
     * 正是 stopLockStep:fail undefined 与「下一局一端不动」的触发条件。
     */
    endGame() {
      gameStart = false;
      frameStart = false;
      activeRound = 0;
      stopStartWatchdog();
      stopHeartbeat();
      if (!inited) return Promise.resolve(null);
      // 幂等：服务端 onGameEnd 或上一次调用已经 stop 过帧同步，就不再重复 stop。
      // 这是 stopLockStep:fail undefined → 重建房间报错的直接触发点。
      if (sdkGameEnded) {
        console.log('[lockstep] endGame skipped (already ended)');
        return Promise.resolve(null);
      }
      sdkGameEnded = true;
      return sdkChain(() => Promise.resolve(server.endGame())).then((res) => {
        if (res && res.errCode !== undefined && res.errCode !== 0) {
          const msg = 'stopLockStep:fail ' + res.errCode;
          lockStepError = msg;
          emit('lockStepError', msg);
        }
        return res;
      }).catch((e) => {
        // 记录但不中断队列：即使 endGame 报错，也要让后续 leaveRoom 把房间清干净
        const msg = (e && (e.errMsg || e.message)) || String(e);
        lockStepError = msg;
        emit('lockStepError', msg);
        return null;
      });
    },

    /**
     * 退出房间（串行，且严格排在 endGame 之后）。
     * accessInfo 必须在构造参数时同步读取——等待期间业务层可能调用 reset 清空它。
     */
    leaveRoom(role) {
      if (!inited || !accessInfo) return Promise.resolve(null);
      const fn = role === 'host' ? 'ownerLeaveRoom' : 'memberLeaveRoom';
      const arg = role === 'host'
        ? { accessInfo, assignToMinPosNum: true }
        : { accessInfo };
      return sdkChain(() => Promise.resolve(server[fn](arg))).then((res) => {
        sdkGameEnded = true; // 离房即停止帧同步，防止后续重复 endGame
        api.reset();
        return res;
      }).catch(() => {
        sdkGameEnded = true;
        api.reset(); // 即使 SDK 报错，本地状态也必须清掉，否则下次无法重建
        return null;
      });
    },

    /** 设置逻辑帧处理器：handler(actionList, frameId) */
    setLogicHandler(fn) { logicHandler = typeof fn === 'function' ? fn : null; },

    /**
     * 每帧驱动：按官方节奏消费缓冲帧，帧号两端完全一致。
     * 业务层在主循环里调用 update(dt)。
     */
    update() {
      if (!frameStart || reconnecting) return;
      const nowTick = Date.now() - startTime;
      const preTick = currFrameIndex * frameInterval;
      if (nowTick - preTick >= frameInterval) {
        if (frames.length) {
          const f = frames.shift();
          currFrameIndex++;
          if (logicHandler) logicHandler(f.actionList || [], f.frameId || 0);
        }
      }
      // 断线重连后堆积的帧快速追平
      if (frames.length > frameJitter) {
        while (frames.length) {
          const f = frames.shift();
          currFrameIndex++;
          if (logicHandler) logicHandler(f.actionList || [], f.frameId || 0);
        }
      }
    },

    getState() {
      return {
        accessInfo, selfClientId, hostClientId, mySeat, gameStart,
        frameStart, svrFrameIndex, currFrameIndex, activeRound, receivedFrames,
        lockStepError, serverStarted, startErrCode, startCallCount,
        sdkGameEnded, sessionRebuildCount, startRetryCount, isLogout,
        memberCount: ((roomInfo && (roomInfo.memberList || roomInfo.members)) || []).length
      };
    },

    reset() {
      stopStartWatchdog();
      startRetryCount = 0;
      lastHealRound = 0;
      frames.length = 0;
      accessInfo = '';
      selfClientId = 0;
      hostClientId = 0;
      mySeat = 0;
      roomInfo = null;
      gameStart = false;
      frameStart = false;
      stopHeartbeat();
      heartbeatCount = 0;
      receivedFrames = 0;
      serverStarted = false;
      startErrCode = 0;
      startCallCount = 0;
      reconnecting = false;
      isDisconnect = false;
      isLogout = false;
      startTime = 0;
      currFrameIndex = 0;
      svrFrameIndex = 0;
      hasSetStart = false;
      activeRound = 0;
      // 注意：sdkGameEnded 与 sessionRebuildCount 不在 reset 里清。
      // reset 会在离房队尾被调用，此时必须保留 sdkGameEnded=true 防止重复 stop；
      // 真正的新对局标志由 createRoom / onGameStart 负责翻转。
    },

    destroy() {
      // 尽量解绑事件，避免小程序热重载后重复监听
      try {
        if (hSyncFrame) server.offSyncFrame(hSyncFrame);
        if (hRoomInfo) server.offRoomInfoChange(hRoomInfo);
        if (hGameStart) server.offGameStart(hGameStart);
        if (hGameEnd) server.offGameEnd(hGameEnd);
        if (hBroadcast) server.offBroadcast(hBroadcast);
        if (hDisconnect) server.offDisconnect(hDisconnect);
        if (hLogout) server.offLogout(hLogout);
        if (hLockError && typeof server.offLockStepError === 'function') server.offLockStepError(hLockError);
      } catch (e) {}
      if (hNetwork && typeof wx.offNetworkStatusChange === 'function') wx.offNetworkStatusChange(hNetwork);
      if (hShow && typeof wx.offShow === 'function') wx.offShow(hShow);
      logicHandler = null;
      api.reset();
      inited = false;
      server = null;
    }
  };

  return api;
}

module.exports = { createLockstep, isSupported, ACTION, CTRL, DIR_OF, codeOf };
