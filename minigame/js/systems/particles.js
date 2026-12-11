/**
 * 粒子特效系统
 * 订阅 onEat 事件，吃到词时在对应位置爆散霓虹粒子
 * 只维护粒子数组，渲染由 UI 层读取
 */

const bus = require('../core/eventBus');
const CFG = require('../config');

let particles = [];
let installed = false;

function install() {
  if (installed) return;
  installed = true;
  bus.on('onEat', (p) => {
    const color = (CFG.TIER[p.tier] || CFG.TIER.small).color;
    burst(p.x, p.y, color);
  });
}

function burst(x, y, color) {
  for (let i = 0; i < 14; i++) {
    particles.push({
      x, y,
      vx: (Math.random() - 0.5) * 2.6,
      vy: (Math.random() - 0.5) * 2.6,
      life: 1,
      color: color || CFG.COLOR.cyan
    });
  }
}

function update(dt) {
  const k = Math.min(dt / 16, 2);
  for (let i = particles.length - 1; i >= 0; i--) {
    const p = particles[i];
    p.x += p.vx * k;
    p.y += p.vy * k;
    p.life -= 0.032 * k;
    if (p.life <= 0) particles.splice(i, 1);
  }
}

function get() { return particles; }
function clear() { particles = []; }

module.exports = { install, burst, update, get, clear };
