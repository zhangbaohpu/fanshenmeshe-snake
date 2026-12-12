/**
 * 云函数 room（联网双人房间管理）
 * action: create | join | get | profile | start | leave
 *
 * 实时对战走微信官方帧同步（GameServerManager）：本云函数只负责
 * 创建/加入房间、绑定 accessInfo 到 5 位短码、分配回合、维护组队榜组信息。
 * 不再搬运蛇的位置/词池/事件，那些由两端确定性逻辑产生。
 *
 * 鉴权：
 *  - openid 从微信上下文取，不信前端传参
 *  - 只有房间内成员能读取状态
 *  - 房主（hostOpenid）才能 start
 *  - 禁止自己加入自己房间
 *  - 房间 2 小时无状态变更自动过期（TTL）
 */
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

const ROOM = 'rooms';
const CODE_LEN = 5;
const CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 剔除易混字符
const TTL_MS = 2 * 60 * 60 * 1000;
// 云端定帧参数（与 sync 云函数保持一致）：100ms 一帧，输入延迟 1 帧是安全下限
const TICK_MS = 100;
const INPUT_DELAY = 1;

function genCode() {
  let s = '';
  for (let i = 0; i < CODE_LEN; i++) s += CHARS.charAt(Math.floor(Math.random() * CHARS.length));
  return s;
}

// 前端授权的展示资料，只保留头像昵称，做长度/协议清洗后存入房间。
// 头像昵称是用户主动授权的展示信息，用于同房间内双方互认。
function cleanProfile(p) {
  p = p || {};
  let nickName = typeof p.nickName === 'string'
    ? p.nickName.replace(/[\x00-\x1F\x7F]/g, '').trim().slice(0, 20) : '';
  let avatarUrl = typeof p.avatarUrl === 'string' ? p.avatarUrl.trim().slice(0, 500) : '';
  if (avatarUrl && !/^https:\/\//.test(avatarUrl)) avatarUrl = '';
  return { nickName, avatarUrl };
}

// 成员平台标识（前端 wx.getDeviceInfo().platform 上报），只做白名单清洗。
// 用途：决定本房间走哪条联机通道 —— 鸿蒙(ohos) 的微信帧同步帧引擎不存在
// （uploadFrame 必抛 undefined），只要房间里有一台鸿蒙，就必须整体走云端定帧中转。
function cleanPlatform(p) {
  return String(p || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 16);
}
function isOhos(p) { return /ohos|harmony/.test(String(p || '')); }
function decideTransport(hostPlatform, guestPlatform) {
  return (isOhos(hostPlatform) || isOhos(guestPlatform)) ? 'cloud' : 'lockstep';
}

async function findByCode(code) {
  const res = await db.collection(ROOM).where({ roomId: code, status: 'open' }).get();
  return (res.data && res.data[0]) || null;
}

exports.main = async (event, context) => {
  const { OPENID } = cloud.getWXContext();
  if (!OPENID) return { ok: false, error: 'no openid' };
  const action = event.action;
  const now = Date.now();

  if (action === 'create') {
    const hostProfile = cleanProfile(event.profile);
    // 用户要求：每次点「创建房间」都必须是一间新房间，绝不能把上次的房间拉出来。
    // 旧房主还 open 的房间直接关掉，避免旧房间号继续被别人加入。
    // 关闭旧房间不参与主流程等待，避免拖慢创建速度。
    try {
      const stale = await db.collection(ROOM).where({ hostOpenid: OPENID, status: 'open' }).get();
      if (stale.data && stale.data.length) {
        stale.data.forEach((r) => {
          db.collection(ROOM).doc(r._id).update({ data: { status: 'closed', updatedAt: now } }).catch(() => {});
        });
      }
    } catch (e) { console.warn('[room] 关闭旧房间失败', e); }
    let code = genCode();
    // 查重：5 位 32 进制随机码碰撞概率极低，最多试 3 次，避免多次串行查库造成卡顿
    for (let i = 0; i < 3 && await findByCode(code); i++) code = genCode();
    // 帧同步：房主先向微信帧同步服务建房间拿到 accessInfo，绑定在本短码房间上。
    // 队友凭短码 join 时取回 accessInfo，即可加入同一个帧同步房间。
    // 老版本（不支持帧同步）不传该字段，行为保持原样。
    const accessInfo = typeof event.accessInfo === 'string' ? event.accessInfo.slice(0, 500) : '';
    const difficulty = (event.difficulty === 'hard' || event.difficulty === 'easy')
      ? event.difficulty : 'easy';
    const hostPlatform = cleanPlatform(event.platform);
    // 强制云端通道：只用于「本机实际上不了官方帧同步」（鸿蒙原生就不支持；
    // 或房主登录帧同步反复失败、帧通道被判定不可用）。这类房间必须在云端留下
    // 标记，否则队友按平台判定会是 lockstep，两端各走一条通道直接连不上。
    const forceCloud = event.forceCloud === true;
    const transport = forceCloud ? 'cloud' : decideTransport(hostPlatform, '');
    await db.collection(ROOM).add({
      data: {
        roomId: code,
        status: 'open',
        hostOpenid: OPENID,
        members: [OPENID],
        phase: 'waiting',
        round: 0,
        hostProfile,
        guestProfile: { nickName: '', avatarUrl: '' },
        accessInfo,      // 帧同步房间凭证（仅成员可通过 get 读取）
        difficulty,      // 房主难度，队友加入时统一采用，保证两端确定性一致
        // 联机通道：官方帧同步优先；任一成员鸿蒙（或房主强制）=> 整房云端定帧中转
        hostPlatform,
        guestPlatform: '',
        hostReady: false,
        guestReady: false,
        transport,
        transportForced: forceCloud,
        createdAt: now,
        updatedAt: now,
        expireAt: now + TTL_MS
      }
    });
    return {
      ok: true, code, hostProfile, difficulty, transport, transportForced: forceCloud
    };
  }

  if (action === 'join') {
    const code = String(event.code || '').trim().toUpperCase();
    if (code.length !== CODE_LEN) return { ok: false, error: 'bad_code' };
    const room = await findByCode(code);
    if (!room) return { ok: false, error: 'room_not_found' };
    if (room.hostOpenid === OPENID) return { ok: false, error: 'cannot_join_own_room' };
    if (room.members.length >= 2 && room.members.indexOf(OPENID) < 0) {
      return { ok: false, error: 'room_full' };
    }
    const guestProfile = cleanProfile(event.profile);
    const guestPlatform = cleanPlatform(event.platform) || room.guestPlatform || '';
    // 强制云端：房主已强制（鸿蒙/帧同步不可用）或队友自己只能走云端（鸿蒙队友、
    // 本机帧通道坏掉）时，整房都必须走云端，不能按平台各算各的。
    const forceCloud = event.forceCloud === true;
    const forced = forceCloud || !!room.transportForced;
    const transport = forced ? 'cloud' : decideTransport(room.hostPlatform || '', guestPlatform);
    const patch = { updatedAt: now, expireAt: now + TTL_MS, guestPlatform, transport };
    if (forceCloud) patch.transportForced = true;
    if (guestProfile.nickName || guestProfile.avatarUrl) patch.guestProfile = guestProfile;
    if (room.members.indexOf(OPENID) < 0) {
      patch.members = _.push([OPENID]);
    }
    await db.collection(ROOM).doc(room._id).update({ data: patch });
    return {
      ok: true, code, hostOpenid: room.hostOpenid,
      hostProfile: room.hostProfile || { nickName: '', avatarUrl: '' },
      // 帧同步：队友拿 accessInfo 加入同一个帧同步房间；难度统一用房主的
      accessInfo: room.accessInfo || '',
      difficulty: room.difficulty || 'easy',
      // 联机通道：服务端按双方平台判定，前端据此选用 lockstep 或云端定帧中转
      hostPlatform: room.hostPlatform || '',
      guestPlatform,
      transport,
      transportForced: forced
    };
  }

  // 客户端读/watch 权限受限时的兜底：成员通过云函数拉房间状态。
  // 房主用它判断是否已有队友、是否显示「开始游戏」按钮；
  // 队友用它拿到 phase/round，决定是否自动开局。
  if (action === 'get') {
    const code = String(event.code || '').trim().toUpperCase();
    if (code.length !== CODE_LEN) return { ok: false, error: 'bad_code' };
    const room = await findByCode(code);
    if (!room) return { ok: false, error: 'room_not_found' };
    if (room.members.indexOf(OPENID) < 0) return { ok: false, error: 'not_member' };
    return {
      ok: true,
      code: room.roomId,
      status: room.status,
      phase: room.phase || 'waiting',
      round: room.round || 0,
      members: (room.members || []).slice(),
      memberCount: (room.members || []).length,
      hostOpenid: room.hostOpenid,
      hostProfile: room.hostProfile || { nickName: '', avatarUrl: '' },
      guestProfile: room.guestProfile || { nickName: '', avatarUrl: '' },
      accessInfo: room.accessInfo || '',
      difficulty: room.difficulty || 'easy',
      groupKey: room.groupKey || '',
      hostPlatform: room.hostPlatform || '',
      guestPlatform: room.guestPlatform || '',
      hostReady: !!room.hostReady,
      guestReady: !!room.guestReady,
      // 强制云端的房间不受平台重算影响（否则队友按平台会算出 lockstep）
      transport: room.transportForced ? 'cloud' : (room.transport || decideTransport(room.hostPlatform, room.guestPlatform)),
      transportForced: !!room.transportForced,
      updatedAt: room.updatedAt || 0
    };
  }

  // 准备状态（云端定帧中转通道用；帧同步通道仍以 SDK memberList 为准）。
  // 放在云端是为了让鸿蒙/安卓混合房间的准备状态有唯一可信来源。
  if (action === 'ready') {
    const code = String(event.code || '').trim().toUpperCase();
    const room = await findByCode(code);
    if (!room) return { ok: false, error: 'room_not_found' };
    if (room.members.indexOf(OPENID) < 0) return { ok: false, error: 'not_member' };
    const field = room.hostOpenid === OPENID ? 'hostReady' : 'guestReady';
    const value = !!event.ready;
    await db.collection(ROOM).doc(room._id).update({
      data: { [field]: value, updatedAt: now, expireAt: now + TTL_MS }
    });
    return {
      ok: true, field, ready: value,
      hostReady: field === 'hostReady' ? value : !!room.hostReady,
      guestReady: field === 'guestReady' ? value : !!room.guestReady
    };
  }

  // 成员随时更新自己在房间里的展示资料（授权可能晚于进入房间）
  if (action === 'profile') {
    const code = String(event.code || '').toUpperCase();
    const room = await findByCode(code);
    if (!room) return { ok: false, error: 'room_not_found' };
    if (room.members.indexOf(OPENID) < 0) return { ok: false, error: 'not_member' };
    const prof = cleanProfile(event.profile);
    const field = room.hostOpenid === OPENID ? 'hostProfile' : 'guestProfile';
    await db.collection(ROOM).doc(room._id).update({
      data: { [field]: prof, updatedAt: now, expireAt: now + TTL_MS }
    });
    return { ok: true, field, profile: prof };
  }

  if (action === 'start') {
    const code = String(event.code || '').toUpperCase();
    const room = await findByCode(code);
    if (!room) return { ok: false, error: 'room_not_found' };
    if (room.hostOpenid !== OPENID) return { ok: false, error: 'not_host' };
    if (room.members.length < 2) return { ok: false, error: 'need_two_players' };
    const round = (room.round || 0) + 1;
    // 组标识：成员 openid 排序后拼接。同一组成员无论用哪个房间号都是同一组；
    // 一个用户可以属于不同组；同组可以反复开局累计数。
    const members = (room.members || []).slice().sort();
    const groupKey = members.join('|');
    // 联机通道在开局时再判定一次（队友可能晚于建房加入，且平台可能与房主不同）：
    // 任一成员是鸿蒙 => 整个房间走云端定帧中转；房主强制云端的房间保持不变。
    const transport = room.transportForced ? 'cloud' : decideTransport(room.hostPlatform || '', room.guestPlatform || '');
    // 【关键】本回合的定帧基准直接由 room.start 写死，不再依赖 sync.begin：
    // 真机实测线上旧版 sync 的 begin 写库会抛 -504002，房主 begin:0/4、队友
    // UPLOAD FAIL: not_started，两端 frame:0 recv:0 —— 整个对局根本开不起来。
    // room 云函数是建房/准备/开局都在用的成熟写通道，由它写基准后：
    //   · 旧版 sync（只有 push/pull，没有 probe/poll）也能正常跑起来；
    //   · 房主随后的 begin 会命中「同回合幂等」直接 reused，不再有失败面；
    //   · 定帧基准只在本函数里写一次，不会出现两端 startAt 不同（分叉）。
    const sync = {
      round, startAt: now, tickMs: TICK_MS, inputDelay: INPUT_DELAY,
      log: [], ended: false, createdAt: now
    };
    // 帧同步下词池/双蛇/计分全由两端确定性逻辑产生，云端只分配回合号 +
    // 保存组队榜所需的 groupKey/members（get 会返回给两端）。
    await db.collection(ROOM).doc(room._id).update({
      data: {
        phase: 'playing',
        round,
        groupKey,
        members,
        transport,
        // 新回合清掉上一回合日志并写入本回合定帧基准（sync 云函数 begin 会复用）
        sync,
        updatedAt: now,
        expireAt: now + TTL_MS
      }
    });
    return { ok: true, round, groupKey, members, transport, startAt: sync.startAt };
  }

  if (action === 'leave') {
    const res = await db.collection(ROOM).where({ members: OPENID, status: 'open' }).get();
    const rooms = res.data || [];
    for (const room of rooms) {
      if (room.hostOpenid === OPENID) {
        // 房主离开 → 关闭房间
        await db.collection(ROOM).doc(room._id).update({
          data: { status: 'closed', updatedAt: now }
        });
      } else {
        await db.collection(ROOM).doc(room._id).update({
          data: { members: _.pull([OPENID]), updatedAt: now }
        });
      }
    }
    return { ok: true };
  }

  return { ok: false, error: 'unknown_action' };
};
