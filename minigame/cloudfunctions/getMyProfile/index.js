/**
 * 云函数 getMyProfile
 * 按 openid 读个人累计统计
 */
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

exports.main = async (event, context) => {
  const { OPENID } = cloud.getWXContext();
  if (!OPENID) return { ok: false, error: 'no openid' };
  const res = await db.collection('players').where({ _openid: OPENID }).get();
  const p = (res.data && res.data[0]) || {};
  return {
    ok: true,
    profile: {
      best: Number(p.best) || 0,
      totalGames: Number(p.totalGames) || 0,
      totalScore: Number(p.totalScore) || 0,
      totalWords: Number(p.totalWords) || 0,
      firstPlayAt: Number(p.firstPlayAt) || 0,
      lastPlayAt: Number(p.lastPlayAt) || 0
    }
  };
};
