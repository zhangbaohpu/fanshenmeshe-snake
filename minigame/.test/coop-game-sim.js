/**
 * 联网双人玩法回归（帧同步确定性架构）
 * 运行：node .test/coop-game-sim.js
 *
 * 玩法断言与单人一致：难度步进、禁止掉头、吃整词即时补词、
 * 一人失败队友继续、全灭结算、各自独立记录。
 * 接口从旧的 buildSync/applyWorld 改为帧同步 onFrame / consumePendingCode。
 */
const path = require('path');
const fs = require('fs');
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
const CFG = require(path.join(ROOT, 'js/config'));

function farFood(id) {
  return { id: id || 'far', x: 19, y: 19, orient: 'h', cells: [{ x: 19, y: 19 }], chars: ['?'], word: { t: '?', tier: 'small' } };
}

console.log('[1] 难度影响本机步进');
const origMakeFood = FL.makeFood;
FL.makeFood = () => farFood();
bus.clear();
let p = createCoopOnline();
p.init({ difficulty: 'hard', seat: 0, roomId: 'ABCDE', seed: 'ABCDE#1' });
p.onFrame([], 130); // hard tickBase=130，刚好一步
ok(p.getState().players[0].snake[0].x === 9, 'hard：130ms 步进一次');
p = createCoopOnline();
p.init({ difficulty: 'easy', seat: 1, roomId: 'ABCDE', seed: 'ABCDE#1' });
p.onFrame([], 199);
ok(p.getState().players[1].snake[0].x === 12, 'easy：199ms 不到 200ms，不步进');
p.onFrame([], 1);
ok(p.getState().players[1].snake[0].x === 11, '队友端本机就跑自己的蛇（向左）');

console.log('[2] 两条蛇同时推进（帧同步下两端各跑两条，靠输入还原）');
bus.clear();
p = createCoopOnline();
p.init({ difficulty: 'easy', seat: 0, roomId: 'ABCDE', seed: 'ABCDE#1' });
p.onFrame([JSON.stringify({ p: 0, a: 4 }), JSON.stringify({ p: 1, a: 3 })], 200);
ok(p.getState().players[1].snake[0].x === 11, '队友蛇按输入前进（12->11）');
ok(p.getState().players[0].snake[0].x === 9, '自己的蛇同时也前进一步');

console.log('[3] 方向只通过帧输入上传（consumePendingCode）');
bus.clear();
p = createCoopOnline();
p.init({ difficulty: 'easy', seat: 0, roomId: 'ABCDE', seed: 'ABCDE#1' });
p.onInput(0, { x: 0, y: 1 });
ok(p.consumePendingCode() === 2, '本机输入转成方向码上传（DOWN=2）');
ok(p.consumePendingCode() === 0, '上传后待定方向清空，避免重复上报');
// 状态不因本地输入直接改变（等帧回灌）
ok(p.getState().players[0].dir.x === 1 && p.getState().players[0].dir.y === 0,
   '本地输入不直接改状态，严格等帧同步回灌');

console.log('[3b] 连点不会变成 180° 掉头（点转向却撞墙的根因）');
bus.clear();
FL.makeFood = () => farFood();
p = createCoopOnline();
p.init({ difficulty: 'easy', seat: 0, roomId: 'ABCDE', seed: 'ABCDE#1' });
// 蛇向右；同一逻辑步内先点「下」再点「左」。左相对「已生效方向=右」是反向，
// 必须被丢弃 —— 旧实现相对「待生效方向=下」判定，会放过它，下一步就变成
// 从右直接拐左（钻自己身体 / 撞墙）。
p.onInput(0, { x: 0, y: 1 });
ok(p.consumePendingCode() === 2, '先按下：合法，上报 DOWN');
p.onInput(0, { x: -1, y: 0 });
ok(p.consumePendingCode() === 0, '同一逻辑步内再按左（相对已生效方向是反向）：被丢弃，不上报');
p.onFrame([JSON.stringify({ p: 0, a: 2 }), JSON.stringify({ p: 0, a: 3 })], 200);
const rs = p.getState().players[0];
ok(rs.alive === true, '两端执行同一批动作时不会因反向而撞死');
ok(rs.dir.x === 0 && rs.dir.y === 1, '最终朝下（反向那条被丢弃，而不是生效）');

console.log('[4] 吃词：整词吃 + 立即补词 + onEat 事件');
bus.clear();
// 首个生成的词固定放在 host 蛇头前方 (9,10)，其余放远处
let placed = 0;
FL.makeFood = (word) => {
  if (placed++ === 0) {
    return { x: 9, y: 10, orient: 'h', cells: [{ x: 9, y: 10 }], chars: Array.from(word.t), word };
  }
  return farFood();
};
p = createCoopOnline();
placed = 0;
p.init({ difficulty: 'easy', seat: 0, roomId: 'ABCDE', seed: 'ABCDE#1' });
const beforeCnt = p.getState().foods.length;
let ate = 0;
bus.on('onEat', () => ate++);
p.onFrame([JSON.stringify({ p: 0, a: 4 })], 200); // 向右一步命中 (9,10)
ok(ate >= 1, '碰到词任意格即整词吃到，触发 onEat');
ok(p.getState().foods.length === beforeCnt, '吃词后立即补新词，词池数量不变');

console.log('[5] 帧序列确定性：相同输入两端状态一致');
FL.makeFood = origMakeFood; // 恢复真实摆词，两端用同一种子 => 词池一致
bus.clear();
const A = createCoopOnline(), B = createCoopOnline();
A.init({ difficulty: 'easy', seat: 0, roomId: 'RX', seed: 'RX#1' });
B.init({ difficulty: 'easy', seat: 1, roomId: 'RX', seed: 'RX#1' });
const seq = [];
for (let i = 0; i < 30; i++) {
  seq.push([JSON.stringify({ p: 0, a: i < 5 ? 4 : 2 }), JSON.stringify({ p: 1, a: i < 5 ? 3 : 2 })]);
}
for (const f of seq) { A.onFrame(f, 34); B.onFrame(f, 34); }
ok(JSON.stringify(A.getState().players) === JSON.stringify(B.getState().players),
   '相同帧序列 => 两端蛇位置完全一致');
const as = A.getState(), bs = B.getState();
ok(as.teamScore === bs.teamScore, '相同帧序列 => 两端团队总分一致');
// A 是 seat0：它的 score 应等于 B（seat1）看到的对方分数 remoteScore
ok(as.score === bs.remoteScore && as.remoteScore === bs.score,
   '两端各自分数独立且互相看到对方分数一致（A.score=B.remoteScore）');

console.log('[6] 全灭结算，各自记录自己的统计');
bus.clear('onGameOver');
const events = [];
bus.on('onGameOver', (e) => events.push(e));
p = createCoopOnline();
p.init({ difficulty: 'hard', seat: 0, roomId: 'ABCDE', seed: 'ABCDE#1' });
let guard = 0;
while (!p.isOver() && guard++ < 1000) {
  p.onFrame([JSON.stringify({ p: 0, a: 4 }), JSON.stringify({ p: 1, a: 3 })], 34);
}
ok(events.length === 1, '全灭触发一次结算');
ok(events[0].record.modeId === 'coop_online', '结算 modeId=coop_online');
ok(events[0].record.matchId === 'ABCDE#1', '对局记录带 matchId');
ok(events[0].record.difficulty === 'hard', '对局记录写入 difficulty=hard');
ok(events[0].record.perPlayer.length === 2, '记录含两人各自独立数据');

console.log('[7] 一人失败消失、队友继续，全灭才结算');
bus.clear('onGameOver');
const overEvents = [];
bus.on('onGameOver', (e) => overEvents.push(e));
const hp = createCoopOnline();
hp.init({ difficulty: 'easy', seat: 0, roomId: 'ABCDE', seed: 'ABCDE#1' });
// host 向右冲撞墙淘汰，guest 保持初始方向（也会撞墙，但分步发生）
let g2 = 0;
while (hp.getState().players[0].alive && g2++ < 200) {
  hp.onFrame([JSON.stringify({ p: 0, a: 4 })], 34);
}
ok(hp.getState().players[0].alive === false, '撞墙的玩家被淘汰');
ok(hp.getState().players[0].snake.length === 0, '失败玩家的蛇从棋盘消失');
ok(overEvents.length === 0, '只有一人失败时不提前结算（队友还活着）');

console.log('[8] 代码结构：帧同步架构');
const coopSrc = fs.readFileSync(path.join(ROOT, 'js/modes/coopOnline.js'), 'utf8');
ok(/onFrame\(actionList/.test(coopSrc) && /consumePendingCode/.test(coopSrc), '提供帧驱动与方向上传接口');
ok(/const FOOD_COUNT = 3/.test(coopSrc), '组队模式同时存在 3 个词');
ok(/stepPlayer\(0\)[\s\S]*stepPlayer\(1\)/.test(coopSrc), '固定顺序 0->1 推进（确定性）');
const rbSrc = fs.readFileSync(path.join(ROOT, 'js/ui/renderBoard.js'), 'utf8');
ok(/state\.foods/.test(rbSrc), '棋盘支持绘制多个词');

FL.makeFood = origMakeFood;
console.log('\n[coop-game-sim] 全部通过，共 ' + pass + ' 项');
