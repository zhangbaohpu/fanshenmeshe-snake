/**
 * 云函数 getRank
 * 返回全局真实玩家榜：昵称 / 头像 / 最高分 / 总局数。
 * 只返回展示所需字段，不返回 openid。
 * 兼容历史数据里 best 被写成数组的情况，如 [690] → 690。
 */
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

function numOf(v) {
  if (Array.isArray(v)) v = v.length ? v[v.length - 1] : 0;
  return Number(v) || 0;
}

exports.main = async (event, context) => {
  const limit = Math.max(1, Math.min(50, Number(event.limit) || 20));
  const res = await db.collection('players')
    .limit(100)
    .get();

  const list = (res.data || [])
    .map((p) => ({
      nickName: typeof p.nickName === 'string' && p.nickName.trim()
        ? p.nickName.trim().slice(0, 12) : '',
      avatarUrl: (typeof p.avatarUrl === 'string' && /^https:\/\//.test(p.avatarUrl))
        ? p.avatarUrl : '',
      best: numOf(p.best),
      totalGames: numOf(p.totalGames),
      totalScore: numOf(p.totalScore)
    }))
    // 过滤掉既没昵称也没玩过的空记录
    .filter((p) => p.nickName || p.best > 0)
    .sort((a, b) => b.best - a.best)
    .slice(0, limit);

  return {
    ok: true,
    items: list,
    // 排行榜只统计有头像昵称授权的玩家是否齐全，供前端提示
    named: list.filter((p) => p.nickName).length
  };
};
