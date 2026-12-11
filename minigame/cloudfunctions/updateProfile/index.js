/**
 * 云函数 updateProfile
 * 把用户授权后的头像昵称写入 players 集合（openid 从微信上下文取，防伪造）。
 * 头像昵称是用户主动授权提供的展示信息，用于好友榜/全局榜展示。
 * 校验长度与协议，避免被用于注入。
 */
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

function clean(str, max) {
  if (typeof str !== 'string') return '';
  return str.replace(/[\x00-\x1F\x7F]/g, '').trim().slice(0, max || 40);
}

exports.main = async (event, context) => {
  const { OPENID } = cloud.getWXContext();
  if (!OPENID) return { ok: false, error: 'no openid' };

  // 只接受https开头的微信头像地址，避免写入任意外链
  let avatarUrl = clean(event.avatarUrl, 500);
  if (avatarUrl && !/^https:\/\//.test(avatarUrl)) avatarUrl = '';
  const nickName = clean(event.nickName, 32);
  if (!nickName && !avatarUrl) return { ok: false, error: 'empty_profile' };

  const now = Date.now();
  const where = { _openid: OPENID };
  const found = await db.collection('players').where(where).get();
  const patch = { profileUpdatedAt: now };
  if (nickName) patch.nickName = nickName;
  if (avatarUrl) patch.avatarUrl = avatarUrl;

  if (found.data && found.data.length) {
    await db.collection('players').doc(found.data[0]._id).update({ data: patch });
  } else {
    await db.collection('players').add({
      data: Object.assign({
        _openid: OPENID,
        best: 0, totalGames: 0, totalScore: 0, totalWords: 0,
        firstPlayAt: now, lastPlayAt: 0
      }, patch)
    });
  }
  return { ok: true, nickName, avatarUrl };
};
