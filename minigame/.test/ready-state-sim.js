/**
 * 准备状态同步回归（真机 bug：队友点准备后两边不更新 / 房主点准备后本机不变）
 *
 * 覆盖三处根因：
 * 1. getRoomInfo() 官方返回 { data: { roomInfo: { memberList } } }，必须正确解析；
 * 2. memberList 在两端顺序可能不同，必须按 role 归一为 [房主, 队友]，不串位；
 * 3. 本机 myReady 必须按 clientId 判定，不依赖数组顺序。
 *
 * 运行：node .test/ready-state-sim.js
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

// ---- 用真实 lockstep.js + mock server 跑两端准备状态 ----
const src = fs.readFileSync(path.join(ROOT, 'js/net/lockstep.js'), 'utf8');

/** 造一个帧同步实例：server 由外部 mock 注入，可控制 getRoomInfo 返回结构 */
function makeClient(mockServer) {
  const sandbox = {
    module: { exports: {} },
    exports: {},
    console,
    wx: {
      getGameServerManager() { return mockServer; }
    },
    setTimeout, clearTimeout
  };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: 'lockstep.js' });
  const api = sandbox.module.exports;
  // createLockstep() 内部 wx.getGameServerManager() 拿 server
  const ls = api.createLockstep();
  return ls;
}

/** 官方 demo 的两个数据源结构 */
function roomInfoPacket(members) {
  return { data: { roomInfo: { memberList: members } } };
}
function roomInfoEvent(members) {
  return { memberList: members };
}

async function main() {
  console.log('[1] 客户端 A：init + createRoom + getRoomInfo 解析官方三层结构');
  let server = {
    init() { return Promise.resolve({}); },
    onSyncFrame() {}, onRoomInfoChange() {}, onGameStart() {}, onGameEnd() {},
    onBroadcast() {}, onDisconnect() {}, onLogout() {},
    onNetworkChange() {}, onShow() {},
    createRoom() { return Promise.resolve({ data: { accessInfo: 'ACC1', clientId: 1001 } }); },
    joinRoom() { return Promise.resolve({ data: { clientId: 1002 } }); },
    getRoomInfo() {
      // 房主在 memberList 第二位（顺序与对端相反），考验归一能力
      return Promise.resolve(roomInfoPacket([
        { clientId: 1002, role: 0, isReady: false, nickname: 'guest' },
        { clientId: 1001, role: 1, isReady: false, nickname: 'host' }
      ]));
    },
    updateReadyStatus() { return Promise.resolve({}); },
    getLastRoomInfo() { return Promise.resolve({}); },
    offRoomInfoChange() {}, offSyncFrame() {}, offGameStart() {}, offGameEnd() {},
    offBroadcast() {}, offDisconnect() {}, offLogout() {}
  };
  const a = makeClient(server);
  await a.init();
  await a.createRoom();
  const infoA = await a.getRoomInfo();
  ok(infoA && Array.isArray(infoA.memberList), 'getRoomInfo 正确解析 {data:{roomInfo}} -> 拿到 memberList');
  ok(infoA.memberList.length === 2, 'memberList 两个成员都在');

  console.log('[2] getMembers 按 role 归一为 [房主, 队友]，两端顺序一致');
  const membersA = a.getMembers();
  ok(membersA[0] && membersA[0].role === 1 && membersA[0].clientId === 1001, '第 0 位恒为房主(role=1)');
  ok(membersA[1] && membersA[1].role === 0 && membersA[1].clientId === 1002, '第 1 位恒为队友(role=0)');
  ok(a.isAllReady() === false, '两端都未准备时 isAllReady=false');

  console.log('[3] 本机 myReady 按 clientId 判定，与成员顺序无关');
  ok(a.isMyReady() === false, '房主 A 当前未准备');

  console.log('[4] onRoomInfoChange 回调（裸 memberList）也能正确解析');
  // 模拟服务端推来的裸 memberList 事件：房主已准备、队友未准备
  let roomInfoHandler = null;
  const captured = server;
  // 重新造一个可捕获 handler 的实例
  let onRoomInfoCb = null;
  const server2 = Object.assign({}, server, {
    onRoomInfoChange(fn) { onRoomInfoCb = fn; }
  });
  const b = makeClient(server2);
  await b.init();
  await b.joinRoom('ACC1');
  // 先塞一个反向顺序的房间信息（队友在前、房主在后）
  onRoomInfoCb(roomInfoEvent([
    { clientId: 1002, role: 0, isReady: true, nickname: 'guest' },
    { clientId: 1001, role: 1, isReady: true, nickname: 'host' }
  ]));
  const membersB = b.getMembers();
  ok(membersB[0].role === 1 && membersB[0].isReady === true, '回调裸结构解析正确，房主已准备');
  ok(membersB[1].role === 0 && membersB[1].isReady === true, '队友已准备也在正确座位');
  ok(b.isAllReady() === true, '两端都 isReady -> 房主可以开始');
  // b 是加入者 clientId=1002，本机准备状态应看 clientId=1002 那条
  ok(b.isMyReady() === true, '队友 B 本机 myReady 按 clientId=1002 判定为已准备');

  console.log('[5] 一端准备、一端未准备：myReady 与 allReady 各自独立');
  onRoomInfoCb(roomInfoEvent([
    { clientId: 1001, role: 1, isReady: true, nickname: 'host' },
    { clientId: 1002, role: 0, isReady: false, nickname: 'guest' }
  ]));
  ok(b.isMyReady() === false, '队友 B 未准备时本机 myReady=false');
  ok(b.isAllReady() === false, '未全员准备时房主不能开始');
  ok(b.getMembers()[0].isReady === true, '房主准备状态仍正确显示（未串位）');

  console.log('[6] 源码断言：点准备后延迟回拉 + 房间页定期刷新，修复「点了不更新」');
  const main = fs.readFileSync(path.join(ROOT, 'js/main.js'), 'utf8');
  ok(/function toggleReady/.test(main), '存在 toggleReady 入口');
  ok(/setTimeout\(\(\) => \{ app\.lockstep\.getRoomInfo\(\); \}, \d+\)/.test(main),
    '点准备后延迟回拉，避免读到旧状态把状态翻回去');
  ok(/readyToggling/.test(main), '连点防抖，避免重复切状态');
  ok(/function refreshLockRoomReady/.test(main), '房间页有独立的准备状态刷新函数');
  ok(/refreshLockRoomReady\(\);[\s\S]{0,200}roomPollTimer = setInterval/.test(main) ||
    /setInterval\([\s\S]{0,200}refreshLockRoomReady\(\)/.test(main),
    '轮询定时调用准备状态刷新（不依赖 watch 回调）');
  ok(/app\.myReady = app\.lockstep\.isMyReady\(\)/.test(main),
    'myReady 由帧同步按 clientId 判定，不再按数组顺序找自己');

  console.log('[7] 源码断言：lockstep 提供 isMyReady 且 getMembers 按 role 归一');
  ok(/isMyReady\(\)/.test(src), 'lockstep 暴露 isMyReady');
  ok(/role === 1/.test(src) && /role === 0/.test(src), 'getMembers 按官方 role 归一房主/队友');
  ok(/res\.data\.roomInfo/.test(src), 'normalizeRoomInfo 处理官方 getRoomInfo 三层结构');

  console.log('\nREADY_STATE_SIM_PASS  (' + pass + ' assertions)');
}

main().catch((e) => { console.error(e); process.exit(1); });
