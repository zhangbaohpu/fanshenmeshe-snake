/**
 * 存储适配器接口契约（文档化 + 运行时校验）
 *
 * interface StorageAdapter {
 *   init(): Promise<void>;                          // 初始化（云开发 init 等）
 *   saveRound(record: RoundRecord): Promise<void>;  // 存一局
 *   getMyProfile(): Promise<PlayerProfile>;         // 我的统计
 *   getMyRecords(limit): Promise<RoundRecord[]>;    // 我的对局历史
 *   getGlobalCloud(): Promise<WordStat[]>;          // 全局词云
 *   deleteMyData(): Promise<void>;                  // 删除我的数据
 * }
 *
 * PlayerProfile = {
 *   best, totalGames, totalScore, totalWords, firstPlayAt, lastPlayAt
 * }
 *
 * 换后端只换一个对象：LocalStorageAdapter <-> CloudAdapter
 */

const REQUIRED = ['init', 'saveRound', 'getMyProfile', 'getMyRecords', 'getGlobalCloud', 'deleteMyData'];

function assertAdapter(adapter, name) {
  const missing = REQUIRED.filter((m) => typeof adapter[m] !== 'function');
  if (missing.length) {
    throw new Error('[StorageAdapter:' + name + '] 缺少方法: ' + missing.join(', '));
  }
  return true;
}

module.exports = { REQUIRED, assertAdapter };
