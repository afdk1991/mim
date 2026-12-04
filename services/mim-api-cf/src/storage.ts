/**
 * 媒体存储抽象（阶段 5：R2 就绪前的诚实兜底）。
 *
 * 设计口径：
 *   - 路由层只依赖 `StorageAdapter` 契约，不感知底层是 R2 / S3 / 本地磁盘；
 *   - `MIM_R2` 绑定缺失时返回「不可用适配器」：预签名方法显式抛 503，绝不伪造外部 URL；
 *   - 绑定名不登记进 `types.ts`（当前无写权限，写进 wrangler.toml 会部署失败），
 *     这里按未知键记录做可选读取，后续接入 R2 时只需补真实适配器实现。
 */

import { AppError } from '@mim/core-domain'; // 统一业务异常：存储未接入映射 503
import type { AppEnv } from './types.js'; // 上下文类型（复用 Bindings 定义）

/** 预签名上传结果：直传地址 + 需携带的请求头 + 有效期秒数 */
export interface PresignPutResult {
  url: string; // 客户端直传 PUT 地址
  headers: Record<string, string>; // 直传必须携带的请求头（Content-Type 等）
  expires_in: number; // 签名有效期（秒）
} // 预签名上传结果类型结束

/** 预签名下载结果：短时签名地址 + 有效期秒数 */
export interface PresignGetResult {
  url: string; // 短时签名下载地址
  expires_in: number; // 签名有效期（秒）
} // 预签名下载结果类型结束

/** 对象元信息：命中返回大小与 MIME，未命中返回 null */
export interface ObjectHead {
  size: number; // 对象字节数
  contentType: string; // 对象 MIME 类型
} // 对象元信息类型结束

/** 存储适配器契约：R2 / S3 / 本地三套实现共用同一形状，路由层只面向本接口编程 */
export interface StorageAdapter {
  /** 签发上传预签名：返回直传地址、请求头与有效期 */
  presignPut(key: string, contentType: string): Promise<PresignPutResult>;
  /** 签发下载预签名：返回短时签名地址与有效期 */
  presignGet(key: string): Promise<PresignGetResult>;
  /** 探测对象存在性：命中返回元信息，未命中返回 null */
  head(key: string): Promise<ObjectHead | null>;
} // 存储适配器契约结束

/** 读取可选绑定：`MIM_R2` 未登记进 types.ts，按未知键记录取，避免类型面漂移 */
function readR2Binding(env: AppEnv['Bindings']): unknown {
  return (env as Record<string, unknown>).MIM_R2; // 绑定可能是 D1/R2 句柄或空串，统一按 unknown 收
} // 读取可选绑定函数结束

/** R2 绑定是否挂载：未配置 / 空串 / null 都视为不可用，读路径据此回 404、写路径回 503 */
export function storageAvailable(env: AppEnv['Bindings']): boolean {
  const binding = readR2Binding(env); // 取原始绑定值
  return binding !== null && binding !== undefined && binding !== ''; // 空绑定不算接入
} // 可用性判定函数结束

/** 不可用适配器：所有出站能力都显式失败，不返回伪造地址、不假装对象已落桶 */
const unavailableAdapter: StorageAdapter = {
  // 存储未接入：503 诚实失败，details 带对象键便于排障
  async presignPut(key: string): Promise<PresignPutResult> {
    throw new AppError('STORAGE_NOT_CONFIGURED', '对象存储未接入（R2 令牌缺写权限）', { key });
  }, // 上传预签名兜底方法结束
  // 下载签名同样依赖存储：未接入时显式失败，上层再归一为 404 避免泄漏对象存在性
  async presignGet(key: string): Promise<PresignGetResult> {
    throw new AppError('STORAGE_NOT_CONFIGURED', '对象存储未接入（R2 令牌缺读权限）', { key });
  }, // 下载预签名兜底方法结束
  // 不可用环境下对象一律视为不存在：返回 null 而非抛错，避免 HEAD 探测把 503 泄漏给匿名读路径
  async head(_key: string): Promise<ObjectHead | null> {
    return null;
  }, // 对象探测兜底方法结束
}; // 不可用适配器对象结束

/** 按环境绑定取适配器；绑定缺失时返回不可用适配器（503 / 404 兜底，不伪造产物） */
export function storageFor(env: AppEnv['Bindings']): StorageAdapter {
  // 预留分支：R2 绑定接入后在此返回真实适配器（签名直传 / 回源 / 元信息探测）；
  // 当前阶段即使绑定存在也先回落不可用兜底，确保契约先行、不提前承诺未实现能力。
  if (storageAvailable(env)) {
    return unavailableAdapter;
  } // 绑定不可用分支结束
  return unavailableAdapter; // 缺绑定：统一走不可用适配器
} // 适配器选择函数结束
