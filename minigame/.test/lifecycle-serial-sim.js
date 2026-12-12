/**
 * 房间生命周期串行化回归（真机 bug：房主画面不动 + 重建房间报 stopLockStep）
 *
 * 根因：微信 GameServerManager 底层 UDP 帧同步引擎，endGame 内部触发 stopLockStep。
 * 旧代码在离房时 endGame()/leaveRoom() 都是 fire-and-forget，且立刻 reset()，
 * 三个 SDK 调用互相踩踏。官方社区已知现象：stopLockStep:fail undefined 后，
 * 下一局上传帧要等好几秒才收到（一端画面不动），再建房直接抛
 * Cannot read properties of undefined (reading 'stopLockStep')。
 *
 * 修复断言（用可控 Promise 的 mock server 精确验证调用顺序）：
 * 1. endGame 未 settle 前，leaveRoom / createRoom 都不会打到 SDK；
 * 2. endGame settle 后，leaveRoom 才调用；leaveRoom settle 后才 createRoom；
 * 3. 整体顺序严格为 createRoom → endGame → leaveRoom → createRoom；
 * 4. onLockStepError 被监听并透出到 getState().lockStepError；
 * 5. 新房间建立后清掉旧的 SDK 错误。
 *
 * 运行：node .test/lifecycle-serial-sim.js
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
const src = fs.readFileSync(path.join(ROOT, 'js/net/lockstep.js'), 'utf8');

/** 可手动 settle 的 Promise */
function deferred() {
  let resolve, reject;
  const p = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { p, resolve, reject };
}

function makeServer(log) {
  const gates = {};
  function gated(name, defaultRes) {
    gates[name] = deferred();
    return () => { log.calls.push(name); return gates[name].p.then(() => defaultRes); };
  }
  return {
    gates,
    init() { return Promise.resolve({}); },
    onSyncFrame(fn) { this._syncFrame = fn; }, onRoomInfoChange() {}, onGameStart(fn) { this._gameStart = fn; },
    onGameEnd(fn) { this._gameEnd = fn; },
    onBroadcast() {}, onDisconnect() {},
    onLogout(fn) { this._logout = fn; }, onNetworkChange() {}, onShow() {},
    onLockStepError(fn) { this._lockErr = fn; },
    createRoom: gated('createRoom', { data: { accessInfo: 'ACC1', clientId: 1001 } }),
    joinRoom() { log.calls.push('joinRoom'); return Promise.resolve({ data: { clientId: 1002 } }); },
    getRoomInfo() { return Promise.resolve({ data: { roomInfo: { memberList: [], roomState: 0 } } }); },
    updateReadyStatus() { return Promise.resolve({}); },
    getLastRoomInfo() { return Promise.resolve({}); },
    startGame() { log.calls.push('startGame'); return Promise.resolve({ errCode: 0 }); },
    // 官方 API：游戏结束后在同一房间重开帧同步
    restart() { log.calls.push('restart'); return Promise.resolve({ errCode: 0 }); },
    uploadFrame() {}, broadcastInRoom() {},
    endGame: gated('endGame', {}),
    logout() { log.calls.push('logout'); return Promise.resolve({}); },
    login() { log.calls.push('login'); return Promise.resolve({}); },
    memberLeaveRoom() { log.calls.push('memberLeaveRoom'); return Promise.resolve({}); },
    ownerLeaveRoom: gated('ownerLeaveRoom', {}),
    offSyncFrame() {}, offRoomInfoChange() {}, offGameStart() {}, offGameEnd() {},
    offBroadcast() {}, offDisconnect() {}, offLogout() {},
    offLockStepError() {}
  };
}

function makeClient(server, extraGlobals) {
  const sandbox = {
    module: { exports: {} }, exports: {}, console,
    wx: { getGameServerManager() { return server; } },
    setInterval, clearInterval, setTimeout, clearTimeout,
    // 测试统一缩短看门狗，避免默认 3s 定时器拖住进程退出
    __START_WATCHDOG_MS__: 20
  };
  Object.assign(sandbox, extraGlobals || {});
  // globalThis 在 vm context 里指向 sandbox 自身，把看门狗时长注入进去
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: 'lockstep.js' });
  return sandbox.module.exports.createLockstep();
}

/** 等待若干毫秒（用于看门狗定时自愈测试） */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** 让 Promise 链（sdkChain/withTimeout）跑完几轮微任务 */
async function flushTicks() { for (let i = 0; i < 8; i++) await sleep(0); }

async function main() {
  console.log('[1] 生命周期严格串行：createRoom → endGame → leaveRoom → createRoom');
  const log = { calls: [] };
  const server = makeServer(log);
  const ls = makeClient(server);
  let errEvents = [];
  ls.on('lockStepError', (m) => errEvents.push(m));
  await ls.init();

  // 第一次建房：createRoom 被 gate 卡住
  const pCreate1 = ls.createRoom();
  await Promise.resolve(); await Promise.resolve();
  ok(log.calls.indexOf('createRoom') === 0, '第一次 createRoom 已发起');
  server.gates.createRoom.resolve();
  await pCreate1;
  ok(ls.getState().accessInfo === 'ACC1', '建房成功拿到 accessInfo');

  // 结束 + 离房 + 再建房：连续发起，不等待
  const pEnd = ls.endGame();
  const pLeave = ls.leaveRoom('host');
  const pCreate2 = ls.createRoom();
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  // 只有 endGame 真正打到了 SDK，leave/create 仍在队列里等
  ok(log.calls.filter((c) => c === 'endGame').length === 1, 'endGame 已打到 SDK');
  ok(log.calls.indexOf('ownerLeaveRoom') === -1, 'endGame 未落地前 leaveRoom 不打到 SDK');
  ok(log.calls.filter((c) => c === 'createRoom').length === 1, 'endGame 未落地前第二次 createRoom 不打到 SDK');

  // endGame 落地 → leaveRoom 才上
  server.gates.endGame.resolve();
  await pEnd;
  await Promise.resolve(); await Promise.resolve();
  ok(log.calls.indexOf('ownerLeaveRoom') >= 0, 'endGame 落地后 leaveRoom 才调用');
  ok(log.calls.filter((c) => c === 'createRoom').length === 1, 'leaveRoom 未落地前 createRoom 仍不打到 SDK');

  // leaveRoom 落地 → 第二次 createRoom 才上
  server.gates.ownerLeaveRoom.resolve();
  await pLeave;
  await Promise.resolve(); await Promise.resolve();
  ok(log.calls.filter((c) => c === 'createRoom').length === 2, 'leaveRoom 落地后第二次 createRoom 才调用');
  server.gates.createRoom.resolve();
  await pCreate2;

  // 精确顺序断言：去掉重复堆积后，关键节点顺序正确
  const seq = log.calls.filter((c, i) => log.calls.indexOf(c) === i);
  ok(seq.indexOf('createRoom') < seq.indexOf('endGame'), 'createRoom 在 endGame 之前');
  ok(seq.indexOf('endGame') < seq.indexOf('ownerLeaveRoom'), 'endGame 在 ownerLeaveRoom 之前');
  ok(seq.indexOf('ownerLeaveRoom') < log.calls.lastIndexOf('createRoom'), 'ownerLeaveRoom 在重建 createRoom 之前');
  console.log('  实际调用序列:', log.calls.join(' → '));

  console.log('[2] onLockStepError 监听 + 状态暴露 + 新房清错误');
  const log2 = { calls: [] };
  const server2 = makeServer(log2);
  const ls2 = makeClient(server2);
  await ls2.init();
  // 模拟 SDK 抛出 stopLockStep:fail undefined
  server2._lockErr && server2._lockErr('GameServerManager.stopLockStep:fail undefined');
  ok(/stopLockStep/.test(ls2.getState().lockStepError), 'SDK 错误进入 getState().lockStepError');
  ok(errEvents.length === 0, '本用例不共享上一客户端事件（隔离验证）');

  let got = null;
  ls2.on('lockStepError', (m) => { got = m; });
  server2._lockErr && server2._lockErr({ errMsg: 'stopLockStep:fail undefined' });
  ok(!!got && /stopLockStep/.test(got), 'lockStepError 事件透出给业务层');

  // 新建房间后旧的 SDK 错误被清掉
  const pC = ls2.createRoom();
  await Promise.resolve(); await Promise.resolve();
  server2.gates.createRoom.resolve();
  await pC;
  ok(ls2.getState().lockStepError === '', '新房间建立后清掉旧 SDK 错误');

  console.log('[3] startGame errCode 非 0 时回滚本地标志，不制造 start:1 假象');
  const log3 = { calls: [] };
  const server3 = makeServer(log3);
  // 覆盖 startGame 返回 4014（房间状态异常）
  server3.startGame = () => { log3.calls.push('startGame'); return Promise.resolve({ errCode: 4014 }); };
  // 提供 onGameStart 触发器以便验证 serverStarted
  server3._fireStart && (server3._fireStart = server3._fireStart);
  const ls3 = makeClient(server3);
  let startFailMsg = '';
  ls3.on('startFail', (m) => { startFailMsg = m; });
  await ls3.init();
  const pC3 = ls3.createRoom(); // 先发起，不 await
  await Promise.resolve(); await Promise.resolve();
  server3.gates.createRoom.resolve();
  await pC3;
  await ls3.startGame(1);
  const st3 = ls3.getState();
  ok(st3.gameStart === false, 'startGame 返回 4014 后 gameStart 回滚为 false');
  ok(st3.startErrCode === 4014, 'startErrCode 记录 4014');
  ok(st3.serverStarted === false, 'serverStarted 未到达保持 false');
  ok(/4014/.test(startFailMsg), 'startFail 事件携带错误码');
  ok(st3.startCallCount === 1, 'startCallCount 记录调用次数');

  console.log('[4] endGame 幂等：onGameEnd 已 stop 后不再重复 stop（本次重建报错根因）');
  const log4 = { calls: [] };
  const server4 = makeServer(log4);
  const ls4 = makeClient(server4);
  await ls4.init();
  const pC4 = ls4.createRoom();
  await Promise.resolve(); await Promise.resolve();
  server4.gates.createRoom.resolve();
  await pC4;
  ok(ls4.getState().sdkGameEnded === false, '建房后 sdkGameEnded=false（可对局）');
  // 模拟服务端 onGameEnd 回调：SDK 内部已执行 stopLockStep
  server4._gameEnd && server4._gameEnd();
  ok(ls4.getState().sdkGameEnded === true, 'onGameEnd 后 sdkGameEnded=true');
  // 业务层 onGameOver 再调 endGame（旧代码会二次 stop）
  await ls4.endGame();
  ok(log4.calls.filter((c) => c === 'endGame').length === 0,
    'onGameEnd 后 endGame() 不再打到 SDK，杜绝二次 stopLockStep');
  // 再调一次仍不重复
  await ls4.endGame();
  ok(log4.calls.filter((c) => c === 'endGame').length === 0, '重复 endGame() 始终幂等');

  console.log('[5] createRoom 命中 SDK 脏状态时自动 logout→login 重建会话并重试');
  const log5 = { calls: [] };
  const server5 = makeServer(log5);
  // 让第一次 createRoom 抛 stopLockStep 错误，第二次成功
  let createAttempt = 0;
  server5.createRoom = () => {
    log5.calls.push('createRoom');
    createAttempt++;
    if (createAttempt === 1) {
      return Promise.reject(new Error('Cannot read properties of undefined (reading stopLockStep)'));
    }
    return Promise.resolve({ data: { accessInfo: 'ACC5', clientId: 5001 } });
  };
  const ls5 = makeClient(server5);
  let rebuilt = false;
  ls5.on('sessionRebuilt', () => { rebuilt = true; });
  await ls5.init();
  const r5 = await ls5.createRoom();
  ok(createAttempt === 2, '建房失败后自动重试了第二次');
  ok(log5.calls.indexOf('logout') >= 0 && log5.calls.indexOf('login') >= 0,
    '重试前执行了 logout + login 会话重建');
  ok(log5.calls.indexOf('logout') < log5.calls.lastIndexOf('createRoom'),
    '会话重建发生在重试建房之前');
  ok(r5 && r5.recovered === true, '自愈成功的建房返回 recovered 标记');
  ok(rebuilt === true, 'sessionRebuilt 事件已发出');
  ok(ls5.getState().sessionRebuildCount === 1, 'sessionRebuildCount 记录 1 次重建');
  ok(ls5.getState().lockStepError === '', '自愈成功后清掉 SDK 错误');
  ok(ls5.getState().accessInfo === 'ACC5', '自愈后拿到新房间 accessInfo');

  console.log('[6] 非 SDK 脏状态的建房失败不触发会话重建，直接抛出');
  const log6 = { calls: [] };
  const server6 = makeServer(log6);
  server6.createRoom = () => { log6.calls.push('createRoom'); return Promise.reject(new Error('network timeout')); };
  const ls6 = makeClient(server6);
  await ls6.init();
  let thrown6 = false;
  try { await ls6.createRoom(); } catch (e) { thrown6 = true; }
  ok(thrown6, '普通网络错误直接抛出');
  ok(log6.calls.indexOf('logout') === -1, '普通错误不触发会话重建');
  ok(log6.calls.filter((c) => c === 'createRoom').length === 1, '普通错误不重试建房');

  console.log('[7] 开局看门狗：startGame 成功但服务端不下帧 → 温和补发（绝不 logout）');
  const log7 = { calls: [] };
  const server7 = makeServer(log7);
  // 覆盖 startGame 计数（gated createRoom 用默认即可）
  server7.startGame = () => { log7.calls.push('startGame'); return Promise.resolve({ errCode: 0 }); };
  const ls7 = makeClient(server7, { __START_WATCHDOG_MS__: 20 });
  let healEvents = 0;
  ls7.on('startSelfHeal', () => { healEvents++; });
  await ls7.init();
  const pC7 = ls7.createRoom();
  await Promise.resolve(); await Promise.resolve();
  server7.gates.createRoom.resolve();
  await pC7;
  // 开一局：startGame 返回成功但永不触发 onGameStart / onSyncFrame
  await ls7.startGame(1);
  ok(log7.calls.filter((c) => c === 'startGame').length === 1, '首次 startGame 调用一次');
  // 等待看门狗触发（20ms * 2 次余量）
  await sleep(90);
  ok(healEvents >= 1, '无帧时触发了开局补发事件');
  ok(log7.calls.filter((c) => c === 'startGame').length >= 2, '补发后重新调用了 startGame（绕过幂等守卫）');
  // 本轮根因回归：开局补发绝不能 logout/login。logout 会把本机踢出帧同步房间，
  // 正是「队友动、房主不动」的直接制造者。会话重建只留给 createRoom 脏状态场景。
  ok(log7.calls.indexOf('logout') === -1, '开局补发不触发 logout（保持帧同步连接，杜绝一端不动）');
  ok(log7.calls.indexOf('login') === -1, '开局补发不触发 login（会话完好，无需重建）');
  ok(ls7.getState().startRetryCount >= 1, 'startRetryCount 记录补发次数');
  ls7.reset(); // 停掉心跳定时器，让测试进程能退出

  console.log('[8] onLogout 后自动 login 重连（官方要求，旧代码只标记不重连）');
  const log8 = { calls: [] };
  const server8 = makeServer(log8);
  const ls8 = makeClient(server8);
  await ls8.init();
  ok(typeof server8._logout === 'function', 'onLogout 回调已注册');
  const loginBefore = log8.calls.filter((c) => c === 'login').length;
  // 无 accessInfo（未建房）时触发 onLogout：官方要求只 login 重连回服务器
  server8._logout && server8._logout();
  await sleep(5);
  const loginAfter = log8.calls.filter((c) => c === 'login').length;
  ok(loginAfter > loginBefore, 'onLogout 后自动调用了 login 重连（无房间也可重连）');
  ok(ls8.getState().isLogout === false, '重连成功后 isLogout 复位');

  console.log('[9] 收到帧后看门狗解除，不再误触发自愈');
  const log9 = { calls: [] };
  const server9 = makeServer(log9);
  server9.startGame = () => { log9.calls.push('startGame'); return Promise.resolve({ errCode: 0 }); };
  const ls9 = makeClient(server9, { __START_WATCHDOG_MS__: 30 });
  let heal9 = 0;
  ls9.on('startSelfHeal', () => { heal9++; });
  await ls9.init();
  const pC9 = ls9.createRoom();
  await Promise.resolve(); await Promise.resolve();
  server9.gates.createRoom.resolve();
  await pC9;
  await ls9.startGame(1);
  // 模拟服务端立刻下帧（触发 onSyncFrame → 停看门狗）
  server9._syncFrame && server9._syncFrame({ frameId: 1, actionList: [] });
  await sleep(80);
  ok(heal9 === 0, '收到帧后看门狗不再触发自愈');
  ok(log9.calls.filter((c) => c === 'startGame').length === 1, '开局成功后不重复 startGame');
  ls9.reset(); // 停掉心跳定时器

  console.log('[10] SDK 队列调用超时：既不 resolve 也不 reject 时放行队列，不卡死后续调用');
  const log10 = { calls: [] };
  const server10 = makeServer(log10);
  // startGame 永不 settle（真机「本地 calls:1 但服务端没开局」的形态）
  server10.startGame = () => { log10.calls.push('startGame'); return new Promise(() => {}); };
  const ls10 = makeClient(server10, { __START_WATCHDOG_MS__: 5000, __SDK_CALL_TIMEOUT_MS__: 40 });
  let timeoutEvents = 0;
  let startFail10 = 0;
  ls10.on('sdkTimeout', () => { timeoutEvents++; });
  ls10.on('startFail', () => { startFail10++; });
  await ls10.init();
  const pC10 = ls10.createRoom();
  await Promise.resolve(); await Promise.resolve();
  server10.gates.createRoom.resolve();
  await pC10;
  let thrown10 = false;
  try { await ls10.startGame(1); } catch (e) { thrown10 = true; }
  ok(thrown10, 'startGame 超时后抛出，触发上层回滚与兜底');
  ok(timeoutEvents === 1, 'sdkTimeout 事件发出一次');
  ok(ls10.getState().sdkTimeoutCount === 1, 'sdkTimeoutCount 记录 1 次');
  ok(startFail10 === 1, '超时同样触发 startFail（本地开帧标志回滚）');
  ok(ls10.getState().gameStart === false, '超时后 gameStart 回滚为 false，不留假象');
  // 关键：队列没有被卡死，后续生命周期调用仍能打到 SDK
  await ls10.endGame();
  ok(log10.calls.indexOf('endGame') >= 0, '超时放行后队列后续调用仍能打到 SDK');
  ls10.reset();

  console.log('[11] 对端先开帧：本机没调过 startGame 也能收帧并上传输入（对称开局兜底）');
  const log11 = { calls: [] };
  const server11 = makeServer(log11);
  const ls11 = makeClient(server11);
  await ls11.init();
  const pC11 = ls11.createRoom();
  await Promise.resolve(); await Promise.resolve();
  server11.gates.createRoom.resolve();
  await pC11;
  ok(ls11.getState().gameStart === false, '初始未开帧');
  let uploaded11 = 0;
  server11.uploadFrame = () => { uploaded11++; };
  ok(ls11.uploadInput(0, 1) === false, '未开帧时上传输入被拒');
  // startPercent=0：队友先 startGame，服务端直接下帧，房主收到帧
  server11._syncFrame && server11._syncFrame({ frameId: 1, actionList: [] });
  ok(ls11.getState().gameStart === true, '收到帧即视为服务端已开局，gameStart 置真');
  ok(ls11.uploadInput(0, 1) === true && uploaded11 === 1, '收帧后本机可正常上传输入');
  ls11.reset();

  console.log('[12] 广播计数：onBroadcast 累计 broadcastRecvCount（验证自己发的 START 是否回环）');
  const log12 = { calls: [] };
  const server12 = makeServer(log12);
  let bcHandler = null;
  server12.onBroadcast = (fn) => { bcHandler = fn; };
  const ls12 = makeClient(server12);
  await ls12.init();
  ok(ls12.getState().broadcastRecvCount === 0, '初始广播计数为 0');
  bcHandler && bcHandler({ msg: 'START', round: 3 });
  ok(ls12.getState().broadcastRecvCount === 1, '收到广播后计数 +1');
  let got12 = null;
  ls12.on('broadcast', (p) => { got12 = p; });
  bcHandler && bcHandler({ msg: 'START', round: 5 });
  ok(ls12.getState().broadcastRecvCount === 2, '第二次广播计数 +1');
  ok(got12 && got12.msg === 'START' && Number(got12.round) === 5, '广播 payload 带回合号透出');

  console.log('[13] 服务端已在下帧时跳过重复 startGame（不把正常会话回滚成「一端不动」）');
  const log13 = { calls: [] };
  const server13 = makeServer(log13);
  let startCalls13 = 0;
  server13.startGame = () => { startCalls13++; log13.calls.push('startGame'); return Promise.resolve({ errCode: 4014 }); };
  const ls13 = makeClient(server13);
  await ls13.init();
  const pC13 = ls13.createRoom();
  await Promise.resolve(); await Promise.resolve();
  server13.gates.createRoom.resolve();
  await pC13;
  // 对端先开帧：本机收到服务端帧
  server13._syncFrame && server13._syncFrame({ frameId: 1, actionList: [] });
  server13._syncFrame && server13._syncFrame({ frameId: 2, actionList: [] });
  server13._syncFrame && server13._syncFrame({ frameId: 3, actionList: [] });
  ok(ls13.getState().frameStart === true, '对端开帧后本机帧缓冲已就绪');
  await ls13.startGame(1); // 本机此时才收到 START 广播，想调 startGame
  ok(startCalls13 === 0, '服务端已在下帧 → 不再调用 server.startGame');
  ok(ls13.getState().gameStart === true, '本机保持开帧状态（未被错误码回滚）');
  ok(ls13.getState().startSkipCount === 1, 'startSkipCount 记录跳过次数');
  ls13.reset();

  console.log('[14] 监听逐个独立绑定：某个 onXxx 缺失/抛错，绝不连累其他监听');
  // 真机鸿蒙房主：mem:2（房间服务通）但 bc:0/srv:0/recv:0（下行事件全灭）。
  // 旧实现把 7 个 onXxx 放在同一个 try/catch，任一抛错后面全部不绑。
  const log14 = { calls: [] };
  const server14 = makeServer(log14);
  let sync14 = null, bc14 = null, start14 = null;
  server14.onSyncFrame = (fn) => { sync14 = fn; };
  server14.onGameStart = (fn) => { start14 = fn; };
  server14.onBroadcast = (fn) => { bc14 = fn; };
  // 模拟平台差异：onRoomInfoChange 缺失、onGameEnd 抛错
  delete server14.onRoomInfoChange;
  server14.onGameEnd = () => { throw new Error('not supported on this platform'); };
  const ls14 = makeClient(server14);
  const errs14 = [];
  ls14.on('lockStepError', (m) => errs14.push(m));
  await ls14.init();
  const st14 = ls14.getState();
  ok(typeof sync14 === 'function', 'onSyncFrame 仍绑定成功（前一个监听不受影响）');
  ok(typeof bc14 === 'function', 'onBroadcast 仍绑定成功（缺失/抛错的监听不连累它）');
  ok(typeof start14 === 'function', 'onGameStart 仍绑定成功');
  ok(st14.bindFailures.indexOf('onRoomInfoChange:missing') >= 0, 'bindFailures 记录缺失的 API');
  ok(st14.bindFailures.indexOf('onGameEnd:throw') >= 0, 'bindFailures 记录抛错的 API');
  ok(errs14.some((m) => /bind:/.test(m)), '绑定失败通过 lockStepError 事件透出');
  // 绑定成功的监听功能正常：帧能收、广播能收
  sync14({ frameId: 1, actionList: [] });
  sync14({ frameId: 2, actionList: [] });
  sync14({ frameId: 3, actionList: [] });
  ok(ls14.getState().receivedFrames === 3, '绑定成功后帧回调正常工作');
  bc14({ msg: 'START', round: 7 });
  ok(ls14.getState().broadcastRecvCount === 1, '绑定成功后广播回调正常工作');
  ls14.reset(); // 收帧会启动心跳定时器，必须复位否则进程不退出

  console.log('[15] startGame 被 reject 时留痕（业务码 err 为 0 时唯一线索）');
  const log15 = { calls: [] };
  const server15 = makeServer(log15);
  server15.startGame = () => Promise.reject(new Error('game is not started'));
  const ls15 = makeClient(server15);
  await ls15.init();
  const pC15 = ls15.createRoom();
  await Promise.resolve(); await Promise.resolve();
  server15.gates.createRoom.resolve();
  await pC15;
  await ls15.startGame(1).catch(() => {});
  const st15 = ls15.getState();
  ok(st15.gameStart === false, 'startGame 被 reject 后本地开帧标志回滚');
  ok(/game is not started/.test(st15.startFailText), 'startFailText 记录 reject 原始原因');
  ok(/startGame:/.test(st15.lockStepError), 'lockStepError 同步透出 startGame 失败');
  ls15.reset();

  console.log('[16] startGame 被拒「game already started」= 服务端已开局，绝不能回滚（房主不动自伤根因）');
  const log16 = { calls: [] };
  const server16 = makeServer(log16);
  // 真机鸿蒙房主实测：START FAIL: game already started
  server16.startGame = () => Promise.reject(new Error('game already started'));
  const ls16 = makeClient(server16);
  await ls16.init();
  const pC16 = ls16.createRoom();
  await Promise.resolve(); await Promise.resolve();
  server16.gates.createRoom.resolve();
  await pC16;
  const already16 = [];
  ls16.on('startAlreadyStarted', (d) => already16.push(d));
  let thrown16 = false;
  try { await ls16.startGame(1); } catch (e) { thrown16 = true; }
  const st16 = ls16.getState();
  ok(!thrown16, 'already started 不向上抛错（上层不再弹「帧同步启动失败」）');
  ok(st16.gameStart === true, 'already started 后保持开帧状态（uploadInput 不被判未连接）');
  ok(st16.serverStarted === true, 'already started 视为服务端已开局（看门狗不再补发）');
  ok(st16.startAccepted === true, 'startAccepted 标记服务端已受理');
  ok(already16.length === 1, '抛出 startAlreadyStarted 事件供上层识别');
  ok(st16.startFailText === '', 'already started 不写入 startFailText（不是失败）');
  ls16.reset();

  console.log('[17] 平台缺 onSyncFrame 时补发被抑制（不再清空帧缓冲把本机弄成不动）');
  const log17 = { calls: [] };
  const server17 = makeServer(log17);
  server17.startGame = () => Promise.reject(new Error('game already started'));
  delete server17.onSyncFrame; // 模拟鸿蒙无帧下行通道
  const ls17 = makeClient(server17);
  await ls17.init();
  ok(ls17.getState().bindFailures.indexOf('onSyncFrame:missing') >= 0,
    'onSyncFrame 缺失被记录（诊断条 BIND FAIL 可直接看到）');
  const pC17 = ls17.createRoom();
  await Promise.resolve(); await Promise.resolve();
  server17.gates.createRoom.resolve();
  await pC17;
  await ls17.startGame(1);
  const stalled17 = [];
  ls17.on('startStalled', (d) => stalled17.push(d));
  await new Promise((r) => setTimeout(r, 60));
  const st17 = ls17.getState();
  ok(st17.gameStart === true, '服务端已受理后看门狗不再清空开帧状态');
  ok(st17.startRetryCount === 0, '服务端已受理后不再补发 startGame');
  ls17.reset();

  console.log('[18] 鸿蒙形态：init 阶段 onSyncFrame 注册 throw，登录/进房/开局后重绑成功');
  // 真机鸿蒙房主实测：BIND FAIL: onSyncFrame:throw onDisconnect:throw（API 存在但抛异常）。
  // 若是「先 login / 进房间才能注册帧监听」，重绑机制应当能把它救回来。
  const log18 = { calls: [] };
  const server18 = makeServer(log18);
  let inRoom18 = false;
  let sync18 = null, bindTry18 = 0, disconnectTries18 = 0;
  server18.onSyncFrame = (fn) => {
    bindTry18++;
    if (!inRoom18) throw new Error('lockstep engine not ready');
    sync18 = fn;
  };
  server18.onDisconnect = () => { disconnectTries18++; throw new Error('lockstep engine not ready'); };
  const ls18 = makeClient(server18);
  await ls18.init();
  ok(ls18.getState().bindFailures.indexOf('onSyncFrame:throw') >= 0, 'init 阶段抛错被记录');
  ok(/lockstep engine not ready/.test(ls18.getState().bindErrors.join(' ')), 'bindErrors 记录抛错原文');
  await ls18.login();
  ok(sync18 === null, '未进房时重绑仍失败（符合鸿蒙时序假设）');
  inRoom18 = true;
  const pC18 = ls18.createRoom();
  await Promise.resolve(); await Promise.resolve();
  server18.gates.createRoom.resolve();
  await pC18;
  ok(typeof sync18 === 'function', '进房后 onSyncFrame 重绑成功（帧通道恢复）');
  ok(ls18.getState().bindFailures.indexOf('onSyncFrame:throw') < 0, 'bindFailures 中 onSyncFrame 已移除');
  ok(ls18.getState().reboundCount >= 1, 'reboundCount 记录重绑成功数');
  const triesAfterRoom18 = bindTry18;
  await ls18.startGame(1);
  ok(bindTry18 === triesAfterRoom18, '已绑定的监听绝不重复注册（避免同一帧回调多次）');
  sync18({ frameId: 1, actionList: [] });
  sync18({ frameId: 2, actionList: [] });
  sync18({ frameId: 3, actionList: [] });
  ok(ls18.getState().receivedFrames === 3, '重绑后帧回调正常工作（房主能收到帧）');
  ls18.reset();

  console.log('[19] 上行诊断：uploadFrame 抛错/reject 都要留痕（鸿蒙可能连上行都不通）');
  const log19 = { calls: [] };
  const server19 = makeServer(log19);
  server19.uploadFrame = () => { throw new Error('uploadFrame not supported'); };
  const ls19 = makeClient(server19);
  await ls19.init();
  const pC19 = ls19.createRoom();
  await Promise.resolve(); await Promise.resolve();
  server19.gates.createRoom.resolve();
  await pC19;
  await ls19.startGame(1);
  ok(ls19.uploadInput(0, 1) === false, 'uploadFrame 抛错时 uploadInput 返回 false');
  const st19 = ls19.getState();
  ok(st19.uploadFailCount >= 1, 'uploadFailCount 记录上行失败次数');
  ok(/uploadFrame not supported/.test(st19.uploadErrText), 'uploadErrText 记录上行失败原文');
  // Promise reject 也要留痕（旧实现只 catch 同步异常，reject 完全静默）
  const server19b = makeServer({ calls: [] });
  server19b.uploadFrame = () => Promise.reject(new Error('udp send failed'));
  const ls19b = makeClient(server19b);
  await ls19b.init();
  const pC19b = ls19b.createRoom();
  await Promise.resolve(); await Promise.resolve();
  server19b.gates.createRoom.resolve();
  await pC19b;
  await ls19b.startGame(1);
  ls19b.uploadInput(0, 1);
  await Promise.resolve(); await Promise.resolve();
  ok(/udp send failed/.test(ls19b.getState().uploadErrText), 'uploadFrame 返回 rejected Promise 同样留痕');
  ls19.reset(); ls19b.reset();

  console.log('[20] 零帧兜底：监听全绑 + 服务端已受理却 0 帧 → 官方 reconnect 重入帧通道（每局一次）');
  const log20 = { calls: [] };
  const server20 = makeServer(log20);
  let reconnectCalls20 = 0;
  server20.reconnect = (arg) => {
    reconnectCalls20++;
    log20.calls.push('reconnect');
    return Promise.resolve({ maxFrameId: 5 });
  };
  const ls20 = makeClient(server20, { __NO_FRAME_RECOVER_MS__: 30 });
  await ls20.init();
  const pC20 = ls20.createRoom();
  await Promise.resolve(); await Promise.resolve();
  server20.gates.createRoom.resolve();
  await pC20;
  await ls20.startGame(1);
  await sleep(120);
  ok(reconnectCalls20 === 1, '零帧时调用了一次官方 reconnect');
  ok(ls20.getState().noFrameRecoverCount === 1, 'noFrameRecoverCount 记录重连次数');
  ls20.reset();

  console.log('[21] 帧通道整体不可用：连续 3 次上传以 SDK 内部 undefined 失败 → frameChannelBroken');
  const log21 = { calls: [] };
  const server21 = makeServer(log21);
  server21.uploadFrame = () => {
    throw new Error("Cannot read properties of undefined (reading 'uploadFrame')");
  };
  const ls21 = makeClient(server21);
  const broken21 = [];
  ls21.on('frameChannelBroken', (d) => broken21.push(d));
  await ls21.init();
  const pC21 = ls21.createRoom();
  await Promise.resolve(); await Promise.resolve();
  server21.gates.createRoom.resolve();
  await pC21;
  await ls21.startGame(1);
  ls21.uploadInput(0, 1);
  ok(ls21.getState().frameChannelBroken === false, '单次失败不急着判定（可能是瞬时脏状态）');
  ls21.uploadInput(0, 1);
  ls21.uploadInput(0, 1);
  ok(ls21.getState().frameChannelBroken === true, '连续 3 次 SDK 内部 undefined 失败 → 判定帧通道不可用');
  ok(broken21.length === 1, '抛出 frameChannelBroken 事件供上层提示用户');
  ok(/Cannot read properties of undefined/.test(broken21[0].err), '事件带上原始错误');
  ls21.reset();
  ok(ls21.getState().frameChannelBroken === false, 'reset 后重新判定（新房间可能恢复）');

  console.log('\n[22] 再来一局：round 2 必须真的调用 startGame（旧 bug：被"服务端已开局"短路）');
  const log22 = { calls: [] };
  const server22 = makeServer(log22);
  const ls22 = makeClient(server22, {});
  ls22.init();
  await ls22.login();
  const pCreate22 = ls22.createRoom();
  await flushTicks();
  server22.gates.createRoom.resolve();
  await pCreate22;
  ls22.startGame(1);
  await flushTicks();
  // 模拟服务端真的开局并下帧（serverStarted / receivedFrames 被打上）
  if (server22._gameStart) server22._gameStart();
  if (server22._syncFrame) {
    server22._syncFrame({ frameId: 1, actionList: [] });
    server22._syncFrame({ frameId: 2, actionList: [] });
    server22._syncFrame({ frameId: 3, actionList: [] });
  }
  const st1 = ls22.getState();
  ok(st1.serverStarted === true && st1.receivedFrames >= 3, '第一局：已开局且收到帧');

  const pEnd22 = ls22.endGame();
  await flushTicks();
  server22.gates.endGame.resolve();
  await pEnd22;
  const st2 = ls22.getState();
  ok(st2.serverStarted === false && st2.receivedFrames === 0 && st2.bufferedFrames === 0,
    'endGame 清掉上一局的 srv/recv/帧缓冲（否则下一局被误判成"已在下帧"）');

  const beforeStart = log22.calls.filter((c) => c === 'startGame').length;
  ls22.startGame(2);
  await flushTicks();
  const afterStart = log22.calls.filter((c) => c === 'startGame').length;
  ok(afterStart >= beforeStart + 1, '再来一局（round 2）真的调用了 SDK startGame');
  ok(ls22.getState().startSkipCount === 0, '没有被"服务端已开局"短路（skip 计数不增长）');
  const rsIdx = log22.calls.indexOf('restart');
  const sgIdx = log22.calls.lastIndexOf('startGame');
  ok(rsIdx >= 0 && rsIdx < sgIdx, '上局是 endGame 结束的：先 restart 再 startGame');
  ls22.destroy();   // 清掉心跳/看门狗定时器，避免测试进程挂住

  console.log('\n全部通过：' + pass + ' 项断言');
}

main().catch((e) => { console.error(e); process.exit(1); });
