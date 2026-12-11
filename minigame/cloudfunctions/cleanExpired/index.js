/**
 * 云函数 cleanExpired（定时触发，建议每日）
 * 清理过期 rounds（TTL），扣减对应 word_stats 贡献；
 * 超过 1 年未活跃账号标记 purged。
 *
 * 注意：若云数据库已对 expireAt 配 TTL 索引自动删除，
 * 则本函数只负责扣减词云贡献——但 TTL 删除不触发钩子，
 * 所以更稳妥的做法是不用 TTL 自动删，由本函数统一处理扣减+删除。
 */
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

exports.main = async (event, context) => {
  const now = Date.now();
  const batch = 100;

  // 找出过期 rounds
  const expired = await db.collection('rounds')
    .where({ expireAt: _.lt(now) })
    .limit(batch)
    .get();
  const arr = expired.data || [];
  if (!arr.length) return { ok: true, cleaned: 0 };

  // 扣减词云贡献
  const contrib = Object.create(null);
  arr.forEach((r) => {
    (r.words || []).forEach((w) => { contrib[w] = (contrib[w] || 0) + 1; });
  });
  for (const word of Object.keys(contrib)) {
    const stat = await db.collection('word_stats').where({ word }).get();
    if (!stat.data || !stat.data.length) continue;
    const cur = stat.data[0];
    const next = Math.max(0, (Number(cur.count) || 0) - contrib[word]);
    if (next === 0) {
      await db.collection('word_stats').doc(cur._id).remove();
    } else {
      await db.collection('word_stats').doc(cur._id).update({ data: { count: next, updatedAt: now } });
    }
  }

  // 删除过期 rounds（按 id 逐个删，避免误删）
  for (const r of arr) {
    await db.collection('rounds').doc(r._id).remove();
  }

  return { ok: true, cleaned: arr.length, wordsDeducted: Object.keys(contrib).length };
};
