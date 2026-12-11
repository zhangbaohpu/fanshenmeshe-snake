/**
 * 词云引擎模拟：验证连续字号 / 多彩 / 旋转 / 布局确定性 / 分享图渲染不抛错。
 * 运行：node .test/cloud-art-sim.js
 */
const path = require('path');
const root = path.resolve(__dirname, '..');
const CloudArt = require(path.join(root, 'js/ui/cloudArt'));

let fail = 0;
function ok(c, m) { if (!c) { fail++; console.log('  x ' + m); } else console.log('  v ' + m); }

function makeCtx() {
  const calls = [];
  return {
    calls,
    font: '',
    fillStyle: '',
    textAlign: '',
    textBaseline: '',
    shadowColor: '',
    shadowBlur: 0,
    measureText(text) {
      const m = /(\d+)px/.exec(this.font);
      const fs = m ? Number(m[1]) : 12;
      let units = 0;
      for (const ch of String(text)) units += /[\u4e00-\u9fa5]/.test(ch) ? 1 : 0.55;
      return { width: units * fs };
    },
    createLinearGradient() { return { addColorStop() {} }; },
    save() {}, restore() {}, translate() {}, rotate() {}, fillRect() {},
    fillText(text) {
      calls.push({
        text,
        font: this.font,
        color: this.fillStyle,
        blur: this.shadowBlur
      });
    }
  };
}

const items = [];
for (let i = 0; i < 36; i++) {
  items.push({ text: '词' + (i + 1) + (i % 3 === 0 ? '长' : ''), count: 60 - i, tier: 'small' });
}

console.log('\n[1] 白底多彩词云（分享图参数）');
const ctx1 = makeCtx();
CloudArt.drawCloudArt(ctx1, items, 12, 62, 296, 292, { theme: 'light', max: 54, noBg: true });
ok(ctx1.calls.length > 20, '绘制词条数 ' + ctx1.calls.length);
const sizes = new Set(ctx1.calls.map((c) => Number(/(\d+)px/.exec(c.font)[1])));
ok(sizes.size >= 8, '字号层级 ' + sizes.size + ' 种（要求 >= 8）');
const colors = new Set(ctx1.calls.map((c) => c.color));
ok(colors.size >= 10, '颜色 ' + colors.size + ' 种（要求 >= 10）');
const maxSize = Math.max(...sizes);
const minSize = Math.min(...sizes);
ok(maxSize >= 50 && minSize <= 14, '字号跨度 ' + minSize + ' → ' + maxSize);

console.log('\n[2] 布局确定性（同一批词两次结果一致）');
const ctx2 = makeCtx();
CloudArt.drawCloudArt(ctx2, items, 12, 62, 296, 292, { theme: 'light', max: 54, noBg: true });
const sig = (calls) => JSON.stringify(calls.map((c) => [c.text, c.font, c.color]));
ok(sig(ctx1.calls) === sig(ctx2.calls), '两次布局完全一致');

console.log('\n[3] 空数据与暗色主题');
const ctx3 = makeCtx();
let threw = null;
try {
  CloudArt.drawCloudArt(ctx3, [], 20, 156, 350, 230, { theme: 'dark', max: 30, noBg: true });
  CloudArt.drawCloudArt(ctx3, items.slice(0, 12), 20, 156, 350, 230, { theme: 'dark', max: 30 });
} catch (e) { threw = e; }
ok(!threw, '空数据/暗色主题不抛错' + (threw ? ' :: ' + threw.message : ''));
ok(ctx3.calls.length > 0, '暗色主题绘制了词条');

console.log('\n========== 结果 ==========');
console.log(fail === 0 ? '全部通过' : ('失败 ' + fail));
process.exit(fail === 0 ? 0 : 1);
