/**
 * 单人 / 组队战绩口径分离回归
 *
 * 规则：players.best / totalGames / totalScore / totalWords 只统计「单人」；
 * 组队另记 coopBest / coopGames / coopScore / coopWords，只作为个人在组队里的明细。
 * 背景：混在一起时，和队友一起刷的团队分会被算成个人最高分，个人榜也失去意义。
 *
 * 运行：node .test/score-split-sim.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
let pass = 0;
function ok(cond, msg) {
  assert.ok(cond, 'FAIL: ' + msg);
  console.log('  ok - ' + msg);
  pass++;
}

// ---------------- 内存版云数据库（只覆盖 submitRound / getMyProfile 用到的接口） ----------------
const stores = { rounds: Object.create(null), players: Object.create(null), word_stats: Object.create(null) };
let seq = 0;

const cmd = {
  inc: (n) => ({ __op: 'inc', value: n }),
  gte: (n) => ({ __op: 'gte', value: n })
};

function fieldMatch(got, want) {
  if (want && want.__op === 'gte') return Number(got) >= want.value;
  return got === want;
}

function makeCollection(name) {
  const store = stores[name] || (stores[name] = Object.create(null));
  const all = () => Object.keys(store).map((k) => store[k]);
  return {
    async add({ data }) {
      const _id = name + (++seq);
      store[_id] = Object.assign({ _id }, JSON.parse(JSON.stringify(data)));
      return { _id };
    },
    where(query) {
      const hit = () => all().filter((d) => Object.keys(query).every((k) => fieldMatch(d[k], query[k])));
      return {
        async get() { return { data: hit() }; },
        async count() { return { total: hit().length }; }
      };
    },
    doc(id) {
      return {
        async update({ data }) {
          const d = store[id];
          if (!d) return { stats: { updated: 0 } };
          Object.keys(data).forEach((k) => {
            const v = data[k];
            if (v && v.__op === 'inc') d[k] = (Number(d[k]) || 0) + v.value;
            else d[k] = v;
          });
          return { stats: { updated: 1 } };
        }
      };
    }
  };
}

const db = { command: cmd, collection: (name) => makeCollection(name) };
const fakeCloud = {
  DYNAMIC_CURRENT_ENV: 'dynamic',
  init() {},
  database: () => db,
  getWXContext: () => ({ OPENID: sandboxOpenid })
};
let sandboxOpenid = 'u1';

function loadFn(dir) {
  const src = fs.readFileSync(path.join(ROOT, 'cloudfunctions', dir, 'index.js'), 'utf8');
  const sandbox = {
    require: (name) => (name === 'wx-server-sdk' ? fakeCloud : require(name)),
    exports: {}, console, Date, Math, Object, Array, Number, JSON, Promise
  };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  return sandbox.exports.main;
}

const submitRound = loadFn('submitRound');
const getMyProfile = loadFn('getMyProfile');

const solo = (score, words) => ({
  modeId: 'solo', score, words, duration: 40, maxCombo: 3, ts: Date.now()
});
const coop = (score, words) => ({
  modeId: 'coop_online', score, words, duration: 40, maxCombo: 2, ts: Date.now(),
  teamScore: 180, groupKey: 'u1|u2', matchId: 'ABCDE#1',
  perPlayer: [{ role: 'host', score, words, alive: false }, { role: 'guest', score: 90, words: [], alive: false }]
});

function playerDoc() {
  const list = Object.keys(stores.players).map((k) => stores.players[k]);
  return list[0];
}

(async () => {
  console.log('[1] 单人一局：只写单人战绩');
  const r1 = await submitRound({ record: solo(120, ['梦', '想'], null), profile: { nickName: '阿甲' } });
  ok(r1.ok && r1.mode === 'solo', '上报成功且回包带 mode');
  let p = playerDoc();
  ok(p.best === 120 && p.totalGames === 1, '个人最高分 / 总局数来自单人局');
  ok((p.coopGames || 0) === 0 && (p.coopBest || 0) === 0, '组队字段保持 0（不会被单人局污染）');

  console.log('[2] 组队一局：只写组队战绩，不动个人最高分');
  const r2 = await submitRound({ record: coop(90, ['梦', '时', '光']) });
  ok(r2.ok && r2.mode === 'coop_online', '组队局上报成功');
  p = playerDoc();
  ok(p.best === 120, '个人最高分仍是 120（组队分不再混进个人最高分）');
  ok(p.totalGames === 1, '单人总局数仍是 1');
  ok(p.coopGames === 1 && p.coopScore === 90 && p.coopWords === 3 && p.coopBest === 90,
    '组队明细单独累计（局数/得分/吞字/最高）');

  console.log('[3] 再来一局单人更高的分');
  await submitRound({ record: solo(300, []) });
  p = playerDoc();
  ok(p.best === 300 && p.totalGames === 2, '个人最高分随单人局提升到 300');
  ok(p.coopGames === 1 && p.coopScore === 90, '组队明细不受单人局影响');

  console.log('[4] 词云写入：词频取两局之和（组队局的词也要进全局词云）');
  const ws = Object.keys(stores.word_stats).map((k) => stores.word_stats[k]);
  const countOf = (w) => (ws.find((x) => x.word === w) || {}).count || 0;
  ok(countOf('梦') === 2, '「梦」累计 2 次（单人 + 组队都算）');
  ok(countOf('想') === 1 && countOf('时') === 1 && countOf('光') === 1, '其余词各 1 次');

  console.log('[5] getMyProfile 同时返回单人 / 组队两组统计');
  const prof = (await getMyProfile({})).profile;
  ok(prof.best === 300 && prof.totalGames === 2 && prof.totalScore === 420,
    '单人组：最高 300 / 2 局 / 累计 420');
  ok(prof.coopBest === 90 && prof.coopGames === 1 && prof.coopScore === 90 && prof.coopWords === 3,
    '组队组：最高 90 / 1 局 / 得分 90 / 吞字 3');
  ok(prof.nickName === '阿甲', '头像昵称继续随单人局写入');

  console.log('[6] 全局榜只按单人最高分排序（getRank 读 best）');
  const rankSrc = fs.readFileSync(path.join(ROOT, 'cloudfunctions/getRank/index.js'), 'utf8');
  ok(/best: numOf\(p\.best\)/.test(rankSrc) && /b\.best - a\.best/.test(rankSrc),
    'getRank 仍按 best（单人）排序，组队分不会顶掉个人榜');

  console.log('[7] 客户端也按模式分流（本地存档同样分开）');
  const localSrc = fs.readFileSync(path.join(ROOT, 'js/adapters/localAdapter.js'), 'utf8');
  ok(/record\.modeId === 'coop_online'/.test(localSrc) && /coopBest/.test(localSrc),
    'localAdapter.saveRound 按模式写单人 / 组队两组字段');
  const uiSrc = fs.readFileSync(path.join(ROOT, 'js/ui/screensGame.js'), 'utf8');
  ok(/coopBest/.test(uiSrc) && /个人最高分只算单人/.test(uiSrc),
    '数据中心把两组统计分开显示，结算页标注口径');

  console.log('[8] 结算页状态与组队本局词云');
  ok(/function drawSyncStatus/.test(uiSrc) && /cloudLastSyncOk/.test(uiSrc),
    '结算页显示云存档状态（失败时给出原因，不再「词云空」只能猜）');
  ok(/teamRankReport/.test(uiSrc), '结算页显示组队榜上报结果');
  ok(/isCoop && Array\.isArray\(r\.perPlayer\)/.test(uiSrc) && /words = words\.concat\(ws\)/.test(uiSrc),
    '组队局的本局词云合并「我 + 队友」吃到的词（只看自己会是空的）');
  const mainSrc = fs.readFileSync(path.join(ROOT, 'js/main.js'), 'utf8');
  ok(/buildMemberProfilesByOpenid/.test(mainSrc) && /snap\.groupKey/.test(mainSrc),
    '结算时补齐组队榜所需的 groupKey/成员，并用 openid 作 key 传成员资料');

  console.log('[9] 未授权默认身份：能写进空档案，但绝不覆盖真实昵称');
  // 已有真实昵称（用户授权过），随后用默认身份上报 => 昵称保持真实
  await submitRound({ record: solo(50, []), profile: { nickName: '默认的猫', isDefault: true } });
  ok(playerDoc().nickName === '阿甲', '默认昵称不会覆盖已授权的真实昵称');
  // 用户主动授权后（isDefault=false）可以覆盖
  await submitRound({ record: solo(60, []), profile: { nickName: '新阿甲', isDefault: false } });
  ok(playerDoc().nickName === '新阿甲', '真实昵称可以正常更新');
  // 库里没有昵称时（新玩家），默认身份要能写进去，头像栏就不会空着
  sandboxOpenid = 'u_new';
  await submitRound({ record: solo(10, []), profile: { nickName: '沉默的鲸鱼', isDefault: true } });
  const newP = Object.keys(stores.players).map((k) => stores.players[k]).find((p) => p._openid === 'u_new');
  ok(newP && newP.nickName === '沉默的鲸鱼', '新玩家没有昵称时，默认身份会被写入（榜单不再空白）');
  sandboxOpenid = 'u1';

  console.log('[10] 默认身份模块与 UI 接线');
  const upSrc = fs.readFileSync(path.join(ROOT, 'js/systems/userProfile.js'), 'utf8');
  ok(/function getDisplayProfile/.test(upSrc) && /function getIdentity/.test(upSrc),
    'userProfile 提供默认身份（随机昵称 + 持久化）与展示用 profile');
  ok(/isDefaultIdentity/.test(upSrc) && /IDENTITY_KEY/.test(upSrc),
    '默认身份可判定、按设备持久化');
  const screensSrc = fs.readFileSync(path.join(ROOT, 'js/ui/screens.js'), 'utf8');
  ok(/getDisplayProfile/.test(screensSrc) && /默认昵称/.test(screensSrc),
    '右上角徽章不再显示「授权头像昵称」，改为默认昵称 + 点此设置');
  ok(/dcRerollName/.test(uiSrc) && /rerollIdentity/.test(upSrc),
    '数据中心可以换一个默认昵称');

  console.log('\n[score-split-sim] 全部通过，共 ' + pass + ' 项');
})().catch((e) => { console.error(e); process.exit(1); });
