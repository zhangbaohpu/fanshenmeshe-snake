/**
 * 房主控制权回归：暂停 / 继续 / 重置通过帧同步控制指令两端同帧生效。
 * 队友伪造控制帧（p=1 或 id 不是房主 clientId）必须被丢弃。
 * 运行：node .test/coop-control-sim.js
 */
const path = require('path');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');
const bus = require(path.join(ROOT, 'js/core/eventBus'));
const FL = require(path.join(ROOT, 'js/core/foodLayout'));
const { createCoopOnline, CTRL } = require(path.join(ROOT, 'js/modes/coopOnline'));

let pass = 0;
function ok(cond, msg) {
  assert.ok(cond, 'FAIL: ' + msg);
  console.log('  ok - ' + msg);
  pass++;
}
function ctrl(code, p, id) {
  return JSON.stringify({ p: p === undefined ? 0 : p, id: id === undefined ? 101 : id, e: 'CTRL', c: code });
}
function dir(p, a) { return JSON.stringify({ p, a }); }

const cfg = { difficulty: 'easy', seat: 0, roomId: 'CTRL1', seed: 'CTRL1#1', hostClientId: 101 };
const origMakeFood = FL.makeFood;

console.log('[1] 房主暂停：两端同帧冻结');
bus.clear();
FL.makeFood = () => ({
  x: 19, y: 19, orient: 'h', cells: [{ x: 19, y: 19 }], chars: ['?'], word: { t: '?', tier: 'small' }
});
const A = createCoopOnline(), B = createCoopOnline();
A.init(Object.assign({}, cfg, { seat: 0 }));
B.init(Object.assign({}, cfg, { seat: 1 }));
A.onFrame([dir(0, 4), dir(1, 3)], 200);
B.onFrame([dir(0, 4), dir(1, 3)], 200);
const beforeA = JSON.stringify(A.getState().players);
const beforeB = JSON.stringify(B.getState().players);
ok(beforeA === beforeB, '暂停前两端蛇位置一致');

A.onFrame([ctrl(CTRL.PAUSE), dir(0, 4), dir(1, 3)], 34);
B.onFrame([ctrl(CTRL.PAUSE), dir(0, 4), dir(1, 3)], 34);
ok(A.getState().paused && B.getState().paused, '房主暂停帧两端同时生效');
for (let i = 0; i < 20; i++) {
  const f = [dir(0, 4), dir(1, 3)];
  A.onFrame(f, 200); B.onFrame(f, 200);
}
ok(JSON.stringify(A.getState().players) === JSON.stringify(B.getState().players), '暂停期间两端仍完全一致');
ok(JSON.stringify(A.getState().players) === beforeA, '暂停期间蛇不再移动');

console.log('[2] 队友伪造控制帧被拒绝，只有真房主能继续');
A.onFrame([ctrl(CTRL.RESUME, 1), dir(0, 4)], 200);   // 队友伪造
B.onFrame([ctrl(CTRL.RESUME, 1), dir(0, 4)], 200);
A.onFrame([ctrl(CTRL.RESUME, 0, 999), dir(0, 4)], 200); // p=0 但 id 不是房主
B.onFrame([ctrl(CTRL.RESUME, 0, 999), dir(0, 4)], 200);
ok(A.getState().paused && B.getState().paused, '队友伪造继续帧不改变暂停状态');
A.onFrame([ctrl(CTRL.RESUME), dir(0, 4), dir(1, 3)], 200);
B.onFrame([ctrl(CTRL.RESUME), dir(0, 4), dir(1, 3)], 200);
ok(!A.getState().paused && !B.getState().paused, '房主继续帧两端同时恢复');
ok(JSON.stringify(A.getState().players) === JSON.stringify(B.getState().players), '恢复后两端仍一致');

console.log('[3] 房主重置：同种子两端回到起点');
FL.makeFood = (word) => ({
  x: 9, y: 10, orient: 'h', cells: [{ x: 9, y: 10 }], chars: Array.from(word.t), word
});
const C = createCoopOnline(), D = createCoopOnline();
C.init(Object.assign({}, cfg, { seat: 0 }));
D.init(Object.assign({}, cfg, { seat: 1 }));
C.onFrame([dir(0, 4), dir(1, 3)], 200); // host 向右吃到 (9,10)
D.onFrame([dir(0, 4), dir(1, 3)], 200);
ok(C.getState().score > 0 && C.getState().score === D.getState().remoteScore,
   '重置前两端对 host 得分认知一致且已得分');
C.onFrame([ctrl(CTRL.RESET)], 34);
D.onFrame([ctrl(CTRL.RESET)], 34);
ok(C.getState().score === 0 && D.getState().score === 0, '重置后两端各自分数归零');
ok(C.getState().players[0].snake[0].x === 8 && D.getState().players[0].snake[0].x === 8,
   '重置后蛇回到初始位置');
ok(JSON.stringify(C.getState().players) === JSON.stringify(D.getState().players), '重置后两端状态仍一致');

FL.makeFood = origMakeFood;
console.log('\n[coop-control-sim] 全部通过，共 ' + pass + ' 项');
