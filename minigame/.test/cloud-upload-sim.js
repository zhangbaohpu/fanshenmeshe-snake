/**
 * 云端上报链路模拟：验证结算时调用 submitRound，且本地存档同时保留。
 * 运行：node .test/cloud-upload-sim.js
 */
const path = require('path');
const root = path.resolve(__dirname, '..');
const bus = require(path.join(root, 'js/core/eventBus'));
const RR = require(path.join(root, 'js/core/roundRecord'));
const CFG = require(path.join(root, 'js/config'));

const store = {};
const calls = [];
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
      collection: () => ({
        where: () => ({ watch: () => ({ close() {} }) })
      })
    }),
    callFunction: ({ name, data }) => {
      calls.push({ name, data });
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
  console.log('\n[1] 云适配器初始化');
  ok(main.app.cloudReady === true, 'cloudReady = true');
  ok(main.app.dataSource === 'cloud', 'dataSource = cloud');

  console.log('\n[2] 结算触发上报');
  const report = RR.create({ score: 120, words: ['赛博', '朋克'], duration: 30 });
  bus.emit('onGameOver', { record: report });
  await new Promise((r) => setTimeout(r, 100));
  const submits = calls.filter((c) => c.name === 'submitRound');
  ok(submits.length >= 1, 'submitRound 被调用 ' + submits.length + ' 次');
  ok(submits.length >= 1 && submits[submits.length - 1].data.record.score === 120, '上报分数正确');

  console.log('\n[3] 本地存档仍保留');
  const save = store[CFG.SAVE_KEY];
  ok(!!save && save.history.length === 1, '本地 history 写入 1 局');
  ok(!!save && save.best === 120, '本地最高分更新');

  console.log('\n========== 结果 ==========');
  console.log(fail === 0 ? '全部通过' : ('失败 ' + fail));
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
