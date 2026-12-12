/**
 * 绘制冒烟：用模拟 ctx 把所有屏幕 render 一遍，
 * 确保 UI 改造后没有运行时报错（渐变/阴影/热区等 API 调用合法）。
 */
const path = require('path');
const ROOT = path.join(__dirname, '..');
const noop = function () {};

function makeCtx() {
  const grad = { addColorStop: noop };
  const base = {
    canvas: { width: 390, height: 844 },
    createLinearGradient: function () { return grad; },
    createRadialGradient: function () { return grad; },
    measureText: function (s) { return { width: String(s).length * 8 }; },
    getImageData: function () { return { data: [] }; },
    save: noop, restore: noop, beginPath: noop, closePath: noop,
    moveTo: noop, lineTo: noop, arcTo: noop, arc: noop,
    fill: noop, stroke: noop, fillRect: noop, strokeRect: noop, clearRect: noop,
    fillText: noop, strokeText: noop, translate: noop, rotate: noop, scale: noop,
    clip: noop, drawImage: noop, setTransform: noop, transform: noop,
    setLineDash: noop
  };
  return new Proxy(base, {
    get: function (t, k) { return typeof t[k] !== 'undefined' ? t[k] : noop; },
    set: function (t, k, v) { t[k] = v; return true; }
  });
}

const mockCanvas = { width: 390, height: 844, getContext: function () { return makeCtx(); } };
global.wx = {
  createCanvas: function () { return mockCanvas; },
  getSystemInfoSync: function () { return { windowWidth: 390, windowHeight: 844 }; },
  getStorageSync: function () { return null; },
  setStorageSync: noop,
  onTouchStart: noop, onTouchMove: noop, onTouchEnd: noop,
  onKeyDown: noop, onShown: noop, onHide: noop,
  getStorageInfoSync: function () { return { keys: [] }; },
  removeStorageSync: noop,
  createInnerAudioContext: function () {
    return { play: noop, stop: noop, destroy: noop, onEnded: noop, src: '', loop: false, volume: 1 };
  }
};

const D = require(path.join(ROOT, 'js/ui/draw'));
const S = require(path.join(ROOT, 'js/ui/screens'));
const SG = require(path.join(ROOT, 'js/ui/screensGame'));

let pass = 0, fail = 0;
D.init();
const app = {
  screen: 'boot', mode: 'solo', netMode: false, myRole: null, roomCode: 'AB3K9', roomInput: '',
  profile: { best: 120, totalGames: 5, totalScore: 900, totalWords: 42 },
  globalCloud: [{ text: '霓虹', count: 8 }, { text: '赛博', count: 5 }],
  lastRecord: { score: 120, maxCombo: 3, words: ['霓虹', '赛博', '夜城'], duration: 30 },
  myRecords: [{ mode: 'solo', score: 120, duration: 30, words: ['霓虹', '赛博'] }],
  openDataReady: false, muted: false,
  state: {
    players: [{ snake: [{ x: 8, y: 10 }, { x: 7, y: 10 }], dir: { x: 1, y: 0 } }],
    food: { x: 12, y: 10, word: '霓虹', tier: 'medium' },
    score: 120, level: 2, combo: 3, maxCombo: 3, over: false, paused: false, started: true
  }
};

function run(name, fn) {
  try { D.beginFrame(); fn(); D.endFrame(); pass++; console.log('  OK  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + ' :: ' + (e && e.stack || e)); }
}

console.log('\n=== 绘制冒烟 ===');
run('renderBoot', function () { S.renderBoot(app); });
run('renderHome', function () { S.renderHome(app); });
app.mode = 'solo';
run('renderLobby(solo)', function () { S.renderLobby(app); });
app.mode = 'team';
run('renderLobby(team)', function () { S.renderLobby(app); });
run('renderRoom', function () { S.renderRoom(app); });
run('renderHow', function () { S.renderHow(app); });
run('renderGame(solo)', function () { SG.renderGame(app); });
app.state.paused = true;
run('renderGame(paused)', function () { SG.renderGame(app); });
app.state.paused = false;
app.netMode = true; app.myRole = 'host';
run('renderGame(coop host)', function () { SG.renderGame(app); });
app.netMode = false;
run('renderResult', function () { SG.renderResult(app); });
run('renderRoundCloud', function () { SG.renderRoundCloud(app); });
run('renderGlobalCloud', function () { SG.renderGlobalCloud(app); });
run('renderRank', function () { SG.renderRank(app); });
run('renderDataCenter', function () { SG.renderDataCenter(app); });

// 热区检查：渲染 boot 后，下一帧 beginFrame 会把热区转入 hitAreas
try {
  D.beginFrame();
  S.renderBoot(app);
  D.beginFrame(); // 触发 hitAreas = nextFrameHits
  // 逻辑坐标 (195,523) 是 bootEnter 的中心；pick 收的是**屏幕**坐标，
  // 自适应布局改了缩放/偏移（现在按宽度铺满、逻辑高度随设备变化），必须换算。
  const sz = D.getSize();
  const hit = D.pick(195 * sz.scale + sz.offsetX, 523 * sz.scale + sz.offsetY);
  if (hit && hit.id === 'bootEnter') { pass++; console.log('  OK  hotspots registered (bootEnter)'); }
  else { fail++; console.log('  FAIL hotspots registered :: got ' + (hit && hit.id)); }
} catch (e) { fail++; console.log('  FAIL hotspots :: ' + e); }

console.log('\n========== 结果 ==========');
console.log('通过 ' + pass + ' / 失败 ' + fail);
process.exit(fail ? 1 : 0);
