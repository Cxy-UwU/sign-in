# 动态二维码转发（手机端 / 微信浏览器优化）

面向手机端的轻量实时动态二维码中转网页，包含两个角色：

- **到课者（房主）**：点击「现场扫描」创建 6 位数字房间，复制链接或直接通过微信右上角 `···` 转发给同学，随后开启后置摄像头持续扫描动态二维码并实时推送。
- **远程签到者**：通过房间码或房间链接加入，可开启「自动跳转」（严格等待下一个新码并隐藏 `Referer` 自动跳转），或开启「实时二维码」（将最新内容重绘为 `<img>` 二维码，支持微信长按识别或另一台手机扫码）。

## 目录结构

```text
sign-in/
├── backend/
│   ├── app.py              # FastAPI + WebSocket 房间服务（纯内存、自动回收、隐形限流）
│   ├── requirements.txt    # Python 依赖
│   └── test_app.py         # 后端单元测试
└── docs/                   # 零构建纯静态前端（可直接作为 GitHub Pages 源目录）
    ├── index.html          # 手机端页面（含 no-referrer / noindex）
    ├── styles.css          # 移动端样式
    ├── config.js           # 生产环境后端地址配置
    ├── app.js              # 房间/WS/扫码/重绘二维码主逻辑
    ├── robots.txt          # 禁止搜索引擎收录
    └── vendor/             # 本地托管依赖（barcode-detector + zxing_reader.wasm + qrcode）
```

---

## 1. 本地运行与联调

推荐使用 `conda base` Python 环境：

```bash
cd backend
pip install -r requirements.txt
uvicorn app:app --host 127.0.0.1 --port 8000 --reload
```

启动后浏览器打开 `http://127.0.0.1:8000/` 即可本地联调：
- 开两个标签页：一个点「现场扫描」建房，另一个输入房间码进入远程端；
- 房主页底部折叠栏内置了「测试工具：手动推送模拟链接」，无需投影仪即可测试实时二维码重绘与自动跳转。

运行自动化测试：

```bash
cd backend
pytest -v
```

---

## 2. 生产部署指南（GitHub Pages + NAT 服务器 + Cloudflare Tunnel）

### 第一步：NAT 服务器部署后端（仅监听本机，无公网入站端口）

1. 上传 `backend/` 到 NAT 服务器并安装依赖：
   ```bash
   pip install -r requirements.txt
   ```
2. 启动后端（将 `ALLOWED_ORIGINS` 替换为你的 GitHub Pages 域名，`SERVE_FRONTEND=0` 关闭静态托管）：
   ```bash
   ALLOWED_ORIGINS="https://你的前端域名" \
   SERVE_FRONTEND=0 \
   uvicorn app:app --host 127.0.0.1 --port 8000
   ```
   可选环境变量（均有合理默认值）：
   - `ROOM_TTL_SECONDS=7200`（房间空闲过期时间，默认 2 小时）
   - `MAX_ROOMS=200`（最大同时活跃房间数）
   - `MAX_VIEWERS_PER_ROOM=100`（单房间最大人数）
   - `CREATE_RATE_LIMIT_PER_MIN=8`（单 IP 每分钟建房上限）
   - `MAX_WS_PER_IP=12`（单 IP 最大并发 WebSocket 连接数）

### 第二步：NAT 服务器配置 Cloudflare Tunnel（纯 TCP 模式，无需 UDP）

1. 在 Cloudflare Zero Trust 后台创建一个 Tunnel，将公开主机名（例如 `ws.你的域名`）指向 `http://127.0.0.1:8000`。
2. 在 NAT 服务器上运行 `cloudflared` 时**务必加上 `--protocol http2`**（强制纯 TCP，不依赖 UDP/QUIC）：
   ```bash
   cloudflared tunnel --protocol http2 run --token <你的_TUNNEL_TOKEN>
   ```
3. 验证后端已通过标准 443 HTTPS 暴露：
   ```bash
   curl https://ws.你的域名/api/health
   # 预期输出：{"status":"ok","rooms":0}
   ```

### 第三步：前端部署到 GitHub Pages

1. 修改 `docs/config.js`，填入你的后端地址：
   ```js
   window.APP_CONFIG = {
     PRODUCTION_BACKEND_URL: "https://ws.你的域名",
   };
   ```
2. 推送到 GitHub 仓库后，在仓库 **Settings -> Pages** 中：
   - Source 选择 **Deploy from a branch**
   - Branch 选择 `main`，目录选择 **`/docs`**
   - 绑定你的自定义域名并勾选 **Enforce HTTPS**。

---

## 安全与微信适配说明

- **无 `Referer` 暴露**：页面内置 `<meta name="referrer" content="no-referrer">`，自动跳转使用 `window.location.replace()`，手动打开链接带 `rel="noreferrer noopener"`。
- **防恶意跳转**：自动跳转严格校验 `http://` / `https://` 协议并阻止跳回本站；非网页文本内容会自动提示并切换至二维码展示模式。
- **房主独占推送**：建房返回的随机 `host_token` 仅保存在房主本地，远程端无法推送消息；房主刷新或断线重连后仍可恢复房主身份。
- **零外部 CDN 依赖**：`barcode-detector`、`zxing_reader.wasm` 和 `qrcode` 全部本地托管在 `docs/vendor/` 下，确保微信内置浏览器稳定快速加载。
