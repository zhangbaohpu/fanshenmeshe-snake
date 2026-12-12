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
      // 单人战绩（个人最高分/个人榜只看这一组）
      best: Number(p.best) || 0,
      totalGames: Number(p.totalGames) || 0,
      totalScore: Number(p.totalScore) || 0,
      totalWords: Number(p.totalWords) || 0,
      // 组队战绩（只作个人在组队里的明细，不混进个人最高分）
      coopBest: Number(p.coopBest) || 0,
      coopGames: Number(p.coopGames) || 0,
      coopScore: Number(p.coopScore) || 0,
      coopWords: Number(p.coopWords) || 0,
      firstPlayAt: Number(p.firstPlayAt) || 0,
      lastPlayAt: Number(p.lastPlayAt) || 0,
      // 已授权的头像昵称存于 players 集合，冷启动时带回前端恢复展示，
      // 避免用户删掉小游戏重进后每次都要重新授权。
      nickName: String(p.nickName || ''),
      avatarUrl: String(p.avatarUrl || '')
    }
  };
};
