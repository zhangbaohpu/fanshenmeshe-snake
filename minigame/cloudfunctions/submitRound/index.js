/**
 * 云函数 submitRound
 * 每局结束：写 rounds、更新 players 统计、upsert word_stats
 * 防刷分：openid 从微信上下文取；异常局标记；频率限制
 */
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

const COLLECTION = {
  players: 'players',
  rounds: 'rounds',
  wordStats: 'word_stats'
};
const RETENTION_DAYS = 180;
const DAY = 24 * 60 * 60 * 1000;

exports.main = async (event, context) => {
  const { OPENID } = cloud.getWXContext();
  if (!OPENID) return { ok: false, error: 'no openid' };

  const r = event.record || {};
  const score = Math.max(0, Number(r.score) || 0);
  const duration = Math.max(0, Number(r.duration) || 0);
  const words = Array.isArray(r.words) ? r.words.slice(0, 500) : [];

  // —— 防刷分校验 ——
  const suspicious = (duration > 0 && duration < 5) || score > 5000;
  if (suspicious) {
    console.warn('[submitRound] 异常对局', { OPENID, score, duration });
  }

  // 频率限制：1 分钟内最多 5 局
  const since = Date.now() - 60 * 1000;
  const recent = await db.collection(COLLECTION.rounds)
    .where({ _openid: OPENID, createdAt: _.gte(since) })
    .count();
  if (recent.total >= 5) {
    return { ok: false, error: 'too_many_rounds' };
  }

  const now = Date.now();
  const expireAt = now + RETENTION_DAYS * DAY;

  // 1) 写 rounds（含预留字段）
  await db.collection(COLLECTION.rounds).add({
    data: {
      _openid: OPENID,
      schemaVersion: Number(r.schemaVersion) || 1,
      modeId: r.modeId || 'solo',
      score,
      maxCombo: Number(r.maxCombo) || 0,
      words,
      wordCount: words.length,
      duration,
      participants: Array.isArray(r.participants) ? r.participants : [OPENID],
      roomId: r.roomId || null,
      matchId: r.matchId || null,
      seasonId: r.seasonId || null,
      teamScore: Math.max(0, Number(r.teamScore) || 0),
      groupKey: typeof r.groupKey === 'string' ? r.groupKey.slice(0, 200) : null,
      groupMembers: Array.isArray(r.groupMembers) ? r.groupMembers.slice(0, 10) : [],
      perPlayer: Array.isArray(r.perPlayer) ? r.perPlayer.slice(0, 10) : [],
      serverVerified: false,
      suspicious,
      ts: Number(r.ts) || now,
      createdAt: now,
      expireAt
    }
  });

  // 2) 更新 players 累计统计（含用户授权的头像昵称，用于排行榜展示）
  // 顺带修复历史 best 被写成数组的问题：取出数值
  const profile = event.profile || {};
  let nickName = typeof profile.nickName === 'string'
    ? profile.nickName.replace(/[\x00-\x1F\x7F]/g, '').trim().slice(0, 32) : '';
  let avatarUrl = typeof profile.avatarUrl === 'string'
    ? profile.avatarUrl.trim().slice(0, 500) : '';
  if (avatarUrl && !/^https:\/\//.test(avatarUrl)) avatarUrl = '';

  const pl = await db.collection(COLLECTION.players).where({ _openid: OPENID }).get();
  if (pl.data && pl.data.length) {
    const old = pl.data[0];
    const oldBest = Array.isArray(old.best)
      ? (old.best.length ? Number(old.best[old.best.length - 1]) || 0 : 0)
      : (Number(old.best) || 0);
    const patch = {
      best: Math.max(oldBest, score),
      totalGames: _.inc(1),
      totalScore: _.inc(score),
      totalWords: _.inc(words.length),
      lastPlayAt: now
    };
    if (nickName) patch.nickName = nickName;
    if (avatarUrl) patch.avatarUrl = avatarUrl;
    await db.collection(COLLECTION.players).doc(old._id).update({ data: patch });
  } else {
    await db.collection(COLLECTION.players).add({
      data: {
        _openid: OPENID,
        best: score,
        totalGames: 1,
        totalScore: score,
        totalWords: words.length,
        firstPlayAt: now,
        lastPlayAt: now,
        nickName: nickName || '',
        avatarUrl: avatarUrl || ''
      }
    });
  }

  // 3) upsert word_stats（匿名聚合，无 openid）
  const counts = Object.create(null);
  words.forEach((w) => { counts[w] = (counts[w] || 0) + 1; });
  for (const word of Object.keys(counts)) {
    const found = await db.collection(COLLECTION.wordStats).where({ word }).get();
    if (found.data && found.data.length) {
      await db.collection(COLLECTION.wordStats).doc(found.data[0]._id).update({
        data: { count: _.inc(counts[word]), updatedAt: now }
      });
    } else {
      await db.collection(COLLECTION.wordStats).add({
        data: { word, count: counts[word], createdAt: now, updatedAt: now }
      });
    }
  }

  return { ok: true, suspicious, wordKinds: Object.keys(counts).length };
};
