/**
 * 云函数 teamRank：组队排行榜
 *
 * 规则：
 * - 组标识 groupKey = 成员 openid 排序后拼接，由 room 云函数在开局时生成，前端不可伪造。
 * - 同一组成员（无论用哪个房间号、玩多少次）累计到同一条组队记录。
 * - 一个用户可以属于不同组；同组可以反复开局，totalGames 累加。
 * - 一局只计一次：matchId = 房间号#回合，先到先得，两人重复上报幂等。
 * - 只返回展示字段，不返回 openid。
 */
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

const TEAM = 'team_groups';
const MAX_MATCHES = 200;

function cleanProfile(p) {
  p = p || {};
  let nickName = typeof p.nickName === 'string'
    ? p.nickName.replace(/[\x00-\x1F\x7F]/g, '').trim().slice(0, 20) : '';
  let avatarUrl = typeof p.avatarUrl === 'string' ? p.avatarUrl.trim().slice(0, 500) : '';
  if (avatarUrl && !/^https:\/\//.test(avatarUrl)) avatarUrl = '';
  // 默认昵称（客户端未授权时随机生成）只用于展示，不覆盖真实昵称
  return { nickName, avatarUrl, isDefault: p.isDefault === true };
}

exports.main = async (event, context) => {
  const { OPENID } = cloud.getWXContext();
  const action = event.action || 'list';

  if (action === 'report') {
    if (!OPENID) return { ok: false, error: 'no openid' };
    const groupKey = typeof event.groupKey === 'string'
      ? event.groupKey.slice(0, 200) : '';
    const members = Array.isArray(event.groupMembers)
      ? event.groupMembers.slice(0, 10).filter((x) => typeof x === 'string') : [];
    const matchId = typeof event.matchId === 'string'
      ? event.matchId.slice(0, 80) : '';
    const teamScore = Math.max(0, Number(event.teamScore) || 0);
    if (!groupKey || members.length < 2 || members.indexOf(OPENID) < 0) {
      return { ok: false, error: 'invalid_group' };
    }
    if (!matchId) return { ok: false, error: 'invalid_match' };

    const now = Date.now();
    const found = await db.collection(TEAM).where({ groupKey }).get();
    const profiles = {};
    const raw = event.memberProfiles || {};
    members.forEach((m) => { profiles[m] = cleanProfile(raw[m]); });
    if (event.profile) profiles[OPENID] = cleanProfile(event.profile);
    // 兜底：客户端早期把 memberProfiles 按 host/guest 作 key 传（而不是 openid），
    // 会让档案全空、榜单上只剩分数没有昵称。这里按 openid 回查 players 补齐。
    const missing = members.filter((m) => {
      const p = profiles[m] || {};
      return !p.nickName && !p.avatarUrl;
    });
    if (missing.length) {
      try {
        const res = await db.collection('players').where({ _openid: _.in(missing) }).get();
        (res.data || []).forEach((p) => {
          const cur = profiles[p._openid] || {};
          profiles[p._openid] = {
            nickName: cur.nickName || String(p.nickName || '').slice(0, 20),
            avatarUrl: cur.avatarUrl || String(p.avatarUrl || '')
          };
        });
      } catch (e) {
        console.warn('[teamRank] 回查 players 补昵称失败', e);
      }
    }

    if (found.data && found.data.length) {
      const doc = found.data[0];
      const reported = Array.isArray(doc.reportedMatches) ? doc.reportedMatches : [];
      if (reported.indexOf(matchId) >= 0) {
        return { ok: true, counted: false, totalScore: doc.totalScore || 0 };
      }
      // 先取旧值：下面的 _.inc 会原地改 doc，回包必须基于旧值算，否则会多加一次
      const oldScore = Number(doc.totalScore) || 0;
      const patch = {
        totalScore: _.inc(teamScore),
        totalGames: _.inc(1),
        bestScore: Math.max(Number(doc.bestScore) || 0, teamScore),
        reportedMatches: _.push([matchId]),
        updatedAt: now
      };
      Object.keys(profiles).forEach((m) => {
        const next = profiles[m];
        if (!next.nickName && !next.avatarUrl) return;
        // 默认昵称不覆盖已存在的真实昵称
        const cur = (doc.profiles && doc.profiles[m]) || {};
        if (next.isDefault && cur.nickName && !cur.isDefault) return;
        patch['profiles.' + m] = next;
      });
      await db.collection(TEAM).doc(doc._id).update({ data: patch });
      return { ok: true, counted: true, totalScore: oldScore + teamScore };
    }

    await db.collection(TEAM).add({
      data: {
        groupKey,
        members: members.slice().sort(),
        profiles,
        totalScore: teamScore,
        totalGames: 1,
        bestScore: teamScore,
        reportedMatches: [matchId],
        createdAt: now,
        updatedAt: now
      }
    });
    return { ok: true, counted: true, totalScore: teamScore };
  }

  // list：按累计总分排序，只给展示字段
  const limit = Math.max(1, Math.min(50, Number(event.limit) || 20));
  const res = await db.collection(TEAM).limit(100).get();
  const list = (res.data || [])
    .map((g) => ({
      groupKey: g.groupKey || '',
      totalScore: Number(g.totalScore) || 0,
      totalGames: Number(g.totalGames) || 0,
      bestScore: Number(g.bestScore) || 0,
      // 只给展示字段，不用 openid 当 key，避免榜单暴露成员标识
      profiles: Object.keys(g.profiles || {}).map((k) => {
        const p = g.profiles[k] || {};
        return {
          nickName: typeof p.nickName === 'string' ? p.nickName.slice(0, 12) : '',
          avatarUrl: typeof p.avatarUrl === 'string' && /^https:\/\//.test(p.avatarUrl)
            ? p.avatarUrl.slice(0, 500) : ''
        };
      }).filter((p) => p.nickName || p.avatarUrl)
    }))
    .sort((a, b) => b.totalScore - a.totalScore)
    .slice(0, limit);
  return { ok: true, items: list };
};
