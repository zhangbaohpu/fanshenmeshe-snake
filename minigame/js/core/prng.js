/**
 * 确定性伪随机数（帧同步必备）
 *
 * 帧同步下两端不能调用 Math.random（会各跑各的），必须用同一种子、同一序列。
 * seed 由「房间短码 + 回合数」推导，两端天然一致，无需网络同步随机源。
 */

/** 字符串 -> 32 位整数种子（FNV-1a 变体，跨平台一致） */
function hashSeed(str) {
  const s = String(str == null ? '' : str);
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i) & 0xff;
    h = Math.imul(h, 16777619) >>> 0;
  }
  // 再混一轮低位，避免相近字符串种子挨得太近
  h ^= h >>> 16;
  h = Math.imul(h, 2246822507) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 3266489909) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
}

/**
 * mulberry32：小巧、快速、跨语言结果一致的 32 位 PRNG。
 * @param {number|string} seed
 * @returns {function():number} 每次返回 [0,1) 的浮点数
 */
function mulberry32(seed) {
  let a = (typeof seed === 'string' ? hashSeed(seed) : Number(seed)) >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 用种子洗牌（Fisher-Yates），返回新数组 */
function shuffle(arr, rnd) {
  const out = arr.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    const tmp = out[i]; out[i] = out[j]; out[j] = tmp;
  }
  return out;
}

module.exports = { hashSeed, mulberry32, shuffle };
