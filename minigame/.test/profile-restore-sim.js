/**
 * 头像昵称「数据库恢复」回归：删掉小游戏重进后从云端资料恢复展示，无需重新授权；
 * 用户主动授权仍可覆盖。
 * 运行：node .test/profile-restore-sim.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const ROOT = path.join(__dirname, '..');
let pass = 0;
function ok(cond, msg) { if (!cond) throw new Error('FAIL: ' + msg); console.log('  ok - ' + msg); pass++; }

// ---------- [1] getMyProfile 云函数带回头像昵称 ----------
const gpSrc = fs.readFileSync(path.join(ROOT, 'cloudfunctions/getMyProfile/index.js'), 'utf8');
ok(/nickName:\s*String\(p\.nickName/.test(gpSrc), 'getMyProfile 返回 nickName');
ok(/avatarUrl:\s*String\(p\.avatarUrl/.test(gpSrc), 'getMyProfile 返回 avatarUrl');

// 沙箱执行云函数，模拟 players 表记录
let capturedEvent = null;
const gpSandbox = {
  exports: {},
  require() {
    return {
      DYNAMIC_CURRENT_ENV: 'dyn',
      init() {},
      database() {
        return {
          command: {},
          collection() {
            return {
              where() {
                return {
                  get: () => Promise.resolve({
                    data: [{ best: 9, nickName: '赛博蛇', avatarUrl: 'https://qlogo.cn/a.png' }]
                  })
                };
              }
            };
          }
        };
      },
      getWXContext: () => ({ OPENID: 'o-test' })
    };
  }
};
vm.createContext(gpSandbox);
vm.runInContext(gpSrc, gpSandbox, { filename: 'getMyProfile/index.js' });

(async () => {
  const gpRes = await gpSandbox.exports.main({}, {});
  ok(gpRes.ok === true, 'getMyProfile 正常返回');
  ok(gpRes.profile.nickName === '赛博蛇', '返回的 profile 带正确昵称');
  ok(gpRes.profile.avatarUrl === 'https://qlogo.cn/a.png', '返回的 profile 带正确头像');
  ok(gpRes.profile.best === 9, '统计字段仍保留');

  // ---------- [2] userProfile.restoreProfile 恢复逻辑 ----------
  const upSrc = fs.readFileSync(path.join(ROOT, 'js/systems/userProfile.js'), 'utf8');
  function loadUserProfile(wxStub) {
    const sandbox = {
      module: { exports: {} }, exports: {}, console,
      wx: Object.assign({}, wxStub)
    };
    vm.createContext(sandbox);
    vm.runInContext(upSrc, sandbox, { filename: 'userProfile.js' });
    return { mod: sandbox.module.exports, sandbox };
  }

  // 冷启动：内存无资料，云端恢复后应展示
  const { mod: up } = loadUserProfile({});
  ok(up.getProfile() === null, '冷启动时内存 profile 为空');
  let events = [];
  up.setChangeListener((p, source) => events.push({ p, source }));
  const restored = up.restoreProfile({ nickName: '  云端昵称  ', avatarUrl: 'https://qlogo.cn/b.png' });
  ok(restored !== null, 'restoreProfile 返回恢复的资料');
  ok(up.getProfile().nickName === '云端昵称', '昵称 trim 后注入内存');
  ok(up.getProfile().avatarUrl === 'https://qlogo.cn/b.png', '头像注入内存');
  ok(events.length === 1 && events[0].source === 'cloud-restore',
    '触发一次 cloud-restore 通知（上层据此不重复上报）');

  // 无效资料不恢复
  const { mod: up2 } = loadUserProfile({});
  ok(up2.restoreProfile({ nickName: '', avatarUrl: '' }) === null, '空资料不恢复');
  ok(up2.getProfile() === null, '空资料不污染内存');

  // trySilent 异步返回不得覆盖云端恢复的真实资料
  const silentSandbox = {
    module: { exports: {} }, exports: {}, console,
    wx: {
      getSetting({ success }) {
        success({ authSetting: { 'scope.userInfo': true } });
      },
      getUserInfo({ success }) {
        success({ userInfo: { nickName: '微信用户', avatarUrl: '' } });
      }
    }
  };
  vm.createContext(silentSandbox);
  vm.runInContext(upSrc, silentSandbox, { filename: 'userProfile.js' });
  const up3 = silentSandbox.module.exports;
  up3.restoreProfile({ nickName: '真实昵称', avatarUrl: 'https://qlogo.cn/real.png' });
  await up3.trySilent();
  ok(up3.getProfile().nickName === '真实昵称', 'trySilent 不覆盖已恢复的真实昵称');

  // 用户主动重新授权可覆盖：requestAuth 的 onTap 回调把新资料写入并 notify('auth')
  const authSandbox = {
    module: { exports: {} }, exports: {}, console,
    wx: {
      createUserInfoButton(opts) {
        const btn = { onTap(cb) { btn._cb = cb; }, show() {}, hide() {}, destroy() {}, _cb: null };
        return btn;
      }
    }
  };
  vm.createContext(authSandbox);
  vm.runInContext(upSrc, authSandbox, { filename: 'userProfile.js' });
  const up4 = authSandbox.module.exports;
  up4.restoreProfile({ nickName: '旧昵称', avatarUrl: 'https://qlogo.cn/old.png' });
  const sources = [];
  up4.setChangeListener((p, source) => sources.push({ name: p.nickName, source }));
  // 用可控按钮捕获 onTap 回调，模拟用户点击授权
  let tapCb = null;
  authSandbox.wx.createUserInfoButton = () => ({
    onTap(cb) { tapCb = cb; }, show() {}, hide() {}, destroy() {}
  });
  // requestAuth 的 Promise 在 onTap 时才 resolve，先发起不等待
  up4.requestAuth({}).then((p) => { sources.push({ name: p && p.nickName, source: 'resolved' }); });
  ok(typeof tapCb === 'function', 'requestAuth 注册了 onTap 授权回调');
  tapCb({ userInfo: { nickName: '新昵称', avatarUrl: 'https://qlogo.cn/new.png' } });
  await Promise.resolve();
  ok(up4.getProfile().nickName === '新昵称', '主动授权覆盖了云端恢复的旧昵称');
  ok(sources.some((s) => s.source === 'auth'), '主动授权触发 auth 通知（上层据此回写云端）');

  // ---------- [3] 主流程：云端恢复调用点存在 ----------
  const mainSrc = fs.readFileSync(path.join(ROOT, 'js/main.js'), 'utf8');
  ok(/UserProfile\.restoreProfile\(/.test(mainSrc), 'main.js 启动时调用 restoreProfile');
  ok(/source === 'auth' \|\| source === 'silent'/.test(mainSrc), '仅主动/静默授权才回写云端');
  ok(/if \(UserProfile\.isButtonAvailable\(\)\).*更新头像昵称/.test(mainSrc),
    '已有资料时点右上角仍触发更新授权');

  const scrSrc = fs.readFileSync(path.join(ROOT, 'js/ui/screens.js'), 'utf8');
  const userBadge = scrSrc.slice(scrSrc.indexOf('function renderUserBadge'), scrSrc.indexOf('function userBoxRect'));
  ok(/D\.button\('userAuth'/.test(userBadge) && !/if \(!p\) D\.button\('userAuth'/.test(userBadge),
    '右上角热区始终注册（已授权也能点更新）');
  ok(/点击更新/.test(userBadge), '已授权显示「点击更新」引导');

  console.log('\n[profile-restore-sim] 全部通过，共 ' + pass + ' 项');
})().catch((e) => { console.error(e); process.exit(1); });
