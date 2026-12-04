/** 小工具：原子写、读 JSON、人类可读字节数。 */
import fs from 'node:fs';

export function writeAtomic(file, data) {
  const tmp = `${file}.tmp`; // 常量 tmp：保存固定配置或一次性派生值
  fs.writeFileSync(tmp, typeof data === 'string' ? data : JSON.stringify(data)); // 执行当前业务步骤
  fs.renameSync(tmp, file); // 执行当前业务步骤
} // 代码块结束

export function readJson(file, fallback) {
  try { // 进入尝试块，异常在下方统一捕获
    return JSON.parse(fs.readFileSync(file, 'utf8')); // 返回当前函数的处理结果
  } catch { // 捕获异常并转成本地化提示
    return fallback; // 返回当前函数的处理结果
  } // 代码块结束
} // 代码块结束

export function humanBytes(n) {
  if (n < 1024) return `${n}B`; // 执行当前业务步骤
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`; // 执行当前业务步骤
  return `${(n / 1024 / 1024).toFixed(1)}MB`; // 返回当前函数的处理结果
} // 代码块结束

/** 日志超过上限时轮转一份（sync.log → sync.log.1），避免长期占用磁盘。 */
export function rotateLog(file, maxBytes) {
  try { // 进入尝试块，异常在下方统一捕获
    if (fs.existsSync(file) && fs.statSync(file).size > maxBytes) fs.renameSync(file, `${file}.1`); // 执行当前业务步骤
  } catch { // 捕获异常并转成本地化提示
    /* 轮转失败不阻断采集 */
  }
} // 代码块结束

export function newRunId() {
  return new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14); // 返回当前函数的处理结果
} // 代码块结束

/** 同时写标准输出与「本次运行日志」，run.sh 另有一份 sync.log。 */
export function createLogger(reportDir, runId) {
  const file = `${reportDir}/${runId}.log`; // 常量 file：保存固定配置或一次性派生值
  let stream = null; // 常量 stream：保存固定配置或一次性派生值
  try { // 进入尝试块，异常在下方统一捕获
    stream = fs.createWriteStream(file, { flags: 'a' }); // 执行当前业务步骤
  } catch { // 捕获异常并转成本地化提示
    /* 日志文件不可写时只打标准输出 */
  }
  return { // 组装返回对象
    file,
    log(msg) {
      const line = `${new Date().toISOString()} ${msg}`; // 常量 line：保存固定配置或一次性派生值
      console.log(line); // 执行当前业务步骤
      if (stream) stream.write(`${line}\n`); // 执行当前业务步骤
    }, // 代码块结束
    close() {
      if (stream) stream.end(); // 执行当前业务步骤
    }, // 代码块结束
  }; // 代码块结束
} // 代码块结束

export function pruneRunLogs(reportDir, keep = 30) {
  try { // 进入尝试块，异常在下方统一捕获
    const files = fs // 常量 files：保存固定配置或一次性派生值
      .readdirSync(reportDir) // 执行当前业务步骤
      .filter((f) => f.endsWith('.log')) // 执行当前业务步骤
      .map((f) => `${reportDir}/${f}`) // 执行当前业务步骤
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs); // 执行当前业务步骤
    for (const f of files.slice(keep)) fs.unlinkSync(f); // 执行当前业务步骤
  } catch { // 捕获异常并转成本地化提示
    /* 清理失败忽略 */
  }
} // 代码块结束

/**
 * 防重入：run.lock 记录 pid，进程已死则接管。
 * 每个站点用各自的 stateDir，锁互不影响。
 */
export function acquireLock(stateDir) {
  const lock = `${stateDir}/run.lock`; // 常量 lock：保存固定配置或一次性派生值
  const payload = JSON.stringify({ pid: process.pid, at: new Date().toISOString() }); // 常量 payload：保存固定配置或一次性派生值
  // 循环体：逐项处理集合元素
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try { // 进入尝试块，异常在下方统一捕获
      const fd = fs.openSync(lock, 'wx'); // 常量 fd：保存固定配置或一次性派生值
      fs.writeSync(fd, payload); // 执行当前业务步骤
      fs.closeSync(fd); // 执行当前业务步骤
      return () => {
        try { // 进入尝试块，异常在下方统一捕获
          fs.unlinkSync(lock); // 执行当前业务步骤
        } catch { // 捕获异常并转成本地化提示
          /* 已被清理 */
        }
      }; // 代码块结束
    } catch (e) { // 捕获异常并转成本地化提示
      if (e.code !== 'EEXIST') throw e; // 执行当前业务步骤
      const prev = readJson(lock, null); // 常量 prev：保存固定配置或一次性派生值
      const pid = prev && Number(prev.pid); // 常量 pid：保存固定配置或一次性派生值
      const alive = pid // 常量 alive：保存固定配置或一次性派生值
        ? (() => {
            try { // 进入尝试块，异常在下方统一捕获
              process.kill(pid, 0); // 执行当前业务步骤
              return true; // 返回当前函数的处理结果
            } catch { // 捕获异常并转成本地化提示
              return false; // 返回当前函数的处理结果
            } // 代码块结束
          })() // 执行当前业务步骤
        : false; // 执行当前业务步骤
      if (alive) throw new Error(`已有采集任务在运行（pid=${pid}），本次退出`); // 执行当前业务步骤
      fs.unlinkSync(lock); // 执行当前业务步骤
    } // 代码块结束
  } // 代码块结束
  throw new Error('无法获取 run.lock'); // 执行当前业务步骤
} // 代码块结束
