/**
 * 菜单类屏幕渲染：boot / home / lobby / room / how
 * 视觉：赛博霓虹 · 布局分层 · 留白与呼吸感
 * 每个 render 函数在绘制的同时注册可点击热区（接口保持不变）
 */

const CFG = require('../config');
const D = require('./draw');
const UserProfile = require('../systems/userProfile');

const C = CFG.COLOR;
const N = CFG.NEON;

/** 头像昵称热区（逻辑坐标）；授权按钮也覆盖这个位置 */
const USER_BOX = { x: 268, y: 40, w: 102, h: 46 };

// 头像图片缓存（key=url），避免每帧重复创建。加载失败自动剔除，用首字兜底。
const avatarCache = Object.create(null);
function loadAvatar(url) {
  if (!url || typeof wx === 'undefined' || typeof wx.createImage !== 'function') return null;
  if (avatarCache[url]) return avatarCache[url];
  const img = wx.createImage();
  img.onload = () => {};
  img.onerror = () => { delete avatarCache[url]; };
  avatarCache[url] = img;
  img.src = url;
  return img;
}

/** 画圆形头像：有图贴图，无图用昵称首字（或占位字） */
function drawAvatar(x, y, r, profile, fallbackChar) {
  const c = D.getCtx();
  const p = profile || {};
  const img = loadAvatar(p.avatarUrl) || (UserProfile.getAvatarImage && p === UserProfile.getProfile()
    ? UserProfile.getAvatarImage() : null);
  c.save();
  c.beginPath(); c.arc(x, y, r, 0, Math.PI * 2); c.clip();
  if (img) {
    try { c.drawImage(img, x - r, y - r, r * 2, r * 2); }
    catch (e) { /* 图片未加载完，下一帧再画 */ }
  } else {
    c.fillStyle = 'rgba(34,211,238,.14)';
    c.fillRect(x - r, y - r, r * 2, r * 2);
    D.text((p.nickName || fallbackChar || '?').slice(0, 1), x, y + 1,
      { size: Math.round(r * 0.9), color: C.cyan, align: 'center', baseline: 'middle' });
  }
  c.restore();
}

function renderUserBadge(app) {
  const ctx = D.getCtx();
  const b = USER_BOX;
  // 未授权也给一套默认身份（随机昵称 + 首字头像），不再是「授权头像昵称」的空白态
  const p = UserProfile.getDisplayProfile ? UserProfile.getDisplayProfile() : UserProfile.getProfile();
  const isDefault = UserProfile.isDefaultIdentity ? UserProfile.isDefaultIdentity() : !p;
  const cx = b.x + 22, cy = b.y + 23, r = 18;

  ctx.save();
  // 默认身份时加粉色呼吸描边强调（提示可以点一下设置真实头像）；已授权用低对比边框
  D.rr(b.x, b.y, b.w, b.h, 23);
  ctx.fillStyle = isDefault ? 'rgba(244,114,182,.06)' : 'rgba(34,211,238,.04)'; ctx.fill();
  ctx.strokeStyle = isDefault ? 'rgba(244,114,182,.55)' : 'rgba(34,211,238,.28)';
  ctx.lineWidth = 1; ctx.stroke();
  // 头像：有图贴图，无图用昵称首字（统一走缓存 + 兜底）
  drawAvatar(cx, cy, r, p || {}, '人');
  ctx.save(); ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.strokeStyle = isDefault ? 'rgba(244,114,182,.7)' : 'rgba(34,211,238,.7)';
  ctx.lineWidth = 1; ctx.stroke(); ctx.restore();

  const name = p && p.nickName ? p.nickName : '访客';
  let label = name;
  if (label.length > 6) label = label.slice(0, 6) + '…';
  D.text(label, b.x + 46, cy - 5, { size: 11, color: isDefault ? N.white : N.white, baseline: 'middle' });
  // 未授权 = 「默认昵称 · 点此设置」；已授权 = 「点击更新」（可重新授权覆盖）
  D.mono(isDefault ? '默认昵称 · 点此设置' : '点击更新', b.x + 46, cy + 10,
    { size: 8, color: isDefault ? C.magenta : C.muted, baseline: 'middle' });
  ctx.restore();

  // 始终注册点击热区：未授权=首次授权，已授权（含云端恢复）=点击更新覆盖
  D.button('userAuth', '', b.x, b.y, b.w, b.h, { size: 1, radius: 22 });
}

function userBoxRect() { return USER_BOX; }

/** 统一页头：返回键 + 章节标签 + 大标题 + 副标题 */
function pageHead(backId, backLabel, tag, title, sub) {
  if (backId) D.backButton(backId, backLabel || '返回');
  D.mono(tag, 22, 84, { size: 9, color: C.magenta, letterSpacing: 2.5 });
  D.text(title, 20, 116, { size: 22, weight: '800', color: N.white, glow: C.magenta, blur: 10 });
  if (sub) D.mono(sub, 20, 138, { size: 10, color: C.muted });
  // 标题下方霓虹分隔线
  ctx().save();
  ctx().shadowColor = C.magenta; ctx().shadowBlur = 8;
  ctx().fillStyle = C.magenta;
  ctx().fillRect(20, 150, 46, 2);
  ctx().fillStyle = 'rgba(148,163,184,.18)';
  ctx().fillRect(70, 150, D.LOGICAL_W - 90, 1);
  ctx().restore();
}

function ctx() { return D.getCtx(); }

function renderBoot(app) {
  const cx = D.LOGICAL_W / 2;

  // 中心菱形标识（双层旋转框）
  const c = ctx();
  c.save();
  c.translate(cx, 236);
  c.rotate(Math.PI / 4);
  c.strokeStyle = C.cyan;
  c.lineWidth = 2;
  c.shadowColor = C.cyan;
  c.shadowBlur = 24;
  c.strokeRect(-40, -40, 80, 80);
  c.shadowBlur = 0;
  c.strokeStyle = 'rgba(244,114,182,.55)';
  c.lineWidth = 1;
  c.strokeRect(-50, -50, 100, 100);
  c.restore();
  D.text('FS', cx, 242, { size: 26, weight: '800', color: N.white, align: 'center', baseline: 'middle', glow: C.cyan, blur: 16 });

  // 主标题
  D.text('烦 什 么 蛇', cx, 372, { size: 33, weight: '800', color: N.white, align: 'center', glow: C.cyan, blur: 16 });
  D.mono('N E O N   W O R D   S N A K E', cx, 404, { size: 9, color: C.magenta, align: 'center', letterSpacing: 2 });

  // 加载进度条（动态）
  const bw = 200, bx = cx - bw / 2, by = 448;
  D.rect(bx, by, bw, 2, 'rgba(148,163,184,.18)');
  const t = (Date.now() % 1800) / 1800;
  c.save();
  c.shadowColor = C.cyan; c.shadowBlur = 10;
  D.rect(bx, by, bw * t, 2, C.cyan);
  c.restore();
  D.mono('SYS BOOT ' + String(Math.round(t * 100)).padStart(3, '0') + '%', cx, 466, { size: 8, color: C.muted, align: 'center', letterSpacing: 1 });

  D.button('bootEnter', '进入系统 →', cx - 92, 500, 184, 46, { primary: true, size: 14 });
  D.mono('单人行动 · 联网双人合作', cx, 578, { size: 9, color: C.muted, align: 'center' });

  // 底部版本戳
  D.mono('v1.0 // FS SYSTEM', cx, D.LOGICAL_H - 40, { size: 8, color: 'rgba(124,138,165,.5)', align: 'center', letterSpacing: 2 });
}

function renderHome(app) {
  const W = D.LOGICAL_W;

  // 品牌区
  D.text('烦什么蛇', 20, 60, { size: 27, weight: '800', color: N.white, glow: C.magenta, blur: 12 });
  D.mono('NEON WORD SNAKE // 烦什么', 20, 82, { size: 9, color: C.cyan, letterSpacing: 2 });

  // 头像昵称（右上角）
  renderUserBadge(app);

  // 最高分条
  D.panel(20, 98, W - 40, 40, {
    fill: 'rgba(251,191,36,.06)', stroke: 'rgba(251,191,36,.3)', highlight: false
  });
  D.mono('◆ 历史最高', 34, 123, { size: 10, color: C.muted, letterSpacing: 1 });
  D.text(String(app.profile.best || 0), W - 36, 125, { size: 19, weight: '800', color: C.amber, align: 'right', baseline: 'middle', glow: C.amber, blur: 10 });

  // 模式卡
  D.modeCard('modeSolo', '01 / SOLO', '单人行动', '独自吞下文字，冲击连击与最高分', 20, 152, W - 40, 92, false);
  D.modeCard('modeTeam', '02 / CO-OP', '双人组队', '房间号配对，各自手机联网合作', 20, 256, W - 40, 92, true);

  // 次级入口标题
  D.mono('— 更多功能 —', W / 2, 380, { size: 9, color: C.muted, align: 'center', letterSpacing: 2 });

  const links = [
    ['how', '⌘  玩法简报'], ['rank', '⌁  好友信号榜'],
    ['teamRank', '♟  组队排行榜'], ['globalCloud', '✦  词云核心'],
    ['dataCenter', '▤  数据中心']
  ];
  links.forEach((l, i) => {
    const col = i % 2, row = Math.floor(i / 2);
    const x = 20 + col * 178, y = 396 + row * 50;
    D.button(l[0], l[1], x, y, 170, 40, { size: 11, radius: 4 });
  });

  D.mono('SYSTEM READY // 选择接入模式', W / 2, 566, { size: 8, color: 'rgba(124,138,165,.6)', align: 'center', letterSpacing: 1 });
}

function renderLobby(app) {
  const net = app.mode === 'team';
  pageHead('lobbyBack', '返回', net ? 'NETWORK CO-OP // 联网合作' : 'MODE SELECTED // 模式简报',
    net ? '双人组队' : '单人行动',
    net ? '各自手机联网合作，共享分数与词云' : '独自吞下文字，冲击连击倍率');

  const panelY = 174;
  const panelH = net ? 188 : 146;
  D.panel(20, panelY, 350, panelH, { stroke: 'rgba(34,211,238,.28)', glow: 'rgba(34,211,238,.08)', glowBlur: 22 });

  const rows = net
    ? [['房主', '青色高亮蛇', C.cyan], ['队友', '品红蛇', C.magenta], ['配对', '5 位房间号', C.text], ['计分', '共享分数与词云', C.text]]
    : [['玩家', '1 / SOLO', C.cyan], ['控制', '方向键 / 点方向键', C.text], ['计分', '10 / 20 / 30 × COMBO', C.amber]];
  const rowY0 = panelY + 30;
  rows.forEach((r, i) => {
    const y = rowY0 + i * 36;
    D.mono(r[0], 38, y, { size: 11, color: C.muted });
    D.mono(r[1], 352, y, { size: 12, color: r[2], align: 'right' });
    if (i < rows.length - 1) D.rect(38, y + 12, 314, 1, 'rgba(148,163,184,.08)');
  });

  if (net) {
    D.button('createRoom', '创建房间（作为房主）', 20, 378, 350, 46, { primary: true, size: 13 });
    D.mono('输入队友的房间号', 20, 448, { size: 10, color: C.muted, letterSpacing: 1 });
    D.panel(20, 458, 200, 44, { fill: 'rgba(4,6,14,.9)', stroke: 'rgba(244,114,182,.5)', highlight: false });
    D.mono(app.roomInput || '— — — — —', 120, 485, { size: 17, color: C.magenta, align: 'center', baseline: 'middle', letterSpacing: 3, glow: C.magenta, blur: 8 });
    D.hit('roomInput', 20, 458, 200, 44);
    D.button('joinRoom', '加入房间', 230, 458, 140, 44, { magenta: true, size: 12 });
    D.mono('两台手机分别创建与加入房间', 20, 528, { size: 9, color: 'rgba(124,138,165,.7)' });
    // 分享邀请的加入状态：截图就能看出「邀请码是否解析到 / 卡在哪一步」
    if (app.inviteRoom) {
      const st = app.inviteState || '';
      let txt = '邀请码 ' + app.inviteRoom;
      let col = C.muted;
      if (st === 'joining') { txt = '正在加入好友房间 ' + app.inviteRoom + '…'; col = C.cyan; }
      else if (st === 'retry') { txt = '加入 ' + app.inviteRoom + ' 失败，正在重试…'; col = C.amber; }
      else if (st === 'failed') { txt = '加入 ' + app.inviteRoom + ' 失败，请手动点「加入房间」'; col = C.magenta; }
      else if (st === 'pending') { txt = '邀请码 ' + app.inviteRoom + '（本局结束后可加入）'; col = C.amber; }
      D.mono(txt, 20, 552, { size: 9, color: col });
    }
  } else {
    // 难度选择（简单 / 困难）
    const dy = 330;
    D.mono('选择难度', 20, dy, { size: 10, color: C.muted, letterSpacing: 1 });
    const sel = app.difficulty === 'hard' ? 'hard' : 'easy';
    drawDiffChip('diffEasy', '简单', 130, dy - 16, 100, 32, sel === 'easy', C.cyan);
    drawDiffChip('diffHard', '困难', 238, dy - 16, 100, 32, sel === 'hard', C.magenta);
    D.button('lobbyStart', '开始连接  →', 20, 380, 350, 50, { primary: true, size: 15 });
    D.mono('进入后蛇会自动前进，用方向键转向', 20, 456, { size: 9, color: 'rgba(124,138,165,.7)' });
  }
}

/** 难度选择胶囊按钮 */
function drawDiffChip(id, label, x, y, w, h, active, color) {
  const c = ctx();
  c.save();
  if (active) { c.shadowColor = color; c.shadowBlur = 12; }
  D.rr(x, y, w, h, h / 2);
  c.fillStyle = active ? color : 'rgba(20,31,54,.7)';
  c.fill();
  c.shadowBlur = 0;
  c.lineWidth = 1; c.strokeStyle = active ? color : 'rgba(148,163,184,.3)';
  c.stroke();
  c.restore();
  D.text(label, x + w / 2, y + h / 2 + 1, {
    size: 12, weight: active ? '800' : '500',
    color: active ? '#04060E' : C.text, align: 'center', baseline: 'middle'
  });
  D.hit(id, x, y, w, h);
}

function renderRoom(app) {
  // 创建中：云函数往返期间先给即时反馈，避免表现为「点了没反应/卡顿」
  if (app.roomCreating) {
    pageHead('roomBack', '退出', 'NETWORK LINK // 房间连接', '联机房间', '正在创建全新房间…');
    D.panel(20, 200, 350, 170, {
      fill: 'rgba(34,211,238,.06)', stroke: 'rgba(34,211,238,.35)', glowBlur: 18
    });
    pulseLabel('正在创建全新房间···', D.LOGICAL_W / 2, 262, C.cyan);
    D.mono('每次都会生成新的房间号，不会沿用上一次的房间', D.LOGICAL_W / 2, 316,
      { size: 10, color: C.muted, align: 'center' });
    return;
  }
  pageHead('roomBack', '退出房间', 'NETWORK LINK // 房间连接', '联机房间', '点「邀请好友加入」把房间分享给队友');

  // 房间号显示
  D.panel(20, 174, 350, 118, {
    fill: 'rgba(34,211,238,.10)', stroke: 'rgba(34,211,238,.5)',
    glow: 'rgba(34,211,238,.16)', glowBlur: 24
  });
  D.mono('R O O M   C O D E', D.LOGICAL_W / 2, 200, { size: 9, color: C.muted, align: 'center', letterSpacing: 3 });
  D.mono(app.roomCode || '— — — — —', D.LOGICAL_W / 2, 250, {
    size: 40, weight: '800', color: C.cyan, align: 'center', baseline: 'middle',
    letterSpacing: 8, glow: C.cyan, blur: 20
  });

  const hostMe = app.myRole === 'host';
  const rp = app.roomProfiles || {};
  const mr = app.memberReady || [false, false];
  memberRow(20, 306, hostMe ? '我（房主）' : '房主', '青色 · P1', C.cyan, true, rp.host, mr[0]);
  if (app.peerId) {
    memberRow(20, 360, hostMe ? '队友' : '我（队友）', '品红 · P2', C.magenta, true, rp.guest, mr[1]);
  } else {
    memberRow(20, 360, '等待队友接入', '品红 · P2', C.muted, false, null, false);
  }

  // 官方准备机制：双方各自点「准备」，都准备后房主才能开始
  D.button('roomReady', app.myReady ? '已准备 ✓' : '准 备', 20, 424, 168, 40,
    { primary: !app.myReady, size: 12 });
  if (hostMe) {
    D.button('roomStart', app.allReady ? '开始游戏  →' : '等待双方准备', 202, 424, 168, 40,
      { primary: app.allReady, size: 12 });
  } else {
    D.panel(202, 424, 168, 40, { fill: 'rgba(13,20,36,.7)', stroke: 'rgba(148,163,184,.2)', highlight: false });
    D.mono(app.allReady ? '双方已准备' : '等待双方准备', 286, 444,
      { size: 10, color: app.allReady ? C.lime : C.muted, align: 'center', baseline: 'middle' });
  }
  D.mono('双方准备后房主开始 · 房主独占暂停/重置 · 双方均可退出房间', D.LOGICAL_W / 2, 476,
    { size: 9, color: C.muted, align: 'center' });
  // 邀请好友：分享卡片带 query.room，对方点开直接进房（房主才有意义，队友已占满房间）
  if (hostMe) {
    D.button('roomInvite', '邀请好友加入  ↗', 20, 496, 350, 42,
      { primary: true, size: 12 });
    D.mono('分享给微信好友，对方点卡片会自动进这间房', D.LOGICAL_W / 2, 552,
      { size: 9, color: C.muted, align: 'center' });
  } else {
    D.mono(app.peerId ? '队友已就位 · 等房主开始游戏' : '等待房主开始游戏', D.LOGICAL_W / 2, 516,
      { size: 10, color: C.muted, align: 'center' });
  }
  // 状态刷新：即便 watch 权限异常，也能手动触发云函数轮询
  D.button('roomRefresh', '刷新连接状态', 20, 566, 350, 32, { size: 10, radius: 4 });
  // 帧通道没连上：把原因画出来 + 给重试入口（否则玩家会以为「没有准备按钮」）
  if (app.joinError) {
    D.panel(20, 604, 350, 64, { fill: 'rgba(244,114,182,.10)', stroke: 'rgba(244,114,182,.5)', cut: 4 });
    D.mono('帧通道未连接：' + String(app.joinError).slice(0, 46), 32, 624,
      { size: 8, color: C.magenta });
    D.mono('点「准备」或下面的按钮会重新连接', 32, 638, { size: 8, color: C.muted });
    D.button('roomRetryJoin', '重试连接', 20, 674, 350, 36, { primary: true, size: 11 });
  }
  const named = !!(app.roomProfiles && (app.roomProfiles.host || app.roomProfiles.guest) &&
    ((app.roomProfiles.host && app.roomProfiles.host.nickName) || (app.roomProfiles.guest && app.roomProfiles.guest.nickName)));
  D.mono(named ? '已显示双方头像昵称 · 房主青 / 队友品红' : '回首页点右上角头像可授权，昵称将同步给队友',
    20, app.joinError ? 722 : 614, { size: 9, color: 'rgba(124,138,165,.7)' });
}

function memberRow(x, y, who, role, color, filled, profile, ready) {
  D.panel(x, y, 350, 46, { fill: 'rgba(9,14,26,.9)', stroke: 'rgba(148,163,184,.16)', highlight: false });
  const p = profile || {};
  const hasName = !!(p.nickName && String(p.nickName).trim());
  // 圆形头像（身份色描边）
  drawAvatar(x + 32, y + 23, 16, p, who.slice(0, 1));
  const c = ctx();
  c.save(); c.beginPath(); c.arc(x + 32, y + 23, 16, 0, Math.PI * 2);
  c.strokeStyle = color; c.lineWidth = filled ? 1.5 : 1;
  c.shadowColor = color; c.shadowBlur = filled ? 10 : 0; c.stroke(); c.restore();

  // 主昵称（有授权昵称则用昵称，否则用身份占位）
  const name = hasName ? String(p.nickName).slice(0, 8) : who;
  D.text(name, x + 58, hasName ? y + 17 : y + 23,
    { size: 13, weight: '700', color: filled ? C.text : C.muted, baseline: 'middle' });
  if (hasName) {
    D.mono(who, x + 58, y + 33, { size: 8, color: C.muted, baseline: 'middle' });
  }
  D.mono(role, x + 336, y + 23, { size: 10, color, align: 'right', baseline: 'middle' });
  D.mono(ready ? '已准备' : '未准备', x + 336, y + 37,
    { size: 8, color: ready ? C.lime : C.muted, align: 'right', baseline: 'middle' });
}

// 呼吸式提示文字
function pulseLabel(str, x, y, color) {
  const a = 0.55 + 0.45 * Math.abs(Math.sin(Date.now() / 500));
  ctx().save();
  ctx().globalAlpha = a;
  D.mono(str, x, y, { size: 11, color, align: 'center', letterSpacing: 1, glow: color, blur: 8 });
  ctx().restore();
}

function renderHow(app) {
  pageHead('howBack', '返回', 'BRIEFING // 操作简报', '怎么玩', '五步上手 · 文字贪吃蛇');
  const steps = [
    ['01', '选择模式', '单人直接开始；双人需房间号配对联网合作。', C.cyan],
    ['02', '吞下文字', '蛇头碰到文字胶囊即吃掉。小字10、中字20、大字30分。', C.amber],
    ['03', '叠加连击', '2.5 秒内连续吃到，倍率从 x2 叠到 x5。', C.magenta],
    ['04', '联网合作', '房主建房间拿房间号，队友输入加入，共享分数与词云。', C.cyan],
    ['05', '生成词云', '结束后看本局词云，再到全局核心看累计并导出分享图。', C.violet]
  ];
  steps.forEach((s, i) => {
    const y = 180 + i * 104;
    // 序号徽标
    D.panel(20, y - 20, 44, 40, { fill: 'rgba(34,211,238,.08)', stroke: 'rgba(34,211,238,.3)', cut: 6, highlight: false });
    D.mono(s[0], 42, y, { size: 14, color: s[3], align: 'center', baseline: 'middle', glow: s[3], blur: 8 });
    D.text(s[1], 78, y - 4, { size: 14, weight: '700', color: N.white });
    D.text(s[2], 78, y + 20, { size: 11, color: C.muted });
    if (i < steps.length - 1) D.rect(78, y + 38, D.LOGICAL_W - 98, 1, 'rgba(148,163,184,.1)');
  });
}

module.exports = { renderBoot, renderHome, renderLobby, renderRoom, renderHow, userBoxRect };
