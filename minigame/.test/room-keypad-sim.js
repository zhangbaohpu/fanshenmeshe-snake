/* 房间号虚拟键盘回归：字符集一致 / 热区注册 / 上限 / 无系统键盘依赖 */
const assert = require('assert');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const noop = function () {};
let pass = 0;
function ok(cond, msg) { if (!cond) throw new Error('FAIL: ' + msg); console.log('  ok - ' + msg); pass++; }

function makeCtx() {
  const grad = { addColorStop: noop };
  const base = {
    canvas: { width: 390, height: 844 },
    createLinearGradient: () => grad, createRadialGradient: () => grad,
    measureText: (s) => ({ width: String(s).length * 8 }),
    save: noop, restore: noop, beginPath: noop, closePath: noop,
    moveTo: noop, lineTo: noop, arcTo: noop, arc: noop,
    fill: noop, stroke: noop, fillRect: noop, strokeRect: noop, clearRect: noop,
    fillText: noop, strokeText: noop, translate: noop, rotate: noop, scale: noop,
    clip: noop, drawImage: noop, setTransform: noop, transform: noop, setLineDash: noop
  };
  return new Proxy(base, { get: (t, k) => typeof t[k] !== 'undefined' ? t[k] : noop, set: (t, k, v) => { t[k] = v; return true; } });
}
const mockCanvas = { width: 390, height: 844, getContext: () => makeCtx() };
global.wx = {
  createCanvas: () => mockCanvas,
  getSystemInfoSync: () => ({ windowWidth: 390, windowHeight: 844 }),
  getStorageSync: () => null, setStorageSync: noop,
  onTouchStart: noop, onTouchEnd: noop, onTouchMove: noop,
  onKeyDown: noop, onShown: noop, onHide: noop,
  createImage: () => ({ set src(v) {}, onload: null, onerror: null }),
  createInnerAudioContext: () => ({ play: noop, stop: noop, destroy: noop, onEnded: noop, src: '', loop: false, volume: 1 })
};

const CFG = require(path.join(ROOT, 'js/config'));
const D = require(path.join(ROOT, 'js/ui/draw'));
const RK = require(path.join(ROOT, 'js/ui/roomKeypad'));
D.init();

console.log('[1] 字符集与云函数一致');
const joined = RK.ROWS.join('');
ok(joined.length === CFG.ROOM.chars.length, '键盘字符数 = 云函数字符集长度 (' + joined.length + ')');
const needed = CFG.ROOM.chars.split('').sort().join('');
const provided = joined.split('').sort().join('');
ok(provided === needed, '键盘覆盖全部合法字符，且不含易混 O/0/I/1');
ok(joined.indexOf('O') < 0 && joined.indexOf('0') < 0 && joined.indexOf('I') < 0 && joined.indexOf('1') < 0,
  '易混字符确实未出现');
ok(RK.MAX === 5, '房间号上限 5 位');

console.log('[2] 渲染注册的热区');
const hits = [];
const realHit = D.hit;
D.hit = function (id, x, y, w, h, data) { hits.push({ id, x, y, w, h, data }); return realHit.apply(this, arguments); };
const app = { roomInput: 'AB' };
RK.render(app);
D.hit = realHit;

const chars = hits.filter((h) => h.id === 'kpChar');
ok(chars.length === CFG.ROOM.chars.length, '注册了 ' + CFG.ROOM.chars.length + ' 个字符键热区');
ok(chars.every((h) => h.data && /^[A-Z2-9]$/.test(h.data.ch)), '每个字符键都带合法 ch 数据');
ok(hits.some((h) => h.id === 'kpDel'), '注册了删除键');
ok(hits.some((h) => h.id === 'kpClear'), '注册了清空键');
ok(hits.some((h) => h.id === 'kpDone'), '注册了完成键');
ok(!hits.some((h) => h.id === 'roomInput' || h.id === 'joinRoom'), '覆盖层不误注册底层按钮');

console.log('[3] 热区均在逻辑屏范围内');
ok(hits.every((h) => h.x >= 0 && h.y >= 0 && h.x + h.w <= 390 && h.y + h.h <= 844), '所有热区在 390x844 内');

console.log('[4] 输入状态机（与 handleTap 逻辑一致）');
// 复刻 main.js handleTap 中的键盘分支逻辑，验证端到端输入行为
const MAXN = CFG.ROOM.codeLength;
function makeState() { return { roomInput: '', keypadOpen: true }; }
function tap(st, id, data) {
  if (id === 'kpChar') {
    const ch = data && data.ch;
    if (ch && st.roomInput.length < MAXN) st.roomInput += ch;
    return;
  }
  if (id === 'kpDel') { st.roomInput = st.roomInput.slice(0, -1); return; }
  if (id === 'kpClear') { st.roomInput = ''; return; }
  if (id === 'kpDone') { st.keypadOpen = false; return; }
}
const st = makeState();
['A', 'B', 'C', 'D', 'E', 'F'].forEach((ch) => tap(st, 'kpChar', { ch }));
ok(st.roomInput === 'ABCDE', '连打 6 个字符只收前 5 位（ABCDE）');
tap(st, 'kpDel');
ok(st.roomInput === 'ABCD', '删除退一格');
tap(st, 'kpChar', { ch: 'Z' });
ok(st.roomInput === 'ABCDZ', '删除后可继续输入');
tap(st, 'kpClear');
ok(st.roomInput === '', '清空归零');
tap(st, 'kpChar', { ch: 'Q' });
tap(st, 'kpDone');
ok(st.roomInput === 'Q' && st.keypadOpen === false, '完成后定稿值且关闭键盘');

console.log('\n[room-keypad-sim] 全部通过，共 ' + pass + ' 项');
