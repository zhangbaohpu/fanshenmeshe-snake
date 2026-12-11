/**
 * 云端词库链路模拟：动态词池替换、玩法从词池取词、云函数 getWords 调用。
 * 运行：node .test/word-bank-sim.js
 */
const path = require('path');
const root = path.resolve(__dirname, '..');
const WB = require(path.join(root, 'js/data/wordBank'));
const { createSolo } = require(path.join(root, 'js/modes/solo'));

let fail = 0;
function ok(c, m) { if (!c) { fail++; console.log('  x ' + m); } else console.log('  v ' + m); }

(async () => {
  console.log('\n[1] 离线兜底词库');
  ok(WB.getBank().length === 30, '初始词库 30 条');

  console.log('\n[2] 云端词池替换');
  const custom = [
    { t: '测试词A', tier: 'big' },
    { t: '测试词B', tier: 'small' }
  ];
  ok(WB.setDynamicBank(custom) === true, 'setDynamicBank 成功');
  ok(WB.getBank().length === 2, '当前词池 2 条');
  ok(WB.WORD_MAP['测试词A'] && WB.WORD_MAP['测试词A'].tier === 'big', 'WORD_MAP 原地更新（旧引用可见）');

  console.log('\n[3] 玩法从当前词池取词');
  const plugin = createSolo();
  plugin.init({});
  const st = plugin.getState();
  ok(!!st.food && custom.some((w) => w.t === st.food.word), '生成的食物词来自动态词池');

  console.log('\n[4] 云函数 getWords 调用');
  const calls = [];
  global.wx = {
    cloud: {
      init: () => {},
      database: () => ({}),
      callFunction: (o) => {
        calls.push(o);
        return Promise.resolve({ result: { ok: true, words: custom } });
      }
    }
  };
  const CA = require(path.join(root, 'js/adapters/cloudAdapter'));
  const adapter = CA.createCloudAdapter();
  await adapter.init();
  const words = await adapter.getWords(8);
  ok(calls.length === 1 && calls[0].name === 'getWords', '调用云函数 getWords');
  ok(calls[0].data.limit === 8, 'limit 参数正确');
  ok(words.length === 2, '返回词条正确');

  console.log('\n[5] 回退离线词库');
  WB.resetBank();
  ok(WB.getBank().length === 30, 'resetBank 恢复 30 条');

  console.log('\n========== 结果 ==========');
  console.log(fail === 0 ? '全部通过' : ('失败 ' + fail));
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
