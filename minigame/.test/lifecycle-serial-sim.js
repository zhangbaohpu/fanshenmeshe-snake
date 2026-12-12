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
    onSyncFrame(fn) { this._syncFrame = fn; }, onRoomInfoChange() {}, onGameStart() {},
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

  console.log('\n全部通过：' + pass + ' 项断言');
}

main().catch((e) => { console.error(e); process.exit(1); });
