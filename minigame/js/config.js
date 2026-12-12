/**
 * 全局常量配置
 * 所有可调参数集中在这里，改数值不用翻业务代码
 */

const GRID = 20;          // 棋盘 20x20
const CELL = 16;          // 每格逻辑像素（实际渲染按屏幕缩放）
const BOARD_SIZE = GRID * CELL; // 320

const SAVE_KEY = 'fanshenme_snake_save_v2';
const OLD_BEST_KEY = 'fanshenme_snake_best_v1';
const OLD_CLOUD_KEY = 'fanshenme_snake_cloud_v1';
const MAX_HISTORY = 50;

const COMBO_WINDOW = 2500;   // 连击有效窗口 ms
const COMBO_MAX = 5;         // 最高倍率
const TICK_BASE = 160;       // 初始步进间隔 ms
const TICK_MIN = 75;         // 最快步进间隔
const TICK_STEP = 8;         // 每级加速 ms
const SCORE_PER_LEVEL = 100; // 每 100 分升一级

const TIER = {
  small:  { points: 10, font: 13, color: '#22D3EE' },
  medium: { points: 20, font: 16, color: '#FBBF24' },
  big:    { points: 30, font: 20, color: '#F472B6' }
};

// 难度档位：影响初始步进间隔、最快步进、每级加速与初始长度。
// easy 慢、蛇短；hard 快、蛇稍长，升级加速更猛。
const DIFFICULTY = {
  easy: {
    id: 'easy', name: '简单', tag: 'EASY',
    tickBase: 200, tickMin: 95, tickStep: 10,
    startLen: 3, scoreMul: 1
  },
  hard: {
    id: 'hard', name: '困难', tag: 'HARD',
    tickBase: 130, tickMin: 55, tickStep: 10,
    startLen: 4, scoreMul: 2
  }
};
const DEFAULT_DIFFICULTY = 'easy';

const COLOR = {
  cyan: '#22D3EE',
  magenta: '#F472B6',
  amber: '#FBBF24',
  lime: '#A3E635',
  text: '#E2E8F0',
  muted: '#7C8AA5',
  bg: '#080D18',
  grid: 'rgba(34,211,238,.08)',
  cyanDim: 'rgba(34,211,238,.25)'
};

// 霓虹视觉调色板（参考 Cyberpunk-Neon / NeonCity 开源配色）
// 用于背景渐变、光晕氛围、面板层次；原有 COLOR 键保持不变以兼容旧代码。
const NEON = {
  bgDeep:    '#04060E',   // 画布最外层
  bgTop:     '#0A1426',   // 背景渐变顶部（午夜蓝）
  bgBottom:  '#0D0818',   // 背景渐变底部（暗紫）
  glowCyan:    'rgba(34,211,238,0.16)',
  glowMagenta: 'rgba(244,114,182,0.13)',
  glowViolet:  'rgba(167,139,250,0.10)',
  violet:    '#A78BFA',
  rose:      '#FB7185',
  panelTop:    'rgba(20,31,54,0.94)',
  panelBottom: 'rgba(9,14,26,0.96)',
  grid:        'rgba(34,211,238,0.055)',
  gridStrong:  'rgba(34,211,238,0.10)',
  hairline:    'rgba(148,163,184,0.14)',
  white:       '#F8FAFC'
};

// 赛博霓虹配色（蛇）
const SNAKE_COLORS = [
  { head: '#22D3EE', body: '#0E7490' }, // P1 青
  { head: '#F472B6', body: '#9D4E7D' }  // P2 品红
];

// 房间配置（一期联网双人）
const ROOM = {
  codeLength: 5,
  chars: 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789', // 剔除易混 O/0/I/1
  ttlHours: 2,
  maxMembers: 2
};

// 云开发环境 ID：留空则优先用 wx.cloud 默认环境；填了则强制指定
// 已接入腾讯云云开发环境（绑定本游戏 AppID），联网双人/云存档/真实好友榜已解锁
const CLOUD_ENV = 'cloud1-d1ggzzpwwa3109113';

// 客户端版本标记：会显示在大厅/房间页角落。
// 排查「两台手机表现不一致」时先比这个 —— 真机上跑旧包是联机问题最常见的假象
// （分享卡片打开的是线上版/体验版，而开发者工具扫码打开的是开发版）。
const VERSION = '2026-12-13.1';

// 数据库集合名
const COLLECTION = {
  players: 'players',
  rounds: 'rounds',
  wordStats: 'word_stats',
  wordBank: 'word_bank',
  purgeLog: 'purge_log',
  rooms: 'rooms',
  config: 'config'
};

// 留存期限（天）
const RETENTION_DAYS = 180;

module.exports = {
  GRID, CELL, BOARD_SIZE,
  SAVE_KEY, OLD_BEST_KEY, OLD_CLOUD_KEY, MAX_HISTORY,
  COMBO_WINDOW, COMBO_MAX, TICK_BASE, TICK_MIN, TICK_STEP, SCORE_PER_LEVEL,
  TIER, DIFFICULTY, DEFAULT_DIFFICULTY,
  COLOR, NEON, SNAKE_COLORS, ROOM, CLOUD_ENV, COLLECTION, RETENTION_DAYS, VERSION
};
