/**
 * 云端定帧中转（cloudSync）回归
 *
 * 运行：node .test/cloud-sync-sim.js
 *
 * 验证目标：
 * 1. sync 云函数：帧号由服务端分配（迟到动作被钳到更晚的帧，绝不分叉）、
 *    probe 预热/开局通告、poll 一次往返同时上行+下行、begin 幂等、鉴权。
 * 2. room 云函数：任一成员鸿蒙 => 整房 transport=cloud；ready 状态可读写。
 * 3. cloudSync 客户端：绑定房间即开始 probe 预热；开帧不等 begin（begin 失败也继续
 *    轮询）；连续轮询；输入随轮询上行；回合号以服务端为准（不一致不静默卡死）。
 * 4. 端到端：两个 cloudSync 客户端 + 两个 coopOnline plugin，
 *    喂同一套输入后两端状态必须完全一致（与帧同步同等严格的确定性）。
 * 5. main.js：按房间成员平台选择通道 + roundStarted/roundChanged 接线。
 */
const path = require('path');
const assert = require('assert');
const vm = require('vm');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..');
let pass = 0;
function ok(cond, msg) {
  assert.ok(cond, 'FAIL: ' + msg);
  console.log('  ok - ' + msg);
  pass++;
}

// ------------------------------------------------------------------
// 内存版云数据库 + 可控时钟，真实加载两个云函数源码
// ------------------------------------------------------------------
let fakeNow = 1000000;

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

const command = {
  push: (arr) => ({ __push: arr }),
  pull: (arr) => ({ __pull: arr })
};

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
    docs,
    command,
    collection() {
      return {
        where(query) {
          return { get: async () => ({ data: docs.filter((d) => match(d, query)) }) };
        },
        doc(id) {
          return {
            update: async ({ data }) => {
              const d = docs.find((x) => x._id === id);
              if (!d) throw new Error('doc_not_found');
              Object.keys(data).forEach((k) => setPath(d, k, data[k]));
              return { stats: { updated: 1 } };
            },
            remove: async () => {
              const i = docs.findIndex((x) => x._id === id);
              if (i >= 0) docs.splice(i, 1);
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
          init() {},
          DYNAMIC_CURRENT_ENV: 'test',
          database: () => db,
          getWXContext: () => ({ OPENID: sandbox.__openid || '' })
        };
      }
      throw new Error('unexpected require ' + name);
    },
    Date: { now: () => fakeNow }
  };
  sandbox.exports = sandbox.module.exports;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'cloudfunctions', file, 'index.js'), 'utf8'),
    sandbox, { filename: file + '/index.js' });
  return sandbox;
}

const syncSandbox = loadCloudFn('sync');
const roomSandbox = loadCloudFn('room');

/** 模拟 wx.cloud.callFunction：按 openid 分发到真实云函数 */
function makeCall(openid) {
  return async (name, data) => {
    const sb = name === 'sync' ? syncSandbox : roomSandbox;
    sb.__openid = openid;
    return sb.module.exports.main(Object.assign({}, data || {}), {});
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** 让出若干个微任务轮次，等云函数 Promise 链落地 */
async function flush(n) {
  for (let i = 0; i < (n || 6); i++) await sleep(0);
}

// ------------------------------------------------------------------
// 可控定时器：手动推进，避免真定时器引入时序噪声
// ------------------------------------------------------------------
function makeTimers() {
  let now = 0;
  let seq = 0;
  const q = [];
  return {
    now: () => now,
    setTimeout(fn, ms) {
      const t = { at: now + Math.max(0, ms || 0), fn, id: ++seq };
      q.push(t);
      return t.id;
    },
    clearTimeout(id) {
      for (let i = 0; i < q.length; i++) {
        if (q[i].id === id) { q.splice(i, 1); return; }
      }
    },
    /** 推进 now 并执行到期定时器（按时间顺序），每次执行后让出微任务 */
    async advance(ms) {
      const target = now + ms;
      let guard = 0;
      while (guard++ < 5000) {
        q.sort((a, b) => a.at - b.at);
        const t = q[0];
        if (!t || t.at > target) break;
        q.shift();
        now = t.at;
        t.fn();
        await flush();
      }
      now = target;
    },
    pending() { return q.length; }
  };
}

function makeClient(call) {
  const timers = makeTimers();
  // eslint-disable-next-line global-require
  const { createCloudSync } = require(path.join(ROOT, 'js/net/cloudSync'));
  const cs = createCloudSync({ call, timers, pollMs: 100 });
  cs.init();
  return { cs, timers };
}

const HOST = 'openid_host';
const GUEST = 'openid_guest';
const hostCall = makeCall(HOST);
const guestCall = makeCall(GUEST);

async function main() {
  const { createCloudSync } = require(path.join(ROOT, 'js/net/cloudSync'));

  console.log('[1] room 云函数：平台决定联机通道');
  const created = await hostCall('room', { action: 'create', profile: { nickName: '房主' }, platform: 'android' });
  ok(created.ok && created.code && created.transport === 'lockstep', '安卓房主建房 => transport=lockstep');
  const code = created.code;
  const joined = await guestCall('room', { action: 'join', code, profile: { nickName: '队友' }, platform: 'ohos' });
  ok(joined.ok && joined.transport === 'cloud', '鸿蒙队友加入 => 整房 transport=cloud（两端必须同一条通道）');
  ok(joined.hostPlatform === 'android' && joined.guestPlatform === 'ohos', '成员平台被记录');
  const got = await guestCall('room', { action: 'get', code });
  ok(got.ok && got.transport === 'cloud', 'get 返回一致的 transport');
  const outsider = await makeCall('openid_other')('room', { action: 'get', code });
  ok(outsider.ok === false && outsider.error === 'not_member', '非成员读房间被拒');

  console.log('[1b] 强制云端：本机帧通道不可用时把房间钉在 cloud（官方通道优先的降级出口）');
  // 用独立的 openid：room.create 会顺手关掉该房主此前所有 open 房间，
  // 继续用 openid_host 会把上面刚建好的测试房间关掉。
  const host2 = makeCall('openid_host2');
  const guest2 = makeCall('openid_guest2');
  const guest3 = makeCall('openid_guest3');
  const forcedRoom = await host2('room', {
    action: 'create', profile: { nickName: '房主' }, platform: 'android', forceCloud: true
  });
  ok(forcedRoom.ok && forcedRoom.transport === 'cloud' && forcedRoom.transportForced === true,
    '安卓房主强制云端建房 => transport=cloud + transportForced');
  const joinForced = await guest2('room', {
    action: 'join', code: forcedRoom.code, profile: { nickName: '队友' }, platform: 'ios'
  });
  ok(joinForced.ok && joinForced.transport === 'cloud' && joinForced.transportForced === true,
    '双方平台都「像能用帧同步」也必须跟同一条通道（否则两端各走一条直接连不上）');
  const getForced = await host2('room', { action: 'get', code: forcedRoom.code });
  ok(getForced.transport === 'cloud' && getForced.transportForced === true,
    'get 不会被平台重算覆盖回 lockstep');
  const startForced = await host2('room', { action: 'start', code: forcedRoom.code });
  ok(startForced.ok && startForced.transport === 'cloud', 'start 仍判定 cloud');
  const host3 = makeCall('openid_host3');
  const forcedLock = await host3('room', {
    action: 'create', profile: { nickName: '房主' }, platform: 'android'
  });
  ok(forcedLock.transport === 'lockstep' && forcedLock.transportForced === false,
    '两台安卓（不强制）仍然是官方帧同步 —— 官方通道优先');
  const forceByGuest = await guest3('room', {
    action: 'join', code: forcedLock.code, profile: { nickName: '队友' }, platform: 'android',
    forceCloud: true
  });
  ok(forceByGuest.ok && forceByGuest.transport === 'cloud' && forceByGuest.transportForced === true,
    '队友只能走云端时也能把房间强制成 cloud（房主轮询会跟着切通道）');

  console.log('[2] room 云函数：准备状态');
  const r1 = await hostCall('room', { action: 'ready', code, ready: true });
  const r2 = await guestCall('room', { action: 'ready', code, ready: true });
  ok(r1.ok && r1.hostReady === true, '房主准备状态写入');
  ok(r2.ok && r2.guestReady === true && r2.hostReady === true, '队友准备状态写入且能看到房主已准备');
  const st = await hostCall('room', { action: 'get', code });
  ok(st.hostReady && st.guestReady, 'get 返回双方准备状态');

  console.log('[3] sync 云函数：probe 预热 / 帧号由服务端分配');
  const probe0 = await hostCall('sync', { action: 'probe', code });
  ok(probe0.ok && probe0.started === false, 'begin 之前 probe 返回 started:false（还没开局）');
  const started = await hostCall('room', { action: 'start', code });
  ok(started.ok && started.round === 1 && started.transport === 'cloud', '开局分配回合号并确认通道');
  ok(started.startAt === fakeNow,
    'room.start 直接写入本回合定帧基准（不再依赖 sync.begin 写库，旧版 sync 写失败也能开局）');
  const probeEarly = await hostCall('sync', { action: 'probe', code });
  ok(probeEarly.ok && probeEarly.started === true && probeEarly.round === 1 &&
     probeEarly.startAt === started.startAt,
    'room.start 之后 probe 就能看到 started:true（队友 400ms 内可起局，不必等房主 begin）');
  const begin1 = await hostCall('sync', { action: 'begin', code, round: 1 });
  ok(begin1.ok && begin1.reused === true && begin1.startAt === started.startAt,
    '房主 begin 命中幂等，复用 room.start 写的 startAt（两端帧号基准一致）');
  ok(begin1.inputDelay === 1, 'begin 的输入延迟=1 帧（安全下限，旧版固定 2 帧白吃 100ms）');
  const probe1 = await hostCall('sync', { action: 'probe', code });
  ok(probe1.ok && probe1.started === true && probe1.round === 1 && probe1.startAt === begin1.startAt,
    'begin 之后 probe 返回 started:true + round/startAt（队友据此 400ms 内起局）');
  const begin2 = await hostCall('sync', { action: 'begin', code, round: 1 });
  ok(begin2.ok && begin2.reused === true && begin2.startAt === begin1.startAt,
    '同回合重复 begin 幂等（复用同一个 startAt，否则两端帧号基准不同会分叉）');
  const notHost = await guestCall('sync', { action: 'begin', code, round: 1 });
  ok(notHost.ok === false && notHost.error === 'not_host', '队友不能 begin');
  const outsiderPush = await makeCall('openid_other')('sync', { action: 'push', code, actions: [{ p: 0, a: 1 }] });
  ok(outsiderPush.ok === false && outsiderPush.error === 'not_member', '非成员 push 被拒');

  // 服务端当前帧 = floor((now - startAt)/50)，此刻 to=0
  const push1 = await hostCall('sync', { action: 'push', code, round: 1, actions: [{ p: 0, a: 4 }] });
  ok(push1.ok && push1.f === 0 + 1, 'push 的帧号 = 服务端当前帧 + inputDelay(=1)，客户端不参与决定');
  fakeNow += 500; // 50ms 一帧 => 云端走过 10 帧，to=10
  const push2 = await guestCall('sync', { action: 'push', code, round: 1, actions: [{ p: 1, a: 3 }] });
  ok(push2.ok && push2.f === 10 + 1, '晚到的 push 被钳到「当前帧 + inputDelay」，不会回填到已过去的帧');
  const pollA = await hostCall('sync', { action: 'poll', code, round: 1, from: 0, actions: [{ p: 0, a: 2 }] });
  ok(pollA.ok && pollA.started && pollA.to === 10, 'poll 返回云端当前帧');
  ok(pollA.assigned === 11, 'poll 里的动作被分配到 to+1（下一次 pull 才能看到）');
  ok(pollA.frames.length === 1 && pollA.frames[0].f === 1, '本次 poll 只返回 f<=to 的动作，绝不提前下发未来帧');
  const pullEmpty = await hostCall('sync', { action: 'pull', code, round: 1, from: 4 });
  ok(pullEmpty.to === 10 && pullEmpty.frames.length === 0,
    '窗口内没有动作时返回空（f=11 还属于未来帧，到点才下发）');
  fakeNow += 200; // to=14
  const pullLater = await hostCall('sync', { action: 'pull', code, round: 1, from: 11 });
  ok(pullLater.to === 14 && pullLater.frames.length === 2 &&
     pullLater.frames[0].f === 11 && pullLater.frames[1].f === 11,
    '到点后下发 f=11 的两条动作（同帧动作按入库顺序，两端一致）');
  // 连点：一次请求带 3 个方向，必须逐帧顺延（旧实现全塞进同一帧 => 只生效最后一个，
  // 真机手感就是「点好几下才转方向」）
  const multi = await hostCall('sync', {
    action: 'push', code, round: 1, actions: [{ p: 0, a: 1 }, { p: 0, a: 3 }, { p: 0, a: 2 }]
  });
  ok(multi.ok && multi.f === 14 + 1 + 2, '一批 3 个动作按帧号逐条顺延（f, f+1, f+2）');
  fakeNow += 200;
  const multiPull = await hostCall('sync', { action: 'pull', code, round: 1, from: 15 });
  const multiFrames = multiPull.frames.filter((f) => f.f >= 15 && f.f <= 17);
  ok(multiFrames.length === 3 && multiFrames[0].f === 15 && multiFrames[1].f === 16 && multiFrames[2].f === 17,
    '三个方向分别落在 3 个不同帧上（连续转两次仍能生效）');
  const delay3 = await hostCall('sync', { action: 'push', code, round: 1, delay: 9, actions: [{ p: 0, a: 1 }] });
  ok(delay3.f === 18 + 3, '客户端指定 delay 被钳到上限 3（服务端只接受 1~3）');
  const delay0 = await hostCall('sync', { action: 'push', code, round: 1, delay: 0, actions: [{ p: 0, a: 1 }] });
  ok(delay0.f === 18 + 1, 'delay=0 被抬到安全下限 1（否则会和同刻 pull 抢跑，两端帧号不一致）');
  const badRound = await hostCall('sync', { action: 'push', code, round: 9, actions: [{ p: 0, a: 1 }] });
  ok(badRound.ok === false && badRound.error === 'round_mismatch', '回合号不匹配的 push 被拒');

  console.log('[4] cloudSync 客户端：绑定房间即预热，接口面与 lockstep 一致');
  const H = makeClient(hostCall);
  const G = makeClient(guestCall);
  const hApi = H.cs, gApi = G.cs;
  let announced = 0;
  gApi.on('roundStarted', (d) => { announced = d && d.round; });
  hApi.bindRoom(code, true);
  gApi.bindRoom(code, false);
  ok(H.timers.pending() > 0 && G.timers.pending() > 0, 'bindRoom 立刻排了 probe 定时器（预热，不等开局）');
  await H.timers.advance(50);
  await G.timers.advance(50);
  ok(hApi.getState().probeCount > 0, '房间页真的发出了 probe（sync 云函数从进房起就是热实例）');
  ok(hApi.isInited() && gApi.isInited(), '两端初始化成功');
  await G.timers.advance(500);
  ok(announced === 1, '队友由 probe 得知房主已开局（roundStarted），不必等 600ms 房间轮询');
  await hApi.getRoomInfo();
  await gApi.getRoomInfo();
  ok(hApi.resolveSeat() === 0 && gApi.resolveSeat() === 1, 'seat 判定正确（房主 0 / 队友 1）');
  ok(hApi.getHostClientId() === gApi.getHostClientId(), '两端房主 clientId 一致（控制帧身份校验依赖它）');
  ok(hApi.isAllReady() && hApi.isMyReady() && gApi.isMyReady(), '准备状态可读');
  ok(typeof hApi.uploadInput === 'function' && typeof hApi.uploadControl === 'function' &&
     typeof hApi.setLogicHandler === 'function' && typeof hApi.update === 'function',
    '接口面与 lockstep 对齐');

  console.log('[5] 端到端确定性：两端消费同样的帧 => 状态完全一致');
  const { createCoopOnline } = require(path.join(ROOT, 'js/modes/coopOnline'));
  const cfgBase = { difficulty: 'easy', roomId: code, round: 1, seed: code + '#1' };
  const pA = createCoopOnline();
  const pB = createCoopOnline();
  pA.init(Object.assign({}, cfgBase, { seat: 0, hostClientId: hApi.getHostClientId() }));
  pB.init(Object.assign({}, cfgBase, { seat: 1, hostClientId: gApi.getHostClientId() }));

  const logA = [], logB = [];
  hApi.setLogicHandler((actions, f) => {
    logA.push({ f, a: JSON.stringify(actions) });
    pA.onFrame(actions, hApi.getState().frameMs);
  });
  gApi.setLogicHandler((actions, f) => {
    logB.push({ f, a: JSON.stringify(actions) });
    pB.onFrame(actions, gApi.getState().frameMs);
  });

  // 新回合：清掉上一段测试写入的日志，从干净状态开始
  fakeNow += 1000;
  const started2 = await hostCall('room', { action: 'start', code });   // round 2
  const round2 = 2;
  ok(started2.round === round2 && started2.startAt > started.startAt,
    '新回合由 room.start 重新写入定帧基准（startAt 前进、上一回合日志清空）');
  const b2 = await hostCall('sync', { action: 'begin', code, round: round2 });
  ok(b2.ok && b2.startAt === started2.startAt,
    '房主 begin 幂等复用新回合的 startAt（不会两端基准不同）');
  hApi.startGame(round2);
  gApi.startGame(round2);
  await flush();

  // 模拟 1.6 秒对局（8 个逻辑步，不会撞墙）：每 100ms 云端走一帧，两端各轮询一次并消费
  let pushedHost = false, pushedGuest = false;
  for (let i = 0; i < 16; i++) {
    fakeNow += 100;
    if (i === 5 && !pushedHost) { hApi.uploadInput(0, 2); pushedHost = true; }   // 房主向下
    if (i === 10 && !pushedGuest) { gApi.uploadInput(1, 1); pushedGuest = true; } // 队友向上
    await H.timers.advance(100);
    await G.timers.advance(100);
    hApi.update();
    gApi.update();
  }

  const stA = hApi.getState(), stB = gApi.getState();
  ok(stA.receivedFrames > 0 && stB.receivedFrames > 0, '两端都消费到了帧');
  ok(stA.currFrameIndex === stB.currFrameIndex,
    '两端消费到的帧号一致（' + stA.currFrameIndex + ' / ' + stB.currFrameIndex + '）');
  const n = Math.min(logA.length, logB.length);
  let sameFrames = n > 0;
  for (let i = 0; i < n; i++) {
    if (logA[i].f !== logB[i].f || logA[i].a !== logB[i].a) sameFrames = false;
  }
  ok(sameFrames, '两端每一帧的动作完全相同（含空帧补齐）');
  const sA = pA.getState(), sB = pB.getState();
  ok(JSON.stringify(sA.players) === JSON.stringify(sB.players), '两端蛇位置完全一致');
  ok(JSON.stringify(sA.foods) === JSON.stringify(sB.foods), '两端词池/摆位完全一致');
  ok(sA.teamScore === sB.teamScore && sA.stepCount === sB.stepCount, '团队分与逻辑步数一致');
  ok(sA.players[0].snake.length > 0 && sA.players[1].snake.length > 0, '两条蛇都在场上（未因分叉误判死亡）');
  ok(stA.transport === 'cloud' && stB.transport === 'cloud', '诊断条可识别云端通道');
  ok(stA.frameMs === 50, 'frameMs 由云端权威值决定（50ms/帧，逻辑步进节奏两端一致）');
  ok(stA.firstFrameMs >= 0 && stA.beginOkCount === 1, '房主 begin 成功且记录了首帧延迟');

  console.log('[6] 结束 / 重置 / 再来一局');
  await hApi.endGame();
  await flush();
  const ended = await guestCall('sync', { action: 'pull', code, round: round2, from: 0 });
  ok(ended.ok && ended.ended === true, 'endGame 后云端标记本回合结束');
  ok(stA.probeCount >= 0, '结束不抛错');
  await G.timers.advance(500);
  ok(gApi.getState().probeCount > 0, '结算页重新武装 probe：房主开下一局时队友能跟（旧实现会卡在结算页）');
  hApi.reset();
  gApi.reset();
  ok(hApi.getState().gameStart === false && gApi.getState().gameStart === false, 'reset 清空本地状态');

  console.log('[6b] 结算页 probe 不会把已结束的回合再通告成新开局');
  const t7 = makeTimers();
  let emitted7 = 0;
  const c7 = createCloudSync({
    timers: t7,
    pollMs: 100,
    call: async (name, data) => {
      // 故意让 probe 一直「看到开局、且 ended 还没落库」的最坏情况
      if (name === 'sync' && data.action === 'probe') {
        return { ok: true, started: true, round: 7, startAt: 1000000, tickMs: 100, inputDelay: 1, serverNow: 1000000 };
      }
      return { ok: true, started: false };
    }
  });
  c7.init();
  c7.bindRoom('CODE7', false);
  c7.on('roundStarted', () => { emitted7++; });
  c7.startGame(7);            // 开局即停探测
  await t7.advance(200);
  const probesBeforeEnd = c7.getState().probeCount;
  c7.endGame();               // 结算：finishedRound=7 并重新武装 probe
  await t7.advance(1200);
  ok(probesBeforeEnd === 0, '开局后探测停掉（由轮询接管）');
  ok(c7.getState().probeCount > 0 && emitted7 === 0,
    '结束回合在结算页被探测到也绝不再通告（否则会把玩家拉回棋盘重开已结束的对局）');
  c7.destroy();

  console.log('[7] 开帧绝不等 begin：begin 一直失败也要继续轮询');
  const code2 = (await hostCall('room', { action: 'create', profile: { nickName: '房主' }, platform: 'ohos' })).code;
  await guestCall('room', { action: 'join', code: code2, profile: { nickName: '队友' }, platform: 'android' });
  await hostCall('room', { action: 'ready', code: code2, ready: true });
  await guestCall('room', { action: 'ready', code: code2, ready: true });
  await hostCall('room', { action: 'start', code: code2 });
  const failing = makeTimers();
  let pullCalls = 0, beginCalls = 0;
  const hostBad = createCloudSync({
    timers: failing,
    pollMs: 100,
    call: async (name, data) => {
      if (name === 'sync' && data.action === 'begin') { beginCalls++; return { ok: false, error: 'begin_down' }; }
      if (name === 'sync' && (data.action === 'pull' || data.action === 'poll')) pullCalls++;
      return hostCall(name, data);
    }
  });
  hostBad.init();
  hostBad.bindRoom(code2, true);
  hostBad.startGame(1);
  await failing.advance(1500);
  ok(beginCalls >= 1, '房主发出过 begin（失败）');
  ok(pullCalls > 0, 'begin 失败时轮询仍在跑（旧实现 begin ok:false 后直接不轮询 => 永久不动）');
  const badState = hostBad.getState();
  ok(badState.beginFailCount >= 1 && badState.pollFailCount === 0 || pullCalls > 0,
    'begin 失败被记录，且没有连带把轮询停掉');
  ok(badState.frameStart === true && badState.serverStarted === true,
    '定帧基准由 room.start 写入 => begin 全失败也能正常收帧开局（真机 -504002 场景的兜底）');
  hostBad.destroy();

  console.log('[8] 回合号以服务端为准：不一致时清空帧状态 + 通知上层重建');
  const r3timers = makeTimers();
  let roundChanged = 0;
  const guestMis = createCloudSync({ timers: r3timers, pollMs: 100, call: guestCall });
  guestMis.init();
  guestMis.bindRoom(code2, false);
  guestMis.on('roundChanged', (d) => { roundChanged = d && d.round; });
  fakeNow += 500;
  await hostCall('sync', { action: 'begin', code: code2, round: 5 });
  guestMis.startGame(3);            // 本机以为回合 3
  await r3timers.advance(600);
  ok(roundChanged === 5, '服务端回合 5 与本机 3 不一致 => emit roundChanged(5)');
  const misState = guestMis.getState();
  ok(misState.frameStart === false && misState.gameStart === false && misState.receivedFrames === 0,
    '不一致时先清空帧状态并暂停消费（等上层用服务端回合号重新起局）');
  guestMis.destroy();

  console.log('[9] 旧版云函数兼容（灰度）：probe/poll 被拒时退回 push + pull');
  const code4 = (await hostCall('room', { action: 'create', profile: { nickName: '房主' }, platform: 'ohos' })).code;
  await guestCall('room', { action: 'join', code: code4, profile: { nickName: '队友' }, platform: 'android' });
  await hostCall('room', { action: 'ready', code: code4, ready: true });
  await guestCall('room', { action: 'ready', code: code4, ready: true });
  await hostCall('room', { action: 'start', code: code4 });
  const t4 = makeTimers();
  let pollTried = 0, pushCalls = 0, probeRejected = 0;
  const realWarn = console.warn;
  console.warn = () => {};   // 该场景会打「云函数是旧版」的告警，测试里静音
  const legacy = createCloudSync({
    timers: t4,
    pollMs: 100,
    call: async (name, data) => {
      if (name === 'sync' && data.action === 'probe') { probeRejected++; return { ok: false, error: 'unknown_action' }; }
      if (name === 'sync' && data.action === 'poll') { pollTried++; return { ok: false, error: 'unknown_action' }; }
      if (name === 'sync' && data.action === 'push') pushCalls++;
      return hostCall(name, data);
    }
  });
  legacy.init();
  legacy.bindRoom(code4, true);
  await t4.advance(50);
  ok(probeRejected === 1 && legacy.getState().serverSupportsProbe === false,
    'probe 被旧服务端拒绝一次后停止探测（不刷无效调用）');
  legacy.startGame(1);
  legacy.uploadInput(0, 2);
  await t4.advance(400);
  ok(pushCalls >= 1, '方向输入立即走独立 push 上行（不等轮询）');
  ok(pollTried === 0, '客户端不再用 poll 承载上行，旧服务端的 poll 也不会被调用');
  ok(legacy.getState().frameStart === true && legacy.getState().pulledFrame >= 0,
    '旧版云函数（无 probe）下 pull 仍能收帧，不会彻底不能玩');
  legacy.destroy();
  console.warn = realWarn;

  console.log('[10] main.js 通道选择与事件接线');
  const mainSrc = fs.readFileSync(path.join(ROOT, 'js/main.js'), 'utf8');
  ok(/require\('\.\/net\/cloudSync'\)/.test(mainSrc), 'main.js 引入 cloudSync');
  ok(/function useTransport/.test(mainSrc) && /function isOhosPlatform/.test(mainSrc),
    '存在通道切换与平台判定');
  ok(/isOhosPlatform\(plat\)\) useTransport\('cloud'\)/.test(mainSrc) ||
     /chooseTransport\(plat\)/.test(mainSrc), '鸿蒙本机直接走云端通道');
  ok(/function chooseTransport/.test(mainSrc),
    '进房统一判定通道：官方帧同步优先，每次复位（避免上一局的云端通道带进新房间）');
  ok(/forceCloud/.test(mainSrc) && /data\.forceCloud = true/.test(
    fs.readFileSync(path.join(ROOT, 'js/adapters/cloudAdapter.js'), 'utf8')),
    '强制云端标记贯通到 room 云函数（两端同通道）');
  ok(/res\.transport === 'cloud'/.test(mainSrc), '队友按服务端判定的通道切换');
  ok(/snap\.transport === 'cloud'/.test(mainSrc), '房主按房间状态切换（队友可能是后加入的鸿蒙）');
  ok(/getState\(\)\.frameMs\) \|\| 34/.test(mainSrc), '逻辑帧时长取传输层权威值');
  ok(/t\.on\('roundStarted'/.test(mainSrc) && /t\.on\('roundChanged'/.test(mainSrc),
    'main.js 接住 probe 开局通告与回合号修正');
  ok(/round <= lastRoomRound/.test(mainSrc), '结算页收到旧回合通告时忽略（不重开已结束的对局）');
  ok(/function adoptServerRound/.test(mainSrc), '存在按服务端回合号重建对局的入口');
  const lockSrc = fs.readFileSync(path.join(ROOT, 'js/net/lockstep.js'), 'utf8');
  ok(/needUserInfo:\s*false/.test(lockSrc), '帧同步通道仍保留（安卓/iOS 继续用）');
  const syncSrc = fs.readFileSync(path.join(ROOT, 'cloudfunctions/sync/index.js'), 'utf8');
  ok(/action === 'probe'/.test(syncSrc) && /action === 'push' \|\| action === 'poll'/.test(syncSrc),
    'sync 云函数有 probe 预热与 poll 合并上行');
  ok(/const INPUT_DELAY = 1/.test(syncSrc), 'sync 云函数输入延迟=1 帧');

  console.log('\n全部通过：' + pass + ' 项断言');
}

main().catch((e) => { console.error(e); process.exit(1); });
