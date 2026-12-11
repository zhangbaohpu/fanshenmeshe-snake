/**
 * 键盘输入系统
 * 用 wx.showKeyboard + 键盘事件在画布内输入，不弹系统模态框。
 * 输入值实时回调给调用方（画布每帧重绘，自然显示），点完成/收起时定稿。
 *
 * 预览器/旧基础库无键盘 API 时，降级到 wx.showModal(editable)。
 * 注意：键盘监听是全局的，关闭时必须 off 掉，否则在其他界面继续响应。
 */

let active = false;
let handlers = null;

function available() {
  return typeof wx !== 'undefined' &&
    typeof wx.showKeyboard === 'function' &&
    typeof wx.onKeyboardInput === 'function';
}

function cleanup() {
  if (!handlers) return;
  try { if (typeof wx.offKeyboardInput === 'function') wx.offKeyboardInput(handlers.input); } catch (e) {}
  try { if (typeof wx.offKeyboardConfirm === 'function') wx.offKeyboardConfirm(handlers.confirm); } catch (e) {}
  try { if (typeof wx.offKeyboardComplete === 'function') wx.offKeyboardComplete(handlers.complete); } catch (e) {}
  handlers = null;
}

function close() {
  cleanup();
  active = false;
  try { if (typeof wx.hideKeyboard === 'function') wx.hideKeyboard(); } catch (e) {}
}

function isActive() { return active; }

/**
 * @param {Object} opts { title, placeholder, defaultValue, maxLength, onValue, onComplete }
 */
function open(opts) {
  opts = opts || {};
  const maxLength = opts.maxLength || 5;
  const defaultValue = opts.defaultValue || '';
  const onValue = typeof opts.onValue === 'function' ? opts.onValue : function () {};
  const onComplete = typeof opts.onComplete === 'function' ? opts.onComplete : function () {};

  // 降级路径：无键盘 API（预览器/WorkBuddy 应用卡）用可编辑弹窗
  if (!available()) {
    if (typeof wx.showModal === 'function') {
      wx.showModal({
        title: opts.title || '输入',
        editable: true,
        placeholderText: opts.placeholder || '',
        success: (res) => {
          if (res.confirm) {
            const v = String(res.content || '').trim().toUpperCase().slice(0, maxLength);
            onValue(v);
            onComplete(v);
          }
        }
      });
    }
    return;
  }

  close(); // 先清理上一次残留监听
  active = true;
  const normalize = (v) => String((v && v.value) || '').toUpperCase().slice(0, maxLength);

  handlers = {
    input: (res) => { if (active) onValue(normalize(res)); },
    confirm: (res) => {
      if (!active) return;
      const v = normalize(res);
      onValue(v); onComplete(v);
      close();
    },
    complete: (res) => {
      if (!active) return;
      const v = normalize(res);
      onValue(v); onComplete(v);
      close();
    }
  };

  try {
    wx.onKeyboardInput(handlers.input);
    wx.onKeyboardConfirm(handlers.confirm);
    wx.onKeyboardComplete(handlers.complete);
  } catch (e) {
    console.warn('[keyboard] 注册监听失败', e);
  }

  // 六个业务参数全必填（微信小游戏 API 要求）
  try {
    wx.showKeyboard({
      defaultValue: defaultValue,
      maxLength: maxLength,
      multiple: false,
      confirmHold: false,       // 点「完成」自动收起，收起后点「加入房间」
      confirmType: 'done',
      keyboardType: 'text',     // 房间号含字母，用文本键盘
      type: 'text',             // 旧客户端兼容字段
      success: () => console.log('[keyboard] 键盘已拉起'),
      fail: (e) => console.warn('[keyboard] 拉起失败', e)
    });
  } catch (e) {
    console.warn('[keyboard] showKeyboard 异常', e);
  }
}

module.exports = { open, close, available, isActive };
