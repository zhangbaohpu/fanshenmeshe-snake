/**
 * CloudAdapter
 * 底层：微信云开发数据库 + 云函数
 * 正式版：跨设备存档、全局词云、删除权
 *
 * 重要：所有写操作走云函数，前端不直连数据库写；
 * openid 从云函数 getWXContext() 获取，不接受前端传参（防伪造）。
 * 如果云开发未初始化/未配置环境，构造函数会标记 available=false，
 * 由 main.js 降级到 LocalStorageAdapter。
 */

const CFG = require('../config');
const { assertAdapter } = require('../core/adapterInterface');

let db = null;
let cloudReady = false;

function initCloud() {
  if (typeof wx === 'undefined' || !wx.cloud) return false;
  try {
    const opt = CFG.CLOUD_ENV ? { env: CFG.CLOUD_ENV } : {};
    wx.cloud.init(opt);
    db = wx.cloud.database();
    cloudReady = true;
    return true;
  } catch (e) {
    console.warn('[cloudAdapter] 云开发初始化失败', e);
    return false;
  }
}

function call(name, data) {
  if (!cloudReady) return Promise.reject(new Error('云开发未初始化'));
  return wx.cloud.callFunction({ name, data: data || {} }).then((res) => res.result);
}

function createCloudAdapter() {
  const adapter = {
    name: 'cloud',

    async init() {
      cloudReady = initCloud();
      return cloudReady;
    },

    isAvailable() { return cloudReady; },

    async saveRound(record, profile) {
      const data = { record };
      if (profile) data.profile = profile;
      return call('submitRound', data);
    },

    async getMyProfile() {
      const res = await call('getMyProfile');
      return res && res.profile ? res.profile : {
        best: 0, totalGames: 0, totalScore: 0, totalWords: 0,
        coopBest: 0, coopGames: 0, coopScore: 0, coopWords: 0,
        firstPlayAt: 0, lastPlayAt: 0,
        nickName: '', avatarUrl: ''
      };
    },

    async getMyRecords(limit) {
      const res = await call('getMyRecords', { limit: limit || 20 });
      return (res && res.records) || [];
    },

    async getGlobalCloud() {
      const res = await call('getGlobalCloud');
      return (res && res.items) || [];
    },

    // 排行榜：真实玩家数据（昵称/头像/最高分）
    async getRank(limit) {
      const res = await call('getRank', { limit: limit || 20 });
      return (res && res.items) || [];
    },

    // 组队排行榜：同一组成员累计，一个用户可属不同组，同组可玩多次
    async getTeamRank(limit) {
      const res = await call('teamRank', { action: 'list', limit: limit || 20 });
      return (res && res.items) || [];
    },
    async reportTeamRank(data) {
      return call('teamRank', Object.assign({ action: 'report' }, data || {}));
    },

    // 上报用户授权的头像昵称到云端 players
    async updateProfile(profile) {
      return call('updateProfile', profile || {});
    },

    // 每局开始随机取一批词作为本局词池
    async getWords(limit) {
      const res = await call('getWords', { limit: limit || 40 });
      if (!res || !res.ok) throw new Error((res && res.error) || 'get_words_failed');
      return (res && res.words) || [];
    },

    async deleteMyData() {
      return call('deleteMyData');
    },

    // 房间相关（一期联网双人）
    call(name, data) { return call(name, data); },
    async createRoom(code, profile, lock) {
      const data = { action: 'create', code: code || '', profile: profile || {} };
      // 帧同步房间凭证 + 难度绑定到短码，队友 join 时取回
      if (lock && lock.accessInfo) data.accessInfo = lock.accessInfo;
      if (lock && lock.difficulty) data.difficulty = lock.difficulty;
      // 平台标识：服务端据此决定房间走帧同步还是云端定帧中转（鸿蒙帧同步不可用）
      if (lock && lock.platform) data.platform = lock.platform;
      // 强制云端：本机平台看起来能用帧同步、实际帧通道坏掉（登录失败/帧引擎抛 undefined）时，
      // 也要让房间在云端标记 cloud，否则队友按平台算出来是 lockstep，两端各走一条通道连不上。
      if (lock && lock.forceCloud) data.forceCloud = true;
      return call('room', data);
    },
    async joinRoom(code, profile, platform, forceCloud) {
      const data = { action: 'join', code, profile: profile || {} };
      if (platform) data.platform = platform;
      // 本机只能走云端时（鸿蒙 / 帧通道坏掉），让房间也强制云端，保证两端同通道
      if (forceCloud) data.forceCloud = true;
      return call('room', data);
    },
    // 数据库 watch 权限不可靠时的兜底：经云函数读取房间状态
    async getRoom(code) {
      return call('room', { action: 'get', code });
    },
    async updateRoomProfile(code, profile) {
      return call('room', { action: 'profile', code, profile: profile || {} });
    },
    // 开局：云端统一分配回合号 + 保存组队榜组信息（玩法走帧同步，不搬快照）
    async startRoom(code, meta) {
      return call('room', Object.assign({ action: 'start', code }, meta || {}));
    },
    async leaveRoom() { return call('room', { action: 'leave' }); },

    watchRoom(roomId, onSnapshot) {
      if (!cloudReady || !db) return null;
      const watcher = db.collection(CFG.COLLECTION.rooms).where({ roomId }).watch({
        onChange(snapshot) {
          if (snapshot.docs && snapshot.docs.length) onSnapshot(snapshot.docs[0]);
        },
        onError(err) { console.warn('[room watch]', err); }
      });
      return watcher;
    }
  };

  assertAdapter(adapter, 'cloud');
  return adapter;
}

module.exports = { createCloudAdapter, initCloud, callCloud: call };
