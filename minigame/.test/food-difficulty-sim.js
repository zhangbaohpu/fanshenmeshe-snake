/**
 * 布局+难度回归：
 * 1) 词可横/竖占多格，格子不越界、不压蛇身
 * 2) 蛇头碰到词任意一格即吃到（不再要求精准落在起点格）
 * 3) 难度影响初始长度/速度/倍率，并写入对局记录
 * 4) 快照可跨端重建完整词布局
 * 运行：node .test/food-difficulty-sim.js
 */
const path = require('path');
const root = path.resolve(__dirname, '..');
const CFG = require(path.join(root, 'js/config'));
const FL = require(path.join(root, 'js/core/foodLayout'));
const RR = require(path.join(root, 'js/core/roundRecord'));

let fail = 0;
function ok(c, m) { if (!c) { fail++; console.log('  x ' + m); } else console.log('  v ' + m); }

console.log('\n[1] 词横竖布局');
const word = { t: '烤红薯', tier: 'medium' };
const occupied = { '8,8': 1, '9,8': 1 };
let sawH = false, sawV = false, allValid = true;
for (let i = 0; i < 200; i++) {
  const food = FL.makeFood(word, occupied, { grid: 20, rnd: () => Math.random() });
  if (food.orient === 'h') sawH = true; else sawV = true;
  if (food.cells.length !== 3) allValid = false;
  food.cells.forEach((c) => {
    if (c.x < 0 || c.x >= 20 || c.y < 0 || c.y >= 20) allValid = false;
    if (occupied[c.x + ',' + c.y]) allValid = false;
  });
  // 横向：同一行连续；竖向：同一列连续
  if (food.orient === 'h' && food.cells.some((c, k) => c.x !== food.x + k || c.y !== food.y)) allValid = false;
  if (food.orient === 'v' && food.cells.some((c, k) => c.y !== food.y + k || c.x !== food.x)) allValid = false;
}
ok(sawH && sawV, '横向与竖向都生成过');
ok(allValid, '所有格子在界内、不压蛇身、排列连续');

console.log('\n[2] 碰到任意一格即命中');
const food = { x: 5, y: 5, orient: 'h', cells: [{ x: 5, y: 5 }, { x: 6, y: 5 }, { x: 7, y: 5 }] };
ok(FL.foodContains(food, 5, 5) === true, '命中首格');
ok(FL.foodContains(food, 6, 5) === true, '命中中间格');
ok(FL.foodContains(food, 7, 5) === true, '命中末格');
ok(FL.foodContains(food, 8, 5) === false, '词外不命中');
const vfood = { x: 3, y: 2, orient: 'v', cells: [{ x: 3, y: 2 }, { x: 3, y: 3 }] };
ok(FL.foodContains(vfood, 3, 3) === true, '竖排命中第二格');

console.log('\n[3] 难度参数');
const e = CFG.DIFFICULTY.easy, h = CFG.DIFFICULTY.hard;
ok(e.tickBase > h.tickBase, '简单比困难初始速度慢（tickBase 更大）');
ok(e.startLen < h.startLen, '简单初始蛇更短');
ok(h.scoreMul > e.scoreMul, '困难得分倍率更高');

console.log('\n[4] 对局记录含难度');
const rec = RR.create({ score: 100, difficulty: 'hard' });
ok(rec.difficulty === 'hard', 'difficulty=hard 写入 record');
ok(RR.create({}).difficulty === 'easy', '默认 difficulty=easy');

console.log('\n[5] 快照重建完整布局');
const snap = FL.foodToState({ x: 5, y: 9, orient: 'v', cells: [{ x: 5, y: 9 }, { x: 5, y: 10 }], chars: ['w', 'o'], word: { t: 'wo', tier: 'small' } });
const rebuilt = FL.foodFromSnapshot(snap, { wo: { t: 'wo', tier: 'small' } });
ok(rebuilt.cells.length === 2 && rebuilt.orient === 'v', '跨端恢复 cells 与 orient');
ok(FL.foodContains(rebuilt, 5, 10) === true, '恢复后碰撞判定仍正确');

console.log('\n========== 结果 ==========');
console.log(fail === 0 ? '全部通过' : ('失败 ' + fail));
process.exit(fail === 0 ? 0 : 1);
