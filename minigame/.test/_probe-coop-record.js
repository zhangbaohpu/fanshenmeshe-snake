/**
 * 临时探针：跑完一整局联网双人（确定性逻辑），打印结算记录与上报所需字段。
 * 运行：node .test/_probe-coop-record.js
 */
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const bus = require(path.join(ROOT, 'js/core/eventBus'));
const { createCoopOnline } = require(path.join(ROOT, 'js/modes/coopOnline'));

const cfg = {
  roomId: 'ABCDE', round: 3, difficulty: 'easy', seed: 'ABCDE#3',
  groupKey: 'openid_a|openid_b', groupMembers: ['openid_a', 'openid_b'],
  hostClientId: 1001
};

const host = createCoopOnline();
const guest = createCoopOnline();
host.init(Object.assign({}, cfg, { seat: 0 }));
guest.init(Object.assign({}, cfg, { seat: 1 }));

let hostRec = null, guestRec = null;
bus.on('onGameOver', (p) => {
  // 两个插件共用同一个事件总线，按 record.perPlayer 里的角色区分
  const mine = p.record.perPlayer.find((x) =>
    x.score === p.record.score) || p.record.perPlayer[0];
  if (!hostRec) hostRec = p.record;
  else if (!guestRec) guestRec = p.record;
});

// 两端消费相同的空帧，直到全灭（不喂输入，蛇会自己撞墙）
let frames = 0;
while (frames < 400 && (!hostRec || !guestRec)) {
  frames++;
  host.onFrame([], 100);
  guest.onFrame([], 100);
}

function dump(label, r) {
  if (!r) { console.log(label + ': ★ 没有结算记录'); return; }
  console.log('--- ' + label + ' ---');
  console.log('  modeId=' + r.modeId + ' score=' + r.score + ' teamScore=' + r.teamScore);
  console.log('  words=' + r.words.length + ' 个 ' + JSON.stringify(r.words.slice(0, 8)));
  console.log('  groupKey=' + JSON.stringify(r.groupKey) + ' matchId=' + JSON.stringify(r.matchId));
  console.log('  groupMembers=' + JSON.stringify(r.groupMembers));
  console.log('  perPlayer=' + JSON.stringify(r.perPlayer));
  console.log('  duration=' + r.duration + 's  maxCombo=' + r.maxCombo);
}

console.log('frames 消费=' + frames + ' / 2 = ' + (frames / 2) + ' 网络帧');
dump('房主记录', hostRec);
dump('队友记录', guestRec);

// 词云聚合结果
const WordCloud = require(path.join(ROOT, 'js/systems/wordCloud'));
if (hostRec) {
  const items = WordCloud.fromWords(hostRec.words);
  console.log('词云条目数=' + items.length + ' 前 5=' + JSON.stringify(items.slice(0, 5)));
}
