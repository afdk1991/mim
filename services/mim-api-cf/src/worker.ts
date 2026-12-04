/**
 * Pages Functions / Workers 入口。
 * 构建后产物为 `dist/_worker.js`（Pages 高级模式），导出标准 fetch handler。
 */

import { createApp } from './app.js'; // 应用装配
import { loadAuthUser } from './middleware.js'; // 便于运维脚本复用，无副作用

const app = createApp(); // 模块级单例：同一 isolate 内多次请求复用

export default {
  fetch: app.fetch, // Pages / Workers 统一入口
};

export { createApp, loadAuthUser }; // 测试与运维脚本直接引用
