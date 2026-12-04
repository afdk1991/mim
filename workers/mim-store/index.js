// Cloudflare Worker：mim-store 固定入口
// 角色：作为 Mim 的独立边缘入口，统一把请求透传到现行生产后端（Cloudflare Pages 边缘后端）。
// 这样根路径不再返回 404，且 /api/* 等接口与生产保持同一份实现。
// 上游变更（2026-12-04）：腾讯云 CVM 到期下线，旧 api.laal.top 已 000；改指 Pages 项目 mim-api。
// 注意：本 Worker 自身域名 *.workers.dev 在国内被 DNS 污染，仅供平台侧留档，不作为对外入口。
const ORIGIN = 'https://mim-api.pages.dev';

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const target = new URL(url.pathname + url.search, ORIGIN);

    const init = {
      method: request.method,
      headers: request.headers,
      redirect: 'manual',
    };
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      init.body = request.body;
    }

    const upstream = await fetch(target.toString(), init);
    const headers = new Headers(upstream.headers);
    headers.set('x-mim-worker', 'mim-store');

    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers,
    });
  },
};
