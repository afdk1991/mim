// 引入 useState / useEffect / useRef：维护登录表单状态、消费第三方回调参数，并防止票据被重复兑换
import { useEffect, useRef, useState } from 'react';
// 引入 FormEvent 类型：为表单提交处理函数的入参做类型标注
import type { FormEvent, KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
// 引入 t 函数：按当前 locale 从 i18n 词条表取文案
import { t } from '@mim/i18n';
// 引入 Locale 类型：把语言取值约束为 'zh-CN' | 'en-US'
import type { Locale } from '@mim/i18n';
// 引入接口客户端、错误文案翻译器、会话持久化工具
import { api, errorText, setSession } from '../api';
// 字段级就地校验纯函数：手机号 / 邮箱 / 口令 / 验证码规则独立成模块，可单测
import { validateCode, validateIdentifier, validatePassword, validatePasswordConfirm } from '../lib/auth-validators';
// 引入登录相关类型：登录结果、身份提供方、账号区域、第三方提供方、验证码状态/题目/票据
import type {
  CaptchaIssue,
  CaptchaScene,
  CaptchaTicket,
  LoginResult,
  OAuthProviderInfo,
  Provider,
  Region,
  SecurityStatus,
} from '../api';

/** 滑动拼图可拖动区间：与后端 SLIDER_WIDTH=300、缺口宽 42 对齐 */
const SLIDER_TRACK_WIDTH = 300;
const SLIDER_GAP_SIZE = 42; // 常量 SLIDER_GAP_SIZE：保存固定配置或一次性派生值

/** 从地址栏移除 OAuth 回传参数：票据与错误码都只消费一次，刷新不应重放 */
function clearOAuthParams(): void {
  const url = new URL(window.location.href); // 当前地址
  for (const key of ['oauth_ticket', 'oauth_error', 'return_to']) url.searchParams.delete(key); // 逐个删除
  window.history.replaceState(null, '', url.pathname + url.search + url.hash); // 原地替换，不新增历史
} // clearOAuthParams 结束

/** 把后端 OAuth 错误码翻译成当前语言的可读提示 */
function oauthErrorText(locale: Locale, code: string): string {
  const table: Record<string, [string, string]> = { // [中文, 英文]
    AUTH_OAUTH_NOT_CONFIGURED: ['该第三方登录尚未在本部署配置，请联系管理员', 'This provider is not configured on this deployment.'],
    AUTH_OAUTH_STATE_INVALID: ['授权链接已过期或被重复使用，请重新发起', 'The authorization link expired. Please start again.'],
    AUTH_OAUTH_DENIED: ['已取消第三方授权', 'Authorization was cancelled.'],
    AUTH_OAUTH_EXCHANGE_FAILED: ['第三方平台返回异常，请稍后重试', 'The provider returned an error. Please retry.'],
    AUTH_OAUTH_ALREADY_BOUND: ['该第三方账号已绑定到其他 Mim 账号', 'This third-party account is linked to another Mim account.'],
    AUTH_OAUTH_LAST_METHOD: ['至少需要保留一种登录方式', 'Keep at least one sign-in method.'],
    AUTH_OAUTH_TICKET_INVALID: ['登录票据已失效，请重新登录', 'The sign-in ticket is invalid. Please sign in again.'],
    // 全站注册关闭：第三方登录只服务于已绑定账号，未绑定时必须引导先登录再绑定
    AUTH_REGISTER_DISABLED: ['该第三方账号尚未绑定 Mim 账号；请先用手机号或邮箱登录，再到「账号」页完成绑定', 'This third-party account is not linked to a Mim account. Sign in with phone or email first, then link it from your account page.'],
  }; // 映射表结束
  const pair = table[code]; // 命中映射
  if (!pair) return code; // 未知码原样显示，便于排障
  return locale === 'en-US' ? pair[1] : pair[0]; // 按语言取一侧
} // oauthErrorText 结束

// 组件对外契约：登录成功后把结果回调给上层
interface Props {
  // 回调函数：携带用户信息与令牌，由上层切换为已登录视图
  onLogin: (result: LoginResult) => void;
  // 内嵌模式：true 时去掉整屏最小高度与渐变背景，便于嵌入主布局内容区（默认 false 整屏展示）
  embedded?: boolean;
  // 按需登录提示：required 为访问收费功能的登录说明，expired 为登录态失效后的重登说明，null 不展示
  notice?: 'required' | 'expired' | null;
} // 代码块结束

// 登录页组件：同时支持「密码登录」与「验证码登录」两种模式，并作为按需登录的统一入口（整屏或内嵌）
export function Login({ onLogin, embedded = false, notice = null }: Props) {
  // 本页语言状态，默认简体中文；顶部按钮可在中英之间切换
  const [locale, setLocale] = useState<Locale>('zh-CN');
  // 账号区域状态，默认中国区；决定账号标识用手机号还是邮箱
  const [region, setRegion] = useState<Region>('cn');
  // 登录方式状态，默认密码登录；验证码模式需先发送验证码。
  // 2026-11-16 起注册改为服务端开关（MIM_REGISTRATION_ENABLED）：register 分段仅在
  // /auth/channels 上报 register=true 时出现，关闭态不显示入口（后端仍以 403 兜底）。
  const [mode, setMode] = useState<'password' | 'code' | 'register'>('password');
  // 账号标识输入值：中国区为手机号，Global 区为邮箱
  const [identifier, setIdentifier] = useState('');
  // 密码输入值，密码登录使用
  const [password, setPassword] = useState('');
  // 验证码输入值，仅在验证码登录模式下参与提交
  const [code, setCode] = useState('');
  // 注册确认口令：纯前端一致性核对，后端不重复接收确认字段
  const [confirmPassword, setConfirmPassword] = useState('');
  // 验证码题目加载失败标记：就近给重试入口，不静默成空白面板
  const [captchaError, setCaptchaError] = useState<string | null>(null);
  // 开发态验证码回显：后端在非生产环境直接返回验证码，便于本地联调
  const [devCode, setDevCode] = useState<string | null>(null);
  // 请求进行中标记：用于禁用按钮，防止重复发送验证码或重复登录
  const [busy, setBusy] = useState(false);
  // 错误提示：null 表示无错误，有值时在表单下方以红字展示
  const [error, setError] = useState<string | null>(null);
  // 字段级就地校验错误：key 为账号 / 密码 / 验证码，空串表示通过；失焦首判、键入复校、提交兜底
  const [fieldErrors, setFieldErrors] = useState<{ identifier?: string; password?: string; code?: string; confirm?: string }>({});
  // 部署可用登录方式：用于在验证码通道未配置时给出明确提示，避免用户反复触发 503
  const [channels, setChannels] = useState<{ sms: boolean; email: boolean; password: boolean; register: boolean } | null>(null);
  // 第三方登录提供方清单：含未配置凭证的项，前端据此置灰而不是隐藏
  const [oauthProviders, setOauthProviders] = useState<OAuthProviderInfo[]>([]);
  // 正在跳转的第三方提供方：只禁用被点击的那一个，允许用户改点别家
  const [oauthBusy, setOauthBusy] = useState<string | null>(null);
  // 第三方回调错误码：由 ?oauth_error= 带回，展示为可读文案
  const [oauthError, setOauthError] = useState<string | null>(null);
  // 票据只消费一次：开发环境 StrictMode 会让挂载 effect 跑两遍，重复兑换必然 401
  const oauthHandled = useRef(false);
  // ===== 验证码闭环：按 security/status 下发的 mode 渲染 image / slider / 第三方 SDK；off 零影响 =====
  const [security, setSecurity] = useState<SecurityStatus | null>(null); // 安全能力状态
  const [issue, setIssue] = useState<CaptchaIssue | null>(null); // 当前场景题目
  const [captchaCode, setCaptchaCode] = useState(''); // image 图形答案
  const [sliderX, setSliderX] = useState<number | null>(null); // slider 拼图落点 x（px）
  const [sliderDragging, setSliderDragging] = useState(false); // slider 拖拽中标记
  const dragStartX = useRef(0); // 拖拽起点指针位置
  const dragOffset = useRef(0); // 拖拽起点对应的拼图偏移
  // 第三方 SDK 票据：tencent 用 ticket/randstr；geetest4 用 lot_number 四元组
  const [ticket, setTicket] = useState('');
  const [randstr, setRandstr] = useState(''); // 赋值：更新变量 const 的取值
  const [lotNumber, setLotNumber] = useState(''); // 赋值：更新变量 const 的取值
  const [captchaOutput, setCaptchaOutput] = useState(''); // 赋值：更新变量 const 的取值
  const [passToken, setPassToken] = useState(''); // 赋值：更新变量 const 的取值
  const [genTime, setGenTime] = useState(''); // 赋值：更新变量 const 的取值

  // 当前验证码场景：注册分段用 register，其余登录方式用 login
  const captchaScene: CaptchaScene = mode === 'register' ? 'register' : 'login';
  const captchaMode = security?.captcha.mode ?? 'off'; // 常量 captchaMode：保存固定配置或一次性派生值
  const captchaRequired = Boolean(security && security.captcha_required && captchaMode !== 'off'); // 常量 captchaRequired：保存固定配置或一次性派生值
  // 第三方模式凭证未配置时隐藏而不是报错；后端缺凭证会 503，前端按 providers 兜底不渲染
  const thirdPartyReady =
    captchaMode === 'tencent' ? Boolean(security?.captcha.providers.tencent)
    : captchaMode === 'geetest4' ? Boolean(security?.captcha.providers.geetest4)
    : false;
  const captchaVisible = captchaRequired && (captchaMode !== 'tencent' && captchaMode !== 'geetest4' || thirdPartyReady); // 常量 captchaVisible：保存固定配置或一次性派生值

  // 挂载时查安全能力状态；离线 / 接口异常回落 null，等价 off 模式，不打断登录
  useEffect(() => {
    let alive = true; // 可变变量 alive：运行过程中会被重新赋值
    api.securityStatus()
      .then((status) => { if (alive) setSecurity(status); })
      .catch(() => { if (alive) setSecurity(null); });
    return () => { alive = false; }; // 返回当前函数的处理结果
  }, []);

  // 场景切换或强制状态变化时重新签发题目；一次性消费，失败回落 off 不阻塞主流程
  useEffect(() => {
    if (!captchaRequired) { setIssue(null); return; } // 条件分支：按判断结果选择后续处理路径
    let alive = true; // 可变变量 alive：运行过程中会被重新赋值
    api.captcha(captchaScene)
      .then((item) => {
        if (!alive) return; // 条件分支：按判断结果选择后续处理路径
        setIssue(item);
        setCaptchaError(null); // 题目拉取成功：清掉旧失败标记
        setCaptchaCode('');
        setSliderX(null);
        setTicket(''); setRandstr(''); setLotNumber(''); setCaptchaOutput(''); setPassToken(''); setGenTime('');
      }) // 代码块结束
      .catch(() => {
        if (alive) {
          setIssue(null);
          setSecurity(null);
          // 题目加载失败：保留失败标记，面板内给明确重试入口，不静默成空白
          setCaptchaError(locale === 'en-US' ? 'Captcha failed to load. Tap retry.' : '验证码题目加载失败，请点击重试。');
        }
      });
    return () => { alive = false; }; // 返回当前函数的处理结果
  }, [captchaScene, captchaRequired]);

  /** 刷新验证码：image 换一张 SVG，slider 换一题拼图；第三方 SDK 重新拉起由其自身回调覆盖 */
  async function refreshCaptcha() {
    try { // 异常捕获起点：包裹可能抛出错误的操作
      const item = await api.captcha(captchaScene); // 常量 item：保存固定配置或一次性派生值
      setIssue(item);
      setCaptchaError(null); // 重试成功：清掉失败标记
      setCaptchaCode('');
      setSliderX(null);
    } catch (err) {
      // 重试仍失败：就近挂到验证码面板错误位，不冲掉表单其他错误
      setCaptchaError(errorText(locale, err));
    } // 代码块结束
  } // 代码块结束

  /** 按当前 mode 组装提交票据；off / 未强制时返回空对象，不携带任何验证码字段 */
  function buildCaptchaTicket(): CaptchaTicket {
    if (!captchaVisible || !issue) return {}; // 条件分支：按判断结果选择后续处理路径
    switch (captchaMode) { // 执行当前业务步骤
      case 'image': return { captcha_id: issue.id, captcha_code: captchaCode.trim() }; // switch 分支取值：命中后执行对应处理
      case 'slider': return { captcha_id: issue.id, slider_x: sliderX ?? undefined }; // switch 分支取值：命中后执行对应处理
      case 'tencent': return { ticket, randstr }; // switch 分支取值：命中后执行对应处理
      case 'geetest4': return { lot_number: lotNumber, captcha_output: captchaOutput, pass_token: passToken, gen_time: genTime }; // switch 分支取值：命中后执行对应处理
      default: return {};
    } // 代码块结束
  } // 代码块结束

  /** 提交前校验验证码是否已完成；off / 未强制恒为 true，不打断 0.0.9 现网登录 */
  function captchaReady(): boolean {
    if (!captchaVisible) return true; // 条件分支：按判断结果选择后续处理路径
    switch (captchaMode) { // 执行当前业务步骤
      case 'image': return Boolean(issue?.id && captchaCode.trim()); // switch 分支取值：命中后执行对应处理
      case 'slider': return sliderX !== null; // switch 分支取值：命中后执行对应处理
      case 'tencent': return Boolean(ticket && randstr); // switch 分支取值：命中后执行对应处理
      case 'geetest4': return Boolean(lotNumber && captchaOutput && passToken && genTime); // switch 分支取值：命中后执行对应处理
      default: return true;
    } // 代码块结束
  } // 代码块结束

  // ===== 滑动拼图拖拽：记录指针偏移作为 slider_x，提交时回传后端容差校验 =====
  function onSliderDown(event: ReactPointerEvent<HTMLButtonElement>) {
    if (!issue?.slider) return; // 条件分支：按判断结果选择后续处理路径
    dragStartX.current = event.clientX;
    dragOffset.current = sliderX ?? 0;
    setSliderDragging(true);
    event.currentTarget.setPointerCapture(event.pointerId);
  } // 代码块结束
  function onSliderMove(event: ReactPointerEvent<HTMLButtonElement>) { // 函数 onSliderMove：封装一段可复用的处理逻辑
    if (!sliderDragging) return; // 条件分支：按判断结果选择后续处理路径
    const next = Math.min(SLIDER_TRACK_WIDTH - SLIDER_GAP_SIZE, Math.max(0, dragOffset.current + (event.clientX - dragStartX.current))); // 常量 next：保存固定配置或一次性派生值
    setSliderX(next);
  } // 代码块结束
  function onSliderUp() { // 函数 onSliderUp：封装一段可复用的处理逻辑
    setSliderDragging(false);
  } // 代码块结束
  // 键盘无障碍拖动：左右方向键平移拼图，Shift 加速；读屏器按 slider 角色读取当前落点
  function onSliderKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>) {
    if (!issue?.slider) return; // 无题目不响应
    const step = event.shiftKey ? 10 : 2; // 普通 2px、Shift 10px 步进
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return; // 仅响应方向键
    event.preventDefault(); // 阻止页面随方向键滚动
    const delta = event.key === 'ArrowRight' ? step : -step;
    setSliderX((prev) => Math.min(SLIDER_TRACK_WIDTH - SLIDER_GAP_SIZE, Math.max(0, (prev ?? 0) + delta)));
  } // 键盘拖动结束

  /** 渲染验证码交互区：按 mode 切换图形 / 拼图 / 第三方 SDK 占位；off 或未配置不输出任何节点 */
  function renderCaptchaPanel() {
    const zh = locale !== 'en-US'; // 常量 zh：保存固定配置或一次性派生值
    if (!captchaRequired) return null; // 未强制校验：不输出节点
    // 第三方模式凭证未披露齐备：降级给出可读提示，不把整块藏成空白，引导改用密码登录
    if ((captchaMode === 'tencent' || captchaMode === 'geetest4') && !thirdPartyReady) {
      return (
        <div className="login-captcha thirdparty-captcha">
          <p className="hint">{zh ? '第三方验证码组件暂未就绪，请稍后重试或改用密码登录。' : 'Third-party captcha is not ready yet. Please try again later or sign in with a password.'}</p>
        </div>
      );
    }
    if (!captchaVisible) return null; // 条件分支：按判断结果选择后续处理路径
    // 题目拉取失败：就近展示错误 + 重试入口，重新签发题目
    if (captchaError) {
      return (
        <div className="login-captcha">
          <p className="chat-error" role="alert">{captchaError}</p>
          <button type="button" className="btn ghost" onClick={() => void refreshCaptcha()}>{zh ? '重试' : 'Retry'}</button>
        </div>
      );
    }

    if (captchaMode === 'image') { // 条件分支：按判断结果选择后续处理路径
      return ( // 返回当前函数的处理结果
        <div className="login-captcha">{/* 执行当前业务步骤 */}
          {issue?.svg ? (
            <span className="login-captcha-image" dangerouslySetInnerHTML={{ __html: issue.svg }} />
          ) : null}
          <input
            value={captchaCode}
            onChange={(event) => setCaptchaCode(event.target.value)}
            placeholder={zh ? '图形验证码' : 'Image code'}
            maxLength={10}
            autoComplete="off"
          />
          <button type="button" className="btn ghost" onClick={() => void refreshCaptcha()}>{/* 执行当前业务步骤 */}
            {zh ? '换一张' : 'Refresh'}
          </button>
        </div>
      ); // 执行当前业务步骤
    } // 代码块结束

    if (captchaMode === 'slider') { // 条件分支：按判断结果选择后续处理路径
      const slider = issue?.slider; // 常量 slider：保存固定配置或一次性派生值
      return ( // 返回当前函数的处理结果
        <div className="login-captcha slider-captcha">{/* 执行当前业务步骤 */}
          <div className="slider-track" style={{ height: SLIDER_GAP_SIZE }}>{/* 执行当前业务步骤 */}
            {slider?.background ? (
              <span className="slider-bg" dangerouslySetInnerHTML={{ __html: slider.background }} />
            ) : null}
            {slider ? (
              <button
                type="button" // 赋值：更新变量 type 的取值
                className="slider-piece"
                style={{ top: slider.gap.y, left: sliderX ?? 0, width: slider.gap.width, height: slider.gap.height }}
                onPointerDown={onSliderDown}
                onPointerMove={onSliderMove}
                onPointerUp={onSliderUp}
                onPointerCancel={onSliderUp}
                onKeyDown={onSliderKeyDown}
                role="slider"
                aria-label={zh ? '拖动拼图完成验证' : 'Drag the puzzle piece to verify'}
                aria-orientation="horizontal"
                aria-valuemin={0}
                aria-valuemax={SLIDER_TRACK_WIDTH - SLIDER_GAP_SIZE}
                aria-valuenow={sliderX ?? 0}
              />
            ) : null}
          </div>
          <button type="button" className="btn ghost" onClick={() => void refreshCaptcha()}>{/* 执行当前业务步骤 */}
            {zh ? '刷新拼图' : 'Refresh puzzle'}
          </button>
        </div>
      ); // 执行当前业务步骤
    } // 代码块结束

    // tencent / geetest4：凭证已由后端 providers 披露为齐备。
    // 真实接入时在此挂载 TCaptcha / 极验 4.0 JS 组件，回调把票据写回上方 state；
    // 0.0.9 部署默认未配置第三方密钥，该分支不会渲染（providers=false 时整块隐藏）。
    return (
      <div className="login-captcha thirdparty-captcha">{/* 执行当前业务步骤 */}
        <p className="hint">{/* 执行当前业务步骤 */}
          {captchaMode === 'tencent'
            ? zh ? '腾讯验证码组件待加载完成后在此弹出。' : 'Tencent captcha widget will mount here.'
            : zh ? '极验验证码组件待加载完成后在此弹出。' : 'GeeTest v4 widget will mount here.'}
        </p>
      </div>
    ); // 执行当前业务步骤
  } // 代码块结束

  // 挂载时查一次通道能力；失败静默降级，不阻塞登录主流程
  useEffect(() => {
    api.authChannels().then(setChannels).catch(() => setChannels(null));
  }, []);

  // 区域变化时重新拉提供方清单：中国区与海外区可用项不同
  useEffect(() => {
    api.oauthProviders(region).then((result) => setOauthProviders(result.providers)).catch(() => setOauthProviders([]));
  }, [region]);

  // 挂载时消费第三方回调参数：票据换会话 / 错误码展示；处理完立即从地址栏移除，避免刷新重放
  useEffect(() => {
    const params = new URLSearchParams(window.location.search); // 常量 params：保存固定配置或一次性派生值
    const errorCode = params.get('oauth_error'); // 常量 errorCode：保存固定配置或一次性派生值
    const ticket = params.get('oauth_ticket'); // 常量 ticket：保存固定配置或一次性派生值
    if (errorCode) { // 条件分支：按判断结果选择后续处理路径
      setOauthError(errorCode); // 展示失败原因（如 AUTH_OAUTH_STATE_INVALID）
      clearOAuthParams(); // 清掉参数，刷新不再提示
      return; // 错误优先，不再尝试兑换
    } // 代码块结束
    if (!ticket || oauthHandled.current) return; // 无票据或已处理
    oauthHandled.current = true; // 标记已消费，防止重复兑换
    setBusy(true); // 兑换期间禁用提交
    api.oauthExchange(ticket)
      .then((result) => {
        setSession(result); // 写入本地会话
        clearOAuthParams(); // 清理地址栏
        onLogin(result); // 切换为已登录视图
      }) // 代码块结束
      .catch((err) => setOauthError(errorText(locale, err))) // 票据过期等失败提示
      .finally(() => setBusy(false)); // 恢复按钮
  }, []);

  // 由区域推导身份提供方：中国区走手机号，Global 区走邮箱
  const provider: Provider = region === 'cn' ? 'phone' : 'email';
  // 第三方登录：只保留本部署真正配置好凭证的提供方；全部未配置时整块不渲染、不占位
  const usableOAuth = oauthProviders.filter((item) => (item.region === 'both' || item.region === region) && item.configured);
  // 账号输入框标题：随提供方在「手机号 / 邮箱」文案之间切换
  const identifierLabel = provider === 'phone' ? t(locale, 'auth.phone') : t(locale, 'auth.email');
  // 登录提示文案：只有「登录态失效」一种提示，旧的功能门禁提示已移除
  const gateText = notice // 有提示才计算文案
    ? (locale === 'en-US' ? 'Your session has expired. Please sign in again.' : '登录状态已失效，请重新登录。') // 失效态：登录后又被令牌失效踢回，明确要求重新登录
    : ''; // 无提示时为空串，JSX 条件渲染不输出节点

  // 切换区域：整体清空已填内容，避免手机号被当作邮箱提交
  function switchRegion(next: Region) {    // 写入目标区域
    setRegion(next);
    // 清空账号标识，因为两种区域的标识格式完全不同
    setIdentifier('');
    // 清空密码，避免沿用上一区域输入的凭证
    setPassword('');
    // 清空确认口令，避免与新口令残留不一致
    setConfirmPassword('');
    // 清空验证码，旧验证码对新区域无效
    setCode('');
    // 清空开发态验证码回显
    setDevCode(null);
    // 清空旧错误提示，避免误导用户
    setError(null);
    // 区域切换后两种标识格式不同，连带清掉字段级错误
    setFieldErrors({});
  } // 代码块结束

  // 切换登录方式：清空两种凭证，防止残留值被误提交
  function switchMode(next: 'password' | 'code' | 'register') {
    // 写入目标登录方式
    setMode(next);
    // 清空验证码，切回密码模式后不再复用
    setCode('');
    // 清空密码，切到验证码模式后不再复用
    setPassword('');
    // 清空确认口令，随口令一起复位
    setConfirmPassword('');
    // 清空开发态验证码回显
    setDevCode(null);
    // 清空旧错误提示
    setError(null);
    // 方式切换后凭证字段不同，连带清掉字段级错误
    setFieldErrors({});
  } // 代码块结束

  // 发起第三方授权：先向后端要授权地址，再整页跳转到提供方
  async function startOAuth(providerId: string) {
    if (oauthBusy) return; // 已有跳转在途，忽略重复点击
    setOauthError(null); // 清空旧错误
    setOauthBusy(providerId); // 只禁用被点的按钮
    try { // 异常捕获起点：包裹可能抛出错误的操作
      // 由后端生成 state / PKCE 并记录，前端只负责跳转
      const result = await api.oauthAuthorize(providerId, { region, mode: 'login', return_to: '/account' });
      window.location.assign(result.authorization_url); // 交给浏览器完成授权页
    } catch (err) {
      // 未配置凭证、网络异常等在这里暴露
      setOauthError(errorText(locale, err));
      setOauthBusy(null); // 失败后恢复可点
    } // try 结束
  } // startOAuth 结束

  // 发送验证码：由验证码模式下的「发送验证码」按钮触发
  async function sendCode() {
    // 进入请求中状态，按钮随即被禁用
    setBusy(true);
    // 请求前清空旧错误，保证提示与本次请求对应
    setError(null);
    try { // 异常捕获起点：包裹可能抛出错误的操作
      // 调用后端下发验证码；trim 去掉首尾空格以通过服务端格式校验
      // 发码链路后端只消费图形验证码字段；slider / 第三方票据在登录 / 注册提交时随主请求携带
      const imageTicket = captchaMode === 'image' && issue?.id
        ? { id: issue.id, code: captchaCode.trim() }
        : undefined;
      const result = await api.requestCode(region, provider, identifier.trim(), imageTicket); // 常量 result：保存固定配置或一次性派生值
      // 保存后端返回的开发态验证码；生产环境一般为 null 不展示
      setDevCode(result.dev_code);
      // 图形验证码一次性使用，发送后立即换一张
      if (captchaMode === 'image') {
        setCaptchaCode('');
        await refreshCaptcha(); // 异步等待：挂起至 Promise 落定后再继续
      } // 代码块结束
    } catch (err) {
      // 把后端或网络异常翻译成当前语言的提示文案
      setError(errorText(locale, err));
    } finally {
      // 无论成功失败都解除按钮禁用，允许重试
      setBusy(false);
    } // 代码块结束
  } // 代码块结束

  // 字段级校验规则抽取在纯函数模块 ../lib/auth-validators，便于独立单测；本视图只负责失焦 / 键入 / 提交三态触发与错误就近展示

  // 表单提交：按当前模式走密码登录或验证码登录
  async function submit(event: FormEvent) {
    // 阻止浏览器默认提交导致的整页刷新
    event.preventDefault();
    // 前端就地校验兜底：按当前模式校验账号 / 密码 / 验证码，命中错误就近展示并中断提交，不清空已填内容
    const nextFieldErrors = {
      identifier: validateIdentifier(provider, identifier, locale), // 账号标识
      password: mode !== 'code' ? validatePassword(mode, password, locale) : undefined, // 非验证码方式才校验口令
      code: mode === 'code' ? validateCode(code, locale) : undefined, // 验证码方式才校验验证码
      confirm: mode === 'register' ? validatePasswordConfirm(password, confirmPassword, locale) : undefined, // 注册才校验确认口令一致性
    };
    setFieldErrors(nextFieldErrors); // 写入字段级错误
    if (nextFieldErrors.identifier || nextFieldErrors.password || nextFieldErrors.code || nextFieldErrors.confirm) return; // 有错误：不发起请求
    // 验证码未完成时阻断提交，避免把空票据发给后端
    if (!captchaReady()) {
      setError(locale === 'en-US' ? 'Please complete the security verification.' : '请先完成安全验证。');
      return; // 返回当前函数的处理结果
    } // 代码块结束
    // 标记请求中，提交按钮变灰并显示加载文案
    setBusy(true);
    // 提交前清空旧错误
    setError(null);
    // 按当前 mode 组装票据；off / 未强制时为空对象，不携带任何验证码字段
    const ticketPayload = buildCaptchaTicket();
    try { // 异常捕获起点：包裹可能抛出错误的操作
      // 按当前 mode 发起请求（注册开关打开时才有 register 分段）：
      // 注册 → 建号并自动登录；密码 / 验证码 → 换取会话。三者返回同一 LoginResult。
      const result = mode === 'register'
        // 注册：区域 + 账号标识 + 口令，后端校验后按与后台建号相同的 Mim ID 规则建号
        ? await api.register({ region, provider, identifier: identifier.trim(), password, ...ticketPayload })
        : mode === 'password'
        // 密码模式：区域 + 账号标识 + 密码换取会话
        ? await api.loginWithPassword({ region, identifier: identifier.trim(), password, ...ticketPayload })
        // 验证码模式：区域 + 提供方 + 账号标识 + 验证码换取会话
        : await api.login({
            // 账号所属区域
            region,
            // 身份提供方：手机号或邮箱
            provider,
            // 账号标识，去空格后提交
            identifier: identifier.trim(),
            // 用户填写的验证码，去空格后提交
            code: code.trim(),
            ...ticketPayload,
          });
      // 把令牌写入本地会话存储，供后续接口自动携带
      setSession(result);
      // 通知上层登录成功，触发视图切换
      onLogin(result);
    } catch (err) {
      // 登录失败时展示可读错误，如验证码错误、账号不存在
      setError(errorText(locale, err));
    } finally {
      // 恢复提交按钮可用状态
      setBusy(false);
    } // 代码块结束
  } // 代码块结束

  // 渲染登录页：整屏独立展示，或以 embedded 模式内嵌到主布局内容区
  return (
    // 登录页外层容器：负责整屏居中与背景；embedded 时仅保留居中能力
    <div className={embedded ? 'auth-wrap embedded' : 'auth-wrap'}>
      {embedded && ( // 内嵌模式补左侧引导区：填充原先的大面积空栏，并与登录卡形成主次
        <section className="auth-intro">
          <p className="auth-intro-kicker">MIM</p>
          <h2 className="auth-intro-title">{locale === 'en-US' ? 'Pick up where you left off' : '登录后继续'}</h2>
          <p className="auth-intro-text">
            {locale === 'en-US'
              ? 'One account covers the community, circles and payments.'
              : '社区、圈子与交易共用同一个账号。'}
          </p>
          <ul className="auth-intro-list">
            <li>{locale === 'en-US' ? 'Posts and comments, with saves and notifications' : '帖子与评论：收藏、追更与消息提醒'}</li>
            <li>{locale === 'en-US' ? 'Circles and updates, with member-only access' : '圈子与动态：成员制社群的完整权限'}</li>
            <li>{locale === 'en-US' ? 'Wallet and orders, with receipts in one place' : '钱包与订单：购买记录和收据一处可查'}</li>
          </ul>
          <p className="auth-intro-foot">
            {locale === 'en-US' ? 'Contact the site administrator if you cannot sign in.' : '如无法登录，请联系站点管理员。'}
          </p>
        </section>
      )}
      <div className="auth-card">{/* 登录卡片：承载标题、切换器与登录表单 */}
        <div className="auth-head">{/* 卡片头部：品牌信息 + 语言切换 */}
          <div>{/* 品牌信息：仅保留应用名（旧定位标语已按用户指令于 2026-11-10 删除） */}
            <h1>{t(locale, 'app.name')}</h1>{/* 应用名，取自 i18n 词条 */}
          </div>{/* 结束品牌信息 */}
          <button
            // 语言切换按钮：普通按钮，避免触发表单提交
            type="button"
            // 幽灵小号按钮样式
            className="btn ghost small"
            // 在 zh-CN 与 en-US 之间取反切换
            onClick={() => setLocale(locale === 'zh-CN' ? 'en-US' : 'zh-CN')}
          >
            {locale === 'zh-CN' ? 'EN' : '中文'}{/* 当前为中文时显示 EN，否则显示「中文」 */}
          </button>{/* 结束语言切换按钮 */}
        </div>{/* 结束卡片头部 */}

        {gateText && <p className="auth-notice" role="status">{gateText}</p>}{/* 全站门禁提示：锁定 / 失效说明 */}

        <div className="segmented">{/* 区域分段控件：中国区 / Global */}
          <button
            // 中国区按钮：普通按钮，避免触发表单提交
            type="button"
            // 当前区域为中国区时加 active 高亮
            className={region === 'cn' ? 'active' : ''}
            // 点击切到中国区并清空已填内容
            onClick={() => switchRegion('cn')}
          >
            中国区{/* 中国区入口文案 */}
          </button>{/* 结束中国区按钮 */}
          <button
            // Global 区按钮：普通按钮，避免触发表单提交
            type="button"
            // 当前区域为 global 时加 active 高亮
            className={region === 'global' ? 'active' : ''}
            // 点击切到海外区并清空已填内容
            onClick={() => switchRegion('global')}
          >
            Global{/* 海外区入口文案 */}
          </button>{/* 结束 Global 区按钮 */}
        </div>{/* 结束区域分段控件 */}

        <div className="segmented">{/* 登录方式分段控件：密码 / 验证码 */}
          <button
            // 密码登录按钮：普通按钮，避免触发表单提交
            type="button"
            // 当前为密码模式时高亮
            className={mode === 'password' ? 'active' : ''}
            // 点击切到密码模式并清空验证码
            onClick={() => switchMode('password')}
          >
            {t(locale, 'auth.modePassword')}{/* 密码模式文案，走 i18n */}
          </button>{/* 结束密码登录按钮 */}
          <button
            // 验证码登录按钮：普通按钮，避免触发表单提交
            type="button"
            // 当前为验证码模式时高亮
            className={mode === 'code' ? 'active' : ''}
            // 点击切到验证码模式并清空密码
            onClick={() => switchMode('code')}
          >
            {t(locale, 'auth.modeCode')}{/* 验证码模式文案，走 i18n */}
          </button>{/* 结束验证码登录按钮 */}
          {channels?.register && ( // 注册分段只在服务端开关打开时出现，关闭态不显示入口
            <button
              // 注册按钮：普通按钮，避免触发表单提交
              type="button"
              // 当前为注册模式时高亮
              className={mode === 'register' ? 'active' : ''}
              // 点击切到注册模式并清空旧凭证
              onClick={() => switchMode('register')}
            >
              {locale === 'en-US' ? 'Sign up' : '注册'}{/* 注册分段文案 */}
            </button>
          )}{/* 结束注册分段按钮 */}
        </div>{/* 结束登录方式分段控件 */}
        {/* 注册入口受服务端开关控制：关闭时明确说明，避免用户继续找入口 */}
        {channels && !channels.register && (
          <p className="hint">{locale === 'en-US' ? 'Registration is currently closed. Sign in with an existing account.' : '注册功能已关闭，请使用已有账号登录。'}</p>
        )}

        <form className="form auth-form" onSubmit={submit}>{/* 登录表单：提交统一由 submit 处理；auth-form 限定下划线输入样式只作用于本页 */}
          <label>{/* 账号输入项：标题随身份提供方变化 */}
            <span>{identifierLabel}</span>{/* 输入框标题：手机号或邮箱 */}
            <input
              // 受控值绑定 identifier
              value={identifier}
              // 每次输入同步回状态；已有字段错误时键入即复校，未报错前不抢跑失焦首判
              onChange={(event) => {
                setIdentifier(event.target.value);
                if (fieldErrors.identifier) setFieldErrors((prev) => ({ ...prev, identifier: validateIdentifier(provider, event.target.value, locale) }));
              }}
              // 失焦首判：离开输入框即做一次就地校验
              onBlur={() => setFieldErrors((prev) => ({ ...prev, identifier: validateIdentifier(provider, identifier, locale) }))}
              // 占位示例：手机号或邮箱格式
              placeholder={provider === 'phone' ? '13800138000' : 'you@example.com'}
              // 提示浏览器按用户名做自动填充
              autoComplete="username"
              // 必填，交给浏览器做基础校验
              required
              // 校验失败就近标注：aria-invalid + 错误段 aria-describedby
              aria-invalid={Boolean(fieldErrors.identifier)}
              aria-describedby={fieldErrors.identifier ? 'auth-error-identifier' : 'auth-form-error'}
            />{/* 账号输入框结束 */}
            {fieldErrors.identifier && <p className="is-error" id="auth-error-identifier" role="alert">{fieldErrors.identifier}</p>}{/* 字段级错误：就近挂在输入框下方 */}
          </label>{/* 结束账号输入项 */}

          {mode !== 'code' ? ( // 密码模式展示密码输入框，验证码模式换成验证码行
            <label>{/* 密码输入项 */}
              <span>{t(locale, 'auth.password')}</span>{/* 标题 */}
              <input
                // 受控值绑定 password
                value={password}
                // 每次输入同步回状态；已有字段错误时键入即复校
                onChange={(event) => {
                  setPassword(event.target.value);
                  if (fieldErrors.password) setFieldErrors((prev) => ({ ...prev, password: validatePassword(mode, event.target.value, locale) }));
                }}
                // 失焦首判
                onBlur={() => setFieldErrors((prev) => ({ ...prev, password: validatePassword(mode, password, locale) }))}
                // 密码类型，输入内容以圆点显示
                type="password"
                // 登录提示填充当前密码；注册时提示浏览器生成新口令
                autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
                // 必填
                required
                // 校验失败就近标注：aria-invalid + 错误段 aria-describedby
                aria-invalid={Boolean(fieldErrors.password)}
                aria-describedby={fieldErrors.password ? 'auth-error-password' : 'auth-form-error'}
              />{/* 密码输入框结束 */}
              {fieldErrors.password && <p className="is-error" id="auth-error-password" role="alert">{fieldErrors.password}</p>}{/* 字段级错误：就近挂在输入框下方 */}
            </label> // 结束密码输入项
          ) : (
            <label>{/* 验证码模式：验证码输入框与发送按钮同行 */}
              <span>{t(locale, 'auth.code')}</span>{/* 验证码标题，走 i18n */}
              <div className="row">{/* 水平排列验证码输入框与发送按钮 */}
                <input
                  // 受控值绑定 code
                  value={code}
                  // 每次输入同步回状态；已有字段错误时键入即复校
                  onChange={(event) => {
                    setCode(event.target.value);
                    if (fieldErrors.code) setFieldErrors((prev) => ({ ...prev, code: validateCode(event.target.value, locale) }));
                  }}
                  // 失焦首判
                  onBlur={() => setFieldErrors((prev) => ({ ...prev, code: validateCode(code, locale) }))}
                  // 六位数字验证码的占位示例
                  placeholder="000000"
                  // 移动端唤起数字键盘
                  inputMode="numeric"
                  // 最多 6 位，与后端校验规则保持一致
                  maxLength={6}
                  // 必填
                  required
                  // 校验失败就近标注：aria-invalid + 错误段 aria-describedby
                  aria-invalid={Boolean(fieldErrors.code)}
                  aria-describedby={fieldErrors.code ? 'auth-error-code' : 'auth-form-error'}
                />{/* 验证码输入框结束 */}
                {fieldErrors.code && <p className="is-error" id="auth-error-code" role="alert">{fieldErrors.code}</p>}{/* 字段级错误：就近挂在输入框下方 */}
                <button
                  // 发送验证码按钮：普通按钮，避免触发表单提交
                  type="button"
                  // 幽灵按钮样式
                  className="btn ghost"
                  // 点击请求下发验证码
                  onClick={sendCode}
                  // 请求中或账号为空时禁用，避免发起无效请求
                  disabled={busy || identifier.trim().length === 0}
                >
                  {t(locale, 'auth.sendCode')}{/* 按钮文案，走 i18n */}
                </button>{/* 结束发送验证码按钮 */}
              </div>{/* 结束验证码行容器 */}
            </label> // 结束验证码输入项
          )}{/* 结束按模式切换凭证输入区 */}

          {mode === 'register' && ( // 注册分段额外要求确认口令，纯前端一致性核对
            <label>{/* 确认密码输入项 */}
              <span>{locale === 'en-US' ? 'Confirm password' : '确认密码'}</span>
              <input
                value={confirmPassword}
                onChange={(event) => {
                  setConfirmPassword(event.target.value);
                  // 已有错误时键入即复校，未报错前不抢跑失焦首判
                  if (fieldErrors.confirm) setFieldErrors((prev) => ({ ...prev, confirm: validatePasswordConfirm(password, event.target.value, locale) }));
                }}
                onBlur={() => setFieldErrors((prev) => ({ ...prev, confirm: validatePasswordConfirm(password, confirmPassword, locale) }))}
                type="password"
                autoComplete="new-password"
                required
                aria-invalid={Boolean(fieldErrors.confirm)}
                aria-describedby={fieldErrors.confirm ? 'auth-error-confirm' : 'auth-form-error'}
              />
              {fieldErrors.confirm && <p className="is-error" id="auth-error-confirm" role="alert">{fieldErrors.confirm}</p>}
            </label>
          )}

          {renderCaptchaPanel()}{/* 验证码交互区：image / slider / 第三方 SDK，off 模式不输出节点 */}

          {devCode && ( // 开发态验证码回显：仅在接口返回 dev_code 时出现
            <p className="dev-code">{/* 开发提示行，便于本地联调读取验证码 */}
              {t(locale, 'auth.codeSent')}: <strong>{devCode}</strong>{/* 「验证码已发送」+ 明文验证码 */}
            </p> // 结束开发提示行
          )}{/* 结束开发态回显 */}

          {error && <p className="error" id="auth-form-error" role="alert">{error}</p>}{/* 错误提示：仅在 error 非空时渲染，role=alert 即时播报 */}
          {oauthError && <p className="error">{oauthErrorText(locale, oauthError)}</p>}{/* 第三方登录错误：回调带回码统一走本地化映射 */}

          {mode === 'code' && channels && !(provider === 'phone' ? channels.sms : channels.email) && ( // 通道未配置时明确引导改用密码登录
            <p className="hint">{locale === 'en-US' ? 'Verification channel is not configured on this deployment. Use password sign-in instead.' : '当前部署未配置该验证码通道，请改用密码登录。'}</p>
          )}{/* 通道提示结束 */}

          <button type="submit" className="btn primary block" disabled={busy}>{/* 提交按钮：请求中禁用 */}
            {busy // 忙碌时显示加载文案，否则按当前模式显示「登录」或「注册」
              ? t(locale, 'common.loading')
              : mode === 'register'
              ? (locale === 'en-US' ? 'Create account' : '注册')
              : t(locale, 'auth.login')}{/* 按钮文案结束 */}
          </button>{/* 结束提交按钮 */}
        </form>{/* 结束登录表单 */}

        {usableOAuth.length > 0 && ( // 第三方登录：只渲染已配置凭证的提供方，未配置时整块不出现
          <div className="oauth-section">{/* 执行当前业务步骤 */}
            <div className="oauth-grid">{/* 等宽按钮行，不再用裸文本分隔线 */}
              {usableOAuth.map((item) => {
                const providerLabel = locale === 'en-US' ? item.label_en : item.label; // 提供方当前语言名
                return (
                <button
                  key={item.id} // 提供方标识唯一
                  type="button" // 不触发表单提交
                  className="btn ghost oauth-btn"
                  aria-label={providerLabel} // 纯圆形钮隐藏文字后，保留可读名称供读屏
                  disabled={oauthBusy !== null} // 已有跳转在途时禁用，避免重复发起
                  onClick={() => void startOAuth(item.id)} // 发起授权并整页跳转
                >
                  <span className="oauth-mark" aria-hidden="true">{providerLabel.slice(0, 1)}</span>
                  <span className="oauth-name">{providerLabel}</span>
                  {oauthBusy === item.id && <span className="oauth-badge">{t(locale, 'common.loading')}</span>}
                </button>
                );
              })}
            </div>
          </div>
        )}{/* 第三方登录区结束 */}
      </div>{/* 结束登录卡片 */}
      {embedded && ( // 内嵌模式补说明块：把登录卡下方的整条空带换成可读内容
        <section className="auth-extras" aria-label={locale === 'en-US' ? 'Sign-in notes' : '登录说明'}>
          <div className="auth-extra">
            <strong>{locale === 'en-US' ? 'Account security' : '账号安全'}</strong>
            <span>
              {locale === 'en-US'
                ? 'Password and one-time code both work; unusual sign-ins ask you to verify again.'
                : '密码与验证码双通道登录，登录态异常时会要求重新验证。'}
            </span>
          </div>
          <div className="auth-extra">
            <strong>{locale === 'en-US' ? 'One account' : '同一账号'}</strong>
            <span>
              {locale === 'en-US'
                ? 'Community, circles and payments share one account and one session.'
                : '社区、圈子与交易共用同一个账号与登录态，无需重复注册。'}
            </span>
          </div>
          <div className="auth-extra">
            <strong>{locale === 'en-US' ? 'Need help' : '需要帮助'}</strong>
            <span>
              {channels?.register
                ? (locale === 'en-US'
                  ? 'Sign up with a phone number or email in this page, then use the same account everywhere.'
                  : '可在本页用手机号或邮箱自助注册，注册后同一账号通用。')
                : (locale === 'en-US'
                  ? 'Registration is closed. Contact the site administrator if you cannot sign in.'
                  : '注册已关闭；无法登录时请联系站点管理员处理。')}
            </span>
          </div>
        </section>
      )}
    </div>
  ); // 执行当前业务步骤
} // 代码块结束
