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

## 二、联网双人架构（双通道：微信帧同步 / 云端定帧中转）

**实时对战优先走微信官方帧同步服务**（`wx.getGameServerManager` / `GameServerManager`）；**鸿蒙等帧引擎不可用的平台自动整房切到「云端定帧中转」**（`js/net/cloudSync.js` + `cloudfunctions/sync`），两条通道对上层暴露完全相同的接口，玩法代码一行不用改。

- 网络只传**方向输入**（每帧 `{p, a}`）和**房主控制帧**（`{p:0,id,e:'CTRL',c}`），不搬蛇的位置、词池、分数
- 两端用**相同 seed**（`房间短码#回合`）+ **相同确定性逻辑**推进，状态天然一致
- 开局按**微信官方 demo 的顺序**：两端各自点「准备」→ 房主看到双方 ready 后点开始 → 广播 `START`（payload 带 `round`，整体透传给对端）→ 两端**立即各自** `startGame()` 收帧
- **对称开局（对齐官方 demo，队友动房主动的根因）**：房主点击开始后**只广播 `START`，不自己抢跑 `startGame`**；两端都在 `onBroadcast` 里各自 `startGame()`。上一版让房主「立刻自己 startGame + 再广播」，两端路径不一致：真机上房主那次调用可能发不出去（本地 `calls:1` 但服务端没开局），队友收广播正常开帧 → 正好是「队友动、房主不动」。现在房主顺序为：本地起局 → `stopRoomPolling()` → 武装 1.5s 自开兜底 → fire-and-forget 广播；收到自己的广播回环即取消兜底并正常开帧，广播丢失/未回环时 1.5s 后房主自行开帧一次。队友收到 START 或轮询兜底（`startRemoteCoop`）也各自开帧，均无云函数往返前置。开局后每秒上传心跳帧维持帧节奏；收到帧超缓冲阈值才 `frameStart=true`，主循环持续消费帧驱动确定性逻辑
- **开局即停房间轮询 + SDK 队列超时保护**：房间页 600ms 的 `getRoomInfo()` 轮询在进入对局后立即 `stopRoomPolling()`，不再与帧同步 SDK 抢通道（队友丢广播的兜底靠「还在房间页时」的轮询）。`sdkChain` 每个调用套 8s 超时（`withTimeout`）：真机上个别 SDK 调用既不 resolve 也不 reject，会把整条串行队列饿死（表现就是「本地 calls:1 但 startGame 实际没发出去」），超时后放行队列并抛错让上层回滚 + 走兜底。另加两条对称开局保护：① 收到帧即视为服务端已开局（`gameStart=true` + 起心跳），对端先开帧时本机也能正常上传输入；② `startGame()` 在服务端已在下帧（`serverStarted || frameStart`）时**跳过 SDK 调用**，避免重复调用返回错误码把已正常的会话回滚成一端不动。诊断条新增 `bc:`=收到的广播数（验证自己发的 START 是否回环）、`to:`=SDK 队列超时次数
- **准备状态同步**：唯一来源是帧同步房间成员 `memberList.isReady`（官方 `updateReadyStatus` 写入）。`getRoomInfo()` 返回 `{data:{roomInfo}}` 需正确解包；成员按 `role=1 房主 / role=0 队友` 归一为固定顺序，本机 `myReady` 按 `clientId` 判定，避免两端顺序不同导致串位。房间页 600ms 主动回拉 `getRoomInfo()`，不依赖 `onRoomInfoChange` 回调是否及时触发；点准备后延迟 400ms 回拉，防止读到未生效的旧状态
- **房间生命周期串行 + 幂等 stop（结束/重建不报错的根因）**：`endGame`→`leaveRoom`→`createRoom` 必须经过串行队列 `sdkChain`，上一个 Promise 落地后才发起下一个。微信 SDK 底层 UDP 引擎在 `endGame` 时内部执行 `stopLockStep`，同一实例 **stop 两次** 会触发 `stopLockStep:fail undefined` → 单例变脏 → 重建房间直接抛 `Cannot read properties of undefined (reading 'stopLockStep')`。双重 stop 的真正来源：服务端 `onGameEnd` 已 stop 一次，业务层 `onGameOver`/离房又各调一次。修复三处：① `endGame` 用 `sdkGameEnded` 标志做幂等，服务端已结束或离房后不再重复 stop；② `leaveRoom` 移除额外 `endGame`（对齐官方 demo，离房只调 `ownerLeaveRoom`/`memberLeaveRoom`）；③ `createRoom` 若命中脏状态错误，自动 `logout`→`login` 重建游戏服务会话并重试一次（依据官方「重连需重新 login」），用户全程无感，不必手动重启小游戏。仍失败才提示重启。错误写入 `getState().lockStepError` 并显示在游戏内诊断条
- **开局看门狗：温和补发，绝不 logout（队友动房主动的根因）**：真机诊断房主端 `calls:1 err:0 srv:0 recv:0 heal:2`——两端都成功调用 startGame，但房主端一帧没收到、看门狗触发 2 次。根因是上一版看门狗超时后执行 `logout`→`login` 重建会话，而 **微信 SDK 的 `logout` 会把本机踢出帧同步房间**：队友先收到帧解除自己的看门狗、连接完好继续跑；房主端却被 logout 断开，再也收不到帧——正好表现成「队友动、房主不动」。修复：① 看门狗超时后只【温和补发】一次 `startGame`（清本地标志绕过幂等，直接重调 `server.startGame()`；`startPercent=0` 下幂等安全），**绝不 logout/login、保持房间与 UDP 连接原样**；② 超时从 3s 延长到 6s，给真机 UDP 首帧留足时间；③ 会话重建 `rebuildSession`（logout→login）只保留给 `createRoom` 命中 stopLockStep 脏状态的场景（那时还没进房间）；④ 官方要求 `onLogout` 后重新 `login`，收到 `onLogout` 立即重连，`doReconnect` 在无 accessInfo 时也 login。诊断条 `heal:`=补发次数、`calls:`=startGame 实际调用次数（heal 涨但 calls 不变=补发被挡）
- **权限**：发起人（房主）独占开始/暂停/继续/重置；队友只控自己的蛇。双方都可退出房间。控制帧校验 `p=0` 且 `id=房主 clientId`，队友伪造无效
- **云端定帧中转（鸿蒙/安卓混合房间的唯一可行通道）**：`room` 云函数按双方上报平台判定 —— 任一端是 `ohos` 则整房 `transport=cloud`，两端都切到 `cloudSync`。服务端权威定帧：`帧号 = floor((serverNow - startAt) / 100ms)`，动作帧号一律服务端分配（`to + delay`，`delay` 只能是 1~3，**1 是安全下限**），客户端只消费「服务端已走过的帧」，没有动作的帧本地补空帧 —— 与帧同步同等严格的两端一致
- **开局卡好几秒 / 房主一直不动 / 手感延迟（云端通道三条根因与修法）**：① **冷启动**压在房主点开始那一发 `begin` 上（真机 1~3s，负载高更久）——改为进房间就每 400ms 打 `sync.probe` 预热，顺带把「房主已开局」告诉队友；② 旧实现 `startPolling()` 排在 `begin` 之后，begin 慢/返回 `ok:false` 时本机**一帧都不收**（画面永久不动）——改为开帧先跑轮询、begin 并行且失败自动重试；③ 旧实现固定 100ms `setInterval` + 在途丢弃，120ms 往返下只有 ~3.5 次/秒 ——改为「上一次落地就发下一次」的连续轮询（~8 次/秒），并把方向/控制帧**挂在下一次 poll 请求上**（`action:'poll'`）省掉一次独立 push 往返、`delay` 降到 1 帧。实测（`tools/latency-probe.js`，RTT 120ms）：房主首帧 2.4s→0.25s、队友首帧 2.6s→0.75s、消费帧率 4.2→9.7 fps、输入生效 ~550ms→~350ms
- **云端通道的健壮性**：回合号以服务端为准（不一致时清空帧状态 + `roundChanged` 让 main 用服务端回合号重建对局，旧实现静默不推进=本机永久不动）；结算页重新武装 probe（否则「再来一局」队友卡在结算页）；对新版客户端 + 旧版 `sync` 云函数做协议协商（`unknown_action` 自动退回 `push`+`pull`，灰度期间不会彻底不能玩）
- **云端定帧基准由 `room.start` 写入（不依赖 `sync.begin` 写库）**：真机实测线上旧版 `sync` 的 `begin` 写库直接抛 `-504002`，房主诊断条 `begin:0/4` + `cloud.callFunction:fail`，队友 `UPLOAD FAIL: not_started`，两端 `frame:0 recv:0` —— 对局根本开不起来。现在 `room.start` 分配回合号时**同一次 update 里**写入本回合 `sync`（`startAt`/`tickMs`/`inputDelay`/空日志），房主的 `begin` 退化成幂等确认（`reused`），即使 `sync` 是旧构建/写库失败也能正常开局收帧；定帧基准全程只在服务端写一次，两端 `startAt` 必然相同
- **官方通道优先、降级出口收口**：每次进房都由 `chooseTransport(plat)` 复位通道 —— 只有「平台是鸿蒙 / 本机帧通道被判定坏掉（`frameChannelBroken`，或登录帧同步连续 3 次失败）/ 帧同步根本没初始化」才走云端，两台安卓或 iOS 永远走官方帧同步（不会因为上一局和鸿蒙玩过就继续用云端）。降级时建房/加房会带 `forceCloud`，`room` 云函数把房间钉成 `transport=cloud` + `transportForced`（`get`/`start` 不再按平台重算），避免出现「一端云端、一端帧同步」直接连不上；该标记只在本会话内保持，重进小游戏会重新尝试官方通道
- **自适应布局 / 大棋盘 / 立体方向键**：`draw.init()` 不再用 `min(宽比,高比)`（那会把整页缩到 0.87 并留黑边），改成**按宽度铺满**、逻辑高度按设备算（`LOGICAL_H` 是运行时 getter，矮屏钳 720、超长屏钳 1020）。棋盘、方向盘、暂停/重置共用同两条竖线（20 / 370），**棋盘框与按钮两边严格对齐**；棋盘优先占满内容宽度（350），剩余高度给方向盘。方向键改成**椭圆 + 立体键帽**（底部厚度层、左上亮右下暗渐变、顶部高光弧、外发光，按下有下压+提亮反馈）：↑↓ 62×66 竖椭圆、←→ 138×57 横椭圆，中间一行横跨整块内容宽度。诊断条改为**只在异常时出现**（收不到帧/错误/断线），正常游玩不占空间；点左下角版本号可切换常显。布局示意：`minigame/docs/layout-preview.png`

- **手感（操作延迟）优化**：网络帧粒度 100ms→**50ms**；方向键改成**点一下就立刻 push**（不再等当前在途的 pull 落地、再随下一次请求上行，省掉约半个 RTT）；同一批连点由服务端**逐帧顺延**分配（旧实现全塞进同一帧，后写的覆盖前面的 —— 真机手感就是「点好几下才转方向」）。`tools/latency-probe.js` 实测（RTT 120ms）：输入生效 334ms→**172ms**，收帧 ~20fps。盘面同步放大：竖键 46×58、横键 58×46，盘面高 174px
- **点了转向却撞墙（反向自杀）**：旧实现判定「禁止 180° 掉头」用的是**待生效方向** `nextDir`；同一逻辑步（200ms）里连点两次时，第二次（如「下」之后再「左」）相对中间态是合法的，于是被放过，真正生效时却是从「右」直接拐「左」= 掉了 180° —— 蛇头钻进自己身体/撞墙。现在基准改成**已生效方向** `pl.dir`（`onInput` 与 `onFrame` 两端同规则），`stepPlayer` 再兜底挡一次；方向输入 push 失败会**重试一次**（丢一条方向就可能一头撞墙）
- **一方淘汰 = 观战，不进结算**：确定性逻辑层只在**两人都淘汰**时结算（`players.every(!alive)`，测试锁定）；UI 补上旁观态 —— 棋盘半透明遮罩 `SPECTATING / 你已淘汰 · 观战中`、方向键变灰且不再注册热区、底部提示改成「两人都淘汰才会结算」；队友淘汰时给存活方显示「队友已淘汰 · 你独自继续」并 toast。新增 `onEliminated` 事件区分「我 / 队友」
- **再来一局 / 暂停 / 重置**：结算页「再来一局」不再卡「双方都要点准备」（ready 只管第一局；rematch 直接开新回合），点击立即 toast「正在开下一局…」，任何异常都会兜底 toast（旧实现是 fire-and-forget，早退或异常表现为「点了没反应」）；开局面按**房间成员数**校验队友是否还在（不再依赖可能过期的 `peerId`）。暂停/继续/重置仍走房主控制帧，两端同帧生效。**帧同步通道的再来一局**：`endGame`/`onGameEnd` 现在会清掉上一局的 `serverStarted / receivedFrames / 帧缓冲`，并在新回合先调官方 `restart()` 再 `startGame()` —— 旧实现残留的 `serverStarted` 会让新回合被「服务端已在下帧」短路，SDK 根本没为新局开局（真机表现：`calls:1 srv:1 recv:340 frame:0 step:0`，画面完全不动）
- **未授权也有身份**：没点头像昵称授权时自动生成**随机昵称**（如「沉默的鲸鱼」，按设备持久化）+ 首字色块头像，右上角徽章显示「默认昵称 · 点此设置」，数据中心可「换个昵称」；上报云端时带 `isDefault` 标记 —— 默认名只写进空档案（新玩家上榜不再空白），**不会覆盖已授权的真实昵称**（`submitRound` 与 `teamRank` 双向守护）
- **分享邀请加入房间**：房间页（房主）点「邀请好友加入 ↗」→ `wx.shareAppMessage({ query: 'room=<码>' })`；对方点卡片进入时由 `parseRoomQuery` 校验（长度 + 字符集，脏参数直接忽略，兼容 query 是字符串的平台差异）并 `inviteToRoom`：切到双人大厅、把 5 位房号填进输入框、**200ms 后自动加入**（失败自动重试一次，仍失败会在大厅显示「加入 XXXX 失败」并可手动重试）。分享参数在 **`start()` 早期**读取，不会被帧同步登录的慢等待拖掉；冷启动读 `getLaunchOptionsSync`，后台点卡片读 `onShow`；已在房间 / 单人局进行中不打断，只提示邀请码。加入失败按云函数错误码给出中文原因（房间不存在/已满/不能加入自己的房间…）。**不启用系统「转发」菜单**（小游戏的系统转发带不了 query，会分享出没有房间号的卡片）；从分享卡片进来却没拿到房间号时（按 scene 1007/1008/1044… 判定）会提示「请让房主点「邀请好友加入」重新分享」
- **进房顺序（iOS 加了房间号没有「准备」按钮的修复）**：旧实现 `joinRoom` 里**先连帧通道（SDK joinRoom / getRoomInfo）再切房间页**，iOS 上这一步慢或失败就停在双人大厅 —— 那里没有「准备」按钮，表现成「加了房间号却不能开始」。现在改为：云函数确认入房 → **立刻切房间页**（准备按钮可见）→ 再连接帧通道；连接失败不踢出房间，房间页显示 `帧通道未连接：<原因>` + 「重试连接」按钮，并自动重试一次；点「准备」时若还没连上会先重连再继续。`getRoomInfo` 的 rejection 也全部兜住（进房顺序调整后第一次轮询可能早于 join）
- **版本戳**：`config.js` 的 `VERSION` 每帧画在左下角（`v2026-12-13.1`）。两台手机表现不一致时**先比版本号** —— 分享卡片打开的是体验版/线上版，开发者工具扫码打开的是开发版；版本不同会出现「一边有准备按钮、一边没有」「点邀请不进房」这类假象
- **收帧看门狗（房主正常、队友一帧不动）**：进房顺序调整后，帧通道连接失败不再拦住玩家 —— 队友可能"看着在房间里"却没真正接上通道，房主开局后它永远停在第一帧。现在开局后 2.5s 若 `receivedFrames===0 && !frameStart`，自动重连 + 强制重开本回合帧会话（`lockstep.forceStart` / `cloudSync.restart`，绕过「同一回合已开局」的幂等守卫），最多重试 2 次、每步 toast 提示；仍失败提示退出房间重开。结算/离房自动解除
- **结算不抢先结束共享帧会话（队友先死 → 房主卡旁观）**：先死的一方结算时若立刻 `endGame`/`sync.end`，后死的一方还没收到「队友也死了」的那几帧，帧流就断了 → 永远卡在旁观画面、不进结算。现在 `settleRound` 里**只有房主**在结算后**延迟 1.8s** 结束共享会话（`scheduleRoundEnd`，带「回合号变了/已离开结算页就不结束」的守卫），队友端只 `cloudSync.stopLocal()` 本地停轮询并重新武装 probe；房主「再来一局」前会先收尾上一回合，避免新回合被「服务端已在下帧」短路
- **结算兜底（多局连打不进结算的修复）**：结算收敛到幂等的 `settleRound(record, source)` —— `onGameOver` 事件是权威路径；主循环再按状态补一次（`over && !started && stepCount>0 && !roundSettled`），事件万一丢了也不会卡在棋盘上出不来。主循环整体包 `try/catch` + `requestAnimationFrame` 放在 catch 之外：任何一帧抛错只丢这一帧，不会把渲染链断掉（断链的表现就是「画面卡住 + 永远不进结算」）。新回合 / 离房会重置 `roundSettled`
- **单人 / 组队战绩分开记**：`players.best/totalGames/totalScore/totalWords` **只统计单人**（个人榜、个人最高分）；组队另记 `coopBest/coopGames/coopScore/coopWords`，只作个人在组队里的明细，计入组队榜而不污染个人最高分。本地存档、数据中心、结算页同口径（组队结算显示 `COOP BEST`）
- **结算落库可观测 + 组队榜修正**：结算页直接显示「云存档 / 组队榜」上报状态与失败原因（不再靠猜「词云空、榜单空」）；`submitRound` 的 `word_stats` 改为**并行写入**（旧实现一条词一次串行 await，词多时会被云函数超时砍在半路 → 词云空）；组队记录在结算时用房间状态**补齐 groupKey/成员**（队友由 probe 抢先起局时可能缺），成员资料按 openid 传，`teamRank` 缺档案时回查 `players` 补昵称头像；上报后 `await` 再刷新榜单
- **头像昵称数据库恢复（删掉小游戏重进不用重新授权）**：授权资料存于云端 `players` 集合（`updateProfile` 写入），但 `getMyProfile` 原只返回统计、丢了头像昵称，`userProfile.profile` 又是内存变量——冷启动必空，界面只能显示「授权头像昵称」。修复：`getMyProfile` 带回 `nickName/avatarUrl` → 启动 `refreshData()` 云端成功后调 `UserProfile.restoreProfile()` 注入内存并显示；`trySilent` 异步回调不覆盖云端真实资料。上层按 `source` 区分：`auth/silent` 才回写云端，`cloud-restore/avatar` 仅刷新显示不重复上报。右上角热区始终注册，已授权显示「点击更新」，用户可随时主动重新授权覆盖云端旧资料
- 词池/摆词用种子伪随机（mulberry32），全逻辑无 `Math.random` / `Date.now`
- 蛇的位置、吃词、连击、计分、淘汰全部本地确定性判定，无云端仲裁、无 120ms 轮询
- 断线自动重连，靠 `maxFrameId` 补帧追平

云函数 `room` 只做四件事：建/加房、把 `accessInfo` 绑定到 5 位短码、分配回合号、维护组队榜组信息（`groupKey`）；云端定帧通道由 `sync` 云函数提供 `probe / begin / poll / push / pull / end`，只搬方向码与帧号，同样不搬蛇/词池/分数。

> 支持的设备：安卓 / iOS 用微信帧同步（UDP，最实时）。**鸿蒙（ohos）帧引擎不存在**（`uploadFrame` 必抛 `Cannot read properties of undefined`，官方 reconnect 也救不回），房间内只要有一台鸿蒙，整房自动走云端定帧中转 —— 可玩，但延迟本质是「云函数往返 + 100ms 定帧」，手感不如帧同步。

### 帧同步相关文件

| 文件 | 作用 |
|---|---|
| `game.json` → `lockStepOptions` | `gameTick:33` / `heartBeatTick:2000` / `offlineTimeLength:10000` / `UDPReliabilityStrategy:3`（与官方 demo 一致） |
| `js/net/lockstep.js` | 官方 GameServerManager 封装：login/createRoom/joinRoom/startGame/收帧/上传/断线重连 |
| `js/net/cloudSync.js` | 云端定帧中转客户端：probe 预热/开局通告、连续轮询、动作随 poll 上行、回合号以服务端为准 |
| `cloudfunctions/sync/index.js` | 定帧中转云函数：服务端权威帧号、probe、poll 合并上行、日志裁剪 |
| `tools/latency-probe.js` | 开局时延/帧率/输入延迟探针（内存云库 + 人为网络延迟，跑一遍就知道改前改后差多少） |
| `js/core/prng.js` | 种子伪随机（mulberry32），两端同序列 |
| `js/modes/coopOnline.js` | 确定性玩法：`onFrame` 消费两端输入，固定顺序推进，同种子还原全部状态 |
| `cloudfunctions/room/index.js` | 房间管理 + accessInfo 映射 + 回合分配 + 组队组信息 + 联机通道判定 |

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
├── cloudfunctions/               13 个云函数（含定帧中转 sync）
├── assets/audio/                 BGM 与音效
└── .test/                        30 套回归测试
```

---

## 五、测试

```bash
cd minigame
for f in .test/*.js; do case "$f" in .test/_*) continue;; esac; node "$f" || break; done
```

30 套测试（`_` 开头的是手动探针，不进回归），重点：
- `lockstep-determinism-sim.js` — 两端喂相同输入 → 逐帧状态完全一致（确定性根基）；掉头基准是「已生效方向」而非待生效方向（27 项）
- `coop-game-sim.js` / `coop-multi-food-sim.js` — 双人玩法：吃词/全灭结算/各自记录/多词；一方淘汰不结算（旁观）、连点不反向自杀（29 项）
- `room-sync-sim.js` — 房间云函数全流程 + 帧同步架构/房主权限断言 + 帧同步登录失败可重试/错误翻译 + 再来一局不卡准备/不静默失败 + 分享邀请进房（早期读参数/字符串 query 兼容/200ms 自动加入/自动重试/大厅状态/系统转发不可带 query 的提示）+ 进房顺序（先房间页再连帧通道/失败可重试）+ 结算兜底 + 版本戳 + 收帧看门狗 + 结算不抢先结束共享会话（116 项）
- `coop-control-sim.js` — 房主暂停/继续/重置控制帧跨端一致 + 队友伪造拒绝（11 项）
- `ready-state-sim.js` — 准备状态同步：getRoomInfo 解包 / role 顺序归一 / myReady 按 clientId / 延迟回拉与轮询刷新（22 项）
- `frame-start-sim.js` — 开局帧驱动：START 带 round 透传 / 立即 startGame 不等云函数 / 心跳上传 / 收帧阈值与逻辑消费（17 项）
- `lifecycle-serial-sim.js` — 房间生命周期：串行有序、stopLockStep 错误监听、新房清旧错、endGame 幂等、脏状态自动 logout→login 重建会话重试、开局看门狗【温和补发 startGame 且绝不 logout/login（防一端不动）】、onLogout 自动 login 重连、收到帧后补发解除、普通错误不重建、SDK 队列超时放行、对端先开帧可上传输入、广播计数、服务端已在下帧时跳过重复 startGame、监听逐个独立绑定（单个 API 缺失不连累其他）、startGame reject 留痕、already started 不回滚（服务端已开局不算失败）、缺 onSyncFrame 时抑制补发、登录/进房/开局/心跳四时机重绑失败监听（鸿蒙 onSyncFrame:throw 救回）、uploadFrame 抛错/reject 留痕、零帧时官方 reconnect 兜底、连续 3 次 SDK 内部 undefined 上传失败判定帧通道不可用（103 项）
- `team-rank-sim.js` — 组队榜按组累计、同局幂等、客户端缺 memberProfiles 时回查 players 补昵称、默认昵称不覆盖真实昵称（21 项）
- `profile-restore-sim.js` — 头像昵称数据库恢复：getMyProfile 带回头像昵称 / 冷启动 restoreProfile 注入 / trySilent 不覆盖 / 主动授权覆盖 / 授权按钮常驻不重建（一次点击）/ 建房 needUserInfo:false（29 项）
- `score-split-sim.js` — 单人/组队战绩口径分离 + 未授权默认身份：单人局不动 coop 字段、组队局不动个人最高分、词云照常累计、默认昵称不覆盖真名/可写进空档案、结算页状态与组队本局词云合并（28 项）
- `layout-adaptive-sim.js` — 自适应布局：逻辑高度按设备算（不再写死 844）/ 按宽度铺满无黑边 / 矮屏钳到 720 且按高度适配 / 棋盘尺寸随剩余高度变化 / 方向键 ↑↓ 竖椭圆、←→ 横椭圆（热区宽高比验证）/ 暂停与重置和 ↑ 同中心线 + 与棋盘两边对齐 / 立体键帽 / 诊断条仅异常显示（31 项）
- `cloud-sync-sim.js` — 云端定帧通道：room.start 直接写定帧基准 / probe 预热与开局通告 / 立即 push 上行 / 连点逐帧顺延 / delay 只能 1~3（1 是安全下限）/ 帧号服务端分配 / 开帧不等 begin（begin 全失败也能开局）/ 连续轮询 / 回合号以服务端为准 / 结算页不重开已结束回合 / 强制云端（transportForced）保证两端同通道 / 旧版云函数协议协商 / 两端确定性一致（86 项）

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
