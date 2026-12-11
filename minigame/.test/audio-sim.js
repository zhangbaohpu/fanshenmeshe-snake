/* 音频系统回归：模拟 wx 音频 API，验证 BGM 状态机与事件音效 */
const assert = require('assert');
let pass = 0;
function ok(cond, msg) {
  if (!cond) throw new Error('FAIL: ' + msg);
  console.log('  ok - ' + msg);
  pass++;
}

// --- 模拟微信小游戏环境 ---
const contexts = [];
function makeCtx() {
  const c = {
    src: '', loop: false, volume: 1,
    state: 'stopped', playCount: 0, stopCount: 0, pauseCount: 0,
    play() { this.state = 'playing'; this.playCount++; },
    stop() { this.state = 'stopped'; this.stopCount++; },
    pause() { this.state = 'paused'; this.pauseCount++; },
    destroy() { this.state = 'destroyed'; },
    onError() {}
  };
  contexts.push(c);
  return c;
}
global.wx = {
  createInnerAudioContext: makeCtx,
  onHide: () => {}, onShow: () => {}
};

// 通过 require 缓存清除，确保干净加载
const audioPath = require.resolve('../js/systems/audio');
const busPath = require.resolve('../js/core/eventBus');
delete require.cache[audioPath];
delete require.cache[busPath];
const Audio = require('../js/systems/audio');
const bus = require('../js/core/eventBus');

console.log('[1] install + 默认音频配置');
Audio.install();
ok(contexts.length === 7, '创建了 7 个音频上下文（bgm + 6 音效）');
const bgm = contexts[0];
ok(bgm.src === 'assets/audio/bgm.wav', 'BGM 指向正确路径');
ok(bgm.loop === true, 'BGM 循环播放');
ok(bgm.volume < 0.5, 'BGM 音量压低');

console.log('[2] BGM 状态机');
Audio.startBgm();
ok(bgm.state === 'playing' && bgm.playCount === 1, '首次 startBgm 播放');
Audio.startBgm();
ok(bgm.playCount === 1, '重复 startBgm 不会重播（避免从头开始）');
Audio.pauseBgm();
ok(bgm.state === 'paused', 'pauseBgm 暂停');
Audio.resumeBgm();
ok(bgm.state === 'playing' && bgm.playCount === 2, 'resumeBgm 恢复');

console.log('[3] 静音联动');
Audio.setMuted(true);
ok(bgm.state === 'stopped', '静音时 BGM 停止');
Audio.play('eat');
const eat = contexts[1];
ok(eat.playCount === 0, '静音时不播音效');
Audio.setMuted(false);
ok(bgm.state === 'playing', '取消静音后 BGM 恢复');

console.log('[4] 事件驱动音效');
Audio.play('eat');
ok(eat.playCount === 1, 'eat 音效播放');
bus.emit('onEat', { word: 'test' });
ok(eat.playCount === 2, 'onEat 事件触发吃词音效');
const combo = contexts[2];
bus.emit('onCombo', { multiplier: 1 });
ok(combo.playCount === 0, '连击倍率 1 不触发 combo 音效');
bus.emit('onCombo', { multiplier: 3 });
ok(combo.playCount === 1, '连击倍率 >1 触发 combo 音效');
const over = contexts[3];
bus.emit('onGameOver', {});
ok(over.playCount === 1, 'onGameOver 触发结束音效');
const start = contexts[4];
bus.emit('onStart');
ok(start.playCount === 1, 'onStart 触发开局音效');
const turn = contexts[5];
bus.emit('onTurn');
ok(turn.playCount === 1, 'onTurn 触发转向音效');

console.log('[5] 切后台暂停');
Audio.pauseBgm();
ok(bgm.state === 'paused', '切后台暂停 BGM');
Audio.resumeBgm();
ok(bgm.state === 'playing', '回前台恢复 BGM');

console.log('\n[audio-sim] 全部通过，共 ' + pass + ' 项');
