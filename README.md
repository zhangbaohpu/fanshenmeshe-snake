# 烦什么蛇 · 微信小游戏

赛博霓虹文字贪吃蛇。功能：**单人行动** + **联网双人实时对战** + 词云 + 数据中心 + 云存档 + 个人榜/组队榜 + 后台管理。

> 配套文档（仓库根目录）：
> 《文字贪吃蛇-总体方案.md》架构与分期 ·《文字贪吃蛇-数据库设计.md》集合与云函数 ·《文字贪吃蛇-开发准备清单.md》上线准备

---

## 一、本地跑起来（5 分钟）

1. 打开**微信开发者工具**（Stable 版）→ 导入项目 → 目录选仓库里的 `minigame` 文件夹
2. AppID 已填在 `project.config.json`（`wxd93de30adb7e66b2`）。若无权限用自己的测试号也可
3. 点「编译」：能进入开机页 → 主菜单 → 单人行动 → 玩一局 → 结算 → 词云，即本地版跑通
4. 此时**没开云开发也能玩**：自动用本地存档（`wx.setStorageSync`）

> 单人链路完全离线可跑，这是验证代码没问题的最快方式。

> **两套入口说明**：`game.js` + `game.json` 是微信**小游戏**原生入口（提审发布走这套）；
> `app.js` + `app.json` + `pages/index` 是**小程序**壳，仅让 WorkBuddy 应用卡预览器能编译（它强制要求 app.json）。
> 壳通过 `js/platform/compat.js` 把小游戏 API 映射到小程序运行时，最终都调用同一个 `js/main.js`，核心代码不用改。
> 改玩法只需动 `js/` 下的核心文件，两套入口自动同步。

---

## 二、联网双人架构（微信官方帧同步）

**实时对战走微信官方帧同步服务**（`wx.getGameServerManager` / `GameServerManager`），不是云函数轮询：

- 网络只传**方向输入**（每帧 `{p, a}`）和**房主控制帧**（`{p:0,id,e:'CTRL',c}`），不搬蛇的位置、词池、分数
- 两端用**相同 seed**（`房间短码#回合`）+ **相同确定性逻辑**推进，状态天然一致
- 开局按**微信官方 demo 的顺序**：两端各自点「准备」→ 房主看到双方 ready 后点开始 → 广播 `START`（payload 带 `round`，整体透传给对端）→ 两端**立即各自** `startGame()` 收帧
- **开局帧驱动（房主点开始就要动的根因）**：建房 `startPercent:0`，官方语义是**只要有一个人调用 `startGame` 服务端就下帧**——房主自己调一次即可，不必等队友。房主 `roomStart` 里 `startFramesForRound()`（真正开帧）**排在 START 广播之前**，广播走 fire-and-forget（`Promise.resolve(...).catch`），杜绝真机上 `broadcastInRoom` 延迟/失败时房主开不了帧导致两端都不动。队友收到 START 或轮询兜底（`startRemoteCoop`）也各自开帧，均无云函数往返前置。开局后每秒上传心跳帧维持帧节奏；收到帧超缓冲阈值才 `frameStart=true`，主循环持续消费帧驱动确定性逻辑
- **准备状态同步**：唯一来源是帧同步房间成员 `memberList.isReady`（官方 `updateReadyStatus` 写入）。`getRoomInfo()` 返回 `{data:{roomInfo}}` 需正确解包；成员按 `role=1 房主 / role=0 队友` 归一为固定顺序，本机 `myReady` 按 `clientId` 判定，避免两端顺序不同导致串位。房间页 600ms 主动回拉 `getRoomInfo()`，不依赖 `onRoomInfoChange` 回调是否及时触发；点准备后延迟 400ms 回拉，防止读到未生效的旧状态
- **房间生命周期串行 + 幂等 stop（结束/重建不报错的根因）**：`endGame`→`leaveRoom`→`createRoom` 必须经过串行队列 `sdkChain`，上一个 Promise 落地后才发起下一个。微信 SDK 底层 UDP 引擎在 `endGame` 时内部执行 `stopLockStep`，同一实例 **stop 两次** 会触发 `stopLockStep:fail undefined` → 单例变脏 → 重建房间直接抛 `Cannot read properties of undefined (reading 'stopLockStep')`。双重 stop 的真正来源：服务端 `onGameEnd` 已 stop 一次，业务层 `onGameOver`/离房又各调一次。修复三处：① `endGame` 用 `sdkGameEnded` 标志做幂等，服务端已结束或离房后不再重复 stop；② `leaveRoom` 移除额外 `endGame`（对齐官方 demo，离房只调 `ownerLeaveRoom`/`memberLeaveRoom`）；③ `createRoom` 若命中脏状态错误，自动 `logout`→`login` 重建游戏服务会话并重试一次（依据官方「重连需重新 login」），用户全程无感，不必手动重启小游戏。仍失败才提示重启。错误写入 `getState().lockStepError` 并显示在游戏内诊断条
- **开局看门狗：温和补发，绝不 logout（队友动房主动的根因）**：真机诊断房主端 `calls:1 err:0 srv:0 recv:0 heal:2`——两端都成功调用 startGame，但房主端一帧没收到、看门狗触发 2 次。根因是上一版看门狗超时后执行 `logout`→`login` 重建会话，而 **微信 SDK 的 `logout` 会把本机踢出帧同步房间**：队友先收到帧解除自己的看门狗、连接完好继续跑；房主端却被 logout 断开，再也收不到帧——正好表现成「队友动、房主不动」。修复：① 看门狗超时后只【温和补发】一次 `startGame`（清本地标志绕过幂等，直接重调 `server.startGame()`；`startPercent=0` 下幂等安全），**绝不 logout/login、保持房间与 UDP 连接原样**；② 超时从 3s 延长到 6s，给真机 UDP 首帧留足时间；③ 会话重建 `rebuildSession`（logout→login）只保留给 `createRoom` 命中 stopLockStep 脏状态的场景（那时还没进房间）；④ 官方要求 `onLogout` 后重新 `login`，收到 `onLogout` 立即重连，`doReconnect` 在无 accessInfo 时也 login。诊断条 `heal:`=补发次数、`calls:`=startGame 实际调用次数（heal 涨但 calls 不变=补发被挡）
- **权限**：发起人（房主）独占开始/暂停/继续/重置；队友只控自己的蛇。双方都可退出房间。控制帧校验 `p=0` 且 `id=房主 clientId`，队友伪造无效
- **头像昵称数据库恢复（删掉小游戏重进不用重新授权）**：授权资料存于云端 `players` 集合（`updateProfile` 写入），但 `getMyProfile` 原只返回统计、丢了头像昵称，`userProfile.profile` 又是内存变量——冷启动必空，界面只能显示「授权头像昵称」。修复：`getMyProfile` 带回 `nickName/avatarUrl` → 启动 `refreshData()` 云端成功后调 `UserProfile.restoreProfile()` 注入内存并显示；`trySilent` 异步回调不覆盖云端真实资料。上层按 `source` 区分：`auth/silent` 才回写云端，`cloud-restore/avatar` 仅刷新显示不重复上报。右上角热区始终注册，已授权显示「点击更新」，用户可随时主动重新授权覆盖云端旧资料
- 词池/摆词用种子伪随机（mulberry32），全逻辑无 `Math.random` / `Date.now`
- 蛇的位置、吃词、连击、计分、淘汰全部本地确定性判定，无云端仲裁、无 120ms 轮询
- 断线自动重连，靠 `maxFrameId` 补帧追平

云函数 `room` 只做四件事：建/加房、把 `accessInfo` 绑定到 5 位短码、分配回合号、维护组队榜组信息（`groupKey`）。

> 支持的设备：安卓 / iOS 微信。**鸿蒙（ohos）不支持 LockStep**，此类环境首页/单人正常玩，双人入口会明确提示不可用。

### 帧同步相关文件

| 文件 | 作用 |
|---|---|
| `game.json` → `lockStepOptions` | `gameTick:33` / `heartBeatTick:2000` / `offlineTimeLength:10000` / `UDPReliabilityStrategy:3`（与官方 demo 一致） |
| `js/net/lockstep.js` | 官方 GameServerManager 封装：login/createRoom/joinRoom/startGame/收帧/上传/断线重连 |
| `js/core/prng.js` | 种子伪随机（mulberry32），两端同序列 |
| `js/modes/coopOnline.js` | 确定性玩法：`onFrame` 消费两端输入，固定顺序推进，同种子还原全部状态 |
| `cloudfunctions/room/index.js` | 房间管理 + accessInfo 映射 + 回合分配 + 组队组信息 |

---

## 三、开云开发（解锁联网双人 + 跨设备存档 + 排行榜）

1. 开发者工具点「云开发」→ 开通（按量计费，初期免费额度够用）
2. 环境 ID 已填在 `js/config.js` 的 `CLOUD_ENV`（`cloud1-d1ggzzpwwa3109113`）
3. 云开发控制台创建 8 个集合（均已建好）：

| 集合 | 用途 |
|---|---|
| `players` | 玩家身份 + 累计统计 + 头像昵称 |
| `rounds` | 每局明细（含 teamScore/perPlayer/matchId） |
| `word_stats` | 全局词云聚合 |
| `word_bank` | 词库（本局随机取词） |
| `purge_log` | 删除审计 |
| `rooms` | 联网房间状态 + accessInfo + groupKey |
| `config` | 品牌显示名等远程配置 |
| `team_groups` | 组队榜按组累计 |

4. 上传云函数：`cloudfunctions/` 下 12 个子目录逐个**右键 → 上传并部署 → 云端安装依赖**
   - `submitRound` / `getMyProfile` / `getMyRecords` / `getGlobalCloud` / `deleteMyData` / `cleanExpired`
   - `room` / `getRank` / `updateProfile` / `getWords` / `adminData` / `teamRank`
5. 配定时器：`cleanExpired` 设为每日触发一次
4. 后台 `admin/index.html` 通过 `adminData` 云函数 + HTTP 网关访问，运营配置写入 `config` 集合
5. 编译后：主菜单选「双人组队」→ 创建房间拿房间号 → 另一台设备输入房间号加入 → 房主点开始

### 上线前必做

- **公众平台开通「游戏服务 / 帧同步」能力**：若安卓真机报 `getGameServerManager` 相关错误，到 mp 后台能力地图开通（基础库 2.8.0+ 内置，无需额外 SDK）
- 真机验证必须**两台设备**（模拟器验证不了 UDP 通道）：建房/加房 → 双方都点「准备」→ 房主点开始 → 两条蛇都实时动、吃词两边同步、不卡 → 房主暂停/重置两端同时生效、队友无控制入口

---

## 四、目录结构

```
minigame/
├── game.js / game.json          小游戏原生入口（含 lockStepOptions）
├── app.js / app.json / app.wxss  小程序壳（WorkBuddy 预览用）
├── pages/index/                  全屏 Canvas 页面（兼容层桥接）
├── project.config.json           AppID + compileType: game
├── js/
│   ├── platform/compat.js        小游戏 API → 小程序运行时兼容层
│   ├── config.js                 全局常量（云环境/颜色/难度/房间配置）
│   ├── main.js                   启动、屏幕路由、输入、游戏循环、帧同步接线
│   ├── core/
│   │   ├── eventBus.js           事件总线 onEat/onCombo/onGameOver
│   │   ├── modeRegistry.js       玩法注册表
│   │   ├── prng.js               种子伪随机（确定性根基）
│   │   ├── roundRecord.js        标准对局记录
│   │   ├── foodLayout.js         词格布局
│   │   └── adapterInterface.js   存储适配器契约
│   ├── modes/
│   │   ├── solo.js               ModePlugin：单人
│   │   └── coopOnline.js         ModePlugin：联网双人（确定性帧同步 + 房主控制帧）
│   ├── net/
│   │   └── lockstep.js           官方帧同步封装：双方 ready + START 广播 + 房主控制帧 + 断线重连
│   ├── adapters/
│   │   ├── localAdapter.js       本地存档
│   │   └── cloudAdapter.js       云开发 + 房间接口
│   ├── systems/                  词云 / 粒子 / 音效 / 用户资料 / 键盘
│   ├── ui/                       Canvas 绘制与各类屏幕
│   └── data/wordBank.js        离线兜底词库
├── openDataContext/index.js      微信官方好友榜（独立域）
├── cloudfunctions/               12 个云函数
├── assets/audio/                 BGM 与音效
└── .test/                        27 套回归测试
```

---

## 五、测试

```bash
cd minigame
for f in .test/*.js; do node "$f" || break; done
```

27 套测试，重点：
- `lockstep-determinism-sim.js` — 两端喂相同输入 → 逐帧状态完全一致（确定性根基）
- `coop-game-sim.js` / `coop-multi-food-sim.js` — 双人玩法：吃词/全灭结算/各自记录/多词
- `room-sync-sim.js` — 房间云函数全流程 + 帧同步架构/房主权限断言（57 项）
- `coop-control-sim.js` — 房主暂停/继续/重置控制帧跨端一致 + 队友伪造拒绝（11 项）
- `ready-state-sim.js` — 准备状态同步：getRoomInfo 解包 / role 顺序归一 / myReady 按 clientId / 延迟回拉与轮询刷新（22 项）
- `frame-start-sim.js` — 开局帧驱动：START 带 round 透传 / 立即 startGame 不等云函数 / 心跳上传 / 收帧阈值与逻辑消费（17 项）
- `lifecycle-serial-sim.js` — 房间生命周期：串行有序、stopLockStep 错误监听、新房清旧错、endGame 幂等、脏状态自动 logout→login 重建会话重试、开局看门狗【温和补发 startGame 且绝不 logout/login（防一端不动）】、onLogout 自动 login 重连、收到帧后补发解除、普通错误不重建（46 项）
- `team-rank-sim.js` — 组队榜按组累计、同局幂等
- `profile-restore-sim.js` — 头像昵称数据库恢复：getMyProfile 带回头像昵称 / 冷启动 restoreProfile 注入 / trySilent 不覆盖 / 主动授权覆盖（22 项）

---

## 六、上线前待办（合规，代码外）

| 事项 | 状态 | 说明 |
|---|---|---|
| 名字查重"烦什么蛇" | 待办 | 备案前在公众平台查重，备案后锁死不能改 |
| 类目确认个人主体可选 | 待办 | 游戏类目；个人主体走 IAA 广告变现，不能内购 |
| 联网双人是否需版号 | 待办 | 提审前问客服，留书面答复；有疑虑先只上单人 |
| 小程序备案 | 待办 | 7–20 工作日，短信核验 24h 内完成 |
| 隐私指引 | 待办 | 据实声明 openid 用于识别玩家、头像昵称、存储 180 天 |
| 实名认证 + 防沉迷 | 待办 | 所有小游戏强制 |
| 开通游戏服务/帧同步 | 待办 | mp 后台能力地图，安卓真机报错时优先查这项 |
| 流量主 | 上线后 | 累计约 500 UV 开通，只开 IAA |

---

## 七、敏感信息提醒

`appid.txt`（仓库根目录）里的 AppID 已填入 `minigame/project.config.json`；**AppSecret 属于敏感信息，未写入任何项目文件**，请勿提交到公开仓库，也不要放进小程序前端代码。
