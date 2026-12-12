/**
 * 组队排行榜行为回归：
 * 同一组多次累计 / 同局两人重复上报幂等 / 一个用户可属不同组 / 非成员不能伪造。
 * 运行：node .test/team-rank-sim.js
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

const stores = { team_groups: Object.create(null), players: Object.create(null) };
let seq = 0;
let currentOpenid = 'A';

function matchDoc(doc, query) {
  return Object.keys(query).every((k) => {
    const want = query[k];
    if (want && want.__op === 'in') return want.value.indexOf(doc[k]) >= 0;
    return doc[k] === want;
  });
}
function applyPatch(doc, patch) {
  Object.keys(patch).forEach((k) => {
    const v = patch[k];
    if (v && v.__op === 'inc') doc[k] = (Number(doc[k]) || 0) + v.value;
    else if (v && v.__op === 'push') doc[k] = (doc[k] || []).concat(v.value);
    else if (k.indexOf('profiles.') === 0) {
      doc.profiles = doc.profiles || {};
      doc.profiles[k.slice('profiles.'.length)] = v;
    } else doc[k] = v;
  });
}
const cmd = {
  inc: (n) => ({ __op: 'inc', value: n }),
  push: (arr) => ({ __op: 'push', value: arr }),
  in: (arr) => ({ __op: 'in', value: arr })
};
const db = {
  command: cmd,
  collection(name) {
    const store = stores[name] || (stores[name] = Object.create(null));
    return {
      async add({ data }) {
        const _id = 'g' + (++seq);
        store[_id] = Object.assign({ _id }, data);
        return { _id };
      },
      where(query) {
        return {
          async get() {
            return { data: Object.keys(store).map((k) => store[k]).filter((d) => matchDoc(d, query)) };
          }
        };
      },
      limit(n) {
        return {
          async get() {
            return { data: Object.keys(store).map((k) => store[k]).slice(0, n) };
          }
        };
      },
      doc(id) {
        return {
          async update({ data }) {
            if (store[id]) applyPatch(store[id], data);
            return { stats: { updated: store[id] ? 1 : 0 } };
          }
        };
      }
    };
  }
};
const fakeCloud = {
  DYNAMIC_CURRENT_ENV: 'dynamic',
  init() {},
  database: () => db,
  getWXContext: () => ({ OPENID: currentOpenid })
};

const src = fs.readFileSync(path.join(ROOT, 'cloudfunctions/teamRank/index.js'), 'utf8');
const sandbox = {
  require: (name) => (name === 'wx-server-sdk' ? fakeCloud : require(name)),
  exports: {}, console, Date, Math, Object, Array, Number
};
vm.createContext(sandbox);
vm.runInContext(src, sandbox);
const rankFn = sandbox.exports.main;

(async () => {
  console.log('[1] 同组首次上报');
  currentOpenid = 'A';
  const r1 = await rankFn({
    action: 'report', groupKey: 'A|B', groupMembers: ['A', 'B'],
    teamScore: 100, matchId: 'ROOM1#1',
    memberProfiles: { A: { nickName: '阿甲' }, B: { nickName: '阿乙' } }
  });
  ok(r1.ok && r1.counted && r1.totalScore === 100, '首次上报建组并写入团队总分');
  const doc = stores.team_groups[Object.keys(stores.team_groups)[0]];
  ok(doc.totalGames === 1 && doc.bestScore === 100, '总局数=1，单局最高=100');
  ok(doc.profiles.A.nickName === '阿甲' && doc.profiles.B.nickName === '阿乙', '双方授权头像昵称入库');

  console.log('[2] 同一局两人重复上报只计一次');
  currentOpenid = 'B';
  const dup = await rankFn({
    action: 'report', groupKey: 'A|B', groupMembers: ['A', 'B'],
    teamScore: 100, matchId: 'ROOM1#1'
  });
  ok(dup.ok && !dup.counted && dup.totalScore === 100, '队友重复上报同局被幂等忽略');
  ok(doc.totalGames === 1, '重复上报不增加总局数');

  console.log('[3] 同组可以玩多次');
  currentOpenid = 'A';
  const r2 = await rankFn({
    action: 'report', groupKey: 'A|B', groupMembers: ['A', 'B'],
    teamScore: 80, matchId: 'ROOM1#2'
  });
  ok(r2.ok && r2.counted && r2.totalScore === 180, '同组第二局累计到 180');
  ok(doc.totalGames === 2 && doc.bestScore === 100, '总局数=2，最高分保持 100');

  console.log('[4] 一个用户可以属于不同组');
  currentOpenid = 'B';
  const other = await rankFn({
    action: 'report', groupKey: 'B|C', groupMembers: ['B', 'C'],
    teamScore: 50, matchId: 'ROOM2#1',
    memberProfiles: { B: { nickName: '阿乙' }, C: { nickName: '小丙' } }
  });
  ok(other.ok && other.counted && other.totalScore === 50, 'B 与 C 组成另一条独立记录');
  ok(Object.keys(stores.team_groups).length === 2, '两个组是两条独立数据');

  console.log('[5] 非成员不能伪造上报');
  currentOpenid = 'D';
  const bad = await rankFn({
    action: 'report', groupKey: 'A|B', groupMembers: ['A', 'B'],
    teamScore: 9999, matchId: 'ROOM3#1'
  });
  ok(!bad.ok && bad.error === 'invalid_group', '非组成员上报被拒绝');

  console.log('[6] 榜单按累计总分排序，不暴露 openid');
  const list = await rankFn({ action: 'list', limit: 20 });
  ok(list.ok && list.items.length === 2, '榜单返回两个组');
  ok(list.items[0].totalScore === 180 && list.items[1].totalScore === 50, '按累计总分降序');
  ok(!JSON.stringify(list.items).includes('A|B'.slice(0, 1) + '"'), '返回字段不包含成员 openid 明文');
  ok(Array.isArray(list.items[0].profiles) && list.items[0].profiles[0].nickName === '阿甲',
    '榜单带授权昵称用于展示');

  console.log('[7] 客户端没带 memberProfiles 时按 openid 回查 players 补昵称（榜单不再空白）');
  stores.players.pA = { _id: 'pA', _openid: 'A', nickName: '阿甲', avatarUrl: 'https://wx.com/a.png' };
  stores.players.pE = { _id: 'pE', _openid: 'E', nickName: '小戊', avatarUrl: '' };
  currentOpenid = 'A';
  const noProf = await rankFn({
    action: 'report', groupKey: 'A|E', groupMembers: ['A', 'E'],
    teamScore: 60, matchId: 'ROOM4#1'
  });
  ok(noProf.ok && noProf.counted, '不带 memberProfiles 也能正常上报');
  const aeDoc = Object.keys(stores.team_groups)
    .map((k) => stores.team_groups[k])
    .find((d) => d.groupKey === 'A|E');
  ok(aeDoc && aeDoc.profiles.A && aeDoc.profiles.A.nickName === '阿甲',
    '缺档案时从 players 按 openid 回查补上昵称/头像');
  ok(aeDoc && aeDoc.profiles.E && aeDoc.profiles.E.nickName === '小戊', '两个成员都被补齐');
  const list2 = await rankFn({ action: 'list', limit: 20 });
  const aeRow = list2.items.find((x) => x.totalScore === 60);
  ok(aeRow && aeRow.profiles.length === 2, '榜单行能展示两个成员（不再是无名的空行）');

  console.log('[8] 默认昵称不覆盖排行榜里已存在的真实昵称');
  currentOpenid = 'A';
  const realName = aeDoc.profiles.A.nickName;
  const r8 = await rankFn({
    action: 'report', groupKey: 'A|E', groupMembers: ['A', 'E'],
    teamScore: 70, matchId: 'ROOM4#2',
    memberProfiles: { A: { nickName: '默认的猫', isDefault: true } }
  });
  ok(r8.ok && r8.counted, '带默认昵称的组队局照常计入总分');
  ok(aeDoc.profiles.A.nickName === realName, '已存在的真实昵称保持不变（不会被默认名冲掉）');
  ok(aeDoc.totalScore === 130, '团队总分继续累加（60 + 70）');

  console.log('\n[team-rank-sim] 全部通过，共 ' + pass + ' 项');
})().catch((e) => { console.error(e); process.exit(1); });
