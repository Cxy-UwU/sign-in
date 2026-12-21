// Frontend runtime configuration.
// 1. 本地开发（localhost / 127.0.0.1 / 局域网 IP 直接由 FastAPI 托管）时，留空即可自动使用当前 origin。
// 2. 部署到 GitHub Pages 时，请把 PRODUCTION_BACKEND_URL 改成你的 Cloudflare Tunnel 域名，例如：
//    "https://ws.yourdomain.com"
// 3. 也可以通过 URL 参数临时覆盖后端地址用于调试，例如 ?backend=https://ws.yourdomain.com

window.APP_CONFIG = {
  PRODUCTION_BACKEND_URL: "https://qd-api.ill-formed.com:26644",
};
