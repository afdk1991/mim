/**
 * 源站字段 ↔ 库字段 的唯一映射表。
 *
 * 口径变更只改这里：采集（collect）、构造（build*）、入库比对（diffProduct）都读本文件，
 * 不允许各自维护一份字段名。
 */

/** 一级分类稳定短码（与站点 ctg.value 对应） */
export const C1_CODE = {
  '001': 'egm-screw', // 执行当前业务步骤
  '002': 'eg-screw', // 执行当前业务步骤
  '003': 'auto-screw', // 执行当前业务步骤
  '004': 'hand-tool', // 执行当前业务步骤
  '005': 'expansion', // 执行当前业务步骤
  '006': 'cutting-tool', // 执行当前业务步骤
}; // 代码块结束

export const MAX_ORDER_QTY = 1000000; // 执行当前业务步骤
export const IMPORT_BATCH = 'egluosi-sync'; // 执行当前业务步骤
/** 假设库存口径：箱规（CA，缺失退 BX）× 10；仅在源站未标缺货时作为可售上限。 */
export const STOCK_BOX_MULTIPLIER = 10;

/**
 * 映射表：一行 = 一个源站字段（或组合）到库字段的落地规则。
 * kind: int / percent / calc / number / text / bool / json
 * 注意：`number` 只做原值透传，不进 PRICE_FIELDS，不参与价格派生。
 */
export const FIELD_MAP = [
  { source: 'basePrcD3N2', column: 'price_li', kind: 'int', note: '面价，厘/支（千支价 × 10）' }, // 执行当前业务步骤
  { source: 'basePrcD3N2', column: 'price_fen', kind: 'int', note: '面价，分/支 = 厘/10 四舍五入' }, // 执行当前业务步骤
  {
    source: 'disD2N2', // 配置成员
    column: 'discount_pct', // 配置成员
    kind: 'percent', // 配置成员
    note: '源站折扣百分比。100 是合法值（无折扣），只有字段缺失才为 null', // 配置成员
  }, // 代码块结束
  {
    source: 'disD2N2 × basePrcD3N2', // 配置成员
    column: 'sale_price_li', // 配置成员
    kind: 'calc', // 配置成员
    note: '折后价，厘/支；discount_pct=100 时等于 price_li', // 配置成员
  }, // 代码块结束
  {
    source: 'invStatusDesc', // 配置成员
    column: 'source_inv_status', // 配置成员
    kind: 'text', // 配置成员
    note: '源站库存状态原文。缺货优先于假设库存：缺货即不可下单', // 配置成员
  }, // 代码块结束
  {
    source: 'tejiaD2N2', // 配置成员
    column: 'tejia_discount_pct', // 配置成员
    kind: 'number', // 配置成员
    note: '特价折扣百分比；0/缺失落 null。只采集透传，不参与价格派生（不进 PRICE_FIELDS）', // 配置成员
  }, // 代码块结束
  { source: 'onSale', column: 'source_on_sale', kind: 'bool', note: 'false = 源站下架（只标不可售，不删）' }, // 执行当前业务步骤
  { source: 'code', column: 'source_key', kind: 'text', note: 'sku:<code>；无 code 退 url:<详情URL>' }, // 执行当前业务步骤
  { source: 'code', column: 'source_id', kind: 'text', note: '源站货号原文' }, // 执行当前业务步骤
  { source: 'name', column: 'title', kind: 'text', note: '站点原始标题' }, // 执行当前业务步骤
  { source: 'convsDesc', column: 'packaging_desc', kind: 'text', note: '包装描述原文' }, // 执行当前业务步骤
  { source: 'convs', column: 'unit_conversions', kind: 'json', note: '单位换算表（CA=箱/BX=盒 等）' }, // 执行当前业务步骤
  { source: 'units', column: 'unit_options', kind: 'json', note: '可选单位（code/name）' }, // 执行当前业务步骤
  { source: 'basePrcD3N2/units/convsDesc', column: 'pack_qty', kind: 'int', note: '无价时回退列表包装量' }, // 执行当前业务步骤
  { source: 'activitys/manjianTipTexts/tipText', column: 'promotions', kind: 'json', note: '活动与满减提示' }, // 执行当前业务步骤
  { source: 'brand/grade/code/spec/name/material/std/teeth/treat/convsDesc', column: 'attributes', kind: 'json' }, // 执行当前业务步骤
  {
    source: '规格/标准/等级/材质/牙别/表面处理/包装', // 配置成员
    column: 'specs', // 配置成员
    kind: 'json', // 配置成员
    note: '只保留这 7 个键，与前端规格 tab 对齐', // 配置成员
  }, // 代码块结束
]; // 执行当前业务步骤

/** 详情页属性标题 ← 源站字段（顺序即展示顺序） */
export const ATTRIBUTE_MAP = [
  ['品牌', 'brand'], // 执行当前业务步骤
  ['等级', 'grade'], // 执行当前业务步骤
  ['包装', 'convsDesc'], // 执行当前业务步骤
  ['项目号', 'code'], // 执行当前业务步骤
  ['规格', 'spec'], // 执行当前业务步骤
  ['品名', 'name'], // 执行当前业务步骤
  ['材质', 'material'], // 执行当前业务步骤
  ['标准', 'std'], // 执行当前业务步骤
  ['牙别', 'teeth'], // 执行当前业务步骤
  ['表面处理', 'treat'], // 执行当前业务步骤
]; // 执行当前业务步骤

/** 列表页规格键 ← 源站字段 */
export const LIST_SPEC_MAP = [
  ['规格', 'spec'], // 执行当前业务步骤
  ['标准', 'std'], // 执行当前业务步骤
  ['等级', 'grade'], // 执行当前业务步骤
  ['材质', 'material'], // 执行当前业务步骤
  ['牙别', 'teeth'], // 执行当前业务步骤
  ['表面处理', 'treat'], // 执行当前业务步骤
  ['包装', 'convsDesc'], // 执行当前业务步骤
]; // 执行当前业务步骤

/** 落库 specs 保留的键（与前端规格 tab 一致） */
export const SPEC_KEYS = ['规格', '标准', '等级', '材质', '牙别', '表面处理', '包装'];

/** 详情接口需要保留的原始字段 */
export const DETAIL_KEYS = [
  'no', 'code', 'name', 'brand', 'grade', 'material', 'std', 'teeth', 'treat', 'spec', // 执行当前业务步骤
  'convsDesc', 'c3', 'basePrcD3N2', 'disD2N2', 'tejiaD2N2', 'units', 'convs', 'activitys', // 执行当前业务步骤
  'tipText', 'manjianTipTexts', 'desc', 'invQtys', 'invStatusDesc', 'onSale', 'manuDay', // 执行当前业务步骤
  'deliDay', 'erpDisD4', 'priceFlag', 'lowDqDisc', 'retail', // 执行当前业务步骤
]; // 执行当前业务步骤

/** 价格类字段（变更时打 price_changed_at） */
export const PRICE_FIELDS = new Set(FIELD_MAP.filter((m) => m.kind === 'int' || m.kind === 'percent' || m.kind === 'calc').map((m) => m.column));

const nonEmpty = (...values) => // 常量 nonEmpty：保存固定配置或一次性派生值
  values.map((v) => (v === null || v === undefined ? '' : String(v).trim())).filter(Boolean); // 执行当前业务步骤

export function nowIso() {
  return new Date().toISOString(); // 返回当前函数的处理结果
} // 代码块结束

/** 品牌归一化：源站 brand 常填标准号/等级，需要回退到货名前缀。 */
export function normalizeBrand(rawBrand, name) {
  const cleaned = (rawBrand || '').replace(/牌\s*$/, '').trim(); // 常量 cleaned：保存固定配置或一次性派生值
  const gradeLike = /^(DIN|GB|ANSI|ISO|JIS|BS|AS|UN|UNF|UNC|S2|CR-V|ASP|ML|SCM|40Cr|35#|45#)/i; // 常量 gradeLike：保存固定配置或一次性派生值
  if (cleaned && !gradeLike.test(cleaned)) { // 条件判断：成立时进入该分支
    const upper = cleaned.toUpperCase(); // 常量 upper：保存固定配置或一次性派生值
    if (upper === 'EGM') return 'EGM'; // 执行当前业务步骤
    if (upper === 'EG') return 'EG'; // 执行当前业务步骤
    return cleaned; // 返回当前函数的处理结果
  } // 代码块结束
  const prefixes = ['OSG', 'UTOOL', 'U-POWER', 'ET', 'MH', 'SKC', 'PCC', 'EGM', 'EG']; // 常量 prefixes：保存固定配置或一次性派生值
  // 循环体：逐项处理集合元素
  for (const p of prefixes) {
    if (name && name.toUpperCase().startsWith(p)) return p; // 执行当前业务步骤
  } // 代码块结束
  return '其他'; // 返回当前函数的处理结果
} // 代码块结束

/**
 * 价格与折扣口径（修正版）。
 *
 * - price_li：源站 basePrcD3N2（厘/支），>0 才落，否则 null（无公开价）
 * - discount_pct：源站 disD2N2 有值就落，**包含 100**；100 表示「源站明确给出无折扣」
 * - sale_price_li：有折扣字段就按折扣算，100 → 等于面价；折扣字段缺失才留空
 * - tejiaDiscountPct：源站 tejiaD2N2 特价折扣，>0 才落。仅透传展示，
 *   不参与 price_li / sale_price_li 的任何计算（价格派生口径保持不变）
 */
export function normalizePrice(detail) {
  const rawPrice = Number(detail.basePrcD3N2); // 常量 rawPrice：保存固定配置或一次性派生值
  const priceLi = Number.isFinite(rawPrice) && rawPrice > 0 ? Math.round(rawPrice) : null; // 常量 priceLi：保存固定配置或一次性派生值

  const hasDisc = detail.disD2N2 !== null && detail.disD2N2 !== undefined && detail.disD2N2 !== ''; // 常量 hasDisc：保存固定配置或一次性派生值
  const discNum = hasDisc ? Number(detail.disD2N2) : NaN; // 常量 discNum：保存固定配置或一次性派生值
  const discountPct = Number.isFinite(discNum) && discNum > 0 ? Math.round(discNum * 100) / 100 : null; // 常量 discountPct：保存固定配置或一次性派生值

  const salePriceLi = priceLi != null && discountPct != null ? Math.round((priceLi * discountPct) / 100) : null; // 常量 salePriceLi：保存固定配置或一次性派生值

  const tejiaNum = Number(detail.tejiaD2N2); // 常量 tejiaNum：保存固定配置或一次性派生值
  const tejiaDiscountPct = // 常量 tejiaDiscountPct：保存固定配置或一次性派生值
    Number.isFinite(tejiaNum) && tejiaNum > 0 ? Math.round(tejiaNum * 100) / 100 : null; // 执行当前业务步骤

  return { // 组装返回对象
    priceLi,
    priceFen: priceLi != null ? Math.round(priceLi / 10) : 0, // 配置成员
    discountPct,
    salePriceLi,
    tejiaDiscountPct,
    priceSource: priceLi != null ? 'anonymous' : 'inquiry', // 配置成员
  }; // 代码块结束
} // 代码块结束

/**
 * 假设库存：箱规 × 10。
 * 注意：这只是「有货时的可售上限」，源站 invStatusDesc 标缺货时前端与下单以源站为准。
 */
export function deriveStock(unitConversions, priced) {
  if (!priced) return { stock: 0, stockSource: 'unknown' }; // 执行当前业务步骤
  const conv = unitConversions || {}; // 常量 conv：保存固定配置或一次性派生值
  const perUnit = Number(conv.CA) > 0 ? Number(conv.CA) : Number(conv.BX) > 0 ? Number(conv.BX) : 0; // 常量 perUnit：保存固定配置或一次性派生值
  if (!Number.isFinite(perUnit) || perUnit <= 0) return { stock: 0, stockSource: 'unknown' }; // 执行当前业务步骤
  return { stock: perUnit * STOCK_BOX_MULTIPLIER, stockSource: 'assumed-box10' }; // 返回当前函数的处理结果
} // 代码块结束

export function buildAttributes(detail) {
  const attrs = {}; // 常量 attrs：保存固定配置或一次性派生值
  // 循环体：逐项处理集合元素
  for (const [label, key] of ATTRIBUTE_MAP) {
    const value = detail[key]; // 常量 value：保存固定配置或一次性派生值
    if (typeof value === 'string' && value.trim()) attrs[label] = value.trim(); // 执行当前业务步骤
  } // 代码块结束
  return attrs; // 返回当前函数的处理结果
} // 代码块结束

export function buildPromotions(detail) {
  const out = []; // 常量 out：保存固定配置或一次性派生值
  // 循环体：逐项处理集合元素
  for (const a of Array.isArray(detail.activitys) ? detail.activitys : []) {
    if (typeof a === 'string') { // 条件判断：成立时进入该分支
      if (a.trim()) out.push({ text: a.trim(), kind: 'activity' }); // 执行当前业务步骤
      continue; // 执行当前业务步骤
    } // 代码块结束
    if (!a || typeof a !== 'object') continue; // 执行当前业务步骤
    const text = a.name || a.title || a.desc || a.content || a.activityName || ''; // 常量 text：保存固定配置或一次性派生值
    if (!text) continue; // 执行当前业务步骤
    const item = { text: String(text), kind: 'activity' }; // 常量 item：保存固定配置或一次性派生值
    const from = a.startTime || a.beginTime || a.beginDate || a.validFrom; // 常量 from：保存固定配置或一次性派生值
    const to = a.endTime || a.endDate || a.validTo; // 常量 to：保存固定配置或一次性派生值
    if (from) item.validFrom = String(from); // 执行当前业务步骤
    if (to) item.validTo = String(to); // 执行当前业务步骤
    out.push(item); // 执行当前业务步骤
  } // 代码块结束
  // 循环体：逐项处理集合元素
  for (const t of Array.isArray(detail.manjianTipTexts) ? detail.manjianTipTexts : []) {
    if (typeof t === 'string' && t.trim()) out.push({ text: t.trim(), kind: 'manjian' }); // 执行当前业务步骤
  } // 代码块结束
  if (typeof detail.tipText === 'string' && detail.tipText.trim()) { // 条件判断：成立时进入该分支
    out.push({ text: detail.tipText.trim(), kind: 'tip' }); // 执行当前业务步骤
  } // 代码块结束
  return out; // 返回当前函数的处理结果
} // 代码块结束

/** 列表行 → 目录项（商品主档）。origin 由调用方传入，避免模块内写死站点。 */
export function buildCatalogItem(row, category, gallery, origin) {
  const no = row.no; // 常量 no：保存固定配置或一次性派生值
  const code = row.code ? String(row.code) : null; // 常量 code：保存固定配置或一次性派生值
  if (!no || !row.name) return null; // 执行当前业务步骤

  const detailUrl = `${origin}/b2b/mall/item?itemNo=${encodeURIComponent(no)}`; // 常量 detailUrl：保存固定配置或一次性派生值
  const rawName = String(row.name || ''); // 常量 rawName：保存固定配置或一次性派生值
  const spec = row.spec ? String(row.spec) : ''; // 常量 spec：保存固定配置或一次性派生值
  const brand = normalizeBrand(row.brand, rawName); // 常量 brand：保存固定配置或一次性派生值

  const skipBrandPrefix = brand === '其他' || rawName.toUpperCase().startsWith(brand.toUpperCase()); // 常量 skipBrandPrefix：保存固定配置或一次性派生值
  const name = (skipBrandPrefix ? nonEmpty(rawName, spec) : nonEmpty(brand, rawName, spec)).join(' '); // 常量 name：保存固定配置或一次性派生值
  const subtitle = nonEmpty(spec, row.grade, row.material, row.treat, row.teeth, row.std).join(' · '); // 常量 subtitle：保存固定配置或一次性派生值

  const specs = {}; // 常量 specs：保存固定配置或一次性派生值
  // 循环体：逐项处理集合元素
  for (const [label, key] of LIST_SPEC_MAP) {
    const raw = key === 'std' && row.std === '无' ? '' : row[key]; // 常量 raw：保存固定配置或一次性派生值
    if (raw !== null && raw !== undefined && String(raw).trim()) specs[label] = String(raw).trim(); // 执行当前业务步骤
  } // 代码块结束
  if (row.invStatusDesc) specs['库存状态'] = String(row.invStatusDesc).trim(); // 执行当前业务步骤

  const listPrice = Number(row.basePrcD3N2); // 常量 listPrice：保存固定配置或一次性派生值
  if (Number.isFinite(listPrice) && listPrice > 0) specs['千支面价(元/千支)'] = String(listPrice); // 执行当前业务步骤
  if (Number.isFinite(Number(row.disD2N2)) && Number(row.disD2N2) > 0) { // 条件判断：成立时进入该分支
    specs['折扣(%)'] = String(row.disD2N2); // 执行当前业务步骤
  } // 代码块结束

  const units = Array.isArray(row.units) ? row.units : []; // 常量 units：保存固定配置或一次性派生值
  const primaryUnit = units.find((u) => u.code === 'EA') || units[0]; // 常量 primaryUnit：保存固定配置或一次性派生值
  const unit = primaryUnit ? primaryUnit.name : ''; // 常量 unit：保存固定配置或一次性派生值
  let packQty = null; // 常量 packQty：保存固定配置或一次性派生值
  if (primaryUnit && primaryUnit.code !== 'EA') { // 条件判断：成立时进入该分支
    const conv = Number(row.convs?.[primaryUnit.code]); // 常量 conv：保存固定配置或一次性派生值
    if (Number.isFinite(conv)) packQty = conv; // 执行当前业务步骤
  } // 代码块结束

  const priced = Number.isFinite(listPrice) && listPrice > 0; // 常量 priced：保存固定配置或一次性派生值
  const priceFen = priced ? Math.round(listPrice / 10) : null; // 常量 priceFen：保存固定配置或一次性派生值
  const priceSource = priced ? 'anonymous' : 'inquiry'; // 常量 priceSource：保存固定配置或一次性派生值

  const description = nonEmpty(
    `品名：${rawName}`, // 执行当前业务步骤
    row.std ? `标准：${row.std}` : '', // 执行当前业务步骤
    row.material ? `材质：${row.material}` : '', // 执行当前业务步骤
    row.grade ? `等级：${row.grade}` : '', // 执行当前业务步骤
    row.teeth ? `牙别：${row.teeth}` : '', // 执行当前业务步骤
    row.treat ? `表面处理：${row.treat}` : '', // 执行当前业务步骤
    row.convsDesc ? `包装：${row.convsDesc}` : '', // 执行当前业务步骤
    code ? `项目号：${code}` : '', // 执行当前业务步骤
    row.invStatusDesc ? `库存状态：${row.invStatusDesc}` : '' // 执行当前业务步骤
  ).join('\n'); // 执行当前业务步骤

  const images = []; // 常量 images：保存固定配置或一次性派生值
  // 循环体：逐项处理集合元素
  for (const g of gallery) {
    if (g.url && !images.includes(g.url)) images.push(g.url); // 执行当前业务步骤
  } // 代码块结束

  return { // 组装返回对象
    sourceKey: code ? `sku:${code}` : `url:${detailUrl}`, // 配置成员
    sourceId: code, // 配置成员
    sourceUrl: detailUrl, // 配置成员
    itemNo: String(no), // 配置成员
    name,
    subtitle: subtitle || `${brand} ${category.path[category.path.length - 1]}`.trim(), // 配置成员
    brand,
    categoryCode: category.code, // 配置成员
    categoryPath: category.path, // 配置成员
    chain: category.chain, // 完整 c1/c2/c3 链路（Mim 版新增，用于类目外键）
    specs,
    unit,
    packQty,
    priceFen,
    priceSource,
    priceCapturedAt: nowIso(), // 配置成员
    images,
    cover: images[0] || '#0f9d8f', // 配置成员
    description,
    c3: String(category.leafValue), // 配置成员
    // 列表行就带库存状态，目录源据此提前判缺货（详情阶段会覆盖）
    sourceInvStatus: row.invStatusDesc ? String(row.invStatusDesc).trim() : null,
  }; // 代码块结束
} // 代码块结束

/** 详情 → 可落库字段（价格/折扣口径见 normalizePrice）。 */
export function buildDetail(detail, specImage) {
  const price = normalizePrice(detail); // 常量 price：保存固定配置或一次性派生值
  const attrs = buildAttributes(detail); // 常量 attrs：保存固定配置或一次性派生值
  const units = (Array.isArray(detail.units) ? detail.units : []).filter(
    (u) => u && u.code && u.name && detail.convs && Number.isFinite(detail.convs[u.code]) && detail.convs[u.code] > 0 // 执行当前业务步骤
  ); // 执行当前业务步骤
  const convs = {}; // 常量 convs：保存固定配置或一次性派生值
  // 循环体：逐项处理集合元素
  for (const [k, v] of Object.entries(detail.convs || {})) {
    if (Number.isFinite(v) && v > 0) convs[k] = v; // 执行当前业务步骤
  } // 代码块结束
  const specs = {}; // 常量 specs：保存固定配置或一次性派生值
  // 循环体：逐项处理集合元素
  for (const key of SPEC_KEYS) {
    if (attrs[key]) specs[key] = attrs[key]; // 执行当前业务步骤
  } // 代码块结束
  return { // 组装返回对象
    ...price,
    attributes: attrs, // 配置成员
    promotions: buildPromotions(detail), // 配置成员
    packagingDesc: detail.convsDesc || null, // 配置成员
    unitOptions: units.map((u) => ({ code: u.code, name: u.name })), // 配置成员
    unitConversions: convs, // 配置成员
    specImage,
    specs,
    unit: '支', // 配置成员
    sourceOnSale: detail.onSale !== false, // 配置成员
    sourceInvStatus: detail.invStatusDesc || null, // 配置成员
    maxOrderQty: MAX_ORDER_QTY, // 配置成员
  }; // 代码块结束
} // 代码块结束

// jsonb 在 Postgres 内会重排对象键，比较前必须做键排序归一，否则会误报全量变更。
function canon(v) {
  if (Array.isArray(v)) return v.map(canon); // 执行当前业务步骤
  if (v && typeof v === 'object') { // 条件判断：成立时进入该分支
    const out = {}; // 常量 out：保存固定配置或一次性派生值
    for (const k of Object.keys(v).sort()) out[k] = canon(v[k]); // 执行当前业务步骤
    return out; // 返回当前函数的处理结果
  } // 代码块结束
  return v; // 返回当前函数的处理结果
} // 代码块结束

export function sameJson(a, b) {
  return JSON.stringify(canon(a ?? null)) === JSON.stringify(canon(b ?? null)); // 返回当前函数的处理结果
} // 代码块结束

export function num(v) {
  if (v === null || v === undefined || v === '') return null; // 执行当前业务步骤
  const n = Number(v); // 常量 n：保存固定配置或一次性派生值
  return Number.isFinite(n) ? n : null; // 返回当前函数的处理结果
} // 代码块结束

/** 逐字段比对；silent = 仅补首次登记值，不计变更。 */
export function diffProduct(db, next) {
  const changes = []; // 常量 changes：保存固定配置或一次性派生值
  const put = (field, oldV, newV, isJson = false, silentIfNull = false) => {
    const a = isJson ? oldV ?? null : oldV; // 常量 a：保存固定配置或一次性派生值
    const b = isJson ? newV ?? null : newV; // 常量 b：保存固定配置或一次性派生值
    const same = isJson ? sameJson(a, b) : String(a ?? '') === String(b ?? ''); // 常量 same：保存固定配置或一次性派生值
    if (!same) changes.push({ field, old: a, new: b, silent: silentIfNull && (a === null || a === undefined) }); // 执行当前业务步骤
  }; // 代码块结束
  put('title', db.title, next.title); // 注册路由处理器
  put('subtitle', db.subtitle, next.subtitle); // 注册路由处理器
  put('brand', db.brand, next.brand); // 注册路由处理器
  // 分类层级由「三级分类重建」任务统一维护，这里不改写，避免把扁平一级名覆盖成叶子名
  put('price_li', num(db.price_li), next.priceLi);
  put('price_fen', num(db.price_fen), next.priceFen); // 注册路由处理器
  put('discount_pct', num(db.discount_pct), next.discountPct); // 注册路由处理器
  put('sale_price_li', num(db.sale_price_li), next.salePriceLi); // 注册路由处理器
  // 特价折扣只透传，变更不计入价格变更（PRICE_FIELDS 不含该列）
  put('tejia_discount_pct', num(db.tejia_discount_pct), next.tejiaDiscountPct);
  put('price_source', db.price_source, next.priceLi != null ? 'anonymous' : 'inquiry'); // 注册路由处理器
  put('attributes', db.attributes, next.attributes, true); // 注册路由处理器
  put('promotions', db.promotions, next.promotions, true); // 注册路由处理器
  put('packaging_desc', db.packaging_desc, next.packagingDesc); // 注册路由处理器
  put('unit_options', db.unit_options, next.unitOptions, true); // 注册路由处理器
  put('unit_conversions', db.unit_conversions, next.unitConversions, true); // 注册路由处理器
  // spec 图缺失（--no-images / 画廊缓存没命中）时保留库内原值，不把已有规格图清空
  if (next.specImage) put('spec_image', db.spec_image, next.specImage);
  put('specs', db.specs, next.specs, true); // 注册路由处理器
  put('unit', db.unit, next.unit); // 注册路由处理器
  // 画廊没取到（--no-images 或缓存缺失）时不动图片，避免把库内已有图片改写为空
  if (Array.isArray(next.images) && next.images.length > 0) {
    put('images', db.images, next.images, true); // 注册路由处理器
    put('cover', db.cover, next.cover); // 注册路由处理器
  } // 代码块结束
  put('source_inv_status', db.source_inv_status, next.sourceInvStatus, false, true); // 注册路由处理器
  put('source_on_sale', db.source_on_sale, next.sourceOnSale, false, true); // 注册路由处理器
  put('max_order_qty', num(db.max_order_qty), next.maxOrderQty); // 注册路由处理器
  return changes; // 返回当前函数的处理结果
} // 代码块结束

/** 供 inspect 打印「映射表」用 */
export function mappingTable() {
  return FIELD_MAP.map((m) => ({ 源站字段: m.source, 库字段: m.column, 类型: m.kind, 口径: m.note || '' })); // 返回当前函数的处理结果
} // 代码块结束
