# 烦什么蛇 · 微信小游戏（一期代码）

赛博霓虹文字贪吃蛇。一期：**单人行动** + **联网双人合作** + 词云 + 数据中心 + 云存档。

> 配套文档（在上一级目录）：
> 《文字贪吃蛇-总体方案.md》架构与分期 ·《文字贪吃蛇-数据库设计.md》集合与云函数 ·《文字贪吃蛇-开发准备清单.md》上线准备

---

## 一、本地跑起来（5 分钟）

1. 打开**微信开发者工具**（Stable 版）→ 导入项目 → 目录选本 `minigame` 文件夹
2. AppID 已填在 `project.config.json`（`wxd93de30adb7e66b2`）。若无权限用自己的测试号也可
3. 点「编译」：能进入开机页 → 主菜单 → 单人行动 → 玩一局 → 结算 → 词云，即本地版跑通
4. 此时**没开云开发也能玩**：自动用本地存档（`wx.setStorageSync`）

> 单人链路完全离线可跑，这是验证代码没问题的最快方式。

> **两套入口说明**：`game.js` + `game.json` 是微信**小游戏**原生入口（提审发布走这套）；
> `app.js` + `app.json` + `pages/index` 是**小程序**壳，仅让 WorkBuddy 应用卡预览器能编译（它强制要求 app.json）。
> 壳通过 `js/platform/compat.js` 把小游戏 API 映射到小程序运行时，最终都调用同一个 `js/main.js`，核心代码不用改。
> 改玩法只需动 `js/` 下的核心文件，两套入口自动同步。

---

## 二、开云开发（解锁联网双人 + 跨设备存档）

1. 开发者工具点「云开发」→ 开通（选按量计费，初期免费额度够用），记下**环境 ID**
2. 把环境 ID 填到 `js/config.js` 的 `CLOUD_ENV`（留空则用默认环境）
3. 在云开发控制台创建 7 个集合：

| 集合 | 用途 | 权限建议 |
|---|---|---|
| `players` | 玩家身份 + 累计统计 | 仅云函数可读写 |
| `rounds` | 每局明细 | 仅云函数可读写 |
| `word_stats` | 全局词云聚合 | 所有人可读、仅云函数可写 |
| `purge_log` | 删除审计 | 仅云函数 |
| `rooms` | 联网房间状态 | 仅云函数 |
| `config` | 品牌显示名等远程配置 | 所有人可读、仅云函数可写 |

4. 上传云函数：在 `cloudfunctions/` 每个子目录上**右键 → 上传并部署 → 云端安装依赖**
   - `submitRound` / `deleteMyData` / `getMyProfile` / `getMyRecords` / `getGlobalCloud` / `cleanExpired` / `room`
5. 配定时器：`cleanExpired` 设为每日触发一次（云开发控制台 → 云函数 → 定时触发）
6. 编译后：主菜单选「双人组队」→ 创建房间拿房间号 → 另一台设备/另一个开发者工具实例输入房间号加入 → 房主点开始

---

## 三、联网双人真机验证要点

- 模拟器看不到跨设备同步，**必须两台真机**（或真机 + 开发者工具）
- 房间号 5 位，剔除了易混字符 O/0/I/1
- 房主青色蛇、队友品红蛇，不下发昵称头像（守住"只存 openid"合规底线）
- 房主权威：逻辑在房主端跑，每 120ms 上传快照，队友端渲染
- 房间 2 小时无状态变更自动过期

---

## 四、目录结构

```
minigame/
├── game.js                    原生小游戏入口（微信开发者工具 / 提审发布用）
├── game.json                  小游戏配置，含 openDataContext
├── app.js / app.json / app.wxss  小程序壳入口（WorkBuddy 预览用）
├── pages/index/               全屏 Canvas 页面，兼容层桥接到小游戏主控制器
├── project.config.json        AppID + 项目设置（compileType: game）
├── js/
│   ├── platform/compat.js     小游戏 API → 小程序运行时兼容层
│   ├── config.js              所有可调参数（词库外的常量）
│   ├── main.js                启动、屏幕路由、输入、游戏循环、事件订阅
│   ├── core/
│   │   ├── eventBus.js        事件总线 onEat/onCombo/onGameOver
│   │   ├── modeRegistry.js    玩法注册表
│   │   ├── roundRecord.js     标准对局记录（含预留字段）
│   │   └── adapterInterface.js 存储适配器契约
│   ├── modes/
│   │   ├── solo.js            ModePlugin：单人
│   │   └── coopOnline.js      ModePlugin：联网双人合作
│   ├── adapters/
│   │   ├── localAdapter.js    本地存档（原型格式）
│   │   └── cloudAdapter.js    云开发 + 房间同步
│   ├── systems/
│   │   ├── wordCloud.js       词云聚合（订阅 onEat）
│   │   ├── particles.js       粒子特效（订阅 onEat）
│   │   └── audio.js           音效（订阅 onEat）
│   ├── ui/
│   │   ├── draw.js            Canvas 绘制基础 + 按钮热区
│   │   ├── renderBoard.js     棋盘/HUD/词云绘制
│   │   ├── screens.js         菜单类屏幕
│   │   └── screensGame.js     游戏/数据类屏幕
│   └── data/
│       └── wordBank.js        固定词库 32 条（不可用户投稿）
├── openDataContext/
│   └── index.js               微信官方好友榜（独立域）
├── cloudfunctions/            7 个云函数
└── .test/smoke.js             冒烟测试（node .test/smoke.js）
```

---

## 五、架构要点（为什么这么分层）

- **玩法插件化**：`solo` / `coopOnline` 都实现 `ModePlugin` 五方法（`init/onInput/tick/getState/settle`）。加新玩法只写规则，不动屏幕/存档/词云。
- **事件总线**：玩法吃到词只 `emit('onEat')`，词云/粒子/音效各自订阅。三期做"文字接龙"时这些能力自动复用。
- **存储适配器**：`LocalStorageAdapter` / `CloudAdapter` 实现同一接口，换后端只换对象。
- **数据前瞻**：`roundRecord.js` 已预留 `roomId/matchId/seasonId/participants/serverVerified`，二期做多人/排位不用重建集合。

---

## 六、上线前待办（合规，代码外）

| 事项 | 状态 | 说明 |
|---|---|---|
| 名字查重"烦什么蛇" | 待办 | 备案前在公众平台查重，备案后锁死不能改 |
| 类目确认个人主体可选 | 待办 | 注册时看平台提示，不行办个体户 |
| 联网双人是否需版号 | 待办 | 提审前问客服，留书面答复；有疑虑先只上单人 |
| 小程序备案 | 待办 | 7–20 工作日，短信核验 24h 内完成 |
| 隐私指引 | 待办 | 据实声明 openid 用于识别玩家、存储 180 天 |
| 实名认证 + 防沉迷 | 待办 | 所有小游戏强制 |
| 音效文件（可选） | 待办 | 放 `assets/audio/`，用 `Audio.configure()` 接 |
| 流量主 | 上线后 | 累计约 500 UV 开通，只开 IAA 不内购 |

---

## 七、冒烟测试

```bash
cd minigame
node .test/smoke.js
```

用 Node 模拟 wx 环境，验证模块加载、事件、单人玩法、对局记录、存档 27 项。改动核心逻辑后建议跑一遍。

---

## 八、敏感信息提醒

`appid.txt`（在上一级目录）里的 AppID 已填入 `project.config.json`；其中的 **AppSecret 属于敏感信息，未写入任何项目文件**，请勿提交到公开仓库，也不要放进小程序前端代码。
