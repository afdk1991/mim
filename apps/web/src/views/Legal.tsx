// 合规静态页：隐私政策 / 用户协议 / 退款售后 / 帮助中心四个结构化骨架页
import { navigatePath, baseOf, legalPath } from '../router'; // 站内深链接跳转、挂载前缀与合规深链接生成
import type { LegalKind } from '../router'; // 仅类型导入：合规页子类型
import type { Locale } from '@mim/i18n'; // 仅类型导入：语言枚举
import { EmptyState } from '../empty-state'; // 未配置正文时的空态兜底，避免白屏

/** 单条分节：标题 + 正文段落（段落内可含「待补充：」占位行） */
interface LegalSection {
  heading: string; // 分节标题
  paragraphs: string[]; // 正文段落列表，逐条渲染为 <p>
} // 分节结构结束

/** 单篇合规文档：标题 + 分节骨架；生效日期可选，缺省展示「待补充」 */
interface LegalDoc {
  title: string; // 页面主标题
  sections: LegalSection[]; // 分节列表
  effective_date?: string; // 生效日期（YYYY-MM-DD），退款篇等有明确口径时填写
} // 文档结构结束

/** 四篇文档的结构化骨架：只写通用说明与待确认占位，不编造法律条款承诺 */
const DOCS: Record<LegalKind, LegalDoc> = {
  // 隐私政策：采集 / 使用 / 存储删除 / 用户权利 / 第三方共享 / 联系方式
  privacy: {
    title: '隐私政策', // 页面标题
    sections: [
      {
        heading: '我们收集哪些信息', // 分节标题
        paragraphs: [
          '账号信息：注册或登录时提交的标识信息（用户名、邮箱或手机号等），用于建立与识别账号。', // 采集段：账号标识信息
          '内容信息：你发布的帖子、回复、收藏记录以及上传的图片、视频等媒体内容。', // 采集段：用户发布内容
          '设备与日志信息：访问时间、浏览器类型、IP 地址等基础访问日志，用于安全排查与故障定位。', // 采集段：基础访问日志
          '待补充：<实际采集字段清单、各类信息的采集场景与是否采集设备标识>。', // 未确认项占位，不写成既定承诺
        ], // 段落列表结束
      }, // 分节结束
      {
        heading: '信息如何使用', // 分节标题
        paragraphs: [
          '用于提供社区基础功能、维护账号安全、处理内容举报与排查系统问题。', // 使用段：基础功能与安全排查
          '待补充：<信息是否用于个性化推荐、运营分析，以及对应的口径与范围>。', // 未确认用途占位
        ], // 段落列表结束
      }, // 分节结束
      {
        heading: '存储与删除', // 分节标题
        paragraphs: [
          '数据存储在站点运行所使用的服务器上；账号注销进入冷静期，到期后执行物理删除。', // 存储段：服务器与注销删除口径
          '待补充：<服务器地域、数据备份方式、各类信息的保留期限>。', // 未确认存储口径占位
          '待补充：<注销冷静期天数，以法务复核后的规则为准>。', // 未确认期限占位
        ], // 段落列表结束
      }, // 分节结束
      {
        heading: '你的权利（导出与注销）', // 分节标题
        paragraphs: [
          '你可以在个人中心导出本人数据包；也可以在个人中心申请注销账号，按二次确认流程提交。', // 权利段：导出与注销入口
          '更正、补充个人信息的渠道与响应方式：待补充：<联系方式与处理期限>。', // 未确认权利渠道占位
        ], // 段落列表结束
      }, // 分节结束
      {
        heading: '第三方共享', // 分节标题
        paragraphs: [
          '待补充：<是否向第三方共享个人信息、共享名单、共享目的与各自的数据处理边界>。', // 未确认共享名单占位
          '登录、支付等第三方服务按其各自隐私政策处理；待补充：<接入的第三方服务商清单及链接>。', // 未确认第三方清单占位
        ], // 段落列表结束
      }, // 分节结束
      {
        heading: '联系方式', // 分节标题
        paragraphs: [
          '待补充：<站长联系邮箱或公开反馈渠道，法务复核后填写>。', // 未确认联系方式占位
        ], // 段落列表结束
      }, // 分节结束
    ], // 分节列表结束
  }, // 隐私政策文档结束
  // 用户协议：使用规范 / 内容产权 / 交易权益 / 违规处置 / 责任限制 / 变更联系
  terms: {
    title: '用户协议', // 页面标题
    sections: [
      {
        heading: '账号使用规范', // 分节标题
        paragraphs: [
          '账号用于发布与浏览社区内容；使用过程中不得发布违法违规、骚扰辱骂、侵权或垃圾信息。', // 规范段：基础使用边界
          '待补充：<可接受使用细则、禁止行为清单与对应处置口径>。', // 未确认规范细则占位
        ], // 段落列表结束
      }, // 分节结束
      {
        heading: '内容与知识产权', // 分节标题
        paragraphs: [
          '你对自己发布的内容负责；为在站点内展示内容，你授予站点展示与必要使用的许可。', // 产权段：内容责任与展示许可
          '待补充：<内容授权范围、期限，以及转载 / 二创的处理规则>。', // 未确认授权口径占位
        ], // 段落列表结束
      }, // 分节结束
      {
        heading: '交易与权益', // 分节标题
        paragraphs: [
          '付费内容、订单与会员权益以页面公示的规则为准；待补充：<价格、优惠券、权益生效与到期规则>。', // 交易段：付费与权益口径
        ], // 段落列表结束
      }, // 分节结束
      {
        heading: '行为规范与违规处置', // 分节标题
        paragraphs: [
          '违规内容可能被隐藏、删除，严重或多次违规的账号会被限制功能或封禁；申诉渠道待补充：<申诉入口与处理流程>。', // 处置段：违规处理与申诉占位
        ], // 段落列表结束
      }, // 分节结束
      {
        heading: '免责与责任限制', // 分节标题
        paragraphs: [
          '待补充：<责任限制、免责情形与争议解决条款，需法务复核后发布>。', // 高风险法律条款，禁止骨架阶段代写
        ], // 段落列表结束
      }, // 分节结束
      {
        heading: '协议变更与联系方式', // 分节标题
        paragraphs: [
          '协议更新后将通过站内通知或页面公告告知；待补充：<通知渠道、生效规则与联系方式>。', // 变更段：通知与生效规则占位
        ], // 段落列表结束
      }, // 分节结束
    ], // 分节列表结束
  }, // 用户协议文档结束
  // 退款与售后：虚拟 / 实物分档、退款路径、服务费、受理时限、争议入口。
  // 口径对齐（不复制其条款文本）：Stripe 定价页费用逐项列示（https://stripe.com/pricing ）、
  // PayPal 买卖双方保障与争议入口（https://www.paypal.com/business ）、有赞公开交易与合规入口（https://www.youzan.com/ ）。
  refund: {
    title: '退款与售后说明', // 页面标题
    effective_date: '2026-11-25', // 本政策生效日期，与后端 commerce/policy.ts 一致
    sections: [
      {
        heading: '虚拟商品退款', // 分节标题
        paragraphs: [
          '卡密、付费内容、会员权益等虚拟商品，自购买之日起 7 天内且未使用（卡密未兑换、内容权益未消耗）可申请退款；已兑换或已消耗的虚拟商品不支持退款。', // 虚拟商品分档：7 天未使用可退
        ], // 段落列表结束
      }, // 分节结束
      {
        heading: '实物商品退款', // 分节标题
        paragraphs: [
          '实物商品支持 7 天无理由退货，退货商品应保持完好、不影响二次销售；已使用、损坏或定制后影响转售的商品不在无理由退款范围内。', // 实物商品分档：7 天无理由 + 完好前提
        ], // 段落列表结束
      }, // 分节结束
      {
        heading: '退款路径与服务费', // 分节标题
        paragraphs: [
          '退款一律退回平台账户余额，可在站内继续消费或按提现规则申请提现，不退回到原支付渠道。', // 退款路径：余额
          '平台服务费为 0，退款不向用户扣除任何服务费或手续费。', // 服务费 0：与订单拆解口径一致
        ], // 段落列表结束
      }, // 分节结束
      {
        heading: '受理时限', // 分节标题
        paragraphs: [
          '退款申请提交后，平台在 3 个工作日内受理并答复；审核通过后退款计入账户余额。', // 受理时限：3 个工作日
        ], // 段落列表结束
      }, // 分节结束
      {
        heading: '争议处理', // 分节标题
        paragraphs: [
          '对退款结果有异议时，可通过订单售后申诉通道或社区反馈入口提交材料，平台按争议流程复核处理。', // 争议入口：申诉通道
        ], // 段落列表结束
      }, // 分节结束
      {
        heading: '复核说明', // 分节标题
        paragraphs: [
          '涉及法定责任与消费者权益的表述需法务复核。', // 唯一保留占位：法务复核前本页不构成法律承诺
        ], // 段落列表结束
      }, // 分节结束
    ], // 分节列表结束
  }, // 退款售后文档结束
  // 帮助中心：只指向 Mim 已有真实入口，不写不存在的功能
  help: {
    title: '帮助中心', // 页面标题
    sections: [
      {
        heading: '如何发帖', // 分节标题
        paragraphs: [
          '进入顶部导航「社区」，在帖子列表使用发帖入口撰写并发布；未登录时按页面引导先登录。', // 帮助段：社区发帖入口
        ], // 段落列表结束
      }, // 分节结束
      {
        heading: '如何举报', // 分节标题
        paragraphs: [
          '在帖子或回复的操作菜单中选择「举报」，选择原因（垃圾信息、辱骂、违法违规、色情低俗、其他）并可补充说明，提交后生成举报单。', // 帮助段：举报弹窗入口
        ], // 段落列表结束
      }, // 分节结束
      {
        heading: '如何查看处理结果', // 分节标题
        paragraphs: [
          '社区页右上角通知铃铛可以查看举报、回复、点赞等站内通知；举报处理结果会通过站内通知回告。', // 帮助段：站内通知回告
        ], // 段落列表结束
      }, // 分节结束
      {
        heading: '如何导出我的数据', // 分节标题
        paragraphs: [
          '登录后进入「个人中心」，在账号与设置区点击「导出我的数据」，浏览器将下载本人数据包文件。', // 帮助段：个人中心导出入口
        ], // 段落列表结束
      }, // 分节结束
      {
        heading: '如何注销账号', // 分节标题
        paragraphs: [
          '在个人中心点击「注销账号」：先阅读不可恢复提示，勾选确认并输入 DELETE 完成二次确认；提交后账号进入冷静期，期内可在个人中心撤销注销；到期后资料、权益、内容与订单不可恢复。', // 帮助段：注销二次确认与冷静期
        ], // 段落列表结束
      }, // 分节结束
      {
        heading: '如何联系站长', // 分节标题
        paragraphs: [
          '可在社区版块留言反馈；若后台配置了联系入口（右下角悬浮联系按钮），也可通过该入口留言。', // 帮助段：社区留言与悬浮联系入口
          '待补充：<公开客服邮箱或工单渠道，运营确认后填写>。', // 未确认客服渠道占位
        ], // 段落列表结束
      }, // 分节结束
    ], // 分节列表结束
  }, // 帮助中心文档结束
}; // 文档清单结束

/** 合规页入参：语言 + 可选子类型（为空时渲染合规中心索引页） */
interface LegalProps {
  locale: Locale; // 当前语言：驱动索引页标题、目录标签与状态提示的中英切换（正文条款仍以中文为准）
  kind?: LegalKind; // 合规页子类型：为空渲染 /legal 索引页，有值渲染对应文档骨架
} // 入参结构结束

/** 合规中心索引项：四篇文档的一句话覆盖范围说明，只描述范围不写任何法律承诺 */
const INDEX_ITEMS: ReadonlyArray<{ kind: LegalKind; summary: string }> = [
  { kind: 'privacy', summary: '本站收集、使用、存储与删除哪些信息，以及你可用的数据导出与账号注销入口。' }, // 隐私政策
  { kind: 'terms', summary: '账号使用规范、内容与知识产权、交易权益、违规处置与协议变更的结构说明。' }, // 用户协议
  { kind: 'refund', summary: '虚拟 / 实物商品退款分档、退款路径与服务费、受理时限及争议处理入口。' }, // 退款售后
  { kind: 'help', summary: '发帖、举报、查看处理结果、导出数据与注销账号等常见操作的真实入口指引。' }, // 帮助中心
]; // 索引清单结束

/** 合规页组件：无子类型渲染合规中心索引页；有子类型渲染标题、生效日期行与分节骨架 */
export function Legal({ locale, kind }: LegalProps) {
  const isEn = locale === 'en-US'; // 语言开关：统一驱动静态文案，修复此前 locale 入参完全未使用的问题
  // 合规中心索引页：/legal 无子段时的真实落点，列出四篇文档入口，避免 sitemap 收录的页面渲染 404
  if (!kind) {
    return (
      <article className="legal-page" id="legal-main"> {/* 合规页根容器：锚点供全站「跳至主内容」入口定位 */}
        {/* 页头：合规中心标题 + 公开范围说明 */}
        <header className="legal-head">
          <h1>{isEn ? 'Compliance Center' : '合规中心'}</h1> {/* 页面主标题：按语言切换 */}
          <p className="legal-meta">{isEn ? 'Public documents · no sign-in required' : '公开文档 · 无需登录即可查阅'}</p> {/* 公开范围说明 */}
        </header>
        {/* 索引说明：明确四篇文档均为结构骨架，正式条款待法务复核 */}
        <p className="legal-intro">
          {isEn
            ? 'The documents below are public and anonymously readable. They are structural drafts; formal clauses will be published after legal review, and items marked as pending are not commitments.'
            : '以下文档均可匿名查阅。当前为结构骨架，正式条款待法务复核后发布；页面中标注「待补充」的事项尚未确认，不构成承诺。'}
        </p> {/* 索引说明结束 */}
        {/* 四篇文档入口卡片：点击走 legalPath 深链接，避免 go() 忽略 sub 造成死循环 */}
        <div className="legal-index">
          {INDEX_ITEMS.map((item) => (
            <article className="legal-index-card" key={item.kind}> {/* 单篇文档入口卡片 */}
              <h2>{DOCS[item.kind].title}</h2> {/* 文档标题：复用 DOCS 单一真源 */}
              <p>{item.summary}</p> {/* 一句话覆盖范围说明 */}
              <button type="button" className="btn primary" onClick={() => navigatePath(legalPath(item.kind))}>
                {isEn ? 'Read document' : '查看文档'}
              </button> {/* 深链接跳转：写地址栏并广播路由事件 */}
            </article>
          ))}
        </div>
        {/* 骨架性质显式标记：索引页同样声明，避免访客误认为条款已生效 */}
        <footer className="legal-note">
          {isEn ? 'Structural drafts only. Formal clauses pending legal review.' : '本页为文档索引；四篇正文均为结构骨架，正式条款待法务复核后发布。'}
        </footer>
        {/* 局部样式：索引卡片网格 + 目录链接，独立文件不污染全局表 */}
        <style>{`
          .legal-index { display: grid; gap: 12px; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); margin: var(--sp-3, 12px) 0; }
          .legal-index-card { padding: 16px; border: 1px solid var(--border, #e5e7eb); border-radius: 10px; }
          .legal-index-card h2 { margin: 0 0 8px; font-size: var(--fs-md, 1rem); }
          .legal-index-card p { margin: 0 0 12px; color: var(--text-muted); font-size: var(--fs-sm); }
          .legal-toc { display: flex; flex-wrap: wrap; gap: 10px; margin: var(--sp-3, 12px) 0; }
          .legal-toc a { font-size: var(--fs-sm); color: var(--text-muted); text-decoration: none; }
          .legal-toc a:hover { color: inherit; text-decoration: underline; }
          .legal-todo { color: var(--text-muted, #6b7280); font-style: italic; }
        `}</style>
      </article>
    );
  } // 索引页分支结束
  const doc = DOCS[kind]; // 取当前子类型对应的文档骨架（kind 已由上方分支收窄为非空）
  // 子类型未登记时走空态：不白屏，提示正文待发布
  if (!doc) {
    return <EmptyState kind="set" title="内容待发布" hint="该页面正文尚未配置。" />; // 空态兜底渲染
  } // 空态分支结束
  // 跳到合规中心索引页：子路径部署下链接仍然正确
  function goIndex(): void {
    navigatePath(baseOf() + 'legal'); // 写地址栏并广播路由事件
  } // goIndex 结束
  // 跳到社区：复用路由挂载前缀，子路径部署下链接仍然正确
  function goCommunity(): void {
    navigatePath(baseOf() + 'community'); // 写地址栏并广播路由事件
  } // goCommunity 结束
  // 跳到个人中心：导出数据与注销账号都在该视图内
  function goAccount(): void {
    navigatePath(baseOf() + 'account'); // 写地址栏并广播路由事件
  } // goAccount 结束
  return (
    <article className="legal-page" id="legal-main"> {/* 合规页根容器：锚点供全站「跳至主内容」入口定位 */}
      {/* 页头：主标题 + 生效日期 / 更新时间行 */}
      <header className="legal-head">
        <h1>{doc.title}</h1> {/* 页面主标题 */}
        <p className="legal-meta">生效日期：{doc.effective_date ?? '待补充：法务复核后填写正式生效日期'}　·　最近更新：待补充（正式版本号与更新日期以发布说明为准）</p> {/* 生效日期 / 更新时间行：无版本源时显式占位，不写死日期 */}
      </header>

      {/* 章节锚点目录：长文快速跳转，锚点与下方分节 id 一一对应；标签按语言统一，不再中英混用 */}
      {doc.sections.length > 1 && (
        <nav className="legal-toc" aria-label={isEn ? 'On this page' : '本页目录'}>
          {doc.sections.map((section, index) => (
            <a key={section.heading} href={`#legal-section-${index}`}>{section.heading}</a>
          ))}
        </nav>
      )}

      {/* 分节骨架：逐节渲染标题与段落；「待补充」占位段落用 legal-todo 视觉区分，不编造条款 */}
      {doc.sections.map((section, index) => (
        <section className="legal-section" id={`legal-section-${index}`} key={section.heading}> {/* 单个分节：锚点供目录跳转 */}
          <h2>{section.heading}</h2> {/* 分节标题 */}
          {section.paragraphs.map((paragraph, pIndex) => (
            <p key={pIndex} className={paragraph.includes('待补充') ? 'legal-todo' : undefined}>{paragraph}</p> // 占位段落斜体弱化，正文段落原样
          ))}
        </section>
      ))}
      {/* 操作行：返回合规中心始终可用；帮助中心另给社区 / 个人中心直达入口 */}
      <div className="legal-actions"> {/* 合规页操作行 */}
        <button type="button" className="btn ghost" onClick={goIndex}>{isEn ? 'Back to Compliance Center' : '返回合规中心'}</button> {/* 回索引页 */}
        {kind === 'help' && (
          <>
            <button type="button" className="btn primary" onClick={goCommunity}>进入社区</button> {/* 直达社区视图 */}
            <button type="button" className="btn ghost" onClick={goAccount}>前往个人中心</button> {/* 直达个人中心视图 */}
          </>
        )}
      </div>
      {/* 骨架性质显式标记：提示当前条款未经法务复核，占位项不构成承诺 */}
      <footer className="legal-note">
        本文为结构骨架，正式条款待法务复核后发布；页面中标注「待补充」的事项尚未确认，不构成承诺。
      </footer>
      {/* 章节目录局部样式：独立文件不污染全局表 */}
      <style>{`
        .legal-toc { display: flex; flex-wrap: wrap; gap: 10px; margin: var(--sp-3, 12px) 0; }
        .legal-toc a { font-size: var(--fs-sm); color: var(--text-muted); text-decoration: none; }
        .legal-toc a:hover { color: inherit; text-decoration: underline; }
        .legal-todo { color: var(--text-muted, #6b7280); font-style: italic; }
      `}</style>
    </article>
  );
} // Legal 结束
