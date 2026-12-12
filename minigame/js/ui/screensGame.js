/**
 * 游戏与数据类屏幕渲染：game / result / roundCloud / globalCloud / rank / dataCenter
 */

const CFG = require('../config');
const D = require('./draw');
const RB = require('./renderBoard');
const WordCloud = require('../systems/wordCloud');
const UserProfile = require('../systems/userProfile');

const C = CFG.COLOR;
const N = CFG.NEON;
function ctx() { return D.getCtx(); }

// 排行榜头像图片缓存（key=url，避免每帧重复创建）
const avatarCache = Object.create(null);
function rankAvatar(url) {
  if (!url || typeof wx === 'undefined' || typeof wx.createImage !== 'function') return null;
  if (avatarCache[url]) return avatarCache[url];
  const img = wx.createImage();
  img.onload = () => {};
  img.onerror = () => { delete avatarCache[url]; };
  avatarCache[url] = img;
  img.src = url;
  return img;
}

function sectionTitle(tag, title, sub) {
  D.mono(tag, 22, 62, { size: 9, color: C.magenta, letterSpacing: 2.5 });
  D.text(title, 20, 94, { size: 22, weight: '800', color: N.white, glow: C.magenta, blur: 10 });
  if (sub) D.mono(sub, 20, 116, { size: 10, color: C.muted });
  // 霓虹分隔线
  ctx().save();
  ctx().shadowColor = C.magenta; ctx().shadowBlur = 8;
  ctx().fillStyle = C.magenta; ctx().fillRect(20, 132, 46, 2);
  ctx().fillStyle = 'rgba(148,163,184,.16)'; ctx().fillRect(70, 132, D.LOGICAL_W - 90, 1);
  ctx().restore();
}

function renderGame(app) {
  const st = app.state;
  const W = D.LOGICAL_W;

  // 顶部品牌 + 音效
  D.text('烦什么蛇', 20, 46, { size: 19, weight: '800', color: N.white, glow: C.cyan, blur: 10 });
  D.mono('NEON SNAKE', 20, 60, { size: 7, color: C.muted, letterSpacing: 1.5 });
  if (app.netMode) {
    D.button('roomBack', '退出房间', W - 158, 24, 70, 28, { size: 9, radius: 4 });
  }
  D.button('sound', app.muted ? '♪ OFF' : '♪ ON', W - 82, 24, 62, 28, { size: 9, radius: 4 });

  if (app.netMode) {
    const host = app.myRole === 'host';
    const label = host ? '● 房主 · 青蛇' : '● 队友 · 品红蛇';
    const color = host ? C.cyan : C.magenta;
    D.panel(20, 56, W - 40, 34, {
      fill: host ? 'rgba(34,211,238,.08)' : 'rgba(244,114,182,.08)',
      stroke: host ? 'rgba(34,211,238,.5)' : 'rgba(244,114,182,.5)',
      highlight: false
    });
    D.mono(label, 32, 73, { size: 10, color, baseline: 'middle' });
    // 团队总分实时显示（两人之和），自己的分在下方 SCORE 栏
    D.mono('TEAM', W - 118, 73, { size: 8, color: C.muted, baseline: 'middle', align: 'right' });
    D.text(String(st.teamScore || 0), W - 34, 73, {
      size: 17, weight: '800', color: C.amber, align: 'right', baseline: 'middle',
      glow: C.amber, blur: 8
    });
    // 双方分数小标：青=房主，品红=队友
    const myScore = st.score || 0;
    const peerScore = typeof st.remoteScore === 'number' ? st.remoteScore : 0;
    D.mono((host ? '我 ' + myScore + ' / 队友 ' + peerScore : '队友 ' + peerScore + ' / 我 ' + myScore),
      W / 2, 85, { size: 8, color: C.muted, align: 'center', baseline: 'middle' });
  }

  // ===== 自适应布局 =====
  // 棋盘、方向盘、暂停/重置 共用同两条竖线（contentX .. contentX+contentW），
  // 视觉上「棋盘框和按钮两边对齐」。逻辑高度来自 draw.init()（按设备算）。
  const H = D.LOGICAL_H;
  const contentX = 20;
  const contentW = W - 40;                 // 350：棋盘两边 = 暂停左 / 重置右
  const hudH = 44;
  const hudY = app.netMode ? 90 : 56;
  RB.drawHud(st.score, app.profile.best, st.level, hudY, hudH);

  // 诊断条只在「真的出问题」时显示（收不到帧 / 有错误 / 打开了诊断开关），
  // 正常游玩时不占垂直空间，把高度让给棋盘和方向盘。
  const diagOn = app.netMode && needDiag(app);
  const diagH = diagOn ? 44 : 0;
  const hintH = 12;
  const boardTop = hudY + hudH + 6;

  // 高度分配：优先保方向盘的最小高度，剩下的全给棋盘（上限 = 内容宽度）。
  // reserve 里含「棋盘与方向盘之间的 10px 间隙 + 底部留白」，否则提示行会压到左下角版本号。
  const padMinH = 150, padMaxH = 232, padGap = 6;
  const availH = H - boardTop - hintH - diagH - 24 - 10;
  let boardSize = Math.max(240, Math.min(contentW, availH - padMinH));
  const padTotalH = Math.min(padMaxH, Math.max(padMinH, availH - boardSize));
  const boardX = (W - boardSize) / 2;
  const boardCY = boardTop + boardSize / 2;
  RB.drawBoard(st, app.particles, { x: boardX, y: boardTop, size: boardSize });

  // 联机：一方淘汰 = 旁观，不进结算；只有两人都淘汰才结算（确定性逻辑层保证）
  const spectating = !!(app.netMode && st.started && !st.over && st.myAlive === false);
  const peerDead = !!(app.netMode && st.started && !st.over && st.otherAlive === false && st.myAlive);
  if (peerDead) {
    D.panel(W / 2 - 92, boardTop + 8, 184, 26, {
      fill: 'rgba(251,191,36,.16)', stroke: 'rgba(251,191,36,.6)', cut: 4
    });
    D.mono('队友已淘汰 · 你独自继续', W / 2, boardTop + 25,
      { size: 9, color: C.amber, align: 'center' });
  }
  if (spectating) {
    const c = ctx();
    c.fillStyle = 'rgba(4,6,14,.55)';
    c.fillRect(boardX, boardTop, boardSize, boardSize);
    D.panel(W / 2 - 104, boardCY - 44, 208, 88, {
      fill: 'rgba(13,20,36,.96)', stroke: 'rgba(148,163,184,.5)', highlight: false
    });
    D.text('SPECTATING', W / 2, boardCY - 10,
      { size: 22, weight: '800', color: N.white, align: 'center', glow: C.muted, blur: 12 });
    D.mono('你已淘汰 · 观战中', W / 2, boardCY + 12,
      { size: 10, color: C.muted, align: 'center', letterSpacing: 1 });
    D.mono('等队友也淘汰后才会结算', W / 2, boardCY + 30,
      { size: 9, color: C.amber, align: 'center' });
  }

  // 暂停遮罩
  if (st.paused) {
    const c = ctx();
    c.fillStyle = 'rgba(4,6,14,.92)';
    c.fillRect(boardX, boardTop, boardSize, boardSize);
    D.panel(W / 2 - 96, boardCY - 66, 192, 132, {
      fill: 'rgba(13,20,36,.96)', stroke: 'rgba(244,114,182,.5)',
      glow: 'rgba(244,114,182,.25)', glowBlur: 26, highlight: false
    });
    D.text('PAUSED', W / 2, boardCY - 22, { size: 26, weight: '800', color: N.white, align: 'center', glow: C.magenta, blur: 16 });
    D.mono('信 号 已 冻 结', W / 2, boardCY + 4, { size: 10, color: C.muted, align: 'center', letterSpacing: 2 });
    if (!app.netMode || app.myRole === 'host') {
      D.button('resume', '继续游戏 →', W / 2 - 76, boardCY + 24, 152, 36, { primary: true, size: 12 });
    } else {
      D.mono('等待房主继续', W / 2, boardCY + 42, { size: 10, color: C.amber, align: 'center' });
    }
  }

  // 方向键（单手方向盘布局）：上下竖椭圆、左右横椭圆，长轴朝对应方向。
  // 中间的「←/→」一行横跨整块内容宽度（contentX .. contentX+contentW），
  // 与棋盘框两边严格对齐；↑/↓ 落在中间列。
  const padY = boardTop + boardSize + 10;
  const cx = W / 2;
  const accent = app.netMode && app.myRole === 'guest' ? CFG.COLOR.magenta : CFG.COLOR.cyan;
  const padDisabled = spectating;
  const midH = Math.round(padTotalH * 0.28);                        // 左右键高度
  const upH = Math.round((padTotalH - midH - padGap * 2) / 2);      // 上下键高度
  const upW = 62;                                                   // 上下键宽度
  const sideW = (contentW - upW) / 2 - padGap;                      // 左右键宽度（贴住内容两边）
  const upCY = padY + upH / 2;
  const midCY = padY + upH + padGap + midH / 2;
  const downCY = padY + upH + padGap + midH + padGap + upH / 2;
  const flash = (id) => !!(app.padPressed === id && Date.now() < (app.padPressedUntil || 0));
  dpadBtn('dirUp', '↑', cx, upCY, upW / 2, upH / 2, 0, -1, accent, padDisabled, flash('dirUp'));
  dpadBtn('dirDown', '↓', cx, downCY, upW / 2, upH / 2, 0, 1, accent, padDisabled, flash('dirDown'));
  dpadBtn('dirLeft', '←', contentX + sideW / 2, midCY,
    sideW / 2, midH / 2, -1, 0, accent, padDisabled, flash('dirLeft'));
  dpadBtn('dirRight', '→', contentX + contentW - sideW / 2, midCY,
    sideW / 2, midH / 2, 1, 0, accent, padDisabled, flash('dirRight'));

  // 房主独占开始/暂停/重置；暂停/重置与「向上」键**保持水平**（同一垂直中心），
  // 左右分别贴住内容两边的竖线（和棋盘框对齐）
  if (!app.netMode || app.myRole === 'host') {
    D.button(st.paused ? 'resume' : 'pause', st.paused ? '继续' : '暂停', contentX, upCY - 19, 78, 38, { size: 10 });
    D.button('restart', '重置', contentX + contentW - 78, upCY - 19, 78, 38, { size: 10 });
  }

  // 连击提示
  if (st.combo > 1) {
    D.mono('COMBO x' + st.combo, W - 30, boardTop + 24, { size: 12, weight: '800', color: CFG.COLOR.amber, align: 'right', glow: CFG.COLOR.amber, blur: 12 });
  }

  D.mono(spectating
    ? '你已淘汰 · 观战中（两人都淘汰才会结算）'
    : (app.netMode
      ? (app.myRole === 'host' ? '房主可暂停/重置 · 队友只控自己的蛇' : '你只控制自己的蛇 · 暂停/重置由房主操作')
      : '滑动棋盘或点方向键控制'), W / 2, padY + padTotalH + 12,
  { size: 9, color: spectating ? CFG.COLOR.amber : C.muted, align: 'center' });

  // 联机诊断条：只在异常时显示（见 needDiag），正常游玩不占空间。
  if (diagOn) renderNetDiag(app, W, padY + padTotalH + 24);
}

/**
 * 是否需要显示联机诊断条。
 * 正常对局（在收帧、无错误）就不显示，把垂直空间让给棋盘和方向盘；
 * 一旦出现「收不到帧 / 启动失败 / 上传失败 / 断线」就自动冒出来。
 * 想常显：点左下角版本号切换 app.diagAlways。
 */
function needDiag(app) {
  if (app.diagAlways) return true;
  const ls = app.lockstep && typeof app.lockstep.getState === 'function' ? app.lockstep.getState() : null;
  if (!ls) return true;
  if (!ls.receivedFrames) return true;                       // 一帧都还没收到
  if (ls.lockStepError || ls.startFailText || ls.frameChannelBroken) return true;
  if (ls.bindErrors && ls.bindErrors.length) return true;
  if (ls.uploadFailCount > 0) return true;
  if (ls.isLogout || ls.isDisconnect) return true;
  const s = app.state || {};
  if (s.started && !s.paused && !s.over && !ls.frameStart) return true;
  return false;
}

/** 诊断状态：ready / startGame / 收到帧数 / 本地步数 / 成员数，定位「不动」卡在哪一环 */
function renderNetDiag(app, W, baseY) {
  const ls = app.lockstep && typeof app.lockstep.getState === 'function' ? app.lockstep.getState() : null;
  const step = app.state && typeof app.state.stepCount === 'number' ? app.state.stepCount : 0;
  const running = app.state && app.state.started && !app.state.paused && !app.state.over;
  const call = ls ? (ls.gameStart ? '1' : '0') : '-';        // 本地是否调用过 startGame
  const srv = ls ? (ls.serverStarted ? '1' : '0') : '-';     // onGameStart 是否真正到达（服务端已开局）
  const fs = ls ? (ls.frameStart ? '1' : '0') : '-';
  const rf = ls ? ls.receivedFrames : '-';
  const mc = ls ? ls.memberCount : '-';
  const rdy = app.allReady ? '1' : '0';
  const errc = ls ? (ls.startErrCode || 0) : 0;
  const calls = ls ? (ls.startCallCount || 0) : '-';
  const heal = ls ? (ls.startRetryCount || 0) : '-';   // 开局看门狗补发次数
  // call=本地调用 / srv=服务端确认开局 / err=startGame业务码 / heal=开局补发次数 /
  // calls=startGame 实际调用次数（heal 增长但 calls 不变=补发被挡）。
  // 组合定位：call1 srv0 heal0=开局无帧待补发；heal>0 calls>1=已温和补发（不断连）；
  // srv1 recv0=服务端开了局但本机收不到帧；recv>0 step0=帧到了逻辑没走。
  const line1 = 'NET rdy:' + rdy + ' call:' + call + ' srv:' + srv +
    ' err:' + errc + ' calls:' + calls + ' heal:' + heal +
    ' acc:' + (ls ? (ls.startAccepted ? '1' : '0') : '-');
  // bc=收到的房间广播数（房主自己发的 START 是否回环）/ to=SDK 队列调用超时次数
  const bc = ls ? (ls.broadcastRecvCount || 0) : '-';
  const to = ls ? (ls.sdkTimeoutCount || 0) : '-';
  // bind=监听注册失败的 API 数（平台能力缺失的直接证据）。
  // 真机鸿蒙房主 bc:0/srv:0/recv:0 但 mem:2 —— 房间服务通、下行事件全灭，
  // 若 bind>0 就是「某个 onXxx 缺失导致后面全部没绑上」。
  const bindFail = ls && ls.bindFailures ? ls.bindFailures.length : 0;
  // 平台标识：鸿蒙(ohos) 上 onSyncFrame/onGameStart 可能根本不存在，
  // 截图一眼能看出是哪台手机，避免把平台限制误判成开局逻辑问题。
  let plat = '?';
  try {
    if (typeof wx !== 'undefined' && typeof wx.getDeviceInfo === 'function') {
      const di = wx.getDeviceInfo() || {};
      plat = di.platform || (di.system && /HarmonyOS/i.test(di.system) ? 'ohos' : '?') || '?';
    }
  } catch (e) {}
  const line2 = '    frame:' + fs + ' recv:' + rf + ' step:' + step + ' mem:' + mc +
    ' buf:' + (ls && ls.bufferedFrames !== undefined ? ls.bufferedFrames : '-') +
    ' skip:' + (ls ? (ls.startSkipCount || 0) : '-') +
    ' rcn:' + (ls && ls.reconnecting ? '1' : '0') +
    ' bc:' + bc + ' bind:' + bindFail + ' ' + plat +
    ' tr:' + (ls && ls.transport === 'cloud' ? 'cloud' : 'ls');
  D.mono(line1, W / 2, baseY, { size: 8, color: C.muted, align: 'center' });
  D.mono(line2, W / 2, baseY + 10, { size: 8, color: bindFail ? C.magenta : C.muted, align: 'center' });
  // 上行诊断：up=上传成功/失败次数（失败=服务端会判定本机离线并停止推帧）；
  // lg/dc=是否已被登出/断线（帧通道掉了但房间信息仍能读到，正是 recv 恒 0 的形态）。
  const upOk = ls ? (ls.uploadOkCount || 0) : 0;
  const upFail = ls ? (ls.uploadFailCount || 0) : 0;
  const lg = ls ? (ls.isLogout ? '1' : '0') : '-';
  const dc = ls ? (ls.isDisconnect ? '1' : '0') : '-';
  const line3 = '    up:' + upOk + '/' + upFail + ' lg:' + lg + ' dc:' + dc +
    ' rc:' + (ls ? (ls.noFrameRecoverCount || 0) : '-') +
    ' brk:' + (ls ? (ls.frameChannelBroken ? '1' : '0') : '-');
  D.mono(line3, W / 2, baseY + 20,
    { size: 8, color: (upFail || lg === '1' || dc === '1') ? C.magenta : C.muted, align: 'center' });
  // 云端定帧中转专属：to=云端当前帧 / lat=轮询往返 / pf=轮询失败次数
  // fps=实测收帧速率（掉到 2 以下说明云函数或网络吃紧）/ in=输入延迟帧数 /
  // fst=点开始到收到定帧基准的毫秒数（>1500 说明云函数冷启动没被预热挡住）
  if (ls && ls.transport === 'cloud') {
    const line4 = '    cloud to:' + (ls.pulledFrame === undefined ? '-' : ls.pulledFrame) +
      ' lat:' + (ls.latencyMs || 0) + 'ms pf:' + (ls.pollFailCount || 0) +
      ' tick:' + (ls.frameMs || 0) + ' fps:' + (ls.framesPerSec || 0) +
      ' in:' + (ls.inputDelay || 0) + ' fst:' + (ls.firstFrameMs || 0);
    D.mono(line4, W / 2, baseY + 30,
      { size: 8, color: (ls.pollFailCount || 0) > 0 ? C.magenta : C.muted, align: 'center' });
    const line5 = '    probe:' + (ls.probeCount || 0) +
      ' begin:' + (ls.beginOkCount || 0) + '/' + (ls.beginFailCount || 0) +
      ' pend:' + (ls.pendingCount || 0) + ' rnd:' + (ls.roundChangedCount || 0) +
      ((ls.lastProbeErr || ls.lastBeginErr)
        ? ' err:' + String(ls.lastProbeErr || ls.lastBeginErr).slice(0, 46) : '');
    D.mono(line5, W / 2, baseY + 40,
      { size: 8, color: (ls.beginFailCount || ls.lastProbeErr) ? C.magenta : C.muted, align: 'center' });
  }
  const sdkErr = (ls && ls.lockStepError) || '';
  // startGame 被 reject 的原始原因（业务码 err 为 0 时唯一可看的线索）
  const startFail = (ls && ls.startFailText) || '';
  // 绑定失败的具体 API 名 + 抛错原文 —— 决定性证据：
  // onSyncFrame:throw 说明 API 存在但注册被拒（可能在 login/进房后重绑成功）；
  // onSyncFrame:missing 才是平台真的没有帧下行通道。
  const bindNames = (ls && ls.bindErrors && ls.bindErrors.length)
    ? ls.bindErrors.join(' | ')
    : ((ls && ls.bindFailures && ls.bindFailures.length) ? ls.bindFailures.join(' ') : '');
  const rebound = ls ? (ls.reboundCount || 0) : 0;
  const upErr = (ls && ls.uploadErrText) || '';
  const rcErr = (ls && ls.noFrameErrText) || '';
  let y = baseY + ((ls && ls.transport === 'cloud') ? 50 : 30);
  if (bindNames) {
    D.mono('BIND FAIL: ' + bindNames.slice(0, 58), W / 2, y,
      { size: 8, color: C.magenta, align: 'center' });
    y += 10;
  }
  if (rebound) {
    D.mono('REBIND OK: ' + rebound + '（login/进房/开局后补绑成功）', W / 2, y,
      { size: 8, color: C.green, align: 'center' });
    y += 10;
  }
  if (upErr) {
    D.mono('UPLOAD FAIL: ' + upErr.slice(0, 46), W / 2, y,
      { size: 8, color: C.magenta, align: 'center' });
    y += 10;
  }
  if (rcErr) {
    D.mono('RECONNECT FAIL: ' + rcErr.slice(0, 42), W / 2, y,
      { size: 8, color: C.magenta, align: 'center' });
    y += 10;
  }
  if (sdkErr) {
    // SDK/云端错误（如 stopLockStep:fail / -504002 云函数执行失败）直接画出来：
    // 这是「一端不动 / 对局开不起来」的直接证据，真机截图即可确认，不再靠猜。
    // 云函数错误动辄 120+ 字符，单行必然被截断，这里按 58 字符折两行显示。
    const head = 'SDK ERR: ';
    const room = Math.max(20, 58 - head.length);
    D.mono(head + sdkErr.slice(0, room), W / 2, y, { size: 8, color: C.magenta, align: 'center' });
    y += 10;
    if (sdkErr.length > room) {
      D.mono('  ' + sdkErr.slice(room, room * 2), W / 2, y, { size: 8, color: C.magenta, align: 'center' });
      y += 10;
    }
  }
  if (startFail) {
    D.mono('START FAIL: ' + startFail.slice(0, 40), W / 2, y,
      { size: 8, color: C.magenta, align: 'center' });
    y += 10;
  }
  D.mono(running ? '● 对局推进中' : '○ 对局未推进（若长时间不动请把本行截图发给开发者）',
    W / 2, y, { size: 8, color: running ? C.green : C.amber, align: 'center' });
}

/**
 * 椭圆方向键（中心点 + 半径），带立体键帽质感：
 *   1) 底部厚度层（下移 5px 的深色椭圆）—— 让按键像"浮"在面板上；
 *   2) 主体：左上亮→右下暗的线性渐变；
 *   3) 顶部高光弧（白色半透明）+ 外发光描边；
 *   4) 按下时（pressed）整体提亮并下压 2px，模拟键帽被按下去。
 * 长轴朝各自方向延伸：↑↓ 是竖椭圆（rx<ry），←→ 是横椭圆（rx>ry）。
 */
function dpadBtn(id, label, cx, cy, rx, ry, dx, dy, accent, disabled, pressed) {
  const c = ctx();
  const col = disabled ? 'rgba(124,138,165,.35)' : accent;
  const off = pressed ? 2 : 0;          // 按下：整体下压 2px
  const depth = pressed ? 3 : 5;        // 厚度（阴影层偏移）

  c.save();
  // 1) 底部厚度 / 投影
  c.beginPath();
  c.ellipse(cx, cy + depth, rx, ry, 0, 0, Math.PI * 2);
  c.fillStyle = 'rgba(2,4,10,.72)';
  c.shadowColor = col;
  c.shadowBlur = disabled ? 0 : (pressed ? 6 : 16);
  c.fill();
  c.shadowBlur = 0;

  // 2) 主体渐变（左上亮、右下暗）
  const g = c.createLinearGradient(cx - rx, cy - ry + off, cx + rx, cy + ry + off);
  if (disabled) {
    g.addColorStop(0, 'rgba(90,100,120,.35)');
    g.addColorStop(0.5, 'rgba(30,40,58,.92)');
    g.addColorStop(1, 'rgba(12,16,28,.98)');
  } else if (pressed) {
    g.addColorStop(0, 'rgba(226,246,255,.92)');
    g.addColorStop(0.45, 'rgba(120,220,240,.85)');
    g.addColorStop(1, 'rgba(24,120,150,.9)');
  } else {
    g.addColorStop(0, 'rgba(120,210,235,.42)');
    g.addColorStop(0.45, 'rgba(34,120,150,.35)');
    g.addColorStop(1, 'rgba(10,16,30,.98)');
  }
  c.beginPath();
  c.ellipse(cx, cy + off, rx, ry, 0, 0, Math.PI * 2);
  c.fillStyle = g;
  c.fill();

  // 3) 霓虹描边 + 外发光
  c.strokeStyle = pressed ? '#FFFFFF' : col;
  c.lineWidth = pressed ? 2 : 1.6;
  c.shadowColor = col;
  c.shadowBlur = disabled ? 0 : (pressed ? 20 : 12);
  c.stroke();
  c.shadowBlur = 0;

  // 4) 顶部高光弧（只在椭圆上沿，制造弧形立体感）
  c.beginPath();
  c.ellipse(cx, cy + off, rx * 0.84, ry * 0.84, 0, Math.PI * 1.12, Math.PI * 1.88);
  c.strokeStyle = disabled ? 'rgba(255,255,255,.10)' : 'rgba(255,255,255,.50)';
  c.lineWidth = 1.4;
  c.stroke();
  c.restore();

  D.text(label, cx, cy + 1 + off,
    { size: Math.round(Math.min(rx, ry) * 0.9), weight: '700', color: pressed ? '#08131F' : col, align: 'center', baseline: 'middle', glow: disabled || pressed ? '' : col, blur: disabled || pressed ? 0 : 8 });
  // 淘汰（旁观）时不再注册热区，点了也不会误触
  if (!disabled) D.hit(id, cx - rx, cy - ry, rx * 2, ry * 2, { x: dx, y: dy });
}

function renderResult(app) {
  D.backButton('resultBack', '返回主菜单');
  const isTeam = !!(app.lastRecord && app.lastRecord.modeId === 'coop_online');
  sectionTitle('SESSION CLOSED // 任务结束', isTeam ? '组队结算' : '本局数据');
  const r = app.lastRecord || { score: 0, maxCombo: 0, words: [] };

  if (isTeam) {
    // 团队总分：两人得分之和，云端权威实时结算
    D.panel(20, 148, 350, 78, {
      fill: 'rgba(34,211,238,.08)', stroke: 'rgba(34,211,238,.45)', glowBlur: 16
    });
    D.mono('TEAM SCORE // 团队总分', 36, 172, { size: 9, color: C.muted, letterSpacing: 1 });
    D.text(String(r.teamScore || 0), 195, 208, {
      size: 32, weight: '800', color: C.cyan, align: 'center', baseline: 'middle',
      glow: C.cyan, blur: 14
    });

    // 各自独立得分：谁吃了哪些词、连击多少，都是自己的
    const pp = Array.isArray(r.perPlayer) ? r.perPlayer : [];
    ['host', 'guest'].forEach((role, i) => {
      const p = pp.find((x) => x.role === role) || {};
      const x = 20 + i * 178;
      const color = i === 0 ? C.cyan : C.magenta;
      const me = app.myRole === role;
      const rp = app.roomProfiles && app.roomProfiles[role];
      const nm = (rp && rp.nickName) || (me ? '我' : '队友');
      D.panel(x, 238, 172, 88, { stroke: 'rgba(148,163,184,.24)' });
      D.text(String(nm).slice(0, 6), x + 12, 258, { size: 11, color, baseline: 'middle' });
      D.text(String(p.score || 0), x + 86, 290, {
        size: 26, weight: '800', color, align: 'center', baseline: 'middle', glow: color, blur: 10
      });
      D.mono((me ? '我 · ' : '') + (p.alive === false ? '已淘汰' : '存活'),
        x + 86, 313, { size: 8, color: C.muted, align: 'center' });
    });

    const small = [
      ['COOP BEST', String(app.profile.coopBest || 0), C.amber],
      ['COMBO', 'x' + r.maxCombo, C.magenta],
      ['WORDS', String((r.words || []).length), C.lime]
    ];
    small.forEach((c, i) => {
      const x = 20 + i * 118;
      D.panel(x, 338, 112, 54, { fill: 'rgba(13,20,36,.9)', stroke: 'rgba(34,211,238,.2)' });
      D.text(c[1], x + 56, 362, {
        size: 18, weight: '800', color: c[2], align: 'center', glow: c[2], blur: 8
      });
      D.mono(c[0], x + 56, 381, { size: 8, color: C.muted, align: 'center' });
    });

    D.button('resultCloud', '查看本局词云  ✦', 20, 404, 350, 44, { primary: true, size: 13 });
    if (app.myRole === 'host') D.button('resultRetry', '再来一局', 20, 456, 350, 42, { size: 12 });
    else D.mono('等待房主发起下一局 · 可点左上角退出房间', D.LOGICAL_W / 2, 476,
      { size: 10, color: C.muted, align: 'center' });
    // 个人战绩与组队战绩分开记：个人最高分只算单人，组队只作明细
    D.mono('✓ 个人最高分只算单人 · 组队成绩单独统计并计入组队榜', D.LOGICAL_W / 2, 512,
      { size: 9, color: C.amber, align: 'center' });
    drawSyncStatus(app, 530);
    return;
  }

  const cells = [
    ['SCORE', String(r.score), CFG.COLOR.cyan],
    ['BEST', String(app.profile.best || 0), CFG.COLOR.amber],
    ['MAX COMBO', 'x' + r.maxCombo, CFG.COLOR.magenta],
    ['WORDS', String((r.words || []).length), CFG.COLOR.lime]
  ];
  cells.forEach((c, i) => {
    const col = i % 2, row = Math.floor(i / 2);
    const x = 20 + col * 178, y = 150 + row * 92;
    D.panel(x, y, 170, 82, {
      stroke: 'rgba(34,211,238,.3)', glow: 'rgba(34,211,238,.1)', glowBlur: 16
    });
    // 顶部色条
    ctx().save();
    ctx().shadowColor = c[2]; ctx().shadowBlur = 8;
    ctx().fillStyle = c[2]; ctx().fillRect(x + 12, y, 40, 2);
    ctx().restore();
    D.text(c[1], x + 85, y + 46, { size: 27, weight: '800', color: c[2], align: 'center', glow: c[2], blur: 12 });
    D.mono(c[0], x + 85, y + 68, { size: 9, color: C.muted, align: 'center', letterSpacing: 1 });
  });

  D.button('resultCloud', '查看本局词云  ✦', 20, 350, 350, 46, { primary: true, size: 13 });
  D.button('resultRetry', '再来一局', 20, 408, 350, 42, { size: 12 });
  drawSyncStatus(app, 470);
}

/**
 * 结算页底部：云存档 / 组队榜 上报状态。
 * 这两步都是后台异步的，失败时把原因直接显示出来 —— 否则「词云空 / 榜单空」
 * 只能靠猜（本轮就是靠这个把问题定位到云函数写入的）。
 */
function drawSyncStatus(app, y) {
  let line1 = '☁ 存档 同步中…';
  let color1 = C.muted;
  if (app.cloudLastSyncOk === true) {
    line1 = '☁ 存档 已同步 · 词云已计入';
    color1 = C.green;
  } else if (app.cloudLastSyncOk === false) {
    const err = String(app.cloudLastSyncError || '').slice(0, 40);
    line1 = '☁ 存档 失败：' + (err === 'cloud_off' ? '云开发不可用' : err);
    color1 = C.magenta;
  }
  D.mono(line1, D.LOGICAL_W / 2, y, { size: 8, color: color1, align: 'center' });

  const tr = app.teamRankReport;
  const isCoop = !!(app.lastRecord && app.lastRecord.modeId === 'coop_online');
  if (!isCoop) return;
  let line2 = '🏆 组队榜 上报中…';
  let color2 = C.muted;
  if (tr) {
    if (tr.ok && tr.counted) { line2 = '🏆 组队榜 已计入'; color2 = C.green; }
    else if (tr.ok) { line2 = '🏆 组队榜 本局已计入过（幂等）'; color2 = C.muted; }
    else {
      line2 = '🏆 组队榜 失败：' + (String(tr.error || 'unknown') === 'missing_group'
        ? '缺少组信息' : String(tr.error || 'unknown').slice(0, 30));
      color2 = C.magenta;
    }
  }
  D.mono(line2, D.LOGICAL_W / 2, y + 14, { size: 8, color: color2, align: 'center' });
}

function renderRoundCloud(app) {
  D.backButton('roundCloudBack', '返回主菜单');
  sectionTitle('ROUND DATA // 本局词云', '本局词云');
  const r = app.lastRecord || { words: [], score: 0 };
  // 组队局：本局词云按「团队」统计（我 + 队友），否则只看自己吃到的词，
  // 队友吃的词全丢 —— 玩家会觉得「打完一局词云是空的」。
  const isCoop = r.modeId === 'coop_online';
  let words = r.words || [];
  let mineWords = words.length;
  let peerWords = 0;
  if (isCoop && Array.isArray(r.perPlayer) && r.perPlayer.length) {
    mineWords = 0;
    peerWords = 0;
    words = [];
    const myRole = app.myRole === 'host' ? 'host' : 'guest';
    r.perPlayer.forEach((p) => {
      const ws = Array.isArray(p.words) ? p.words : [];
      if (p.role === myRole) mineWords += ws.length; else peerWords += ws.length;
      words = words.concat(ws);
    });
  }
  const items = WordCloud.fromWords(words);
  const head = isCoop
    ? 'TEAM CAPTURED ' + words.length + ' // 我 ' + mineWords + ' + 队友 ' + peerWords +
      ' // ' + items.length + ' 种文字 // TEAM ' + (r.teamScore || 0)
    : 'CAPTURED ' + words.length + ' // ' + items.length + ' 种文字 // SCORE ' + r.score;
  D.mono(head, 20, 138, { size: 10, color: CFG.COLOR.muted });
  D.panel(20, 156, 350, 230, { fill: N.bgDeep, stroke: 'rgba(34,211,238,.28)', glow: 'rgba(34,211,238,.1)', glowBlur: 18, highlight: false });
  RB.drawCloud(items, 20, 156, 350, 230, { max: 30, noBg: true, theme: 'dark' });
  // 词条列表
  wordChips(items, 20, 402);
  if (!app.netMode || app.myRole === 'host') {
    D.button('roundRetry', '再来一局', 20, 520, 350, 42, { primary: true, size: 13 });
  }
  D.button('roundToGlobal', '访问全局词云核心  →', 20, 570, 350, 40, { size: 11 });
}

function renderGlobalCloud(app) {
  D.backButton('globalCloudBack', '返回主菜单');
  sectionTitle('DATA CORE // 全局词云', '全局词云核心');
  const items = app.globalCloud || [];
  let total = 0; items.forEach((it) => { total += it.count; });
  D.mono('TOTAL ' + total + ' // ' + items.length + ' 种文字 // 已存档', 20, 138, { size: 10, color: CFG.COLOR.muted });
  D.panel(20, 156, 350, 230, { fill: N.bgDeep, stroke: 'rgba(34,211,238,.28)', glow: 'rgba(34,211,238,.1)', glowBlur: 18, highlight: false });
  RB.drawCloud(items, 20, 156, 350, 230, { max: 30, noBg: true, theme: 'dark' });
  wordChips(items, 20, 402);
  D.button('globalShare', '生成分享图  ↗', 20, 520, 350, 42, { primary: true, size: 13 });
}

function wordChips(items, x, y) {
  if (!items.length) {
    D.mono('NO DATA // 暂无文字记录', x, y + 16, { size: 10, color: CFG.COLOR.muted });
    return;
  }
  let px = x, py = y;
  items.slice(0, 20).forEach((it) => {
    const label = it.text + ' ×' + it.count;
    const cw = label.length * 7 + 16;
    if (px + cw > D.LOGICAL_W - 20) { px = x; py += 26; }
    if (py > y + 78) return;
    D.panel(px, py, cw, 22, { fill: 'rgba(34,211,238,.07)', stroke: 'rgba(34,211,238,.22)', cut: 3 });
    D.mono(label, px + cw / 2, py + 15, { size: 9, color: CFG.COLOR.cyan, align: 'center' });
    px += cw + 6;
  });
}

function renderRank(app) {
  D.backButton('rankBack', '返回主菜单');
  const cloudOn = !!(app.cloudReady && app.dataSource === 'cloud');
  sectionTitle('SIGNAL // 全局榜', '玩家信号榜',
    cloudOn ? '真实玩家数据 · 云端实时同步' : '本地模式 · 尚未连接云端');

  const list = (app.rankList || []).slice();
  const myProfile = UserProfile.getDisplayProfile
    ? UserProfile.getDisplayProfile() : UserProfile.getProfile();
  const myBest = app.profile.best || 0;
  const hasData = list.length > 0;

  D.panel(20, 156, 350, hasData ? 420 : 210, {
    fill: '#080D18', stroke: 'rgba(34,211,238,.25)'
  });

  if (!hasData) {
    D.mono('[ 暂无云端排行数据 ]', D.LOGICAL_W / 2, 250, { size: 12, color: C.muted, align: 'center' });
    D.mono(cloudOn ? '完成一局后自动上榜' : '连接云端并授权头像后显示',
      D.LOGICAL_W / 2, 282, { size: 10, color: C.muted, align: 'center' });
    return;
  }

  const rowH = Math.min(48, 400 / list.length);
  list.forEach((r, i) => {
    const y = 170 + i * rowH;
    if (y + rowH > 570) return;
    const isMe = !!(myProfile && r.nickName && r.nickName === myProfile.nickName);
    const rankColor = i < 3 ? C.amber : C.muted;

    // 名次
    D.mono(String(i + 1), 36, y + rowH / 2, { size: 13, color: rankColor, baseline: 'middle' });

    // 头像（圆形裁剪），无头像用昵称首字
    const cx = 70, cy = y + rowH / 2, ar = 15;
    const c = ctx();
    const img = rankAvatar(r.avatarUrl);
    c.save();
    c.beginPath(); c.arc(cx, cy, ar, 0, Math.PI * 2); c.clip();
    if (img) {
      try { c.drawImage(img, cx - ar, cy - ar, ar * 2, ar * 2); }
      catch (e) { /* 图片未加载完，下一帧再画 */ }
    } else {
      c.fillStyle = 'rgba(34,211,238,.14)'; c.fillRect(cx - ar, cy - ar, ar * 2, ar * 2);
      D.text((r.nickName || '?').slice(0, 1), cx, cy + 1,
        { size: 14, color: C.cyan, align: 'center', baseline: 'middle' });
    }
    c.restore();
    c.save(); c.beginPath(); c.arc(cx, cy, ar, 0, Math.PI * 2);
    c.strokeStyle = isMe ? C.amber : 'rgba(34,211,238,.5)'; c.lineWidth = 1.5; c.stroke(); c.restore();

    // 昵称（我是你时高亮）+ 局数
    const name = (r.nickName || '匿名玩家').slice(0, 8);
    D.text(name, 94, y + rowH / 2 - 6,
      { size: 12, color: isMe ? C.amber : C.text, baseline: 'middle' });
    D.mono('总局 ' + (r.totalGames || 0), 94, y + rowH / 2 + 9,
      { size: 8, color: C.muted, baseline: 'middle' });

    // 分数
    D.mono(String(r.best), 358, y + rowH / 2,
      { size: 13, color: isMe ? C.amber : (i < 3 ? C.amber : C.cyan), align: 'right', baseline: 'middle' });

    // 分隔线
    if (i < list.length - 1) D.rect(32, y + rowH - 1, 326, 1, 'rgba(148,163,184,.08)');
  });

  // 底部：我的最高分（未上榜时也提示）—— 个人榜只统计单人
  D.mono('我的单人最高分 ' + myBest, D.LOGICAL_W / 2, 590,
    { size: 10, color: C.muted, align: 'center' });
}

/** 组队排行榜：组内成员相同即同一组；一个用户可属不同组；同组可反复开局累计 */
function renderTeamRank(app) {
  D.backButton('teamRankBack', '返回主菜单');
  const cloudOn = !!(app.cloudReady && app.dataSource === 'cloud');
  sectionTitle('SQUAD SIGNAL // 组队榜', '组队排行榜',
    cloudOn ? '按队伍累计总分排序 · 同组可反复开局' : '本地模式 · 尚未连接云端');

  const list = (app.teamRankList || []).slice();
  if (!list.length) {    D.panel(20, 156, 350, 210, { fill: '#080D18', stroke: 'rgba(34,211,238,.25)' });
    D.mono('[ 暂无组队排行数据 ]', D.LOGICAL_W / 2, 250,
      { size: 12, color: C.muted, align: 'center' });
    D.mono(cloudOn ? '完成一局组队后自动上榜' : '连接云端并组队玩一局后显示',
      D.LOGICAL_W / 2, 282, { size: 10, color: C.muted, align: 'center' });
    // 上报是后台异步的：刚打完一局可能还没拉回来，给一个手动刷新入口
    D.button('teamRankRefresh', '刷新榜单', 20, 386, 350, 40, { size: 11 });
    const tr = app.teamRankReport;
    if (tr && tr.ok === false) {
      D.mono('上次上报失败：' + String(tr.error || 'unknown').slice(0, 40),
        D.LOGICAL_W / 2, 446, { size: 9, color: C.magenta, align: 'center' });
    }
    return;
  }

  const rowH = Math.min(58, 410 / list.length);
  list.forEach((g, i) => {
    const y = 170 + i * rowH;
    if (y + rowH > 570) return;
    const rankColor = i < 3 ? C.amber : C.muted;
    D.mono(String(i + 1), 34, y + rowH / 2, { size: 13, color: rankColor, baseline: 'middle' });

    const profs = Array.isArray(g.profiles) ? g.profiles.slice(0, 2) : [];
    profs.forEach((p, j) => {
      const cx = 72 + j * 34, cy = y + rowH / 2, ar = 13;
      const c = ctx();
      const img = rankAvatar(p.avatarUrl);
      c.save(); c.beginPath(); c.arc(cx, cy, ar, 0, Math.PI * 2); c.clip();
      if (img) {
        try { c.drawImage(img, cx - ar, cy - ar, ar * 2, ar * 2); } catch (e) { /* 下一帧再画 */ }
      } else {
        c.fillStyle = 'rgba(34,211,238,.14)'; c.fillRect(cx - ar, cy - ar, ar * 2, ar * 2);
        D.text((p.nickName || '?').slice(0, 1), cx, cy + 1,
          { size: 12, color: C.cyan, align: 'center', baseline: 'middle' });
      }
      c.restore();
      c.save(); c.beginPath(); c.arc(cx, cy, ar, 0, Math.PI * 2);
      c.strokeStyle = j === 0 ? C.cyan : C.magenta; c.lineWidth = 1.2; c.stroke(); c.restore();
    });

    const names = profs.map((p) => (p.nickName || '匿名').slice(0, 5)).join(' + ');
    D.text(names, 144, y + rowH / 2 - 8, { size: 11, color: C.text, baseline: 'middle' });
    // 榜单单据是「队伍」：分数 = 该组历次组队局的团队总分累计
    D.mono('局数 ' + (g.totalGames || 0) + ' · 场均 ' +
      Math.round((g.totalScore || 0) / Math.max(1, g.totalGames || 0)),
      144, y + rowH / 2 + 10, { size: 8, color: C.muted, baseline: 'middle' });
    D.mono(String(g.totalScore || 0), 358, y + rowH / 2 - 2, {
      size: 14, color: i < 3 ? C.amber : C.cyan, align: 'right', baseline: 'middle'
    });
    D.mono('团队总分', 358, y + rowH / 2 + 12, {
      size: 7, color: C.muted, align: 'right', baseline: 'middle'
    });
    if (i < list.length - 1) D.rect(32, y + rowH - 1, 326, 1, 'rgba(148,163,184,.08)');
  });

  D.mono('分数 = 该队伍历次组队局的团队总分累计 · 组内成员相同即为同一组', D.LOGICAL_W / 2, 590,
    { size: 9, color: C.muted, align: 'center' });
  D.button('teamRankRefresh', '刷新榜单', 20, 604, 350, 38, { size: 11 });
}

function renderDataCenter(app) {
  D.backButton('dataCenterBack', '返回主菜单');
  const cloudOn = !!(app.cloudReady && app.dataSource === 'cloud');
  const sub = cloudOn
    ? 'CLOUD SYNC · 云端已连接，数据实时同步'
    : (app.cloudReady ? '云端读取失败 · 当前显示本地存档' : 'OFFLINE · 本地存档，未连接云端');
  sectionTitle('DATA VAULT // ' + (cloudOn ? 'CLOUD' : 'LOCAL'), '数据中心', sub);
  const p = app.profile;
  // 单人战绩：个人最高分/个人榜只认这一组
  D.mono('单人战绩 · 个人最高分只算单人', 20, 136, { size: 9, color: CFG.COLOR.cyan, letterSpacing: 1 });
  const stats = [
    ['总局数', String(p.totalGames || 0), CFG.COLOR.cyan],
    ['累计得分', String(p.totalScore || 0), CFG.COLOR.amber],
    ['累计吞字', String(p.totalWords || 0), CFG.COLOR.magenta],
    ['历史最高', String(p.best || 0), CFG.COLOR.lime]
  ];
  stats.forEach((s, i) => {
    const col = i % 2, row = Math.floor(i / 2);
    const x = 20 + col * 178, y = 148 + row * 70;
    D.panel(x, y, 170, 62, { fill: 'rgba(13,20,36,.9)', stroke: 'rgba(34,211,238,.25)' });
    D.text(s[1], x + 85, y + 32, { size: 20, weight: '800', color: s[2], align: 'center', glow: s[2], blur: 10 });
    D.mono(s[0], x + 85, y + 51, { size: 9, color: CFG.COLOR.muted, align: 'center' });
  });

  // 组队战绩：只作个人在组队里的明细，不混进上面的个人最高分
  D.mono('组队战绩 · 只作明细，计入组队榜', 20, 296, { size: 9, color: CFG.COLOR.magenta, letterSpacing: 1 });
  D.panel(20, 306, 350, 52, { fill: 'rgba(13,20,36,.9)', stroke: 'rgba(244,114,182,.28)' });
  const coop = [
    ['组队局', String(p.coopGames || 0)],
    ['组队分', String(p.coopScore || 0)],
    ['组队吞字', String(p.coopWords || 0)],
    ['组队最高', String(p.coopBest || 0)]
  ];
  coop.forEach((s, i) => {
    const x = 20 + i * 87.5;
    D.text(s[1], x + 43, 328, { size: 15, weight: '800', color: CFG.COLOR.magenta, align: 'center' });
    D.mono(s[0], x + 43, 346, { size: 8, color: CFG.COLOR.muted, align: 'center' });
  });

  // 身份：未授权时是随机默认昵称，可在这里换一个；点右上角徽章可授权真实头像昵称
  const isDefault = UserProfile.isDefaultIdentity ? UserProfile.isDefaultIdentity() : false;
  const disp = UserProfile.getDisplayProfile ? UserProfile.getDisplayProfile() : UserProfile.getProfile();
  D.mono((isDefault ? '默认昵称：' : '头像昵称：') + ((disp && disp.nickName) || '访客'),
    20, 374, { size: 9, color: isDefault ? CFG.COLOR.magenta : CFG.COLOR.muted });
  if (isDefault) D.button('dcRerollName', '换个昵称', 250, 358, 120, 26, { size: 9 });

  D.mono('最近对局（最多 50 局）', 20, 404, { size: 10, color: CFG.COLOR.magenta, letterSpacing: 1 });
  const recs = (app.myRecords || []).slice(0, 3);
  if (!recs.length) {
    D.mono('NO LOG // 完成一局后自动记录', 20, 432, { size: 10, color: CFG.COLOR.muted });
  } else {
    recs.forEach((r, i) => {
      const y = 420 + i * 50;
      D.panel(20, y, 350, 44, { fill: 'rgba(13,20,36,.8)', stroke: 'rgba(34,211,238,.22)', cut: 6 });
      D.mono((r.mode === 'coop_online' ? '联网双人' : '单人') + ' · ' + (r.duration || 0) + 's', 32, y + 18, { size: 9, color: CFG.COLOR.muted });
      D.text(String(r.score) + ' 分', 358, y + 18, { size: 13, weight: '700', color: CFG.COLOR.cyan, align: 'right' });
      D.mono((r.words || []).slice(0, 10).join(' '), 32, y + 36, { size: 9, color: CFG.COLOR.muted });
    });
  }

  D.mono('存档管理', 20, 582, { size: 10, color: CFG.COLOR.magenta, letterSpacing: 1 });
  D.button('dcExport', '导出备份', 20, 594, 108, 38, { size: 10 });
  D.button('dcImport', '导入备份', 136, 594, 108, 38, { size: 10 });
  D.button('dcClear', '清空存档', 252, 594, 118, 38, { size: 10, magenta: true });
}

module.exports = {
  renderGame, renderResult, renderRoundCloud, renderGlobalCloud, renderRank, renderTeamRank, renderDataCenter
};
