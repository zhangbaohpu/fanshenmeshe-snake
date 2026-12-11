/**
 * 开放数据域：好友排行榜
 * 独立上下文，无法访问主域数据，只能用 wx.getFriendCloudStorage 拉同玩好友
 * 主域通过 sharedCanvas 把它贴到屏幕上
 *
 * 合规：only 拉取同玩好友的分数；昵称头像由微信下发用于展示，
 * 数据不落自己的数据库（守住"只存 openid"底线）。
 */

const canvas = wx.createCanvas();
const ctx = canvas.getContext('2d');

const CYAN = '#22D3EE';
const MAGENTA = '#F472B6';
const AMBER = '#FBBF24';
const MUTED = '#7C8AA5';

function draw() {
  const W = canvas.width, H = canvas.height;
  ctx.fillStyle = '#080D18';
  ctx.fillRect(0, 0, W, H);

  wx.getFriendCloudStorage({
    keyList: ['score'],
    success: (res) => {
      let list = (res.data || []).map((item) => {
        let score = 0;
        try {
          const rec = (item.KVDataList || []).find((kv) => kv.key === 'score');
          score = rec ? Number(JSON.parse(rec.value)) || 0 : 0;
        } catch (e) {}
        return { nick: item.nickname, avatar: item.avatarUrl, score };
      });
      list.sort((a, b) => b.score - a.score);
      list = list.slice(0, 10);

      if (!list.length) {
        ctx.fillStyle = MUTED;
        ctx.font = '14px sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText('暂无同玩好友成绩', W / 2, H / 2);
        return;
      }

      const rowH = Math.min(46, (H - 40) / list.length);
      list.forEach((r, i) => {
        const y = 20 + i * rowH;
        // 名次
        ctx.fillStyle = i < 3 ? AMBER : MUTED;
        ctx.font = 'bold 15px monospace';
        ctx.textAlign = 'left';
        ctx.fillText(String(i + 1), 14, y + rowH / 2 + 5);
        // 头像（圆形裁剪）
        const avatar = wx.createImage();
        avatar.src = r.avatar;
        avatar.onload = () => {
          ctx.save();
          ctx.beginPath();
          ctx.arc(48, y + rowH / 2, 14, 0, Math.PI * 2);
          ctx.clip();
          ctx.drawImage(avatar, 34, y + rowH / 2 - 14, 28, 28);
          ctx.restore();
        };
        // 昵称
        ctx.fillStyle = '#E2E8F0';
        ctx.font = '13px sans-serif';
        ctx.textAlign = 'left';
        const nick = r.nick.length > 8 ? r.nick.slice(0, 8) + '…' : r.nick;
        ctx.fillText(nick, 72, y + rowH / 2 + 5);
        // 分数
        ctx.fillStyle = i < 3 ? AMBER : CYAN;
        ctx.font = 'bold 14px monospace';
        ctx.textAlign = 'right';
        ctx.fillText(String(r.score), W - 16, y + rowH / 2 + 5);
        // 分隔线
        ctx.strokeStyle = 'rgba(124,138,165,.18)';
        ctx.beginPath();
        ctx.moveTo(14, y + rowH - 2);
        ctx.lineTo(W - 14, y + rowH - 2);
        ctx.stroke();
      });
    },
    fail: () => {
      ctx.fillStyle = MUTED;
      ctx.font = '14px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('好友榜加载失败', W / 2, H / 2);
    }
  });
}

// 主域发消息触发重绘；开放数据域是独立上下文，单独加错误捕获
function safeDraw() {
  try { draw(); }
  catch (e) { console.error('[ODC_FATAL]', e && (e.stack || e.message || e)); }
}
wx.onMessage(function () { safeDraw(); });
safeDraw();
