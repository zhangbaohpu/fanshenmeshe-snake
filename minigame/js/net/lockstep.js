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
  let bindFailures = [];     // 诊断：监听注册失败的 API 列表（平台能力缺失的直接证据）
  let bindErrors = [];       // 诊断：绑定失败详情（API:类型:抛错原文），定案鸿蒙平台限制用
  let reboundCount = 0;      // 诊断：登录/进房/开局后重绑成功的监听数
  // 诊断：上行（uploadFrame）成败 —— 鸿蒙上若连上传都失败，服务端会判定本机离线
  // （game.json offlineTimeLength=10000ms）并停止向本机推帧，表现为 recv 恒为 0。
  let uploadOkCount = 0;
  let uploadFailCount = 0;
  let uploadErrText = '';
  // 帧通道判定：连续多次上传都以「SDK 内部对象 undefined / 不支持」失败，说明
  // 当前平台的 lockstep 引擎根本不存在（鸿蒙实测：uploadFrame 抛
  // "Cannot read properties of undefined"），继续等帧毫无意义，必须明确告诉用户。
  let uploadConsecutiveFail = 0;
  let frameChannelBroken = false;
  // 零帧重连兜底：监听已全部绑上、startGame 已被服务端受理，却一帧都收不到时，
  // 用官方 reconnect 重入帧通道（每局最多 1 次，避免反复重连把会话弄脏）。
  let noFrameTimer = null;
  let noFrameRecoverCount = 0;
  let noFrameErrText = '';
  const NO_FRAME_RECOVER_MS = (typeof globalThis !== 'undefined' && globalThis.__NO_FRAME_RECOVER_MS__) || 8000;

  /**
   * 统一上传入口：同步抛错和 Promise reject 都要留痕。
   * 旧实现心跳里 `catch {}` 直接吞掉、uploadInput 只 catch 同步异常 —— 鸿蒙上
   * 若 uploadFrame 是「返回 rejected Promise」，诊断条完全看不出上行已经坏了。
   */
  function noteUploadFail(e, label) {
    uploadFailCount++;
    uploadConsecutiveFail++;
    uploadErrText = String((e && (e.errMsg || e.message)) || e).slice(0, 60);
    console.warn('[lockstep] uploadFrame 失败（' + label + '）', e);
    // 连续 3 次都以「SDK 内部对象 undefined / 接口不支持」失败 → 判定本平台没有
    // lockstep 引擎，继续等帧没有意义，通知上层给用户一个明确结论。
    if (!frameChannelBroken && uploadConsecutiveFail >= 3 &&
        /undefined|not supported|is not a function|not implemented/i.test(uploadErrText)) {
      frameChannelBroken = true;
      console.warn('[lockstep] 帧通道不可用（平台无 lockstep 引擎）：' + uploadErrText);
      emit('frameChannelBroken', { err: uploadErrText, count: uploadFailCount });
    }
  }

  function safeUpload(actionList, label) {
    if (!server || typeof server.uploadFrame !== 'function') {
      noteUploadFail('uploadFrame:missing', label);
      return false;
    }
    try {
      const p = server.uploadFrame({ actionList: actionList });
      uploadOkCount++;
      if (p && typeof p.then === 'function') {
        p.then(() => { uploadConsecutiveFail = 0; }, (e) => noteUploadFail(e, label));
      } else {
        uploadConsecutiveFail = 0;
      }
      return true;
    } catch (e) {
      noteUploadFail(e, label);
      return false;
    }
  }

  function clearNoFrameRecover() {
    if (noFrameTimer) { clearTimeout(noFrameTimer); noFrameTimer = null; }
  }

  function armNoFrameRecover(round) {
    clearNoFrameRecover();
    noFrameTimer = setTimeout(() => {
      noFrameTimer = null;
      if (receivedFrames > 0 || !gameStart || !inited || !accessInfo) return;
      if (bindFailures.length) return;                 // 监听都没绑上，先靠重绑而不是重连
      if (noFrameRecoverCount >= 1) return;            // 每局只试一次
      if (typeof server.reconnect !== 'function') {
        noFrameErrText = 'reconnect:missing';
        return;
      }
      noFrameRecoverCount++;
      console.warn('[lockstep] 监听已全绑但 0 帧，尝试官方 reconnect 重入帧通道');
      try {
        Promise.resolve(server.reconnect({ accessInfo })).then((res) => {
          reconnectMaxFrameId = (res && res.maxFrameId) || svrFrameIndex;
          reconnecting = true;
          emit('noFrameReconnect', { round, ok: true });
        }).catch((e) => {
          noFrameErrText = String((e && (e.errMsg || e.message)) || e).slice(0, 60);
          console.warn('[lockstep] 零帧重连失败', e);
          emit('noFrameReconnect', { round, ok: false, err: noFrameErrText });
        });
      } catch (e) {
        noFrameErrText = String((e && (e.errMsg || e.message)) || e).slice(0, 60);
        console.warn('[lockstep] 零帧重连抛错', e);
      }
    }, NO_FRAME_RECOVER_MS);
  }
  let bindHandlers = null;   // 监听回调实例表（重绑时复用同一批，避免重复注册）
  const boundNames = {};     // 已成功绑定的监听名（重绑只补失败项，绝不重复绑）
  let serverStarted = false; // 诊断：onGameStart 真正到达（服务端已开局下帧），区别于本地调用过 startGame
  let startErrCode = 0;      // 诊断：startGame 返回的业务码（0=成功，如 4014=状态异常）
  let startCallCount = 0;    // 诊断：startGame 实际调用次数（幂等守卫是否挡住重试）
  let startSkipCount = 0;    // 诊断：因服务端已在下帧而跳过的 startGame 次数
  let startFailText = '';    // 诊断：startGame 被 reject 的原始原因（业务码之外的情况）
  let startAccepted = false; // 诊断：服务端是否已受理本机 startGame
  let alreadyStarted = false; // 服务端已由对端先开局（本机 startGame 被拒 already started）

  /**
   * startGame 被拒但服务端其实已经在开局。
   * startPercent=0 的官方语义是「只要有一个人调用 startGame 服务端就下帧」，所以
   * 两端都调时，**后调的那一端必然拿到 game already started**。这不是失败：
   * 旧代码把它当失败回滚（gameStart=false / 清空帧缓冲 / 停心跳），本机 uploadInput
   * 随即被判「帧同步未连接」而丢输入 —— 这是「对端在动、本机不动」的自伤来源。
   */
  function isAlreadyStarted(msg) {
    return /already\s*started|has\s*started|game\s*is\s*started|started\s*already/i.test(String(msg || ''));
  }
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
  // 队列超时保护：真机上 SDK 的个别调用（尤其 startGame / endGame）可能既不 resolve
  // 也不 reject。一旦卡住，整条串行队列后面的调用全部饿死 —— 表现就是「本地 calls:1
  // 但 startGame 实际没发出去 / 房主画面不动」。这里给每个队列调用套超时，
  // 超时后放行队列并抛错，让上层回滚 + 走有限兜底，而不是永久卡死。
  const SDK_CALL_TIMEOUT_MS = (typeof globalThis !== 'undefined' && globalThis.__SDK_CALL_TIMEOUT_MS__) || 8000;
  let sdkTimeoutCount = 0;   // 诊断：SDK 队列调用超时次数
  let broadcastRecvCount = 0; // 诊断：收到的房间广播次数（验证自己发的广播是否回环）

  function withTimeout(promise, label) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        sdkTimeoutCount++;
        const err = new Error('sdk_timeout:' + (label || 'sdk'));
        err.isSdkTimeout = true;
        console.warn('[lockstep] SDK 调用超时 ' + (label || '') + '（第 ' + sdkTimeoutCount + ' 次）');
        emit('sdkTimeout', { label: label || 'sdk', count: sdkTimeoutCount });
        reject(err);
      }, SDK_CALL_TIMEOUT_MS);
      Promise.resolve(promise).then((v) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(v);
      }, (e) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(e);
      });
    });
  }

  function sdkChain(fn, label) {
    const run = () => withTimeout(Promise.resolve().then(fn), label);
    const next = sdkTail.then(run, run); // 上一步失败也继续，不让队列卡死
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

  function buildHandlers() {
    hSyncFrame = onSyncFrame.bind(null);
    hRoomInfo = (res) => { roomInfo = normalizeRoomInfo(res); emit('roomInfo', roomInfo); };
    // 只有 onGameStart 真正到达，才证明服务端已开局并开始下帧；
    // startGame() 返回成功只是「本地发起」，两者必须区分，否则 recv:0 时诊断会误报 start:1 假象。
    hGameStart = () => { gameStart = true; serverStarted = true; sdkGameEnded = false; stopStartWatchdog(); startHeartbeat(); emit('gameStart'); };
    // 服务端已结束对局：SDK 内部已经执行过 stopLockStep，标记下来防止重复 stop。
    // 同时清掉上一局的开局标志：否则「再来一局」会被 startGame 里的
    // 「服务端已在下帧」短路，新回合根本不会调用 SDK（真机表现：画面完全不动）。
    hGameEnd = () => {
      gameStart = false;
      frameStart = false;
      activeRound = 0;
      sdkGameEnded = true;
      serverStarted = false;
      startAccepted = false;
      alreadyStarted = false;
      hasSetStart = false;
      receivedFrames = 0;
      frames.length = 0;
      stopHeartbeat();
      emit('gameEnd');
    };
    // 官方 onBroadcast 只依赖"收到广播"这一事件本身（demo 里直接 startGame）。
    // 这里做宽松解析，兼容 payload 被平台包成 {data:{msg}} 或直接字符串的情况。
    hBroadcast = (res) => {
      broadcastRecvCount++;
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
    // 【关键修复】逐个独立绑定！
    // 旧实现把 7 个 onXxx 放在同一个 try/catch：只要其中一个在当前平台不存在或抛错，
    // 后面的监听全部静默不绑。真机表现就是「房间服务正常（getRoomInfo 直调可用、
    // mem:2），但 bc:0 / srv:0 / recv:0 —— 广播、onGameStart、帧一个都收不到」，
    // 正好是鸿蒙端「房主完全不动」的形态。
    // 现在每个监听单独 try/catch，失败记入 bindFailures 并在诊断条暴露。
    bindHandlers = [
      ['onSyncFrame', hSyncFrame],
      ['onRoomInfoChange', hRoomInfo],
      ['onGameStart', hGameStart],
      ['onGameEnd', hGameEnd],
      ['onBroadcast', hBroadcast],
      ['onDisconnect', hDisconnect],
      ['onLogout', hLogout],
      ['onLockStepError', hLockError]
    ];
    bindServerEvents();
  }

  /**
   * 绑定（或重绑）尚未成功的监听。
   *
   * 【鸿蒙真机实测】init 阶段绑定时 `onSyncFrame:throw`、`onDisconnect:throw` ——
   * API 存在但调用抛异常（不是 missing）。这说明鸿蒙很可能要求「先 login / 进房间」
   * 之后才能注册帧监听，而不是平台没有帧下行通道。因此绑定失败不能一次定死：
   * login 成功后、createRoom / joinRoom 成功后、startGame 成功后都会调用本函数重试，
   * 只补失败项、已绑定的绝不重复绑（重复注册会导致同一帧被回调多次）。
   *
   * @param {string} reason 触发重绑的时机，仅用于日志/诊断
   * @returns {number} 本次新绑定成功的监听数
   */
  function bindServerEvents(reason) {
    if (!server || !bindHandlers) return 0;
    let newlyBound = 0;
    const stillFailing = [];
    const stillErrors = [];
    bindHandlers.forEach(([name, fn]) => {
      if (boundNames[name]) return; // 已成功绑定过，绝不重复绑
      if (typeof server[name] !== 'function') {
        stillFailing.push(name + ':missing');
        stillErrors.push(name + ':missing');
        console.warn('[lockstep] 监听 API 缺失：' + name + '（当前平台不支持）');
        return;
      }
      try {
        server[name](fn);
        boundNames[name] = true;
        newlyBound++;
      } catch (e) {
        const msg = (e && (e.errMsg || e.message)) || String(e);
        stillFailing.push(name + ':throw');
        stillErrors.push(name + ':throw ' + String(msg).slice(0, 60));
        console.warn('[lockstep] 绑定 ' + name + ' 失败' + (reason ? '（' + reason + '）' : ''), e);
      }
    });
    bindFailures = stillFailing;
    bindErrors = stillErrors;
    if (stillFailing.length) {
      lockStepError = 'bind:' + stillFailing.join(',');
      emit('lockStepError', lockStepError);
    } else if (newlyBound) {
      // 全部绑定成功：清掉之前记下的 bind 错误，避免诊断条一直标红误导
      lockStepError = '';
    }
    if (newlyBound) {
      reboundCount += newlyBound;
      console.log('[lockstep] 监听重绑成功 ' + newlyBound + ' 个' + (reason ? '（' + reason + '）' : ''));
      emit('rebind', { reason: reason || '', count: newlyBound, remaining: stillFailing.slice() });
    }
    return newlyBound;
  }

  /**
   * 开局后持续上传心跳帧。对齐官方 demo：onGameStart 后用 setInterval 每秒 uploadFrame，
   * 让服务端帧循环保持活跃；心跳帧没有方向码(a)，业务 onFrame 会安全忽略，不影响确定性。
   */
  function startHeartbeat() {
    if (heartbeatTimer) return;
    heartbeatTimer = setInterval(() => {
      if (!gameStart) { stopHeartbeat(); return; }
      // 帧监听若仍未绑上（鸿蒙 onSyncFrame:throw 可能是时序相关），每秒再试一次，
      // 只补失败项、已绑定的不重复注册。对局中补绑成功后下一帧即可正常接收。
      if (bindFailures.length) bindServerEvents('heartbeat');
      safeUpload([JSON.stringify({ e: 'HB', id: selfClientId, c: ++heartbeatCount })], 'heartbeat');
    }, 1000);
  }

  function stopHeartbeat() {
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
  }

  function onSyncFrame(res) {
    if (!res) return;
    // 收到真实帧即证明服务端已开局，停掉看门狗避免多余自愈
    stopStartWatchdog();
    clearNoFrameRecover();
    // 关键（对称开局兜底）：startPercent=0 下「任意一名成员 startGame」服务端就会下帧，
    // 另一端即使自己没调过 startGame 也会收到帧。此时必须把本地 gameStart 置真，
    // 否则 uploadInput 会被判成「帧同步未连接」而丢输入 —— 正是「一端不动」的形态。
    if (!gameStart) { gameStart = true; startHeartbeat(); }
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
      // 服务端已由对端先开局（本机拿到 already started）：再补发只会重复被拒，
      // 且补发前的「清空帧缓冲 + gameStart=false」正是把本机弄成不动的原因。
      // 注意只对 already started 抑制；errCode:0 的慢首帧仍需保留补发兜底。
      if (alreadyStarted) {
        console.warn('[lockstep] 服务端已开局但本机仍无帧（bind=' +
          (bindFailures.join(',') || 'none') + '），停止补发');
        emit('startStalled', { round, reason: 'accepted-no-frame' });
        return;
      }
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
        buildHandlers();   // 构建回调并首次绑定（失败的监听会在 login/进房/开局后重绑）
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
        // 鸿蒙实测：init 阶段 onSyncFrame/onDisconnect 注册会 throw，登录后重绑一次
        bindServerEvents('after-login');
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
      return sdkChain(() => Promise.resolve(typeof server.logout === 'function' ? server.logout() : null), 'logout')
        .then(() => sdkChain(() => Promise.resolve(server.login()), 'login'))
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
        // 必须为 false！官方语义：true 时「每个加入房间的人必须授权过用户信息」，
        // 而微信的授权记录随小程序删除一起清空——即使我们已从云数据库恢复了
        // 头像昵称，SDK 仍判定「未授权」并直接报错（提示需要 userprofile）。
        // 房间内头像昵称我们走云端 updateRoomProfile -> app.roomProfiles，
        // memberList 的 isReady/role 不依赖 needUserInfo，关掉它没有任何损失。
        needUserInfo: false
      })), 'createRoom');
      return doCreate().then((res) => {
        const data = (res && res.data) || {};
        accessInfo = data.accessInfo || '';
        selfClientId = data.clientId || 0;
        hostClientId = selfClientId; // 建房者就是帧同步房间 owner
        mySeat = 0; // 房主固定 seat 0
        lockStepError = ''; // 新房间开始，清掉上一局遗留的 SDK 错误
        sdkGameEnded = false;
        bindServerEvents('after-createRoom'); // 进房后重绑（鸿蒙可能要求进房才能注册帧监听）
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
      return sdkChain(() => Promise.resolve(server.joinRoom({ accessInfo: code })), 'joinRoom').then((res) => {
        const data = (res && res.data) || {};
        accessInfo = code;
        selfClientId = data.clientId || 0;
        lockStepError = '';
        bindServerEvents('after-joinRoom'); // 进房后重绑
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
      // 服务端已经在下帧（startPercent=0：对端先调用了 startGame）——本机绝不能再调。
      // 重复调用可能返回「房间状态异常」类错误码，而错误码会把本地已正常的会话回滚，
      // 反而把一端弄成不动。直接采用现状：只认领回合号与心跳，不动帧缓冲。
      //
      // 【注意】这条短路依赖 endGame/onGameEnd 把上一局的 serverStarted/receivedFrames
      // 清干净，否则「再来一局」会被误判成"服务端已在下帧"而跳过 startGame（整局不动）。
      if (serverStarted || frameStart) {
        activeRound = r || activeRound;
        gameStart = true;
        startSkipCount++;
        startHeartbeat();
        console.log('[lockstep] 服务端已开局，跳过重复 startGame round=' + r + ' seat=' + mySeat);
        return Promise.resolve(null);
      }
      // 全新回合（非自愈重发）清零重试计数与自愈标记
      if (r !== lastHealRound) { startRetryCount = 0; lastHealRound = 0; }
      noFrameRecoverCount = 0;   // 每局只允许一次零帧重连
      noFrameErrText = '';
      activeRound = r;
      gameStart = true;
      serverStarted = false; // 新回合等待 onGameStart 到达才置真
      startAccepted = false;
      alreadyStarted = false; // 新回合重新判定，不能沿用上一局的结论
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
      // 上一局是走 endGame 结束的（SDK 内部已 stopLockStep）：官方 API 提供 restart()
      // 专门用于「游戏结束后在同一房间重开」。先 restart 再 startGame，避免新回合
      // 其实开不出帧；restart 不存在/失败时不影响后续 startGame。
      const needRestart = sdkGameEnded && typeof server.restart === 'function';
      const pre = needRestart
        ? sdkChain(() => Promise.resolve(server.restart()), 'restart').then(() => {
          sdkGameEnded = false;
          return null;
        }).catch((e) => {
          console.warn('[lockstep] restart 失败，继续 startGame', e);
          return null;
        })
        : Promise.resolve(null);
      return pre.then(() => sdkChain(() => Promise.resolve(server.startGame()), 'startGame')).then((res) => {
        // 帧通道在开局瞬间才真正建立：这是鸿蒙注册 onSyncFrame 的最后一个时机，
        // 开局成功后立刻补绑一次（已绑定的不会重复绑）。
        bindServerEvents('after-startGame');
        // server.startGame() 可能以 errCode 形式返回业务失败（如 4014：房间状态异常）。
        // 旧代码不检查 errCode，导致本地 gameStart=true、开始心跳，但服务端根本没下帧，
        // 诊断显示 start:1 假象而 recv:0 —— 正是本次「房主画面不动」的误导源头。
        const ec = res && res.errCode !== undefined ? Number(res.errCode) : 0;
        if (ec !== 0) {
          // 服务端已开局（对端先调成功）：不是失败，保持开帧状态等帧即可
          const emsg = (res && (res.errMsg || res.msg)) || '';
          if (isAlreadyStarted(emsg) || isAlreadyStarted(String(ec))) {
            startAccepted = true;
            alreadyStarted = true;
            serverStarted = true;
            startErrCode = 0;
            startHeartbeat();
            emit('startAlreadyStarted', { round: r });
            console.log('[lockstep] 服务端已开局（errCode=' + ec + '），本机保持开帧等帧');
            return res;
          }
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
        startAccepted = true;
        startHeartbeat(); // 本地确认已发起，立即开始心跳（onGameStart 事件到达时会幂等复用）
        // 武装看门狗：若 N ms 内服务端仍未真正下帧，触发会话重建自愈。
        // 收到 onGameStart 或第一帧时会自动解除（见 hGameStart / onSyncFrame）。
        if (!serverStarted && receivedFrames === 0) {
          armStartWatchdog(r);
          armNoFrameRecover(r); // 更慢一档：补发无效时用官方 reconnect 重入帧通道
        }
        console.log('[lockstep] startGame ok round=' + r + ' seat=' + mySeat + ' res=' +
          (res && res.errCode !== undefined ? 'errCode=' + res.errCode : 'ok'));
        return res;
      }).catch((e) => {
        // 关键（真机鸿蒙房主 START FAIL: game already started）：
        // startPercent=0 下对端先调 startGame 成功，服务端已在下帧，本机再调必然被拒。
        // 这【不是失败】——旧代码一律回滚 gameStart=false / 清帧缓冲 / 停心跳，
        // 本机 uploadInput 立刻被判「帧同步未连接」丢输入，正是「队友动、房主不动」的自伤来源。
        // 现在保持开帧状态等帧，只记录留痕。
        const msg = (e && (e.errMsg || e.message)) || String(e);
        if (isAlreadyStarted(msg)) {
          startAccepted = true;
          alreadyStarted = true;
          serverStarted = true;
          startErrCode = 0;
          startFailText = '';
          gameStart = true;
          startHeartbeat();
          bindServerEvents('after-startGame-rejected'); // 对端已开局，帧通道此时应已建立
          armNoFrameRecover(r); // 监听全绑上仍 0 帧 → 8s 后官方 reconnect 兜底一次
          emit('startAlreadyStarted', { round: r, msg });
          console.log('[lockstep] 服务端已开局（' + msg.slice(0, 40) + '），本机保持开帧等帧');
          return null;
        }
        gameStart = false;
        frameStart = false;
        activeRound = 0;
        stopHeartbeat();
        // 关键：reject（不是业务码）也要留痕。真机鸿蒙房主 calls:3 / heal:2 但 err:0、
        // call:0 —— 说明 startGame 是被 reject 的，诊断条却看不出原因。
        startFailText = msg;
        lockStepError = 'startGame:' + msg.slice(0, 40);
        emit('startFail', e);
        emit('lockStepError', lockStepError);
        console.warn('[lockstep] startGame fail', e);
        throw e;
      });
    },

    /** 上传一帧输入：actionList = [{p, a}] */
    uploadInput(seat, dirCode) {
      if (!inited || !gameStart) return false;
      return safeUpload([JSON.stringify({ p: seat, a: dirCode })], 'input');
    },

    /**
     * 房主控制指令：暂停/继续/重置。
     * 只有 seat 0（建房者）能发；带 hostClientId，两端在同一帧校验后执行。
     */
    uploadControl(code) {
      if (!inited || !gameStart || mySeat !== 0) return false;
      return safeUpload(
        [JSON.stringify({ p: 0, id: hostClientId || selfClientId, e: 'CTRL', c: code })], 'control');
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
      // 清掉"上一局"的残留状态：serverStarted/receivedFrames 若留在下一局，
      // 「再来一局」会被当成"服务端已在下帧"而跳过 startGame（整局不动）。
      serverStarted = false;
      startAccepted = false;
      alreadyStarted = false;
      hasSetStart = false;
      receivedFrames = 0;
      frames.length = 0;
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
      return sdkChain(() => Promise.resolve(server.endGame()), 'endGame').then((res) => {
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
      return sdkChain(() => Promise.resolve(server[fn](arg)), fn).then((res) => {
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
        lockStepError, serverStarted, startErrCode, startCallCount, startSkipCount,
        sdkGameEnded, sessionRebuildCount, startRetryCount, isLogout,
        sdkTimeoutCount, broadcastRecvCount,
        bindFailures: bindFailures.slice(), startFailText, startAccepted, alreadyStarted,
        bindErrors: bindErrors.slice(), reboundCount,
        uploadOkCount, uploadFailCount, uploadErrText,
        frameChannelBroken, uploadConsecutiveFail,
        noFrameRecoverCount, noFrameErrText, isLogout, isDisconnect,
        // 诊断：帧缓冲长度 / 是否在重连 / 是否处于"SDK 会话已结束"状态
        bufferedFrames: frames.length, reconnecting, hasSetStart,
        memberCount: ((roomInfo && (roomInfo.memberList || roomInfo.members)) || []).length
      };
    },

    /**
     * 收帧看门狗用：强制再调一次 server.startGame（跳过「服务端已开局」短路）。
     * 服务端确实已在下帧时 SDK 会返回「already started」，本机按已受理处理、继续等帧。
     */
    forceStart(round) {
      const r = Number(round) || 0;
      serverStarted = false;
      frameStart = false;
      hasSetStart = false;
      frames.length = 0;
      console.log('[lockstep] 强制重开 round=' + r + ' seat=' + mySeat);
      return api.startGame(r);
    },

    reset() {
      stopStartWatchdog();
      clearNoFrameRecover();
      uploadConsecutiveFail = 0;
      frameChannelBroken = false; // 新房间重新判定（也可能是 SDK 脏状态，重建后能恢复）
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
      startAccepted = false;
      alreadyStarted = false;
      startCallCount = 0;
      startSkipCount = 0;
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
