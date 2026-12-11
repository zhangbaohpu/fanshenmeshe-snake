/**
 * 玩法注册表
 * 新增玩法：写一个 ModePlugin 文件，在 main.js 里 register 一次即可
 * 外壳（屏幕/HUD/词云/存档）不关心具体玩法
 */

const registry = Object.create(null);

function register(plugin) {
  if (!plugin || !plugin.meta || !plugin.meta.id) {
    throw new Error('[modeRegistry] plugin.meta.id 必填');
  }
  registry[plugin.meta.id] = plugin;
}

function get(id) {
  return registry[id] || null;
}

function list() {
  return Object.keys(registry).map((id) => registry[id].meta);
}

module.exports = { register, get, list };
