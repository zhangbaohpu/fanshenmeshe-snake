/**
 * 回归测试：抽取 main.js 里真实的 makeShareCard 源码执行，
 * 验证双导出路径互备、相册权限引导、全程无 TypeError。
 */
const fs = require('fs');
const vm = require('vm');

const MAIN = 'D:/code/workbuddy/demo001/minigame/js/main.js';
const src = fs.readFileSync(MAIN, 'utf8');
const start = src.indexOf('function makeShareCard() {');
const end = src.indexOf('// 延迟引入避免循环依赖', start);
if (start < 0 || end < 0) throw new Error('未能从 main.js 抽取 makeShareCard');
const fnSrc = src.slice(start, end);

let pass = 0, fail = 0;
function ok(name, fn) {
  try { fn(); console.log('PASS ' + name); pass++; }
  catch (e) { console.log('FAIL ' + name + ' :: ' + e.message); fail++; }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || '断言失败'); }

function mockCtx() {
  return new Proxy({}, {
    get: function (t, k) {
      if (k === 'createLinearGradient' || k === 'createRadialGradient') {
        return function () { return { addColorStop: function () {} }; };
      }
      if (k === 'measureText') return function () { return { width: 0 }; };
      if (typeof t[k] !== 'undefined') return t[k];
      return function () {};
    },
    set: function (t, k, v) { t[k] = v; return true; }
  });
}

function run(env) {
  env = env || {};
  const card = Object.assign({
    width: 0, height: 0,
    getContext: function () { return mockCtx(); }
  }, env.cardExtra || {});
  const sandbox = {
    app: { globalCloud: [{ word: '测试', count: 3 }] },
    RB: function () { return { drawCloudProxy: function () {} }; },
    toast: function (m) { sandbox.lastToast = m; },
    console: { log: function () {}, warn: function () {} },
    modals: []
  };
  const wx = Object.assign({
    createCanvas: function () { return card; },
    showModal: function (o) { sandbox.modals.push(o); if (o.success) o.success({ confirm: false }); }
  }, env.wxExtra || {});
  sandbox.wx = wx;
  sandbox.__card = card;
  vm.runInNewContext(fnSrc + '\nmakeShareCard();', sandbox);
  return sandbox;
}

ok('路径1：实例方法导出成功 → 存相册 → 模态提示已保存', function () {
  let saved = null;
  const s = run({
    cardExtra: {
      toTempFilePath: function (o) { o.success({ tempFilePath: '/tmp/a.png' }); }
    },
    wxExtra: {
      saveImageToPhotosAlbum: function (o) { saved = o.filePath; o.success(); }
    }
  });
  assert(saved === '/tmp/a.png', '应存入相册');
  assert(s.modals.length === 1 && s.modals[0].title === '已保存', '应弹出已保存模态框');
});

ok('路径2：实例方法失败 → 回退 wx API 成功', function () {
  let wxApiCalled = false, saved = null;
  const s = run({
    cardExtra: {
      toTempFilePath: function (o) { o.fail(new Error('simulate fail')); }
    },
    wxExtra: {
      canvasToTempFilePath: function (o) {
        wxApiCalled = true;
        assert(o.canvas, 'wx API 应收到 canvas');
        o.success({ tempFilePath: '/tmp/b.png' });
      },
      saveImageToPhotosAlbum: function (o) { saved = o.filePath; o.success(); }
    }
  });
  assert(wxApiCalled, '应回退调用 wx.canvasToTempFilePath');
  assert(saved === '/tmp/b.png', '应存入相册');
});

ok('路径3：两条导出都失败 → 模态提示生成失败，不抛错', function () {
  const s = run({
    cardExtra: { toTempFilePath: function (o) { o.fail(new Error('x')); } },
    wxExtra: { canvasToTempFilePath: function (o) { o.fail(new Error('y')); } }
  });
  assert(s.modals.length === 1 && s.modals[0].title === '生成失败', '应提示生成失败');
});

ok('路径4：无任何导出 API → 模态提示，不抛 TypeError', function () {
  let threw = false;
  const s = run({});
  assert(!threw, '不应抛 TypeError');
  assert(s.modals.length === 1 && s.modals[0].title === '生成失败', '应给出模态提示');
});

ok('路径5：相册权限曾被拒 → 直接引导去设置页', function () {
  let openedSetting = false, saveCalled = false;
  const seen = [];
  run({
    cardExtra: { toTempFilePath: function (o) { o.success({ tempFilePath: '/tmp/c.png' }); } },
    wxExtra: {
      saveImageToPhotosAlbum: function (o) { saveCalled = true; o.fail(new Error('denied')); },
      getSetting: function (o) { o.success({ authSetting: { 'scope.writePhotosAlbum': false } }); },
      authorize: function () {},
      openSetting: function () { openedSetting = true; },
      showModal: function (o) { seen.push(o); if (o.success) o.success({ confirm: true }); }
    }
  });
  assert(!saveCalled, '明确拒绝时不应直接调用保存');
  assert(seen.some(function (m) { return m.title === '需要相册权限'; }), '应提示需要相册权限');
  assert(openedSetting, '用户确认后应打开设置页');
});

ok('路径7：首次(authSetting undefined) → 直接存，由 save 自己弹授权框', function () {
  let authorizeCalled = false, saved = null;
  run({
    cardExtra: { toTempFilePath: function (o) { o.success({ tempFilePath: '/tmp/e.png' }); } },
    wxExtra: {
      getSetting: function (o) { o.success({ authSetting: {} }); },
      authorize: function () { authorizeCalled = true; },
      saveImageToPhotosAlbum: function (o) { saved = o.filePath; o.success(); }
    }
  });
  assert(!authorizeCalled, '不应调 authorize（现已拉不起授权框）');
  assert(saved === '/tmp/e.png', '应直接调用保存');
});

ok('路径8：已授权(authSetting true) → 直接存', function () {
  let saved = null;
  run({
    cardExtra: { toTempFilePath: function (o) { o.success({ tempFilePath: '/tmp/f.png' }); } },
    wxExtra: {
      getSetting: function (o) { o.success({ authSetting: { 'scope.writePhotosAlbum': true } }); },
      saveImageToPhotosAlbum: function (o) { saved = o.filePath; o.success(); }
    }
  });
  assert(saved === '/tmp/f.png', '应直接保存');
});

ok('路径9：首次 save 失败(auth deny) → 弹窗显示系统原始错误', function () {
  let shown = null;
  run({
    cardExtra: { toTempFilePath: function (o) { o.success({ tempFilePath: '/tmp/g.png' }); } },
    wxExtra: {
      getSetting: function (o) { o.success({ authSetting: {} }); },
      saveImageToPhotosAlbum: function (o) {
        o.fail({ errMsg: 'saveImageToPhotosAlbum:fail auth deny' });
      },
      openSetting: function () {},
      showModal: function (o) { shown = o; }
    }
  });
  assert(shown && shown.title === '需要相册权限', '应弹窗引导');
  assert(shown.content.indexOf('auth deny') >= 0, '应显示系统原始错误便于定位');
});

ok('路径6：saveImageToPhotosAlbum 缺失 → 模态提示不支持，不崩', function () {
  const s = run({ cardExtra: { toTempFilePath: function (o) { o.success({ tempFilePath: '/tmp/d.png' }); } } });
  assert(s.modals.length === 1 && s.modals[0].title === '无法保存', '应提示无法保存');
});

ok('路径10：需隐私授权→同意后存相册', function () {
  let privacyAsked = false, saved = null;
  run({
    cardExtra: { toTempFilePath: function (o) { o.success({ tempFilePath: '/tmp/p1.png' }); } },
    wxExtra: {
      getSetting: function (o) { o.success({ authSetting: {} }); },
      getPrivacySetting: function (o) { o.success({ needAuthorization: true }); },
      requirePrivacyAuthorize: function (o) { privacyAsked = true; o.success(); },
      saveImageToPhotosAlbum: function (o) { saved = o.filePath; o.success(); }
    }
  });
  assert(privacyAsked, '应拉起隐私授权');
  assert(saved === '/tmp/p1.png', '同意后应存入相册');
});

ok('路径11：拒绝隐私政策→不存、提示未同意', function () {
  let saveCalled = false;
  const s = run({
    cardExtra: { toTempFilePath: function (o) { o.success({ tempFilePath: '/tmp/p2.png' }); } },
    wxExtra: {
      getSetting: function (o) { o.success({ authSetting: {} }); },
      getPrivacySetting: function (o) { o.success({ needAuthorization: true }); },
      requirePrivacyAuthorize: function (o) { o.fail(); },
      saveImageToPhotosAlbum: function () { saveCalled = true; }
    }
  });
  assert(!saveCalled, '未同意隐私不应保存');
  assert(s.modals.some(function (m) { return m.title === '未同意隐私政策'; }), '应提示未同意');
});

ok('路径12：errno 1026 后台未声明→提示去 MP 后台配置', function () {
  const s = run({
    cardExtra: { toTempFilePath: function (o) { o.success({ tempFilePath: '/tmp/p3.png' }); } },
    wxExtra: {
      getSetting: function (o) { o.success({ authSetting: {} }); },
      getPrivacySetting: function (o) { o.success({ needAuthorization: false }); },
      saveImageToPhotosAlbum: function (o) {
        o.fail({ errMsg: 'saveImageToPhotosAlbum:fail please go to mp open official popup', errno: 1026 });
      }
    }
  });
  assert(s.modals.some(function (m) { return m.title === '需先完成隐私配置'; }), '应提示去后台配置隐私');
});

console.log('SHARE_CARD_RESULT pass=' + pass + ' fail=' + fail);
if (fail > 0) process.exitCode = 1;
