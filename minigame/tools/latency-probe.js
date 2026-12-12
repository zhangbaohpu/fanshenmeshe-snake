/**
 * 开局时延探针：用「真实定时器 + 人为网络延迟」量化云端定帧通道的开局与手感。
 *
 * 跑的是真代码：真实加载 cloudfunctions/{room,sync} 云函数源码 + 内存版云数据库 +
 * 真实 js/net/cloudSync.js + 真实 js/modes/coopOnline.js，只在云函数往返上加人为延迟
 * （含首次调用冷启动），所以能稳定复现真机上「点开始后卡好几秒」的现象。
 *
 * 输出：
 *  1) 房主点开始 → 房主第一帧（画面开始动）的耗时
 *  2) 房主点开始 → 队友第一帧的耗时
 *  3) 稳定期每秒消费帧数
 *  4) 输入（按下方向 → 蛇真正转向）的本机/队友延迟
 *
 * 运行：node tools/latency-probe.js
 * 改动 cloudSync / sync 云函数后跑一遍，和 README 里记录的基线对比。
 */
const path = require('path');
const fs = require('fs');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');

// ---------------- 内存版云数据库（与 .test/cloud-sync-sim.js 同构） ----------------
let fakeNow = 1_000_000;
const REAL_T0 = Date.now();   // 云端时钟 = 基准 + 真实流逝时间

function setPath(obj, dotted, value) {
  const parts = String(dotted).split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (typeof cur[parts[i]] !== 'object' || cur[parts[i]] === null) cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  const last = parts[parts.length - 1];
  if (value && value.__push) {
    if (!Array.isArray(cur[last])) cur[last] = [];
    value.__push.forEach((v) => cur[last].push(JSON.parse(JSON.stringify(v))));
  } else {
    cur[last] = JSON.parse(JSON.stringify(value));
  }
}
const command = { push: (arr) => ({ __push: arr }), pull: () => ({ __pull: true }) };

function makeDb() {
  const docs = [];
  let seq = 1;
  function match(doc, query) {
    return Object.keys(query).every((k) => {
      const want = query[k];
      const got = doc[k];
      if (Array.isArray(got)) return got.indexOf(want) >= 0;
      return got === want;
    });
  }
  return {
    docs, command,
    collection() {
      return {
        where(query) { return { get: async () => ({ data: docs.filter((d) => match(d, query)) }) }; },
        doc(id) {
          return {
            update: async ({ data }) => {
              const d = docs.find((x) => x._id === id);
              if (!d) throw new Error('doc_not_found');
              Object.keys(data).forEach((k) => setPath(d, k, data[k]));
              return { stats: { updated: 1 } };
            }
          };
        },
        add: async ({ data }) => {
          const d = Object.assign({ _id: 'doc' + (seq++) }, JSON.parse(JSON.stringify(data)));
          docs.push(d);
          return { _id: d._id };
        }
      };
    }
  };
}

const db = makeDb();
function loadCloudFn(file) {
  const sandbox = {
    module: { exports: {} }, exports: {}, console,
    require: (name) => {
      if (name === 'wx-server-sdk') {
        return {
          init() {}, DYNAMIC_CURRENT_ENV: 'test',
          database: () => db,
          getWXContext: () => ({ OPENID: sandbox.__openid || '' })
        };
      }
      throw new Error('unexpected require ' + name);
    },
    Date: { now: () => fakeNow + (Date.now() - REAL_T0) }
  };
  sandbox.exports = sandbox.module.exports;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'cloudfunctions', file, 'index.js'), 'utf8'),
    sandbox, { filename: file + '/index.js' });
  return sandbox;
}

const syncSandbox = loadCloudFn('sync');
const roomSandbox = loadCloudFn('room');

// ---------------- 带延迟的云调用 ----------------
const LAT = { sync: 120, room: 120 };    // 单次往返（真机云函数常见 80~300ms）
const COLD = { sync: 2200, room: 2200 }; // 首次调用冷启动
const warmed = { sync: false, room: false };
const stats = { calls: 0, syncCalls: 0, roomCalls: 0 };

function rawCall(openid, name, data) {
  const sb = name === 'sync' ? syncSandbox : roomSandbox;
  sb.__openid = openid;
  return Promise.resolve(sb.module.exports.main(Object.assign({}, data || {}), {}));
}

function makeLatencyCall(openid, opts) {
  const o = opts || {};
  return function call(name, data) {
    stats.calls++;
    if (name === 'sync') stats.syncCalls++; else stats.roomCalls++;
    const cold = COLD[name] && !warmed[name] ? COLD[name] : 0;
    warmed[name] = true;
    const delay = LAT[name] + cold;
    return new Promise((resolve, reject) => {
      setTimeout(() => {
        if (o.failSync && name === 'sync' && o.failSync(data)) {
          reject(new Error('mock_sync_fail'));
          return;
        }
        rawCall(openid, name, data).then(resolve, reject);
      }, delay);
    });
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------- 场景 ----------------
async function scenario(label, opts) {
  fakeNow = 1_000_000;
  db.docs.length = 0;
  warmed.sync = warmed.room = false;
  stats.calls = stats.syncCalls = stats.roomCalls = 0;

  const HOST = 'openid_host';
  const GUEST = 'openid_guest';
  const hostCall = makeLatencyCall(HOST, opts);
  const guestCall = makeLatencyCall(GUEST, opts);

  const t0 = Date.now();
  const at = () => Date.now() - t0;

  // 建房 / 加房 / 双方准备（这些耗时不计入「点开始以后」）
  const created = await hostCall('room', { action: 'create', profile: { nickName: '房主' }, platform: 'ohos' });
  const code = created.code;
  const joined = await guestCall('room', { action: 'join', code, profile: { nickName: '队友' }, platform: 'android' });
  if (!joined.ok) throw new Error('join failed');
  await hostCall('room', { action: 'ready', code, ready: true });
  await guestCall('room', { action: 'ready', code, ready: true });

  const { createCloudSync } = require(path.join(ROOT, 'js/net/cloudSync'));
  const hostCs = createCloudSync({ call: hostCall, pollMs: 30 });
  const guestCs = createCloudSync({ call: guestCall, pollMs: 30 });
  hostCs.init(); guestCs.init();
  hostCs.bindRoom(code, true);
  guestCs.bindRoom(code, false);

  const { createCoopOnline } = require(path.join(ROOT, 'js/modes/coopOnline'));
  const pHost = createCoopOnline();
  const pGuest = createCoopOnline();
  let hostFirstStepAt = 0, guestFirstStepAt = 0;
  hostCs.setLogicHandler((a) => {
    pHost.onFrame(a, hostCs.getState().frameMs);
    if (!hostFirstStepAt && pHost.getState().stepCount > 0) hostFirstStepAt = at();
  });
  guestCs.setLogicHandler((a) => {
    pGuest.onFrame(a, guestCs.getState().frameMs);
    if (!guestFirstStepAt && pGuest.getState().stepCount > 0) guestFirstStepAt = at();
  });

  const timer = setInterval(() => { hostCs.update(); guestCs.update(); }, 16);

  // 房主点开始：room.start -> 本地起局 -> 本地 START 回环 -> startGame(-> begin)
  const started = await hostCall('room', { action: 'start', code, difficulty: 'easy' });
  const round = started.round;
  pHost.init({ difficulty: 'easy', roomId: code, round, seed: code + '#' + round, seat: 0 });
  const tStart = at();
  hostCs.broadcastStart(round);
  hostCs.startGame(round);

  // 队友：probe 通告开局（与 main.js 的 roundStarted 接线一致）
  let guestStartedAt = 0;
  guestCs.on('roundStarted', (d) => {
    if (guestStartedAt || !d || !d.round) return;
    guestStartedAt = at();
    pGuest.init({ difficulty: 'easy', roomId: code, round: d.round, seed: code + '#' + d.round, seat: 1 });
    guestCs.startGame(d.round);
  });
  // 旧路径对照：房间页 600ms 轮询发现 phase=playing
  const guestPoll = setInterval(async () => {
    if (guestStartedAt) { clearInterval(guestPoll); return; }
    const res = await guestCall('room', { action: 'get', code });
    if (res && res.ok && res.phase === 'playing') {
      guestStartedAt = at();
      clearInterval(guestPoll);
      pGuest.init({ difficulty: 'easy', roomId: code, round, seed: code + '#' + round, seat: 1 });
      guestCs.startGame(round);
    }
  }, 600);

  // 输入延迟：tStart+1200ms 时房主按下「下」，量到两端蛇真正转向
  const inputProbe = { sent: 0, host: 0, guest: 0 };
  const inputTimer = setTimeout(() => {
    inputProbe.sent = at();
    hostCs.uploadInput(0, 2);
    const watch = setInterval(() => {
      const hs = pHost.getState();
      const gs = pGuest.getState();
      if (!inputProbe.host && hs.players[0] && hs.players[0].dir.y === 1) inputProbe.host = at() - inputProbe.sent;
      if (!inputProbe.guest && gs.players[0] && gs.players[0].dir.y === 1) inputProbe.guest = at() - inputProbe.sent;
      if ((inputProbe.host && inputProbe.guest) || at() - inputProbe.sent > 2000) clearInterval(watch);
    }, 10);
  }, 1200);

  await sleep(4000);
  clearInterval(timer);
  clearInterval(guestPoll);
  clearTimeout(inputTimer);

  const hs = hostCs.getState(), gs = guestCs.getState();
  const snapped = at();
  console.log('\n=== ' + label + ' ===');
  console.log('房主点开始后（tStart=' + tStart + 'ms）：');
  console.log('  房主第一帧 step>0：' + (hostFirstStepAt ? (hostFirstStepAt - tStart) + 'ms' : '★ 4s 内没动'));
  console.log('  队友发现开局：' + (guestStartedAt ? (guestStartedAt - tStart) + 'ms' : '★ 未发现'));
  console.log('  队友第一帧 step>0：' + (guestFirstStepAt ? (guestFirstStepAt - tStart) + 'ms' : '★ 4s 内没动'));
  console.log('  房主 pull=' + hs.pullCount + ' 消费帧=' + hs.currFrameIndex + ' fps=' + hs.framesPerSec +
    ' 首帧 fst=' + hs.firstFrameMs + 'ms begin=' + hs.beginOkCount + '/' + hs.beginFailCount +
    ' fail=' + hs.pollFailCount + ' err=' + (hs.lastPollErr || '-'));
  console.log('  队友 pull=' + gs.pullCount + ' 消费帧=' + gs.currFrameIndex + ' fps=' + gs.framesPerSec +
    ' 首帧 fst=' + gs.firstFrameMs + 'ms fail=' + gs.pollFailCount);
  console.log('  云调用总数=' + stats.calls + '（sync ' + stats.syncCalls + ' / room ' + stats.roomCalls + '）');
  const consumedPerSec = (hs.currFrameIndex + 1) / ((snapped - tStart) / 1000);
  console.log('  房主平均消费帧率≈' + consumedPerSec.toFixed(1) + ' fps（服务端定帧 10fps）');
  console.log('  输入(按下→生效)：本机 ' + (inputProbe.host || '>2000') + 'ms / 队友 ' +
    (inputProbe.guest || '>2000') + 'ms');

  hostCs.destroy(); guestCs.destroy();
  return { hostFirstStepAt: hostFirstStepAt ? hostFirstStepAt - tStart : 0 };
}

(async () => {
  await scenario('场景A：正常网络 + 首次调用冷启动 2.2s（最接近真机）', {});
  await scenario('场景B：sync 云函数 begin 一直失败（健壮性）', {
    failSync: (data) => data && data.action === 'begin'
  });
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
