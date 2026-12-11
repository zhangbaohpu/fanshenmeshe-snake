/**
 * 组队多词回归（帧同步确定性架构）
 * 运行：node .test/coop-multi-food-sim.js
 *
 * 验证：开局同时 3 个词、位置不重叠、两端词池一致、吃整词即时补词、
 * 两端状态一致（帧同步确定性）。旧的世界账本同步接口已移除。
 */
const path = require('path');
const assert = require('assert');
const ROOT = path.resolve(__dirname, '..');
const bus = require(path.join(ROOT, 'js/core/eventBus'));
const FL = require(path.join(ROOT, 'js/core/foodLayout'));
const { createCoopOnline } = require(path.join(ROOT, 'js/modes/coopOnline'));

let pass = 0;
function ok(cond, msg) {
  assert.ok(cond, 'FAIL: ' + msg);
  console.log('  ok - ' + msg);
  pass++;
}
function farFood() {
  return { id: 'far', x: 19, y: 19, orient: 'h', cells: [{ x: 19, y: 19 }], chars: ['?'], word: { t: '?', tier: 'small' } };
}

bus.clear();
const host = createCoopOnline();
host.init({ difficulty: 'easy', seat: 0, roomId: 'ABCDE', seed: 'ABCDE#1', round: 1 });

console.log('[1] 开局本地同时存在多个词');
let st = host.getState();
ok(st.foods.length === 3, '开局生成 3 个词');
ok(st.food && st.food.word === st.foods[0].word, 'food 字段保留首个词，兼容旧渲染');
ok(new Set(st.foods.map((f) => f.x + ',' + f.y)).size === 3, '多个词位置不重叠');

console.log('[2] 两端相同种子 => 词池完全一致（无需世界账本同步）');
const guest = createCoopOnline();
guest.init({ difficulty: 'easy', seat: 1, roomId: 'ABCDE', seed: 'ABCDE#1', round: 1 });
const gs = guest.getState();
ok(gs.foods.length === 3, '队友同样生成 3 个词');
ok(JSON.stringify(gs.foods.map((f) => [f.x, f.y, f.word])) ===
   JSON.stringify(st.foods.map((f) => [f.x, f.y, f.word])),
   '两端词池内容/位置完全一致（同种子确定性）');

console.log('[3] 吃词：碰任意格吃整词 + 立即补词 + 两端一致');
const origMakeFood = FL.makeFood;
// 每个实例「首个词」固定放到 host 蛇头前方 (9,10)，其余放远处，精确命中。
// 关键：每次 init 前重置计数，模拟两端各自独立进程（真实环境各跑各的）。
let placed = 0;
FL.makeFood = (word) => {
  if (placed++ === 0) {
    return { x: 9, y: 10, orient: 'h', cells: [{ x: 9, y: 10 }], chars: Array.from(word.t), word };
  }
  return farFood();
};
bus.clear();
const H = createCoopOnline();
placed = 0;
H.init({ difficulty: 'easy', seat: 0, roomId: 'ZZ', seed: 'ZZ#1', round: 1 });
const G = createCoopOnline();
placed = 0;
G.init({ difficulty: 'easy', seat: 1, roomId: 'ZZ', seed: 'ZZ#1', round: 1 });
let ate = 0;
bus.on('onEat', () => ate++);
// 推进一个步长，host 向右命中 (9,10)
H.onFrame([JSON.stringify({ p: 0, a: 4 })], 200);
G.onFrame([JSON.stringify({ p: 0, a: 4 })], 200);
ok(ate >= 1, '碰到词任意格即整词吃到');
ok(H.getState().foods.length === 3 && G.getState().foods.length === 3, '两端都保持 3 个词');
ok(JSON.stringify(H.getState().foods.map((f) => [f.x, f.y, f.word])) ===
   JSON.stringify(G.getState().foods.map((f) => [f.x, f.y, f.word])),
   '吃词补词后两端词池仍完全一致（确定性）');

console.log('[4] 团队总分 = 两人分数之和，各自独立');
const hs = H.getState(), gs2 = G.getState();
ok(hs.teamScore === hs.score + hs.remoteScore, '团队总分等于两人分数之和');
ok(hs.teamScore === gs2.teamScore, '两端团队总分一致');

FL.makeFood = origMakeFood;
console.log('\n[coop-multi-food-sim] 全部通过，共 ' + pass + ' 项');
