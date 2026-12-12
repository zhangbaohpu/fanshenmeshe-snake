/* 房间头像昵称同步回归：cleanProfile 清洗规则 + 头像昵称展示兜底 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const ROOT = path.join(__dirname, '..');
let pass = 0;
function ok(cond, msg) { if (!cond) throw new Error('FAIL: ' + msg); console.log('  ok - ' + msg); pass++; }

// 从云函数源码中提取 cleanProfile 函数，用沙箱执行（避开 wx-server-sdk 依赖）
const src = fs.readFileSync(path.join(ROOT, 'cloudfunctions/room/index.js'), 'utf8');
const m = src.match(/function cleanProfile\(p\) \{[\s\S]*?\n\}/);
ok(!!m, 'room 云函数包含 cleanProfile 函数');
const sandbox = {};
vm.createContext(sandbox);
vm.runInContext(m[0] + '\nthis.cleanProfile = cleanProfile;', sandbox);
const clean = sandbox.cleanProfile;

console.log('[1] cleanProfile 清洗');
const p1 = clean({ nickName: '  小明的蛇  ', avatarUrl: 'https://thirdwx.qlogo.cn/a.png' });
ok(p1.nickName === '小明的蛇', '昵称去首尾空格');
ok(p1.avatarUrl === 'https://thirdwx.qlogo.cn/a.png', 'https 头像保留');

const p2 = clean({ nickName: 'a'.repeat(50), avatarUrl: 'http://evil.com/x.png' });
ok(p2.nickName.length === 20, '昵称截断到 20 字');
ok(p2.avatarUrl === '', '非 https 头像被拒绝（防注入）');

const p3 = clean({ nickName: 'ab\u0000cd\n', avatarUrl: '' });
ok(p3.nickName === 'abcd', '控制字符被剥离');
ok(p3.avatarUrl === '', '空头像保持空');

const p4 = clean(null);
ok(p4.nickName === '' && p4.avatarUrl === '', '空参数返回空资料');

console.log('[2] 云函数 create/join/profile 分支存在');
ok(/action === 'profile'/.test(src), '存在 profile 更新分支（授权晚于进房也能同步）');
ok(/hostProfile/.test(src) && /guestProfile/.test(src), 'create/join 写入双方 profile');
ok(/hostProfile: room\.hostProfile/.test(src), 'join 返回房主 profile 给队友');

console.log('[3] cloudAdapter 房间方法签名');
const ca = fs.readFileSync(path.join(ROOT, 'js/adapters/cloudAdapter.js'), 'utf8');
ok(/createRoom\(code, profile, lock\)/.test(ca), 'createRoom 接受 profile 与帧同步 lock 参数');
ok(/joinRoom\(code, profile, platform, forceCloud\)/.test(ca), 'joinRoom 接受 profile / 平台标识 / 强制云端标记（服务端据此判定联机通道）');
ok(/updateRoomProfile\(code, profile\)/.test(ca), '提供 updateRoomProfile 方法');

console.log('\n[room-profile-sim] 全部通过，共 ' + pass + ' 项');
