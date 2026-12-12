/**
 * cloudSync —— 云端定帧中转（微信帧同步不可用时的跨平台降级通道）
 *
 * 【为什么存在】
 * 鸿蒙（ohos）真机实测：GameServerManager 的房间 / 广播 / onGameStart 可用，但
 * lockstep 帧引擎不存在 —— uploadFrame 100% 抛 "Cannot read properties of
 * undefined"，官方 reconnect 同样抛错，onSyncFrame 永远收不到帧。也就是说
 * 「鸿蒙 + 安卓」用微信帧同步永远联不上。本模块用云函数做帧中转，与平台无关。
 *
 * 【与 lockstep 的关系】
 * 对外暴露与 js/net/lockstep.js 完全相同的 API 面（createRoom / joinRoom /
 * getRoomInfo / ready / startGame / uploadInput / uploadControl / setLogicHandler /
 * update / getState / endGame / leaveRoom / reset / on / off），main.js 只需在
 * 房间维度切换实例，业务逻辑与确定性 plugin（coopOnline）一行都不用改。
 *
 * 【定帧模型（服务端权威）】
 * - 帧号 = floor((serverNow - startAt) / tickMs)，由云端时间唯一确定。
 * - 上传的动作帧号一律由云端分配（当前帧 + delay），客户端不参与决定。
 * - 每次 pull 返回 [from, to] 内已落库的动作，to 是云端当前帧；没有动作的帧由
 *   本地补空帧（onFrame([], tickMs)），两端步进节奏完全一致。
 *
 * 【实时性关键设计（针对「开局卡好几秒 / 房主不动 / 手感延迟大」）】
 * 1. 预热 + 开局探测：绑定房间短码后每 500ms 打一次 sync.probe。
 *    - probe 让云函数保持热实例：冷启动（真机 1~3s）此前全压在房主点开始那一发
 *      begin 上，表现就是「点开始后画面一直不动」。
 *    - probe 同时告知「房主已开局」，队友 ≤1 个探测周期就能起局，不必等 600ms
 *      的房间轮询（此前队友要好几秒才动）。
 * 2. 开帧绝不等 begin：先在本地进入可消费状态并开始轮询，begin 与之并行；
 *    begin 失败/超时只重试，不再像旧实现那样直接不轮询（= 永久不动）。
 * 3. 连续轮询：一次 pull 落地后立刻发下一次（不再固定 100ms 间隔 + 在途丢弃），
 *    帧到达率从 ~3.5 次/秒提到受 RTT 限制的上限（~8 次/秒）。
 * 4. 输入随轮询上行：方向/控制帧挂在下一次 poll 请求上（服务端 action:'poll'），
 *    省掉一次独立 push 往返；服务端 delay 降到 1 帧（安全下限），
 *    输入从「按下到生效」约省 200ms。
 * 5. 回合号以服务端为准：不一致时不再静默丢弃（旧实现会让本机永远不推进），
 *    改为清空帧状态 + emit roundChanged，由 main 用服务端回合号重新起局。
 */
const ACTION = { NONE: 0, UP: 1, DOWN: 2, LEFT: 3, RIGHT: 4 };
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

// 云端定帧通道里没有 SDK clientId，用固定 ID 让房主控制帧的身份校验继续生效
// （coopOnline 的 CTRL 信任判定是 obj.p===0 && obj.id===hostClientId）。
const HOST_ID = 1001;
const GUEST_ID = 1002;

const DEFAULT_POLL_GAP_MS = 30;   // 一次 pull 落地后至少隔这么久再发下一次（防打爆云函数）
const PROBE_MS = 400;             // 房间页预热/开局探测周期
const BEGIN_RETRY_MS = 700;       // begin 失败重试间隔
const BEGIN_MAX_TRIES = 4;
const START_WAIT_MS = 8000;       // 开了帧却一直等不到 startAt，提示用户
const MAX_PENDING = 8;            // 待上行动作上限（与云函数 MAX_ACTIONS 对齐）

/**
 * @param {object} opts
 * @param {(name:string, data:object)=>Promise<any>} opts.call  云函数调用（cloudAdapter.call）
 * @param {number} [opts.pollMs=30]    两次 pull 之间的最小间隔
 * @param {number} [opts.tickMs=100]   网络帧粒度（云端 begin/pull 会返回权威值）
 * @param {object} [opts.timers]       定时器注入（测试用），默认全局 setTimeout/clearTimeout
 */
function createCloudSync(opts) {
  const options = opts || {};
  const call = options.call;
  const GAP_MS = options.pollMs || DEFAULT_POLL_GAP_MS;
  const T = options.timers || {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id)
  };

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
    arr.slice().forEach((fn) => {
      try { fn(payload); } catch (e) { console.error('[cloudSync] handler error ' + evt, e); }
    });
  }

  let inited = false;
  let code = '';
  let isHost = false;
  let selfClientId = 0;
  let hostClientId = HOST_ID;
  let mySeat = 0;
  let roomInfo = null;

  // 对局 / 帧状态
  let gameStart = false;
  let frameStart = false;
  let serverStarted = false;
  let activeRound = 0;
  let startAt = 0;          // 云端本回合定帧基准（ms）
  let tickMs = options.tickMs || 50;
  let inputDelay = 1;
  let currFrameIndex = -1;  // 已消费到哪一帧（-1 = 还没消费）
  let pulledFrame = -1;     // 最近一次 pull 拿到的云端当前帧
  let receivedFrames = 0;
  let frameMap = Object.create(null); // 帧号 -> 动作数组
  let logicHandler = null;
  let pendingActions = [];  // 待立即上行的方向/控制帧（flushPush 消费）
  let ended = false;

  // 服务端能力协商（灰度安全）：旧版 sync 云函数没有 probe，探测到 unknown_action
  // 就退回「房间轮询发现开局」，保证新版客户端 + 旧版云函数也能玩。
  let serverSupportsProbe = true;

  // 轮询 / 探测 / 重试定时器（全部只用一个 setTimeout，方便测试注入）
  let pollTimer = null;
  let probeTimer = null;
  let beginTimer = null;
  let waitTimer = null;
  let pollStopped = true;
  let probeStopped = true;
  let pulling = false;
  let pushing = false;
  let pushInFlightCount = 0;
  let pushFailed = false;
  let pushRetryTimer = null;

  let clockOffset = null;   // serverNow - clientNow（诊断/对齐用）
  let bestRtt = Infinity;
  let latencyMs = 0;

  // 诊断
  let startCallCount = 0;
  let pullCount = 0;
  let pollFailCount = 0;
  let lastPollErr = '';
  let uploadOkCount = 0;
  let uploadFailCount = 0;
  let uploadErrText = '';
  let lockStepError = '';
  let startFailText = '';
  let broadcastRecvCount = 0;
  let probeCount = 0;
  let lastProbeErr = '';
  let beginCallCount = 0;
  let beginOkCount = 0;
  let beginFailCount = 0;
  let lastBeginErr = '';
  let roundChangedCount = 0;
  let announcedRound = 0;   // 已通过 roundStarted 通告过的回合（避免重复 emit）
  let announcedRoundAt = 0;
  let finishedRound = 0;    // 最近一个已结束的回合：结算页的 probe 不能再把它当"新开局"通告
  let startRequestAt = 0;   // 本回合 startGame 调用时刻（算首帧延迟）
  let firstFrameMs = 0;     // 本回合「调用 startGame -> 收到 startAt」耗时
  let lastPullDoneAt = 0;   // 上一次 pull 落地时刻（算实际帧到达率）
  let pullGapMs = 0;        // 相邻两次 pull 落地的间隔
  let framesPerSec = 0;     // 最近一次统计的实际收帧速率
  let rateStart = 0;        // 收帧速率统计窗口起点
  let rateFrames = 0;       // 窗口内消费的帧数

  function isSupported() { return typeof call === 'function'; }

  // ---------------- 定时器 ----------------

  function clearPoll() {
    if (pollTimer) { T.clearTimeout(pollTimer); pollTimer = null; }
  }
  function stopPolling() {
    pollStopped = true;
    pulling = false;
    clearPoll();
  }
  function schedulePull(delay) {
    if (pollStopped || !gameStart) return;
    clearPoll();
    pollTimer = T.setTimeout(() => { pollTimer = null; pullOnce(); }, Math.max(0, delay | 0));
  }
  function startPolling() {
    if (!inited || !code) return;
    if (!pollStopped) return;
    pollStopped = false;
    schedulePull(0);
  }

  function clearProbe() {
    if (probeTimer) { T.clearTimeout(probeTimer); probeTimer = null; }
  }
  function stopProbe() {
    probeStopped = true;
    clearProbe();
  }
  function scheduleProbe(delay) {
    if (probeStopped) return;
    clearProbe();
    probeTimer = T.setTimeout(() => { probeTimer = null; probeOnce(); }, Math.max(0, delay | 0));
  }
  function startProbe() {
    if (!inited || !code || gameStart) return;
    if (!probeStopped) return;
    probeStopped = false;
    scheduleProbe(0);
  }

  function clearBeginRetry() {
    if (beginTimer) { T.clearTimeout(beginTimer); beginTimer = null; }
  }
  function clearStartWait() {
    if (waitTimer) { T.clearTimeout(waitTimer); waitTimer = null; }
  }

  // ---------------- 预热 / 开局探测 ----------------

  /**
   * probe：既预热云函数，又是「房主已开局」的下行通知。
   * 只在还没开帧时跑；一旦 startGame 就不再探测（由轮询接管）。
   */
  function probeOnce() {
    if (!inited || !code || gameStart || ended) { stopProbe(); return; }
    probeCount++;
    const t0 = Date.now();
    Promise.resolve(call('sync', { action: 'probe', code })).then((res) => {
      if (!res || !res.ok) {
        const err = String((res && res.error) || 'probe_failed');
        // 旧版云函数不认识 probe：安静退回房间轮询发现开局（别一直报错刷诊断条）
        if (err === 'unknown_action') {
          serverSupportsProbe = false;
          lastProbeErr = '';
          stopProbe();
          console.warn('[cloudSync] sync 云函数是旧版（无 probe），开局发现退回房间轮询');
          return;
        }
        // 房间已关闭/被踢：没有继续探测的意义，别每 400ms 空打云函数
        if (err === 'room_not_found' || err === 'not_member') {
          stopProbe();
        }
        lastProbeErr = err;
        return;
      }
      lastProbeErr = '';
      latencyMs = Date.now() - t0;
      if (res.started && Number(res.round) > 0) {
        const r = Number(res.round);
        // 已结束的回合不再通告：结算页重新武装 probe 后，服务端 sync.ended 可能还没落库，
        // 若把它当"新开局"通告，队友会被拉回棋盘重开一局已经结束的对局。
        if (r === finishedRound) return;
        // 同一回合只通告一次；但若 main 那边没接住（例如还在准备页），
        // 2s 后允许再通告一次，避免漏开局。
        const now = Date.now();
        if (announcedRound !== r || (now - announcedRoundAt) > 2000) {
          announcedRound = r;
          announcedRoundAt = now;
          emit('roundStarted', { round: r, startAt: Number(res.startAt) || 0 });
        }
      }
    }).catch((e) => {
      lastProbeErr = String((e && (e.errMsg || e.message)) || e).slice(0, 60);
    }).then(() => {
      if (!probeStopped && !gameStart) scheduleProbe(PROBE_MS);
    });
  }

  // ---------------- 上行 / 下行 ----------------

  /**
   * 立即上行（不等下一次轮询）。
   *
   * 旧实现把方向挂在下一次 poll 请求上：一次 tap 要先等当前在途的 pull 落地，
   * 再随下一次请求发出去，等于多等一个 RTT —— 真机手感就是「点了半天才转」。
   * 现在点一下立刻单独 push；服务端会把同一批动作按帧号逐条顺延分配，
   * 所以快速连点也不会被同一帧吃掉。
   * 同一时刻只允许一个 push 在途，期间产生的动作合并进下一次（避免连点打爆云函数）。
   */
  function flushPush() {
    if (pushing || !inited || !code || !gameStart || ended) return;
    if (!pendingActions.length) return;
    const actions = pendingActions;
    pendingActions = [];
    pushing = true;
    pushInFlightCount = actions.length;
    pushFailed = false;
    Promise.resolve(call('sync', { action: 'push', code, round: activeRound, delay: inputDelay, actions }))
      .then((res) => {
        if (res && res.ok) { uploadOkCount += actions.length; return; }
        pushFailed = true;
        uploadFailCount += actions.length;
        uploadErrText = String((res && res.error) || 'push_failed').slice(0, 60);
        requeueForRetry(actions);
      })
      .catch((e) => {
        pushFailed = true;
        uploadFailCount += actions.length;
        uploadErrText = String((e && (e.errMsg || e.message)) || e).slice(0, 60);
        console.warn('[cloudSync] push 失败', e);
        requeueForRetry(actions);
      })
      .then(() => {
        pushing = false;
        pushInFlightCount = 0;
        if (!gameStart || ended) return;
        if (!pendingActions.length) return;
        // 失败后不要立刻猛冲，隔一小会儿再试一次；成功则立刻发下一批
        if (pushFailed) schedulePushRetry(); else flushPush();
      });
  }

  /**
   * 失败重试：每条动作只重试一次（避免网络持续异常时无限打云函数）。
   * 方向丢失的代价很直观 —— 玩家点了没转、一头撞上墙。
   */
  function requeueForRetry(list) {
    const keep = [];
    list.forEach((a) => {
      if (!a.__retried) { a.__retried = true; keep.push(a); }
    });
    if (keep.length) pendingActions = keep.concat(pendingActions).slice(0, MAX_PENDING);
  }

  function schedulePushRetry() {
    if (pushRetryTimer) return;
    pushRetryTimer = T.setTimeout(() => {
      pushRetryTimer = null;
      flushPush();
    }, 150);
  }

  function queueAction(action) {
    if (pendingActions.length >= MAX_PENDING) {
      // 队列满：只保留最新一条（方向类动作过期无意义）
      pendingActions.shift();
    }
    pendingActions.push(action);
    flushPush();
    return true;
  }

  /** 已排队/在途的待上行动作数（诊断用） */
  function pendingCount() { return pendingActions.length + pushInFlightCount; }

  function resetFrames() {
    frameStart = false;
    serverStarted = false;
    frameMap = Object.create(null);
    currFrameIndex = -1;
    pulledFrame = -1;
    receivedFrames = 0;
    lastPullDoneAt = 0;
    pullGapMs = 0;
    framesPerSec = 0;
    rateStart = 0;
    rateFrames = 0;
  }

  /** 实测「每秒消费多少帧」（服务端定帧 10fps，明显低于它说明轮询/网络吃紧） */
  function noteFrameRate(n) {
    if (!n) return;
    const now = Date.now();
    if (!rateStart) { rateStart = now; rateFrames = 0; }
    rateFrames += n;
    const span = now - rateStart;
    if (span >= 800) {
      framesPerSec = Math.round((rateFrames * 1000) / span);
      rateStart = now;
      rateFrames = 0;
    }
  }

  function applySync(res, rtt) {
    if (!res || !res.started) return;
    const srvRound = Number(res.round) || 0;
    // 回合号以服务端为准：不一致时清空帧状态并通告，由 main 重新起局。
    // 旧实现直接 return（不推进），本机会「一直不动」且没有任何提示。
    if (srvRound && activeRound && srvRound !== Number(activeRound)) {
      roundChangedCount++;
      activeRound = srvRound;
      resetFrames();
      // 先停帧（否则会拿错 seed 消费帧 => 两端分叉），等 main 用服务端回合号
      // 重新 ensureCoopRound + startGame；startGame 会重新拉起轮询。
      stopPolling();
      gameStart = false;
      emit('roundChanged', { round: srvRound, server: srvRound });
      return;
    }
    startAt = Number(res.startAt) || startAt;
    tickMs = Number(res.tickMs) || tickMs;
    inputDelay = Number(res.inputDelay) || inputDelay;
    // 时钟对齐：取 RTT 最小的样本，避免抖动把帧号带偏（仅诊断用）
    const offset = Number(res.serverNow) - (Date.now() - rtt / 2);
    if (rtt < bestRtt || clockOffset === null) { clockOffset = offset; bestRtt = rtt; }
    latencyMs = rtt;
    // 轮询间隔（诊断用：>500ms 说明云函数排队或网络差）
    const now = Date.now();
    if (lastPullDoneAt) pullGapMs = now - lastPullDoneAt;
    lastPullDoneAt = now;

    pulledFrame = Number(res.to);
    (res.frames || []).forEach((f) => {
      const idx = Number(f.f);
      if (idx <= currFrameIndex) return; // 已消费过，忽略（正常不会发生）
      if (!frameMap[idx]) frameMap[idx] = [];
      (f.a || []).forEach((a) => frameMap[idx].push(a));
    });
    if (!serverStarted) {
      serverStarted = true;
      if (!firstFrameMs && startRequestAt) firstFrameMs = Date.now() - startRequestAt;
      clearStartWait();
      emit('gameStart');
    }
    if (!frameStart) frameStart = true;
  }

  /**
   * 一局结束后重新武装探测。
   * 云端通道没有房间广播：房主「再来一局」时队友端只能靠 probe 发现新回合，
   * 否则结算页会一直停在那里（旧实现漏了这一步，云端通道第二局起队友不跟）。
   */
  function rearmProbeAfterGame() {
    ended = false;
    if (code) startProbe();
  }

  function onGameEnded() {
    ended = true;
    finishedRound = activeRound;
    gameStart = false;
    frameStart = false;
    stopPolling();
    stopProbe();
    clearBeginRetry();
    clearStartWait();
    emit('gameEnd');
    rearmProbeAfterGame();
  }

  function pullOnce() {
    if (pulling || pollStopped || !gameStart || !code || ended) return;
    pulling = true;
    const t0 = Date.now();
    // 只收帧：上行已经由 flushPush 立即发走（不等轮询），所以这里永远是 pull
    const req = {
      action: 'pull', code, round: activeRound, from: currFrameIndex + 1
    };
    Promise.resolve(call('sync', req)).then((res) => {
      const rtt = Date.now() - t0;
      pullCount++;
      if (!res || !res.ok) {
        pollFailCount++;
        lastPollErr = String((res && res.error) || 'pull_failed');
        return;
      }
      pollFailCount = 0;
      lastPollErr = '';
      if (res.ended) { onGameEnded(); return; }
      applySync(res, rtt);
    }).catch((e) => {
      pollFailCount++;
      lastPollErr = String((e && (e.errMsg || e.message)) || e).slice(0, 60);
      console.warn('[cloudSync] pull 失败', e);
    }).then(() => {
      pulling = false;
      if (pollStopped || !gameStart) return;
      // 连续轮询：刚回来就排下一次（只留一个最小间隔），不再按固定 100ms 空转
      const gap = GAP_MS - (Date.now() - t0);
      const backoff = pollFailCount ? Math.min(1200, 150 * pollFailCount) : 0;
      schedulePull(Math.max(gap, backoff));
    });
  }

  function buildRoomInfo(res) {
    const members = (res && res.members) || [];
    const list = [{
      clientId: HOST_ID, role: 1, isReady: !!(res && res.hostReady),
      nickName: (res && res.hostProfile && res.hostProfile.nickName) || ''
    }];
    if (members.length >= 2) {
      list.push({
        clientId: GUEST_ID, role: 0, isReady: !!(res && res.guestReady),
        nickName: (res && res.guestProfile && res.guestProfile.nickName) || ''
      });
    }
    return {
      memberList: list,
      members: list,
      transport: (res && res.transport) || 'cloud',
      hostPlatform: (res && res.hostPlatform) || '',
      guestPlatform: (res && res.guestPlatform) || ''
    };
  }

  /** 房主 begin：绝不 reject（失败只重试），轮询已在 startGame 里独立跑起来 */
  function beginRound(round, attempt) {
    if (!code || !isHost || !gameStart || ended) return Promise.resolve(null);
    if (activeRound !== Number(round)) return Promise.resolve(null);
    beginCallCount++;
    return Promise.resolve(call('sync', { action: 'begin', code, round })).then((res) => {
      if (res && res.ok) {
        beginOkCount++;
        lastBeginErr = '';
        return res;
      }
      beginFailCount++;
      lastBeginErr = (res && res.error) || 'begin_failed';
      // 定帧基准已由 room.start 写入时，begin 只是幂等确认：即使它失败，
      // 只要已经在收帧就不能把「对局不可用」写进诊断条误导排查。
      if (!serverStarted && receivedFrames === 0) scheduleBeginRetry(round, attempt);
      return res || null;
    }).catch((e) => {
      beginFailCount++;
      lastBeginErr = String((e && (e.errMsg || e.message)) || e).slice(0, 120);
      if (!serverStarted && receivedFrames === 0) scheduleBeginRetry(round, attempt);
      return null;
    });
  }

  function scheduleBeginRetry(round, attempt) {
    if (attempt + 1 >= BEGIN_MAX_TRIES) {
      // 已在收帧说明定帧基准没问题（多半是 room.start 写的），不记为错误
      if (!serverStarted && receivedFrames === 0) {
        lockStepError = 'begin:' + (lastBeginErr || 'failed');
      }
      return;
    }
    if (beginTimer) return;
    beginTimer = T.setTimeout(() => {
      beginTimer = null;
      if (!gameStart || ended || activeRound !== Number(round)) return;
      if (serverStarted || receivedFrames > 0) return; // 已经在收帧，不必再补
      beginRound(round, attempt + 1);
    }, BEGIN_RETRY_MS);
  }

  const api = {
    ACTION, CTRL, DIR_OF, codeOf,
    on, off,
    isSupported,

    init() {
      inited = isSupported();
      if (!inited) emit('unsupported');
      return inited;
    },

    isInited() { return inited; },

    /** 云端通道无需登录帧同步服务 */
    login() { return Promise.resolve({ ok: true }); },

    /** 绑定房间短码与角色（cloudSync 不需要 SDK 房间），并立即开始预热 */
    bindRoom(roomCode, host) {
      code = String(roomCode || '').toUpperCase();
      isHost = !!host;
      mySeat = isHost ? 0 : 1;
      selfClientId = isHost ? HOST_ID : GUEST_ID;
      hostClientId = HOST_ID;
      // 一进房间就开始打热 sync 云函数：这一步是「点开始不卡」的关键，
      // 也是队友发现开局的下行通道（房间页就开始跑，开局瞬间无需再等冷启动）。
      startProbe();
      return { code, seat: mySeat, clientId: selfClientId };
    },

    createRoom() {
      if (!inited) return Promise.reject(new Error('cloudsync_not_inited'));
      isHost = true; mySeat = 0; selfClientId = HOST_ID; hostClientId = HOST_ID;
      return Promise.resolve({ accessInfo: '', clientId: HOST_ID, seat: 0 });
    },

    joinRoom() {
      if (!inited) return Promise.reject(new Error('cloudsync_not_inited'));
      isHost = false; mySeat = 1; selfClientId = GUEST_ID; hostClientId = HOST_ID;
      return Promise.resolve({ clientId: GUEST_ID, accessInfo: '' });
    },

    /** 房间成员与准备状态：唯一可信来源是云函数 room.get */
    getRoomInfo() {
      if (!inited || !code) return Promise.resolve(null);
      return Promise.resolve(call('room', { action: 'get', code })).then((res) => {
        if (!res || !res.ok) return null;
        roomInfo = buildRoomInfo(res);
        emit('roomInfo', roomInfo);
        return roomInfo;
      }).catch((e) => {
        console.warn('[cloudSync] getRoomInfo 失败', e);
        return null;
      });
    },

    /**
     * 强制重开本回合（收帧看门狗用）。
     * startGame 对「同一回合且 gameStart 已置真」是幂等的，卡住时它不会再拉轮询，
     * 所以这里先清掉帧状态与轮询，再重新开局 —— 否则队友端会永远停在「一帧不动」。
     */
    restart(round) {
      if (!inited) return Promise.resolve(null);
      clearStartWait();
      stopPolling();
      gameStart = false;
      ended = false;
      resetFrames();
      console.log('[cloudSync] 强制重开 round=' + round + ' seat=' + mySeat);
      return api.startGame(round);
    },

    resolveSeat() {
      const list = (roomInfo && (roomInfo.memberList || roomInfo.members)) || [];
      if (!list.length) return mySeat;
      const me = list.find((m) => m && m.clientId === selfClientId);
      if (me) mySeat = me.role === 1 ? 0 : 1;
      return mySeat;
    },

    getHostClientId() { return hostClientId; },
    isHost() { return mySeat === 0; },

    getMembers() {
      const list = (roomInfo && (roomInfo.memberList || roomInfo.members)) || [];
      const owner = list.find((m) => m && m.role === 1);
      const partner = list.find((m) => m && m.role === 0);
      const ordered = [];
      if (owner) ordered.push(owner);
      if (partner) ordered.push(partner);
      list.forEach((m) => { if (ordered.indexOf(m) < 0) ordered.push(m); });
      return ordered;
    },

    isAllReady() {
      const list = api.getMembers();
      return list.length >= 2 && list.every((m) => m.isReady);
    },

    isMyReady() {
      const list = (roomInfo && (roomInfo.memberList || roomInfo.members)) || [];
      const me = list.find((m) => m && m.clientId === selfClientId);
      return !!(me && me.isReady);
    },

    ready(isReady) {
      if (!inited || !code) return Promise.resolve(null);
      return Promise.resolve(call('room', { action: 'ready', code, ready: !!isReady }))
        .then((res) => {
          // 本地先按目标值更新，避免下一次回拉读到旧值把状态翻回去
          const list = (roomInfo && (roomInfo.memberList || roomInfo.members)) || [];
          const me = list.find((m) => m && m.clientId === selfClientId);
          if (me) me.isReady = !!isReady;
          if (roomInfo) emit('roomInfo', roomInfo);
          return res;
        });
    },

    /**
     * 房主「广播 START」：云端通道没有房间广播，直接本地回环一个等价事件，
     * 让 main.js 现有的对称开局路径（onBroadcast -> startGame）原样复用。
     * 队友通过 probe（≤500ms）+ 房间轮询双通道发现开局。
     */
    broadcastStart(round) {
      broadcastRecvCount++;
      emit('broadcast', { msg: 'START', round: Number(round) || 0, raw: { local: true } });
      return Promise.resolve({ ok: true, local: true });
    },

    broadcast(msg, extra) {
      if (String(msg) === 'START') return api.broadcastStart(extra && extra.round);
      return Promise.resolve(null);
    },

    /**
     * 开帧：房主向云端 begin（写本回合定帧基准），随后两端都靠轮询驱动。
     * 关键：begin 与轮询并行 —— 旧实现 startPolling 排在 begin 之后，
     * begin 慢/失败时本机一帧都不收（画面永久不动）。
     */
    startGame(round) {
      if (!inited) return Promise.resolve(null);
      const r = Number(round) || 0;
      if (r && activeRound === r && gameStart) return Promise.resolve(null);
      activeRound = r;
      gameStart = true;
      ended = false;
      resetFrames();
      pendingActions = [];
      clockOffset = null;
      bestRtt = Infinity;
      startCallCount++;
      startRequestAt = Date.now();
      firstFrameMs = 0;
      announcedRound = r;
      announcedRoundAt = Date.now();
      stopProbe();                 // 开局后不再需要探测（轮询接管）
      startPolling();              // 先跑起来，绝不等 begin
      // 等不到 startAt 的兜底提示（正常情况 <200ms 就到）
      clearStartWait();
      waitTimer = T.setTimeout(() => {
        waitTimer = null;
        if (gameStart && !serverStarted && !ended) {
          emit('startStalled', { round: r, reason: 'no_start_at' });
        }
      }, START_WAIT_MS);
      if (!isHost || !code) return Promise.resolve(null);
      return beginRound(r, 0);
    },

    /** 上传方向输入：帧号由云端分配，客户端只管发（随下一次轮询一起上行） */
    uploadInput(seat, dirCode) {
      if (!inited || !gameStart || ended) return false;
      const codeNum = Number(dirCode) || 0;
      if (!codeNum) return false;
      return queueAction({ p: seat === 0 ? 0 : 1, a: codeNum });
    },

    /** 房主控制帧（暂停/继续/重置）：与 lockstep 一致的身份校验字段 */
    uploadControl(ctrlCode) {
      if (!inited || !gameStart || mySeat !== 0) return false;
      return queueAction({ p: 0, id: hostClientId, e: 'CTRL', c: Number(ctrlCode) || 0 });
    },

    setLogicHandler(fn) { logicHandler = typeof fn === 'function' ? fn : null; },

    /**
     * 每帧驱动：消费所有「云端已走过」的帧（currFrameIndex -> pulledFrame）。
     * 没有动作的帧补空帧，保证两端步进节奏一致（逻辑步长由 plugin 内部 tickMs 决定）。
     */
    update() {
      if (!frameStart || !gameStart) return;
      let guard = 0;
      let consumed = 0;
      while (currFrameIndex < pulledFrame && guard++ < 240) {
        const f = currFrameIndex + 1;
        const actions = frameMap[f] || [];
        delete frameMap[f];
        currFrameIndex = f;
        receivedFrames++;
        consumed++;
        if (logicHandler) logicHandler(actions, f);
      }
      noteFrameRate(consumed);
    },

    getState() {
      return {
        transport: 'cloud',
        accessInfo: '', selfClientId, hostClientId, mySeat, gameStart,
        frameStart, svrFrameIndex: currFrameIndex, currFrameIndex, activeRound, receivedFrames,
        lockStepError, serverStarted, startErrCode: 0, startCallCount, startSkipCount: 0,
        sdkGameEnded: ended, sessionRebuildCount: 0, startRetryCount: 0,
        isLogout: false, isDisconnect: false,
        sdkTimeoutCount: 0, broadcastRecvCount,
        bindFailures: [], bindErrors: [], reboundCount: 0,
        startFailText, startAccepted: serverStarted, alreadyStarted: false,
        uploadOkCount, uploadFailCount, uploadErrText,
        frameChannelBroken: false, uploadConsecutiveFail: 0,
        noFrameRecoverCount: 0, noFrameErrText: '',
        memberCount: ((roomInfo && (roomInfo.memberList || roomInfo.members)) || []).length,
        // cloudSync 专属诊断
        pulledFrame, pollFailCount, lastPollErr, latencyMs, frameMs: tickMs, inputDelay,
        clockOffset, startAt, pullCount, framesPerSec, pullGapMs,
        probeCount, lastProbeErr, pendingCount: pendingCount(), pushing: pushing ? 1 : 0,
        beginCallCount, beginOkCount, beginFailCount, lastBeginErr,
        firstFrameMs, roundChangedCount, isHost,
        // 协议协商结果：probe 是否被服务端支持（旧版云函数退回房间轮询发现开局）
        serverSupportsProbe
      };
    },

    /** 队友端：只停本地轮询，不结束共享会话（房主可能还在等最后几帧） */
    stopLocal() {
      clearStartWait();
      stopPolling();
      gameStart = false;
      frameStart = false;
      resetFrames();
      // 重新武装探测：等房主开下一回合时能收到 roundStarted（房主稍后会 end）
      rearmProbeAfterGame();
      console.log('[cloudSync] 本地停止推帧（队友结算，不结束共享会话）');
      return true;
    },

    endGame() {
      const was = gameStart;
      // 记下本回合已结束：结算页的 probe 不能把这一回合再通告成"新开局"
      if (activeRound) finishedRound = activeRound;
      gameStart = false;
      frameStart = false;
      activeRound = 0;
      stopPolling();
      stopProbe();
      clearBeginRetry();
      clearStartWait();
      if (pushRetryTimer) { T.clearTimeout(pushRetryTimer); pushRetryTimer = null; }
      pendingActions = [];
      pushInFlightCount = 0;
      if (was && code) {
        Promise.resolve(call('sync', { action: 'end', code })).catch(() => {});
      }
      // 房间还在：重新武装探测，等房主开下一回合（否则队友结算页卡死）
      rearmProbeAfterGame();
      return Promise.resolve({ ok: true });
    },

    leaveRoom() {
      stopPolling();
      stopProbe();
      api.reset();
      return Promise.resolve(null);
    },

    reset() {
      stopPolling();
      stopProbe();
      clearBeginRetry();
      clearStartWait();
      pendingActions = [];
      pushing = false;
      pushInFlightCount = 0;
      pushFailed = false;
      if (pushRetryTimer) { T.clearTimeout(pushRetryTimer); pushRetryTimer = null; }
      code = '';
      isHost = false;
      selfClientId = 0;
      mySeat = 0;
      roomInfo = null;
      gameStart = false;
      frameStart = false;
      serverStarted = false;
      activeRound = 0;
      startAt = 0;
      resetFrames();
      clockOffset = null;
      bestRtt = Infinity;
      ended = false;
      pullCount = 0;
      pollFailCount = 0;
      lastPollErr = '';
      probeCount = 0;
      lastProbeErr = '';
      beginCallCount = 0;
      beginOkCount = 0;
      beginFailCount = 0;
      lastBeginErr = '';
      roundChangedCount = 0;
      announcedRound = 0;
      finishedRound = 0;
      firstFrameMs = 0;
      startRequestAt = 0;
      framesPerSec = 0;
      pullGapMs = 0;
      startFailText = '';
      lockStepError = '';
    },

    destroy() {
      stopPolling();
      stopProbe();
      clearBeginRetry();
      clearStartWait();
      logicHandler = null;
      api.reset();
      inited = false;
    }
  };

  return api;
}

module.exports = { createCloudSync, isSupported: () => true, ACTION, CTRL, DIR_OF, codeOf };
