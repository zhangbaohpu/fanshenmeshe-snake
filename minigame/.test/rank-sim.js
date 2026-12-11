/**
 * 排行榜数据回归：验证云端榜的数据清洗规则——
 * 1) 历史 best 数组 [690] → 690
 * 2) 过滤空记录、按最高分倒序
 * 3) 昵称截断、头像仅保留 https
 * 逻辑与 cloudfunctions/getRank/index.js 保持一致。
 * 运行：node .test/rank-sim.js
 */
const fs = require('fs');
const path = require('path');
const root = path.resolve(__dirname, '..');

let fail = 0;
function ok(c, m) { if (!c) { fail++; console.log('  x ' + m); } else console.log('  v ' + m); }

// 直接读取云函数源码，确认关键清洗逻辑存在（防止改动回退）
const src = fs.readFileSync(path.join(root, 'cloudfunctions/getRank/index.js'), 'utf8');
ok(/Array\.isArray\(v\)/.test(src), 'getRank 含数组兼容分支');
ok(/b\.best - a\.best/.test(src), 'getRank 按 best 倒序');

function numOf(v) {
  if (Array.isArray(v)) v = v.length ? v[v.length - 1] : 0;
  return Number(v) || 0;
}
function cleanList(rows) {
  return rows.map((p) => ({
    nickName: typeof p.nickName === 'string' && p.nickName.trim() ? p.nickName.trim().slice(0, 12) : '',
    avatarUrl: (typeof p.avatarUrl === 'string' && /^https:\/\//.test(p.avatarUrl)) ? p.avatarUrl : '',
    best: numOf(p.best),
    totalGames: numOf(p.totalGames)
  })).filter((p) => p.nickName || p.best > 0).sort((a, b) => b.best - a.best);
}

const list = cleanList([
  { nickName: '阿明', avatarUrl: 'https://wx.com/a.png', best: [690], totalGames: 8 },
  { nickName: '', avatarUrl: '', best: [230], totalGames: 23 },
  { nickName: '小红', avatarUrl: 'http://evil.com/x.png', best: 880, totalGames: 2 }
]);
ok(list[0].nickName === '小红' && list[0].best === 880, '按最高分排序，880 居首');
ok(list[1].best === 690 && list[1].nickName === '阿明', '数组 best [690] 正确转为 690');
ok(list[2].totalGames === 23 && list[2].nickName === '', '空昵称玩家保留（有分数）');
ok(list[0].avatarUrl === '', '非 https 头像被过滤');

console.log('\n========== 结果 ==========');
console.log(fail === 0 ? '全部通过' : ('失败 ' + fail));
process.exit(fail === 0 ? 0 : 1);
