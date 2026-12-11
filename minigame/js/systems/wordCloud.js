/**
 * 词云系统
 * 订阅 onEat 事件累计词频；本局词云 / 全局词云都从这里取数
 * 玩法不直接调用本模块——任何新玩法只要 emit onEat 就自动汇入
 */

const bus = require('../core/eventBus');
const RoundRecord = require('../core/roundRecord');
const { WORD_MAP } = require('../data/wordBank');

let installed = false;

function install() {
  if (installed) return;
  installed = true;
  // 词频累计交给存档适配器持久化（这里只保留内存态，避免重复存储）
  // 订阅仅用于证明事件链路可用；真正的累计在 main.js 的 onEat 订阅里写存档
  bus.on('onEat', () => {});
}

/** 由一组词生成词云条目 */
function fromWords(words) {
  return RoundRecord.aggregateWords(words, WORD_MAP);
}

/** 由词频表 {word:count} 生成词云条目 */
function fromCountMap(countMap) {
  const arr = [];
  Object.keys(countMap || {}).forEach((t) => {
    const c = countMap[t] | 0;
    if (c > 0) arr.push({ text: t, count: c, tier: (WORD_MAP[t] && WORD_MAP[t].tier) || 'small' });
  });
  return arr.sort((a, b) => b.count - a.count);
}

module.exports = { install, fromWords, fromCountMap };
