/**
 * qrcode 模块本地类型声明（仓库未在 web 侧安装 @types/qrcode）。
 * 仅声明前端实际用到的 toString(SVG) 与 toDataURL 两个入口。
 */
declare module 'qrcode' {
  export interface QrCodeOptions {
    type?: 'svg' | 'canvas' | 'png' | 'terminal'; // 执行当前业务步骤
    width?: number; // 执行当前业务步骤
    margin?: number; // 执行当前业务步骤
    color?: { dark?: string; light?: string }; // 执行当前业务步骤
    errorCorrectionLevel?: 'L' | 'M' | 'Q' | 'H'; // 执行当前业务步骤
  } // 代码块结束
  export function toString(text: string, options?: QrCodeOptions): Promise<string>; // 执行当前业务步骤
  export function toDataURL(text: string, options?: QrCodeOptions): Promise<string>; // 执行当前业务步骤
  const QRCode: {
    toString: typeof toString; // 配置成员
    toDataURL: typeof toDataURL; // 配置成员
  }; // 代码块结束
  export default QRCode; // 执行当前业务步骤
} // 代码块结束
