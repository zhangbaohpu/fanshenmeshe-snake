/**
 * LocalStorageAdapter
 * 底层：wx.setStorageSync / wx.getStorageSync
 * 数据格式沿用网页原型 fanshenme_snake_save_v2，老玩家存档可平滑迁移
 * 用于：离线演示、未登录、云开发未配置时
 */

const CFG = require('../config');
const { assertAdapter } = require('../core/adapterInterface');

function blankSave() {
  return {
    version: 2,
    best: 0,
    globalCloud: {},
    history: [],
    settings: { muted: false },
    totalGames: 0,
    totalScore: 0,
    totalWords: 0,
    // 组队战绩：与单人分开统计（个人最高分只算单人）
    coopBest: 0,
    coopGames: 0,
    coopScore: 0,
    coopWords: 0,
    firstPlayAt: 0,
    lastPlayAt: 0
  };
}

function readRaw() {
  let d = null;
  try { d = wx.getStorageSync(CFG.SAVE_KEY); } catch (e) {}
  if (!d || typeof d !== 'object' || d.version !== 2) {
    d = blankSave();
    // 迁移老版本
    try {
      const oldBest = parseInt(wx.getStorageSync(CFG.OLD_BEST_KEY) || '0', 10);
      if (oldBest) d.best = oldBest || 0;
    } catch (e) {}
    try {
      const oldCloud = wx.getStorageSync(CFG.OLD_CLOUD_KEY);
      if (oldCloud && typeof oldCloud === 'object') d.globalCloud = oldCloud;
    } catch (e) {}
  }
  d.best = Number(d.best) || 0;
  d.globalCloud = (d.globalCloud && typeof d.globalCloud === 'object' && !Array.isArray(d.globalCloud))
    ? d.globalCloud : {};
  d.history = Array.isArray(d.history) ? d.history.slice(0, CFG.MAX_HISTORY) : [];
  d.settings = (d.settings && typeof d.settings === 'object') ? d.settings : { muted: false };
  d.totalGames = Number(d.totalGames) || 0;
  d.totalScore = Number(d.totalScore) || 0;
  d.totalWords = Number(d.totalWords) || 0;
  d.coopBest = Number(d.coopBest) || 0;
  d.coopGames = Number(d.coopGames) || 0;
  d.coopScore = Number(d.coopScore) || 0;
  d.coopWords = Number(d.coopWords) || 0;
  d.firstPlayAt = Number(d.firstPlayAt) || 0;
  d.lastPlayAt = Number(d.lastPlayAt) || 0;
  return d;
}

function writeRaw(d) {
  try { wx.setStorageSync(CFG.SAVE_KEY, d); return true; }
  catch (e) { console.warn('[localAdapter] 写入失败', e); return false; }
}

function createLocalAdapter() {
  const adapter = {
    name: 'local',

    async init() { return; },

    async saveRound(record) {
      const d = readRaw();
      const now = Date.now();
      // 累计词云
      (record.words || []).forEach((w) => { d.globalCloud[w] = (d.globalCloud[w] || 0) + 1; });
      if (!d.firstPlayAt) d.firstPlayAt = now;
      d.lastPlayAt = now;
      d.history.push({
        id: record.id || now,
        mode: record.modeId,
        score: record.score,
        maxCombo: record.maxCombo,
        words: (record.words || []).slice(),
        wordCount: record.wordCount || (record.words || []).length,
        duration: record.duration,
        ts: record.ts || now
      });
      if (d.history.length > CFG.MAX_HISTORY) d.history = d.history.slice(-CFG.MAX_HISTORY);
      // 单人/组队分开统计：个人最高分只算单人，组队另记一组明细
      if (record.modeId === 'coop_online') {
        d.coopGames += 1;
        d.coopScore += record.score || 0;
        d.coopWords += (record.words || []).length;
        if ((record.score || 0) > d.coopBest) d.coopBest = record.score;
      } else {
        d.totalGames += 1;
        d.totalScore += record.score || 0;
        d.totalWords += (record.words || []).length;
        if ((record.score || 0) > d.best) d.best = record.score;
      }
      writeRaw(d);
      return record;
    },

    async getMyProfile() {
      const d = readRaw();
      return {
        best: d.best,
        totalGames: d.totalGames,
        totalScore: d.totalScore,
        totalWords: d.totalWords,
        coopBest: d.coopBest,
        coopGames: d.coopGames,
        coopScore: d.coopScore,
        coopWords: d.coopWords,
        firstPlayAt: d.firstPlayAt,
        lastPlayAt: d.lastPlayAt
      };
    },

    async getMyRecords(limit) {
      const d = readRaw();
      const n = Math.max(1, limit || CFG.MAX_HISTORY);
      return d.history.slice(-n).reverse();
    },

    async getGlobalCloud() {
      const d = readRaw();
      const arr = [];
      Object.keys(d.globalCloud).forEach((t) => {
        const c = d.globalCloud[t] | 0;
        if (c > 0) arr.push({ text: t, count: c });
      });
      return arr.sort((a, b) => b.count - a.count);
    },

    async deleteMyData() {
      writeRaw(blankSave());
    },

    // 本地适配器专有：读/写设置、导出/导入备份
    getSettings() { return readRaw().settings; },
    setSettings(patch) {
      const d = readRaw();
      d.settings = Object.assign({}, d.settings, patch);
      writeRaw(d);
    },
    exportSave() { return readRaw(); },
    importSave(d) {
      if (!d || typeof d !== 'object' || !d.globalCloud) return false;
      const next = blankSave();
      next.best = Number(d.best) || 0;
      next.globalCloud = d.globalCloud;
      next.history = Array.isArray(d.history) ? d.history.slice(0, CFG.MAX_HISTORY) : [];
      next.settings = Object.assign({ muted: false }, d.settings || {});
      next.totalGames = Number(d.totalGames) || 0;
      next.totalScore = Number(d.totalScore) || 0;
      next.totalWords = Number(d.totalWords) || 0;
      next.coopBest = Number(d.coopBest) || 0;
      next.coopGames = Number(d.coopGames) || 0;
      next.coopScore = Number(d.coopScore) || 0;
      next.coopWords = Number(d.coopWords) || 0;
      next.firstPlayAt = Number(d.firstPlayAt) || 0;
      next.lastPlayAt = Number(d.lastPlayAt) || 0;
      return writeRaw(next);
    }
  };

  assertAdapter(adapter, 'local');
  return adapter;
}

module.exports = { createLocalAdapter, blankSave };
