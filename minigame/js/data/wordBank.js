/**
 * 词库
 *
 * 合规红线：词条由管理端维护，不让用户投稿；否则文字内容变成 UGC，个人主体踩线。
 *
 * WORD_BANK 是打包在代码里的离线兜底（30 条）。
 * 联网时每局开始调用云函数 getWords，从云端 word_bank 集合随机抽一批词替换本局词池。
 * WORD_MAP 原地更新，保证已 require 它的模块（快照恢复、词云 tier）自动看到新词。
 */

const WORD_BANK = [
  { t: '晚风', tier: 'small' }, { t: '夏天', tier: 'small' },
  { t: '月亮', tier: 'small' }, { t: '星星', tier: 'small' },
  { t: '咖啡', tier: 'small' }, { t: '云朵', tier: 'small' },
  { t: '海风', tier: 'small' }, { t: '小路', tier: 'small' },
  { t: 'cat', tier: 'small' },  { t: 'sun', tier: 'small' },
  { t: 'joy', tier: 'small' },  { t: 'day', tier: 'small' },
  { t: '烤红薯', tier: 'medium' }, { t: '奶茶店', tier: 'medium' },
  { t: '好天气', tier: 'medium' }, { t: '小确幸', tier: 'medium' },
  { t: '慢时光', tier: 'medium' }, { t: '碎碎念', tier: 'medium' },
  { t: '暖洋洋', tier: 'medium' }, { t: 'hello', tier: 'medium' },
  { t: 'sunny', tier: 'medium' }, { t: 'dream', tier: 'medium' },
  { t: 'happy', tier: 'medium' }, { t: '星期三', tier: 'big' },
  { t: '小时候', tier: 'big' }, { t: '白日梦', tier: 'big' },
  { t: '好心情', tier: 'big' }, { t: 'smile', tier: 'big' },
  { t: 'shine', tier: 'big' }, { t: 'weekend', tier: 'big' }
];

// 当前生效词池：默认离线词库，联网开局后替换为云端随机批次
const runtimeBank = WORD_BANK.slice();

const WORD_MAP = Object.create(null);
WORD_BANK.forEach((w) => { WORD_MAP[w.t] = w; });

/**
 * 用云端返回的词条替换本局词池。
 * @param {Array<{t:string,tier:string}>} words
 * @returns {boolean} 是否成功替换
 */
function setDynamicBank(words) {
  if (!Array.isArray(words) || !words.length) return false;
  const valid = words.filter((w) => w && typeof w.t === 'string' && w.t.length);
  if (!valid.length) return false;

  runtimeBank.length = 0;
  valid.forEach((w) => runtimeBank.push({ t: w.t, tier: w.tier || 'small' }));

  // 原地更新 WORD_MAP，保持其他模块的引用有效
  Object.keys(WORD_MAP).forEach((k) => { delete WORD_MAP[k]; });
  valid.forEach((w) => { WORD_MAP[w.t] = { t: w.t, tier: w.tier || 'small' }; });
  return true;
}

function getBank() { return runtimeBank; }

function resetBank() { setDynamicBank(WORD_BANK); }

module.exports = { WORD_BANK, WORD_MAP, getBank, setDynamicBank, resetBank };
