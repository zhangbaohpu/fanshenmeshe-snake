/**
 * 降级模式回归：旧事件同步插件接口完整可用
 * 运行：node .test/coop-legacy-sim.js
 *
 * 帧同步不可用时（鸿蒙/低版本），main 会切到 coop_online_legacy。
 * 本测试确认它保留了旧同步层依赖的全部接口，降级路径不会崩。
 */
const path = require('path');
const assert = require('assert');
const ROOT = path.resolve(__dirname, '..');
const bus = require(path.join(ROOT, 'js/core/eventBus'));
const FL = require(path.join(ROOT, 'js/core/foodLayout'));
const { createCoopOnlineLegacy } = require(path.join(ROOT, 'js/modes/coopOnlineLegacy'));

let pass = 0;
function ok(cond, msg) { assert.ok(cond, 'FAIL: ' + msg); console.log('  ok - ' + msg); pass++; }
function farFood(id) {
  return { id: id || 'far', x: 19, y: 19, orient: 'h', cells: [{ x: 19, y: 19 }], chars: ['?'], word: { t: '?', tier: 'small' } };
}
const orig = FL.makeFood;
FL.makeFood = () => farFood();

console.log('[1] 降级插件接口完整（同步层依赖）');
const p = createCoopOnlineLegacy();
p.init({ difficulty: 'easy', seat: 0, roomId: 'ABCDE' });
ok(p.meta.id === 'coop_online_legacy', 'mode id=coop_online_legacy');
ok(typeof p.buildSync === 'function', '提供 buildSync（同步层上报）');
ok(typeof p.applyWorld === 'function', '提供 applyWorld（同步层应用权威世界）');
ok(typeof p.hasPendingEvents === 'function', '提供 hasPendingEvents（心跳节流）');
ok(typeof p.tick === 'function' && typeof p.onInput === 'function', '本地预测推进与输入接口');

console.log('[2] 本地预测推进两条蛇');
const before = p.getState().players[1].snake[0].x;
p.tick(200);
ok(p.getState().players[0].snake[0].x === 9, '自己的蛇前进');
ok(p.getState().players[1].snake[0].x === before - 1, '队友蛇本机预测前进');

console.log('[3] 方向作为离散事件上报');
const q = createCoopOnlineLegacy();
q.init({ difficulty: 'easy', seat: 0, roomId: 'ABCDE' });
q.onInput(0, { x: 0, y: 1 });
const sync = q.buildSync();
ok(Array.isArray(sync.events) && sync.events.some((e) => e.type === 'dir'), '转向作为 dir 事件');
ok(typeof sync.afterSeq === 'number', '带增量序号 afterSeq');

console.log('[4] applyWorld 应用队友事件 + 全灭结算');
bus.clear('onGameOver');
const overs = [];
bus.on('onGameOver', (e) => overs.push(e));
q.applyWorld({
  round: 1, phase: 'over', reason: 'wall', scoreMul: 1,
  foods: [FL.foodToState(farFood())],
  snakes: { host: null, guest: null },
  players: {
    host: { score: 20, combo: 1, maxCombo: 2, words: ['晚风'], alive: false },
    guest: { score: 30, combo: 2, maxCombo: 3, words: ['星河'], alive: false }
  },
  score: 50, eventSeq: 0, events: [], deadRoles: ['host', 'guest'],
  groupKey: 'A|B', members: ['A', 'B']
});
ok(overs.length === 1, 'over 世界触发一次结算');
ok(overs[0].record.modeId === 'coop_online', '结算 modeId 仍为 coop_online（组队榜兼容）');
ok(overs[0].record.score === 20 && overs[0].record.teamScore === 50, '各自分数与团队总分正确');
ok(overs[0].record.groupKey === 'A|B', '降级结算也带 groupKey（组队榜）');

console.log('[5] main 双模式注册');
const mainSrc = require('fs').readFileSync(path.join(ROOT, 'js/main.js'), 'utf8');
ok(/coopOnlineLegacy/.test(mainSrc) && /coop_online_legacy/.test(mainSrc), 'main 注册降级插件');
ok(/coopModeId\(\)/.test(mainSrc), 'main 按 transport 选择 mode');

FL.makeFood = orig;
console.log('\n[coop-legacy-sim] 全部通过，共 ' + pass + ' 项');
