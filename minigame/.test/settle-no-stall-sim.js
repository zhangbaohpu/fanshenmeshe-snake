/**
 * 结算卡顿回归：验证 onGameOver 后结算页立即切换，
 * 云端上报 / 数据刷新即使网络很慢也不阻塞页面。
 * 运行：node .test/settle-no-stall-sim.js
 */
const path = require('path');
const root = path.resolve(__dirname, '..');
const bus = require(path.join(root, 'js/core/eventBus'));
const RR = require(path.join(root, 'js/core/roundRecord'));
const CFG = require(path.join(root, 'js/config'));

const store = {};
const calls = [];
const SLOW_MS = 600; // 模拟慢网络：submitRound 要 600ms 才返回

function makeCtx() {
  return new Proxy({}, {
    get(t, k) {
      if (k === 'createLinearGradient') return () => ({ addColorStop() {} });
      if (k === 'measureText') return () => ({ width: 0 });
      if (k === 'getImageData') return () => ({ data: [] });
      return (typeof t[k] !== 'undefined') ? t[k] : () => {};
    },
    set(t, k, v) { t[k] = v; return true; }
  });
}

global.wx = {
  getStorageSync: (k) => store[k],
  setStorageSync: (k, v) => { store[k] = v; },
  getSystemInfoSync: () => ({ windowWidth: 390, windowHeight: 844 }),
  createCanvas: () => ({ width: 0, height: 0, getContext: () => makeCtx() }),
  onTouchStart: () => {},
  cloud: {
    init: () => {},
    database: () => ({
      collection: () => ({ where: () => ({ watch: () => ({ close() {} }) }) })
    }),
    callFunction: ({ name, data }) => {
      calls.push({ name, data, ts: Date.now() });
      if (name === 'submitRound') {
        // 慢网络：延迟返回，验证这段等待不会卡住结算页
        return new Promise((resolve) =>
          setTimeout(() => resolve({ result: { ok: true } }), SLOW_MS));
      }
      if (name === 'getMyProfile') {
        return Promise.resolve({ result: { ok: true, profile: { totalGames: 0, best: 0, totalScore: 0, totalWords: 0 } } });
      }
      if (name === 'getMyRecords') return Promise.resolve({ result: { ok: true, records: [] } });
      if (name === 'getGlobalCloud') return Promise.resolve({ result: { ok: true, items: [] } });
      return Promise.resolve({ result: { ok: true } });
    }
  }
};
global.requestAnimationFrame = () => 0;

let fail = 0;
function ok(c, m) { if (!c) { fail++; console.log('  x ' + m); } else console.log('  v ' + m); }

const main = require(path.join(root, 'js/main'));
main.app.plugin = { getState: () => ({}) };

(async () => {
  await main.start();

  console.log('\n[1] 模拟游戏结束（云端上报设 600ms 慢网络）');
  const report = RR.create({ score: 320, words: ['赛博', '朋克', '霓虹'], duration: 42 });
  const t0 = Date.now();
  bus.emit('onGameOver', { record: report });
  const switchCost = Date.now() - t0;

  console.log('\n[2] 结算页必须立即切换（不等待网络）');
  ok(main.app.screen === 'result', 'onGameOver 同步后已经切到 result 页');
  ok(switchCost < 100, '切换耗时 ' + switchCost + 'ms < 100ms（未被网络阻塞）');
  ok(main.app.lastRecord.score === 320, '结算数据已就位');
  ok(main.app.profile.best === 320, 'BEST 立即更新为 320');

  console.log('\n[3] 本地存档同步落地（不等云端）');
  const save = store[CFG.SAVE_KEY];
  ok(!!save && save.history.length === 1, '本地 history 已写入 1 局');
  ok(!!save && save.best === 320, '本地 best 已更新为 320');

  console.log('\n[4] 云上报在后台最终完成');
  // 本地存档 await 后让出一次微任务，云上报随之在后台发出
  await new Promise((r) => setTimeout(r, 0));
  ok(calls.some((c) => c.name === 'submitRound'), 'submitRound 已在后台发出');
  await new Promise((r) => setTimeout(r, SLOW_MS + 150));
  ok(main.app.cloudLastSyncOk === true, '慢网络返回后云上报标记成功');

  console.log('\n========== 结果 ==========');
  console.log(fail === 0 ? '全部通过' : ('失败 ' + fail));
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
