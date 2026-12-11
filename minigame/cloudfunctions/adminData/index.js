/**
 * 云函数 adminData —— 后台管理数据接口（Event 函数 + JSONP）
 * 后台是独立网页，通过 HTTP 网关以 JSONP 方式调用本函数，绕过浏览器跨域限制。
 * 功能：
 *   action=dashboard  读取全部统计（players / rounds / wordStats）
 *   action=configGet  读取远程配置
 *   action=configSet  写入远程配置
 * 鉴权：token 必须等于环境变量 ADMIN_TOKEN。
 */
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
const C = {
  players: 'players',
  rounds: 'rounds',
  wordStats: 'word_stats',
  config: 'config'
};

exports.main = async (event) => {
  // 兼容网关 queryString、body 与直接 callFunction 三种入参
  let e = {};
  if (event.queryStringParameters) e = Object.assign(e, event.queryStringParameters);
  if (event.body) {
    let raw = event.body;
    if (event.isBase64Encoded) {
      try { raw = Buffer.from(raw, 'base64').toString('utf8'); } catch (_e) {}
    }
    try { e = Object.assign(e, JSON.parse(raw)); } catch (_e) {}
  }
  if (!Object.keys(e).length) e = Object.assign({}, event || {});

  const callback = (e.callback || 'cb').replace(/[^A-Za-z0-9_$.]/g, '');

  let result;
  if (!ADMIN_TOKEN || e.token !== ADMIN_TOKEN) {
    result = { ok: false, error: 'unauthorized' };
  } else {
    const action = e.action || 'dashboard';
    try {
      if (action === 'dashboard') result = await dashboard(e);
      else if (action === 'configGet') result = await configGet();
      else if (action === 'configSet') result = await configSet(e.config);
      else result = { ok: false, error: 'unknown_action' };
    } catch (err) {
      console.error('[adminData]', err);
      result = { ok: false, error: String(err && err.message || err) };
    }
  }

  // JSONP 包装：网关原样返回该字符串，浏览器 script 标签执行 callback(...)
  return callback + '(' + JSON.stringify(result) + ');';
};

async function dashboard(e) {
  const limitRounds = Math.min(500, Math.max(1, Number(e.limit) || 300));
  const [players, rounds, wordStats] = await Promise.all([
    db.collection(C.players).limit(1000).get(),
    db.collection(C.rounds).orderBy('createdAt', 'desc').limit(limitRounds).get(),
    db.collection(C.wordStats).orderBy('count', 'desc').limit(500).get()
  ]);
  return {
    ok: true,
    data: {
      players: players.data || [],
      rounds: rounds.data || [],
      wordStats: wordStats.data || []
    },
    serverTime: Date.now()
  };
}

async function configGet() {
  const res = await db.collection(C.config).where({ key: 'game' }).limit(1).get();
  const doc = res.data && res.data[0];
  return { ok: true, config: doc ? doc.value : null };
}

async function configSet(config) {
  let parsed = config;
  if (typeof config === 'string') {
    try { parsed = JSON.parse(config); } catch (_e) { return { ok: false, error: 'bad_config' }; }
  }
  if (!parsed || typeof parsed !== 'object') return { ok: false, error: 'bad_config' };
  const res = await db.collection(C.config).where({ key: 'game' }).limit(1).get();
  const value = Object.assign({}, parsed, { updatedAt: Date.now() });
  if (res.data && res.data.length) {
    await db.collection(C.config).doc(res.data[0]._id).update({ data: { value, updatedAt: Date.now() } });
  } else {
    await db.collection(C.config).add({ data: { key: 'game', value, createdAt: Date.now(), updatedAt: Date.now() } });
  }
  return { ok: true, config: value };
}
