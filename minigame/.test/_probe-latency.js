/**
 * 兼容旧路径：开局时延探针已迁到 `tools/latency-probe.js`，本文件只做转发。
 *
 * 运行（两种都行）：
 *   node tools/latency-probe.js
 *   node .test/_probe-latency.js
 *
 * 注：文件名以 `_` 开头，回归脚本会跳过它（见 README「五、测试」）。
 */
require('../tools/latency-probe.js');
