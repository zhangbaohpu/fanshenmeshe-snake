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
  const modeId = r.modeId || 'solo';
  const isCoop = modeId === 'coop_online';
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
      modeId,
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
  //
  // 【口径分离】单人战绩和组队战绩必须分开记：
  //   best/totalGames/totalScore/totalWords  -> 只统计单人（个人榜、个人最高分）
  //   coopBest/coopGames/coopScore/coopWords -> 只统计组队（个人在组队里的明细）
  // 混在一起会让「和队友一起刷的团队分」污染个人最高分，个人榜也失去意义。
  // 顺带修复历史 best 被写成数组的问题：取出数值
  const profile = event.profile || {};
  let nickName = typeof profile.nickName === 'string'
    ? profile.nickName.replace(/[\x00-\x1F\x7F]/g, '').trim().slice(0, 32) : '';
  let avatarUrl = typeof profile.avatarUrl === 'string'
    ? profile.avatarUrl.trim().slice(0, 500) : '';
  if (avatarUrl && !/^https:\/\//.test(avatarUrl)) avatarUrl = '';

  const pl = await db.collection(COLLECTION.players).where({ _openid: OPENID }).get();
  const isDefaultName = profile.isDefault === true;
  if (pl.data && pl.data.length) {
    const old = pl.data[0];
    const oldBest = Array.isArray(old.best)
      ? (old.best.length ? Number(old.best[old.best.length - 1]) || 0 : 0)
      : (Number(old.best) || 0);
    const oldCoopBest = Number(old.coopBest) || 0;
    const oldNick = String(old.nickName || '');
    const patch = { lastPlayAt: now };
    if (isCoop) {
      patch.coopBest = Math.max(oldCoopBest, score);
      patch.coopGames = _.inc(1);
      patch.coopScore = _.inc(score);
      patch.coopWords = _.inc(words.length);
    } else {
      patch.best = Math.max(oldBest, score);
      patch.totalGames = _.inc(1);
      patch.totalScore = _.inc(score);
      patch.totalWords = _.inc(words.length);
    }
    // 默认昵称（未授权时客户端生成的随机名）只在库里没名字时才写入，
    // 绝不覆盖已经授权过的真实昵称（否则换设备/重装会把真名冲掉）。
    if (nickName && !(isDefaultName && oldNick)) patch.nickName = nickName;
    if (avatarUrl) patch.avatarUrl = avatarUrl;
    await db.collection(COLLECTION.players).doc(old._id).update({ data: patch });
  } else {
    await db.collection(COLLECTION.players).add({
      data: {
        _openid: OPENID,
        // 单人
        best: isCoop ? 0 : score,
        totalGames: isCoop ? 0 : 1,
        totalScore: isCoop ? 0 : score,
        totalWords: isCoop ? 0 : words.length,
        // 组队
        coopBest: isCoop ? score : 0,
        coopGames: isCoop ? 1 : 0,
        coopScore: isCoop ? score : 0,
        coopWords: isCoop ? words.length : 0,
        firstPlayAt: now,
        lastPlayAt: now,
        nickName: nickName || '',
        avatarUrl: avatarUrl || ''
      }
    });
  }

  // 3) upsert word_stats（匿名聚合，无 openid）
  // 注意：必须并行写入。旧实现一条词一个 await，一局吃到 20+ 种词时串行几十次
  // 往返，云函数 3s 超时会被砍在半路 —— 表现就是「打完一局词云是空的」。
  const counts = Object.create(null);
  words.forEach((w) => { counts[w] = (counts[w] || 0) + 1; });
  const wordList = Object.keys(counts).slice(0, 60);
  await Promise.all(wordList.map(async (word) => {
    try {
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
    } catch (e) {
      console.warn('[submitRound] word_stats 写入失败', word, e);
    }
  }));

  return { ok: true, suspicious, mode: modeId, wordKinds: wordList.length };
};
