/* 键盘输入系统回归：软键盘非弹窗输入 + 实时回写 + 监听摘除 + 降级 */
const assert = require('assert');
let pass = 0;
function ok(cond, msg) { if (!cond) throw new Error('FAIL: ' + msg); console.log('  ok - ' + msg); pass++; }

const kbPath = require.resolve('../js/systems/keyboardInput');
function fresh() { delete require.cache[kbPath]; return require('../js/systems/keyboardInput'); }

// ---- 场景 1：完整键盘 API ----
console.log('[1] 软键盘输入（有键盘 API）');
const shown = [];
const listeners = {};
const offs = [];
global.wx = {
  showKeyboard: (o) => shown.push(o),
  hideKeyboard: () => { global.wx.__hidden = (global.wx.__hidden || 0) + 1; },
  onKeyboardInput: (fn) => { listeners.input = fn; },
  onKeyboardConfirm: (fn) => { listeners.confirm = fn; },
  onKeyboardComplete: (fn) => { listeners.complete = fn; },
  offKeyboardInput: (fn) => { offs.push('input'); },
  offKeyboardConfirm: (fn) => { offs.push('confirm'); },
  offKeyboardComplete: (fn) => { offs.push('complete'); }
};
let K = fresh();
let current = '', finalized = null;
K.open({
  defaultValue: '', maxLength: 5,
  onValue: (v) => { current = v; },
  onComplete: (v) => { finalized = v; }
});
ok(shown.length === 1, '调用了 showKeyboard 而非 showModal');
const o = shown[0];
ok(o.maxLength === 5 && o.multiple === false, 'maxLength/multiple 参数正确');
ok(o.confirmHold === false && o.confirmType === 'done', 'confirmHold/confirmType 参数正确');
ok(o.keyboardType === 'text' && o.type === 'text', '文本键盘类型正确（含新旧字段）');
ok(K.isActive(), '输入状态为激活');

listeners.input({ value: 'a1b' });
ok(current === 'A1B', '输入实时回写且自动转大写');
listeners.input({ value: 'a1b2c3d4e5f' });
ok(current === 'A1B2C', '超长输入按 maxLength 截断');

listeners.confirm({ value: 'xy12z' });
ok(finalized === 'XY12Z', '点完成时定稿最终值');
ok(!K.isActive(), '完成后输入状态关闭');
ok(offs.length === 3, '确认后摘除了全部 3 个全局监听');

console.log('[2] complete 收起路径');
K = fresh();
finalized = null;
K.open({ maxLength: 5, onValue: () => {}, onComplete: (v) => { finalized = v; } });
listeners.complete({ value: 'q9w8' });
ok(finalized === 'Q9W8', '键盘收起时定稿最终值');
ok(!K.isActive(), '收起后关闭输入状态');

console.log('[3] 重复 open 先清理旧监听');
const before = offs.length;
K = fresh();
K.open({ maxLength: 5, onValue: () => {}, onComplete: () => {} });
K.open({ maxLength: 5, onValue: () => {}, onComplete: () => {} });
ok(offs.length > before, '第二次 open 前清理了旧监听');
K.close();

// ---- 场景 4：无键盘 API 降级 ----
console.log('[4] 无键盘 API 时降级为可编辑弹窗');
const modalCalls = [];
global.wx = {
  showModal: (o) => {
    modalCalls.push(o);
    o.success({ confirm: true, content: ' ab12 ' });
  }
};
K = fresh();
let fbCurrent = '', fbFinal = null;
K.open({
  maxLength: 5, onValue: (v) => { fbCurrent = v; },
  onComplete: (v) => { fbFinal = v; }
});
ok(modalCalls.length === 1, '降级调用了 showModal');
ok(modalCalls[0].editable === true, '弹窗为可编辑模式');
ok(fbCurrent === 'AB12' && fbFinal === 'AB12', '弹窗结果转大写去空格后回写');

console.log('\n[keyboard-input-sim] 全部通过，共 ' + pass + ' 项');
