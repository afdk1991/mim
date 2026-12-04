// Cloudflare Pages Functions：/api/* 同源反代到生产 API（https://mim-api.pages.dev）
//
// 目的：前端产物中 API 源默认为同源（VITE_API_ORIGIN 为空），托管平台若不反代就会打到
// 平台自身域名而 404。此函数把 /api/* 原样透传到 Cloudflare 边缘后端，前端代码无需感知平台差异。
// 鉴权走 Authorization 头（非 Cookie），故无需处理 Set-Cookie / credentials。
// 上游变更（2026-12-04）：腾讯云 CVM 到期下线，旧 api.laal.top 已 000；改指 Pages 项目 mim-api。
// 历史口径「Mim API 在 8443」与「api.laal.top 按 SNI 接管 443」均已废弃，切勿改回。

const UPSTREAM = 'https://mim-api.pages.dev';

export async function onRequest(context) {
  const { request } = context;
  const url = new URL(request.url);
  const target = UPSTREAM + url.pathname + url.search;

  const headers = new Headers(request.headers);
  headers.delete('host');

  const init = {
    method: request.method,
    headers,
    redirect: 'manual',
  };
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    init.body = request.body;
  }

  return fetch(target, init);
}
