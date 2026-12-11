/**
 * 极简事件总线
 * 玩法只在关键节点 emit，外壳模块订阅；玩法不直接调用词云/存档/音效
 * 标准事件：onEat / onCombo / onGameOver
 */

const listeners = Object.create(null);

function on(event, fn) {
  if (!listeners[event]) listeners[event] = [];
  listeners[event].push(fn);
  return () => off(event, fn);
}

function off(event, fn) {
  const arr = listeners[event];
  if (!arr) return;
  const i = arr.indexOf(fn);
  if (i >= 0) arr.splice(i, 1);
}

function once(event, fn) {
  const un = on(event, (...args) => { un(); fn(...args); });
  return un;
}

function emit(event, payload) {
  const arr = listeners[event];
  if (!arr || !arr.length) return;
  // 复制一份，允许回调里增删监听
  arr.slice().forEach((fn) => {
    try { fn(payload); }
    catch (e) { console.error('[eventBus] listener error on ' + event, e); }
  });
}

function clear(event) {
  if (event) delete listeners[event];
  else Object.keys(listeners).forEach((k) => delete listeners[k]);
}

module.exports = { on, off, once, emit, clear };
