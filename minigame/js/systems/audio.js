/**
 * 音频系统：循环 BGM + 事件音效
 *
 * 素材在 assets/audio/，由 tools/gen_audio.py 程序化合成（无外部版权素材）。
 * 微信小游戏用 wx.createInnerAudioContext 播放；预览器/旧环境无此 API 时静默降级。
 * 订阅事件：onEat / onCombo / onGameOver / onStart / onTurn / onButton。
 */

const bus = require('../core/eventBus');

const DEFAULT_SRC = {
  bgm: 'assets/audio/bgm.wav',
  eat: 'assets/audio/eat.wav',
  combo: 'assets/audio/combo.wav',
  over: 'assets/audio/over.wav',
  start: 'assets/audio/start.wav',
  turn: 'assets/audio/turn.wav',
  click: 'assets/audio/click.wav'
};

// 音量分层：BGM 压低，不盖过吃词/连击音效
const VOLUME = {
  bgm: 0.30, eat: 0.85, combo: 0.80, over: 0.85,
  start: 0.75, turn: 0.35, click: 0.45
};

let muted = false;
let installed = false;
let bgmWanted = false;   // 业务层是否希望 BGM 播放
let bgmPlaying = false;  // BGM 当前是否在播放（避免重复 play 从头开始）
let bgmPaused = false;   // 是否被切后台暂停
const sounds = {};       // key -> InnerAudioContext

function available() {
  return typeof wx !== 'undefined' && typeof wx.createInnerAudioContext === 'function';
}

/** 注入/覆盖音频路径。install() 会自动用默认路径调用一次。 */
function configure(paths) {
  if (!available()) return;
  const srcs = Object.assign({}, DEFAULT_SRC, paths || {});
  Object.keys(srcs).forEach((key) => {
    const src = srcs[key];
    if (!src || sounds[key]) return;
    try {
      const a = wx.createInnerAudioContext();
      a.src = src;
      a.loop = (key === 'bgm');
      a.volume = VOLUME[key] === undefined ? 0.6 : VOLUME[key];
      let warned = false;
      if (typeof a.onError === 'function') {
        a.onError((err) => {
          if (!warned) {
            warned = true;
            console.warn('[audio] 音频加载失败 ' + key + ' (' + src + ')', err);
          }
        });
      }
      sounds[key] = a;
    } catch (e) {
      console.warn('[audio] 创建音频失败', key, e);
    }
  });
}

/** 播放一次性音效（同名重播会先 stop，保证短促干净） */
function play(key) {
  if (muted || !sounds[key]) return;
  try {
    const a = sounds[key];
    a.stop();
    a.play();
  } catch (e) {}
}

function startBgm() {
  bgmWanted = true;
  bgmPaused = false;
  if (bgmPlaying || muted || !sounds.bgm) return;
  try { sounds.bgm.play(); bgmPlaying = true; } catch (e) {}
}

function stopBgm() {
  bgmWanted = false;
  bgmPaused = false;
  bgmPlaying = false;
  if (!sounds.bgm) return;
  try { sounds.bgm.stop(); } catch (e) {}
}

function pauseBgm() {
  bgmPaused = true;
  if (!sounds.bgm || !bgmPlaying) return;
  try { sounds.bgm.pause(); } catch (e) {}
  bgmPlaying = false; // 暂停后需要 resume 重新 play
}

function resumeBgm() {
  bgmPaused = false;
  if (!bgmWanted || muted || !sounds.bgm || bgmPlaying) return;
  try { sounds.bgm.play(); bgmPlaying = true; } catch (e) {}
}

function setMuted(v) {
  muted = !!v;
  const a = sounds.bgm;
  if (!a) return;
  try {
    if (muted) { if (bgmPlaying) { a.stop(); bgmPlaying = false; } }
    else if (bgmWanted && !bgmPaused && !bgmPlaying) { a.play(); bgmPlaying = true; }
  } catch (e) {}
}

function isMuted() { return muted; }

function install() {
  if (installed) return;
  installed = true;
  configure();
  bus.on('onEat', () => play('eat'));
  bus.on('onCombo', (p) => { if (p && p.multiplier > 1) play('combo'); });
  bus.on('onGameOver', () => play('over'));
  bus.on('onStart', () => play('start'));
  bus.on('onTurn', () => play('turn'));
  bus.on('onButton', () => play('click'));
  // 切后台暂停 BGM，回前台恢复，避免后台空耗
  if (typeof wx !== 'undefined') {
    if (typeof wx.onHide === 'function') wx.onHide(() => pauseBgm());
    if (typeof wx.onShow === 'function') wx.onShow((p) => {
      if (p && p.scene) resumeBgm();
      else resumeBgm();
    });
  }
}

function destroy() {
  Object.keys(sounds).forEach((k) => {
    try { sounds[k].destroy(); } catch (e) {}
    delete sounds[k];
  });
}

module.exports = {
  install, configure, play, setMuted, isMuted, destroy,
  startBgm, stopBgm, pauseBgm, resumeBgm
};
