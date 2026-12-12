/**
 * 用户头像昵称（小游戏）
 *
 * 官方规则：
 * 1. 首次获取必须用 wx.createUserInfoButton 让用户主动点击授权；
 *    wx.authorize({scope:'scope.userInfo'}) 不会弹窗，不能用。
 * 2. 已授权时用 wx.getUserInfo 直接读（头像昵称可能被用户改过）。
 * 3. 调用前须已同意隐私保护指引（后台声明「头像」「昵称」用途 + 开启官方弹窗）。
 * 4. 预览器/老基础库没有 createUserInfoButton 时降级：不强求，游戏照常玩。
 *
 * 本模块只做获取与缓存，不上传后端；如后续要存云端，把 profile 传给云函数即可。
 */

let profile = null;          // { nickName, avatarUrl, gender, ... }
let authButton = null;       // wx.createUserInfoButton 返回的实例（常驻，不销毁）
let onChange = null;
let available = false;
let avatarImage = null;      // 已加载的头像图片对象
let avatarSrc = '';
let pendingResolvers = [];   // 等待下一次 onTap 的 requestAuth 调用方
let unsupportedLogged = false; // 环境不支持时只提示一次，避免切页刷日志;

function getProfile() { return profile; }

/** 加载头像图片（小游戏用 wx.createImage），失败不影响游戏 */
function getAvatarImage() {
  if (!profile || !profile.avatarUrl) return null;
  if (avatarImage && avatarSrc === profile.avatarUrl) return avatarImage;
  if (typeof wx === 'undefined' || typeof wx.createImage !== 'function') return null;
  avatarSrc = profile.avatarUrl;
  avatarImage = wx.createImage();
  avatarImage.onload = function () { if (typeof onChange === 'function') onChange(profile, 'avatar'); };
  avatarImage.onerror = function () { avatarImage = null; };
  avatarImage.src = profile.avatarUrl;
  return avatarImage;
}

function setChangeListener(fn) { onChange = fn; }

function notify(source) {
  if (typeof onChange === 'function') onChange(profile, source);
}

/**
 * 从云数据库恢复已授权的头像昵称（删除小程序后冷启动时调用）。
 * 关键：云端 players 集合已存 nickName/avatarUrl，这里注入内存 profile，
 * 让右上角直接显示，无需用户每次重新授权。source='cloud-restore' 让上层
 * 不再重复上报（数据本就来自云端），但头像图片仍会按需加载。
 * @returns {object|null} 恢复的 profile，无有效字段时返回 null
 */
function restoreProfile(p) {
  if (!p || (!p.nickName && !p.avatarUrl)) return null;
  profile = {
    nickName: String(p.nickName || '').trim().slice(0, 40),
    avatarUrl: String(p.avatarUrl || '').trim()
  };
  // 新资料可能换了头像，清掉旧图缓存
  avatarImage = null;
  avatarSrc = '';
  console.log('[userProfile] 已从云端恢复头像昵称', profile.nickName);
  notify('cloud-restore');
  return profile;
}

/** 用 wx.getSetting 判断是否已授权，已授权则直接 get */
function trySilent() {
  return new Promise((resolve) => {
    if (typeof wx === 'undefined' || typeof wx.getSetting !== 'function' || typeof wx.getUserInfo !== 'function') {
      resolve(null);
      return;
    }
    wx.getSetting({
      success(res) {
        const auth = res && res.authSetting && res.authSetting['scope.userInfo'];
        if (auth !== true) { resolve(null); return; }
        wx.getUserInfo({
          success(r) {
            const u = r && r.userInfo;
            if (u && (u.nickName || u.avatarUrl)) {
              // 云端恢复的资料优先：trySilent 异步返回时不覆盖已恢复的真实头像昵称
              if (profile && profile.nickName) { resolve(profile); return; }
              profile = u;
              notify('silent');
              console.log('[userProfile] 已授权，直接读取', u.nickName);
              resolve(profile);
              return;
            }
            resolve(null);
          },
          fail() { resolve(null); }
        });
      },
      fail() { resolve(null); }
    });
  });
}

/**
 * 创建（或复用）透明授权按钮，覆盖在 Canvas 右上角头像徽章上。
 *
 * 关键：**按钮常驻，不销毁**。旧实现是「用户点热区 -> 才创建按钮 -> 用户再点一次
 * 按钮才真正授权」，所以每次授权都要点两次。现在启动时就建好按钮，用户点一下
 * 徽章就直接落在原生按钮上，一次点击完成授权（已授权时再点也是一次覆盖授权）。
 *
 * 按钮做成完全透明：头像昵称由 Canvas 绘制并透出，按钮只负责承接点击手势。
 * 坐标用设备像素；调用方用 D.LOGICAL_W/H 与 screen scale 换算。
 * @param {object} rect {left, top, width, height} 设备像素
 * @returns {boolean} 按钮是否可用
 */
function ensureButton(rect) {
  if (typeof wx === 'undefined' || typeof wx.createUserInfoButton !== 'function') {
    if (!unsupportedLogged) {
      console.warn('[userProfile] 当前环境不支持 createUserInfoButton');
      unsupportedLogged = true;
    }
    available = false;
    return false;
  }
  const style = Object.assign({
    left: 0, top: 0, width: 200, height: 44,
    // 完全透明：头像昵称由 Canvas 绘制透出，按钮只承接点击手势。
    // text 留空格而非空串（部分基础库空串不渲染按钮区域），fontSize 取合法最小值。
    backgroundColor: 'rgba(0,0,0,0)', color: 'rgba(0,0,0,0)',
    textAlign: 'center', fontSize: 12, lineHeight: 44, borderRadius: 22
  }, rect || {});

  // 已存在：只更新位置/尺寸，绝不重建（重建会把正在进行的点击打断）
  if (authButton) {
    try { authButton.style = style; } catch (e) {}
    available = true;
    return true;
  }

  try {
    authButton = wx.createUserInfoButton({ type: 'text', text: ' ', style: style });
    available = true;
    authButton.onTap((res) => {
      const u = res && res.userInfo;
      const resolvers = pendingResolvers;
      pendingResolvers = [];
      if (u && (u.nickName || u.avatarUrl)) {
        // 用户主动点击授权 = 覆盖云端旧资料，允许覆盖当前 profile
        profile = u;
        avatarImage = null;   // 新头像可能已变更，清掉旧图缓存
        avatarSrc = '';
        notify('auth');
        console.log('[userProfile] 授权成功', u.nickName);
        resolvers.forEach((fn) => { try { fn(profile); } catch (e) {} });
      } else {
        console.warn('[userProfile] 用户未授权', res && res.errMsg);
        resolvers.forEach((fn) => { try { fn(null); } catch (e) {} });
      }
      // 不销毁按钮：保留它，用户下次点徽章仍是一次点击覆盖授权
    });
    console.log('[userProfile] 授权按钮已就绪（常驻）');
    return true;
  } catch (e) {
    authButton = null;
    available = false;
    console.warn('[userProfile] 创建授权按钮失败', e);
    return false;
  }
}

/**
 * 兼容旧调用：确保按钮存在，并返回「下一次点击授权」的结果。
 * 现在按钮常驻，正常情况下用户点徽章即完成授权，无需先调本函数。
 */
function requestAuth(rect) {
  return new Promise((resolve) => {
    if (!ensureButton(rect)) { resolve(null); return; }
    pendingResolvers.push(resolve);
  });
}

/** 页面切换时隐藏/显示授权按钮，避免按钮留在别的页面 */
function showButton(show) {
  if (!authButton) return;
  try { show ? authButton.show() : authButton.hide(); } catch (e) {}
}

function isButtonAvailable() { return available && !!authButton; }

function destroyButton() {
  if (authButton) {
    try { authButton.destroy(); } catch (e) {}
    authButton = null;
  }
}

module.exports = {
  getProfile, getAvatarImage, setChangeListener, restoreProfile, trySilent,
  ensureButton, requestAuth, showButton, isButtonAvailable, destroyButton
};
