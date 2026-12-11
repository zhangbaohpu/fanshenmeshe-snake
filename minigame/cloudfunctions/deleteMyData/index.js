/**
 * 云函数 deleteMyData
 * 用户行使删除权：
 *  1) 先按该用户的对局扣减 word_stats 贡献（顺序不能反，否则无法计算贡献）
 *  2) 删除 rounds
 *  3) players 的 openid 换成哈希留墓碑标记，清空统计
 *  4) 写 purge_log 审计（存哈希，不存明文）
 */
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;
const crypto = require('crypto');

const C = {
  players: 'players',
  rounds: 'rounds',
  wordStats: 'word_stats',
  purgeLog: 'purge_log'
};

function hashOpenid(openid) {
  return crypto.createHash('sha256').update(openid).digest('hex');
}

exports.main = async (event, context) => {
  const { OPENID } = cloud.getWXContext();
  if (!OPENID) return { ok: false, error: 'no openid' };
  const h = hashOpenid(OPENID);
  const now = Date.now();

  // 拉全部该用户 rounds（分页）
  let rounds = [];
  let skip = 0;
  const batch = 100;
  while (true) {
    const res = await db.collection(C.rounds)
      .where({ _openid: OPENID })
      .skip(skip).limit(batch).get();
    const arr = res.data || [];
    rounds = rounds.concat(arr);
    if (arr.length < batch) break;
    skip += batch;
  }

  // 1) 扣减词云贡献
  const contrib = Object.create(null);
  rounds.forEach((r) => {
    (r.words || []).forEach((w) => { contrib[w] = (contrib[w] || 0) + 1; });
  });
  for (const word of Object.keys(contrib)) {
    const stat = await db.collection(C.wordStats).where({ word }).get();
    if (!stat.data || !stat.data.length) continue;
    const cur = stat.data[0];
    const next = Math.max(0, (Number(cur.count) || 0) - contrib[word]);
    if (next === 0) {
      await db.collection(C.wordStats).doc(cur._id).remove();
    } else {
      await db.collection(C.wordStats).doc(cur._id).update({ data: { count: next, updatedAt: now } });
    }
  }

  // 2) 删除 rounds
  if (rounds.length) {
    await db.collection(C.rounds).where({ _openid: OPENID }).remove();
  }

  // 3) players 换哈希墓碑
  const pl = await db.collection(C.players).where({ _openid: OPENID }).get();
  if (pl.data && pl.data.length) {
    await db.collection(C.players).doc(pl.data[0]._id).update({
      data: {
        _openid: 'purged_' + h,
        purged: true,
        best: 0,
        totalGames: 0,
        totalScore: 0,
        totalWords: 0,
        purgedAt: now
      }
    });
  }

  // 4) 审计日志
  await db.collection(C.purgeLog).add({
    data: { hash: h, roundsDeleted: rounds.length, wordsDeducted: Object.keys(contrib).length, purgedAt: now }
  });

  return { ok: true, roundsDeleted: rounds.length };
};
