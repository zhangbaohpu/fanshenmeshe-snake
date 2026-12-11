/**
 * 开局帧驱动回归（真机 bug：双方都点准备、房主点开始后两端都不动）
 *
 * 根因：建房 startPercent=0，官方语义是「只要有一个人调用 startGame 服务端就下帧」。
 * 房主点开始即可自己开帧，不必等队友。之前房主把 startFramesForRound 排在
 * `await broadcastStart()` 之后，真机广播 Promise 延迟/失败时房主永远不开帧 -> 都不动。
 * 队友端此前也会先 await 云函数才 startGame，延迟大甚至拿不到回合号直接 return。
 *
 * 修复断言：
 * 1. 房主广播 START 携带 round（payload 整体透传）；
 * 2. 队友解析 broadcast 的 round，无需云函数往返；
 * 3. startGame 成功后启动心跳上传维持帧节奏；
 * 4. 收到帧累计，达到缓冲阈值后 frameStart=true，update 能持续消费帧。
 *
 * 运行：node .test/frame-start-sim.js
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

function makeServer(log) {
  return {
    init() { return Promise.resolve({}); },
    onSyncFrame() {}, onRoomInfoChange() {}, onGameStart() {}, onGameEnd() {},
    onBroadcast() {}, onDisconnect() {}, onLogout() {}, onNetworkChange() {}, onShow() {},
    createRoom() { return Promise.resolve({ data: { accessInfo: 'ACC', clientId: 1001 } }); },
    joinRoom() { return Promise.resolve({ data: { clientId: 1002 } }); },
    getRoomInfo() { return Promise.resolve({ data: { roomInfo: { memberList: [], roomState: 0 } } }); },
    updateReadyStatus() { return Promise.resolve({}); },
    getLastRoomInfo() { return Promise.resolve({}); },
    startGame() { log.startGameCalls++; return Promise.resolve({ errCode: 0 }); },
    uploadFrame(payload) { log.uploads.push(payload); },
    broadcastInRoom(payload) { log.broadcasts.push(payload); },
    endGame() { return Promise.resolve({}); },
    memberLeaveRoom() { return Promise.resolve({}); }, ownerLeaveRoom() { return Promise.resolve({}); },
    offSyncFrame() {}, offRoomInfoChange() {}, offGameStart() {}, offGameEnd() {},
    offBroadcast() {}, offDisconnect() {}, offLogout() {}
  };
}
function makeClient(server, serverRef) {
  const sandbox = {
    module: { exports: {} }, exports: {}, console,
    wx: { getGameServerManager() { return server; } },
    setInterval, clearInterval, setTimeout, clearTimeout
  };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: 'lockstep.js' });
  serverRef.server = sandbox.module.exports.createLockstep();
  return serverRef.server;
}

async function main() {
  console.log('[1] START 广播 payload 带 round，且整体透传给对端');
  const log1 = { startGameCalls: 0, uploads: [], broadcasts: [] };
  const ref1 = {};
  const host = makeClient(makeServer(log1), ref1);
  let bcPayload = null;
  host.on('broadcast', (p) => { bcPayload = p; });
  await host.init();
  await host.createRoom();
  await host.broadcastStart(7);
  ok(log1.broadcasts.length === 1, 'broadcastInRoom 被调用一次');
  ok(log1.broadcasts[0].msg === 'START', 'payload.msg = START');
  ok(Number(log1.broadcasts[0].round) === 7, 'payload 携带 round=7 作为 seed 快捷通道');
  // 模拟对端收到原始 payload 后本层的解析
  const log2 = { startGameCalls: 0, uploads: [], broadcasts: [] };
  const ref2 = {};
  const guest = makeClient(makeServer(log2), ref2);
  let parsed = null;
  guest.on('broadcast', (p) => { parsed = p; });
  await guest.init();
  await guest.joinRoom('ACC');
  ok(typeof src === 'string', 'lockstep 源码已加载');
  // 直接调用 hBroadcast 不可行（闭包），改为断言解析逻辑存在 + 用真实 payload 结构验证
  ok(/src\.round/.test(src) && /round = Number\(src\.round\)/.test(src),
     'onBroadcast 解析 payload.round（无需云函数往返拿回合号）');

  console.log('[2] startGame 成功后立即启动心跳上传，维持服务端帧节奏');
  await host.startGame(7);
  ok(log1.startGameCalls === 1, 'server.startGame 被调用一次');
  ok(log1.uploads.length === 0, 'startGame 当下尚未到心跳节拍');
  // 等待一个心跳周期（1.2s）验证持续上传
  await new Promise((r) => setTimeout(r, 1200));
  ok(log1.uploads.length >= 1, '心跳定时器每秒上传一帧');
  const hb = JSON.parse(log1.uploads[0].actionList[0]);
  ok(hb.e === 'HB' && hb.id === 1001, '心跳帧带 HB 标记与 clientId，无方向码(a)');
  host.endGame(); // 清理定时器

  console.log('[3] 收帧累计达到缓冲阈值后 frameStart=true，update 持续消费');
  // 造一个能捕获 onSyncFrame 回调的 server，用于注入模拟帧
  const captureServer = makeServer({ startGameCalls: 0, uploads: [], broadcasts: [] });
  let capSync = null;
  captureServer.onSyncFrame = (fn) => { capSync = fn; };
  const capRef = {};
  const cc = makeClient(captureServer, capRef);
  await cc.init();
  await cc.joinRoom('ACC');
  let ccConsumed = 0;
  cc.setLogicHandler(() => { ccConsumed++; });
  await cc.startGame(1);
  const st0 = cc.getState();
  ok(st0.frameStart === false && st0.receivedFrames === 0, '开帧初期 frameStart=false / 收帧=0');
  // 注入 4 帧（frameJitter=2，需 >2 才 frameStart）
  for (let i = 1; i <= 4; i++) capSync({ frameId: i, actionList: [] });
  const st1 = cc.getState();
  ok(st1.receivedFrames === 4, 'receivedFrames 累计为 4');
  ok(st1.frameStart === true, '收帧超过缓冲阈值后 frameStart=true');
  // 消费：update 按节奏 shift 帧并回调 logicHandler
  for (let i = 0; i < 10; i++) { cc.update(); await new Promise((r) => setTimeout(r, 40)); }
  ok(ccConsumed >= 1, 'update 持续消费帧并驱动逻辑处理器（蛇会动）');
  cc.endGame();

  console.log('[4] 源码断言：开帧不等云函数 + 联网跳过云端取词');
  const main = fs.readFileSync(path.join(ROOT, 'js/main.js'), 'utf8');
  ok(/await ensureCoopRound\(round[\s\S]{0,120}startFramesForRound\(round\)/.test(main),
    '收到 START 后 ensureCoopRound 随即 startFramesForRound，无云函数往返前置');
  ok(/const round = broadcastRound \|\|/.test(main), '回合号优先用广播携带值');
  ok(/if \(id !== COOP_MODE_ID\) await loadWordBank\(\)/.test(main),
    '联网模式跳过云端取词（避免拖慢开帧 + 保证两端词池一致）');
  ok(!/if \(!round\) \{ toast\('未取得回合号/.test(main),
    '不再因为拿不到回合号就 return 拒绝开帧');

  console.log('\nFRAME_START_SIM_PASS  (' + pass + ' assertions)');
}
main().catch((e) => { console.error(e); process.exit(1); });
