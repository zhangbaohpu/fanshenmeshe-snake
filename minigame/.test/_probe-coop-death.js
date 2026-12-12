/**
 * 临时探针：受控验证「一方先死、另一方仍活着时不会结算」。
 * host 一路向上撞墙；guest 沿一个 3x5 矩形循环绕圈（不会撞墙、不会撞自己）。
 * 运行：node .test/_probe-coop-death.js
 */
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const bus = require(path.join(ROOT, 'js/core/eventBus'));
const { createCoopOnline } = require(path.join(ROOT, 'js/modes/coopOnline'));

const cfg = {
  roomId: 'ABCDE', round: 1, difficulty: 'easy', seed: 'ABCDE#1',
  groupKey: 'a|b', groupMembers: ['a', 'b'], hostClientId: 1001
};
const host = createCoopOnline();
const guest = createCoopOnline();
host.init(Object.assign({}, cfg, { seat: 0 }));
guest.init(Object.assign({}, cfg, { seat: 1 }));

let gameOver = 0;
bus.on('onGameOver', () => { gameOver++; });

const CODE = { up: 1, down: 2, left: 3, right: 4 };
const act = (seat, name) => JSON.stringify({ p: seat, a: CODE[name] });

// 4 帧 = 1 个逻辑步（50ms 帧 / 200ms 步）
const FRAMES_PER_STEP = 4;

// 队友路线：下 4 步 → 右 2 步 → 上 4 步 → 左 2 步（12 步一循环，3x5 周长 16 > 蛇长 3）
function guestDirAt(step) {
  const k = step % 12;
  if (k < 4) return 'down';
  if (k < 6) return 'right';
  if (k < 10) return 'up';
  return 'left';
}

let step = 0;
let frames = 0;
let emittedAtStep = 0;
while (step < 24 && !gameOver) {
  // 每个逻辑步开始时各给一条方向（host 一直向上）
  const actions = [act(0, 'up'), act(1, guestDirAt(step))];
  for (let i = 0; i < FRAMES_PER_STEP; i++) {
    frames++;
    host.onFrame(actions, 50);
    guest.onFrame(actions, 50);
    if (i === 0) { /* 动作只在第一帧下发，模拟一步内一次转向 */ }
    if (gameOver) break;
  }
  step++;
  const hs = host.getState();
  const gs = guest.getState();
  if (step % 2 === 0 || gameOver) {
    console.log('step=' + hs.stepCount + ' hostAlive=' + hs.myAlive +
      ' guestAlive=' + hs.otherAlive + ' over=' + hs.over + ' 结算=' + gameOver);
  }
  if (gameOver) { emittedAtStep = hs.stepCount; }
}

const hs = host.getState();
console.log('--- 结果 ---');
console.log('房主存活=' + hs.myAlive + ' 队友存活=' + hs.otherAlive +
  ' over=' + hs.over + ' 结算次数=' + gameOver);
console.log(hs.myAlive === false && hs.otherAlive === true
  ? (gameOver === 0
    ? '✓ 一方死亡未触发结算（旁观者模式正确）'
    : '✗ 一方死亡却触发了结算 step=' + emittedAtStep)
  : '（本探针没造出「一死一活」的局面，需调整路线）');
