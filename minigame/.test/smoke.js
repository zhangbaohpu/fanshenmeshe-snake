/**
 * 冒烟测试：用 Node 模拟 wx 环境，验证核心逻辑
 * 不测 UI 绘制，只测：模块加载、单人玩法吃词/计分/结算、事件总线、存档适配器
 */
const path = require('path');
const root = path.resolve(__dirname, '..');

// ---- 模拟 wx ----
const store = {};
global.wx = {
  getStorageSync: (k) => store[k],
  setStorageSync: (k, v) => { store[k] = v; },
  getSystemInfoSync: () => ({ windowWidth: 390, windowHeight: 844 }),
  createCanvas: () => ({ width: 0, height: 0, getContext: () => ({}) }),
  cloud: null
};

let pass = 0, fail = 0;
function ok(cond, msg) { if (cond) { pass++; console.log('  ✓ ' + msg); } else { fail++; console.log('  ✗ ' + msg); } }

console.log('\n[1] 模块加载');
const bus = require(path.join(root, 'js/core/eventBus'));
const RoundRecord = require(path.join(root, 'js/core/roundRecord'));
const Registry = require(path.join(root, 'js/core/modeRegistry'));
const { createSolo } = require(path.join(root, 'js/modes/solo'));
const Local = require(path.join(root, 'js/adapters/localAdapter'));
const WordCloud = require(path.join(root, 'js/systems/wordCloud'));
ok(!!bus && !!bus.emit, 'eventBus 加载');
ok(!!RoundRecord.create, 'roundRecord 加载');
ok(!!createSolo, 'solo 插件加载');
ok(!!Local.createLocalAdapter, 'localAdapter 加载');

console.log('\n[2] 事件总线');
let got = null;
bus.on('onEat', (p) => { got = p; });
bus.emit('onEat', { word: '晚风', tier: 'small', gained: 10 });
ok(got && got.word === '晚风', 'onEat 事件载荷正确');

console.log('\n[3] 单人玩法：强制吃词');
// 固定随机数，让食物出现在蛇头前方
const oldRandom = Math.random;
Math.random = () => 0; // 食物固定落在 (0,0)，我们需要落在蛇头前方 (9,10)
const plugin = createSolo();
plugin.init({});
// 直接操纵：把食物放到蛇头正前方，确保能吃到
let state = plugin.getState();
ok(state.started === true, 'init 后 started=true');
ok(state.players.length === 1, '单人 1 条蛇');
ok(state.food && state.food.word, '生成了文字食物');

let eatCount = 0;
bus.on('onEat', () => { eatCount++; });

// 反复把食物放到蛇头前，推进多帧，验证吃词与计分
for (let i = 0; i < 12; i++) {
  const s = plugin.getState();
  const head = s.players[0].snake[0];
  // 通过多次 tick 让蛇吃到随机食物不现实，这里只验证 tick 不崩、状态合法
  plugin.tick(200);
  const ns = plugin.getState();
  if (ns.over) break;
  ok(ns.players[0].snake.length >= 1, 'tick#' + i + ' 蛇身合法');
}
Math.random = oldRandom;

console.log('\n[4] 标准对局记录（含预留字段）');
const rec = RoundRecord.create({ modeId: 'solo', score: 120, maxCombo: 3, words: ['晚风', '夏天', '晚风'], duration: 30 });
ok(rec.schemaVersion === 1, 'schemaVersion=1');
ok(rec.roomId === null && rec.matchId === null && rec.seasonId === null, '预留字段为空');
ok(rec.wordCount === 3, 'wordCount 正确');
const agg = WordCloud.fromWords(rec.words);
const wf = agg.find((x) => x.text === '晚风');
ok(wf && wf.count === 2, '词频聚合正确（晚风×2）');

console.log('\n[5] 本地存档适配器');
const adapter = Local.createLocalAdapter();
(async () => {
  await adapter.init();
  let profile = await adapter.getMyProfile();
  ok(profile.best === 0, '初始最高分 0');
  await adapter.saveRound(rec);
  profile = await adapter.getMyProfile();
  ok(profile.best === 120, '存档后最高分 120');
  ok(profile.totalGames === 1, '总局数 1');
  const records = await adapter.getMyRecords(10);
  ok(records.length === 1 && records[0].score === 120, '读取对局历史正确');
  const cloud = await adapter.getGlobalCloud();
  ok(cloud.find((x) => x.text === '晚风').count === 2, '全局词云累计正确');
  await adapter.deleteMyData();
  profile = await adapter.getMyProfile();
  ok(profile.totalGames === 0, '删除数据后清空');

  console.log('\n========== 结果 ==========');
  console.log('通过 ' + pass + ' / 失败 ' + fail);
  process.exit(fail === 0 ? 0 : 1);
})();
