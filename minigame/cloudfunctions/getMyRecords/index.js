/**
 * 云函数 getMyRecords
 * 按 openid 读最近对局（按时间倒序）
 */
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

exports.main = async (event, context) => {
  const { OPENID } = cloud.getWXContext();
  if (!OPENID) return { ok: false, error: 'no openid' };
  const limit = Math.max(1, Math.min(50, Number(event.limit) || 20));
  const res = await db.collection('rounds')
    .where({ _openid: OPENID })
    .orderBy('createdAt', 'desc')
    .limit(limit)
    .get();
  return {
    ok: true,
    records: (res.data || []).map((r) => ({
      id: r._id,
      modeId: r.modeId,
      score: r.score,
      maxCombo: r.maxCombo,
      words: r.words || [],
      duration: r.duration,
      ts: r.ts,
      roomId: r.roomId || null
    }))
  };
};
