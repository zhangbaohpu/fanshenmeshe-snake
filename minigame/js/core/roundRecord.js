/**
 * 标准对局记录 RoundRecord
 * 所有玩法结算后产出统一结构，是架构的"通用货币"
 * 一期就把未来字段的位置留好，值为空不花钱
 */

const SCHEMA_VERSION = 1;

/**
 * 创建一条标准对局记录
 * @param {object} p
 * @param {string} p.modeId        'solo' | 'coop_online'
 * @param {number} p.score         本局得分
 * @param {number} p.maxCombo      最大连击
 * @param {string[]} p.words       吃到的词（按时间顺序，可重复）
 * @param {number} p.duration      时长秒
 * @param {string[]} p.participants 参与者 openid 列表
 */
function create(p) {
  return {
    schemaVersion: SCHEMA_VERSION,
    id: p.id || String(Date.now()),
    modeId: p.modeId || 'solo',

    score: p.score || 0,
    maxCombo: p.maxCombo || 0,
    words: Array.isArray(p.words) ? p.words.slice() : [],
    wordCount: (p.words && p.words.length) || 0,
    duration: p.duration || 0,
    ts: p.ts || Date.now(),

    participants: Array.isArray(p.participants) ? p.participants.slice() : [],

    // —— 预留字段：一期为空，二期直接用，不重建集合 ——
    roomId: p.roomId || null,
    matchId: p.matchId || null,
    seasonId: p.seasonId || null,
    serverVerified: p.serverVerified || false,
    difficulty: p.difficulty || 'easy',

    // 组队模式：团队总分、组标识、同局各成员独立数据
    teamScore: Number(p.teamScore) || 0,
    groupKey: p.groupKey || null,
    groupMembers: Array.isArray(p.groupMembers) ? p.groupMembers.slice() : [],
    perPlayer: Array.isArray(p.perPlayer) ? p.perPlayer.slice() : []
  };
}

/** 从词数组聚合为词云条目 [{text,count,tier}] */
function aggregateWords(words, wordMap) {
  const map = Object.create(null);
  (words || []).forEach((w) => { map[w] = (map[w] || 0) + 1; });
  return Object.keys(map)
    .map((text) => ({
      text,
      count: map[text],
      tier: (wordMap && wordMap[text] && wordMap[text].tier) || 'small'
    }))
    .sort((a, b) => b.count - a.count);
}

module.exports = { SCHEMA_VERSION, create, aggregateWords };
