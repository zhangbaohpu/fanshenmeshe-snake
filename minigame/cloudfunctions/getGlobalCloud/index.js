/**
 * 云函数 getGlobalCloud
 * 读全局词云（匿名聚合，全员可读）
 * 返回按 count 倒序的词条，前端渲染词云
 */
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

exports.main = async (event, context) => {
  const limit = Math.max(1, Math.min(500, Number(event.limit) || 200));
  const res = await db.collection('word_stats')
    .orderBy('count', 'desc')
    .limit(limit)
    .get();
  const items = (res.data || []).map((r) => ({
    text: r.word,
    count: Number(r.count) || 0,
    tier: r.tier || 'small'
  }));
  return { ok: true, items };
};
