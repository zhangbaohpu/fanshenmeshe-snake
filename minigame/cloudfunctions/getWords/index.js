/**
 * 云函数 getWords
 * 从 word_bank 集合随机抽一批词作为本局词池。
 * 只读公开接口；词库由管理端维护，前端不写入（避免 UGC 合规风险）。
 * 每局开始时调用一次，避免每吃一口都请求云端。
 */
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

exports.main = async (event) => {
  const limit = Math.max(1, Math.min(120, Number(event.limit) || 40));
  try {
    const res = await db.collection('word_bank').where({ enabled: true }).limit(500).get();
    const all = res.data || [];
    if (!all.length) return { ok: false, error: 'empty_word_bank', words: [] };

    // 按 weight 加权：weight 越高，进入本局词池的机会越大
    const pool = [];
    all.forEach((w) => {
      const n = Math.max(1, Math.min(10, Number(w.weight) || 1));
      for (let i = 0; i < n; i++) pool.push(w);
    });
    // Fisher-Yates 洗牌
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = pool[i]; pool[i] = pool[j]; pool[j] = tmp;
    }

    const picked = [];
    const seen = Object.create(null);
    for (const w of pool) {
      if (picked.length >= limit) break;
      if (seen[w.word]) continue;
      seen[w.word] = 1;
      picked.push({
        t: w.word,
        tier: w.tier || 'small',
        weight: Number(w.weight) || 1
      });
    }
    return { ok: true, words: picked, total: all.length };
  } catch (e) {
    console.error('[getWords] 取词失败', e);
    return { ok: false, error: (e && e.message) || String(e), words: [] };
  }
};
