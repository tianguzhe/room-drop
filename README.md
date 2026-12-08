# RoomDrop · 极简跨网房间快传

一个超轻量、零第三方依赖（纯 Go 标准库 + 原生 H5）的跨网络房间快传工具，专为**不同局域网之间（公司多网段 / 手机流量 ↔ 电脑）**随手互传文字、原图与文件而设计。

* **极简资源占用**：编译后单一静态二进制（约 7MB），运行时内存仅 **~3MB**，非常适合 1GB 内存的小型 VPS。
* **WebRTC P2P 优先 + 服务器自动兜底**：全员在线且网络允许时走端到端 P2P 直传；单人在线或受企业防火墙限制时无缝切回服务器中转。
* **隐私优先设计**：新建房间默认关闭历史同步、2 小时无活动自动销毁、设备加入/离开实时横幅提醒 + 可选 Bark 推送。

---

## 核心特性

### 1. 房间与传输能力
* **免密即开即用**：首页支持输入任意房间号（支持数字、字母、中文）进入或自动新建，或一键生成 6 位易读随机房间码；本机浏览器自动记住最近使用过的房间。
* **扫码直达**：后端内置纯 Go 实现的二维码生成器（ISO/IEC 18004 V1–V10，支持长中文房间 URL），无需外部 CDN。
* **智能双通道（Mesh P2P + 自动中转）**：
  * **`⚡ P2P 直连`**（全员在线且 WebRTC 打洞成功，支持 2 台及 3+ 台设备 Mesh 全互联）：
    * 文字、原图以及**任意类型文件**（单文件最大 `200MB`，16KB 流式分片 + 背压控制）直接点对点传输，**零服务器流量、不落盘**。
    * 发送端与接收端拥有独立进度条，支持传输中途一键 **0 延迟取消**。
  * **`☁️ 服务器中转`**（仅 1 台设备在线、或处于对称 NAT / 禁 UDP 防火墙下，8 秒握手超时自动切回）：
    * **严格仅允许文字与位图图片**（单张上限 `20MB`，原图不压缩，魔数校验拦截 SVG 等非图片文件）。
    * 房间无新活动 **2 小时** 后自动清理磁盘文件；支持随时单条删除或一键清空。
* **类微信文件传输助手体验**：
  * 桌面端支持 `Enter` 发送、`Shift+Enter` 换行、拖拽文件、**`Ctrl+V / Cmd+V` 直接粘贴截图**。
  * 手机端针对 iOS Safari / Android Chrome 软键盘做了 `visualViewport` 锁定，不缩放、不跳动。
  * 图片消息流内自适应缩略预览（最大 `220×220`），点击灯箱查看原图，一键下载原文件；文字一键复制。

### 2. 隐私保护与通知
* **默认关闭历史同步（`🔒`）**：新建房间默认不向后来加入的设备同步历史记录（同时限制服务端中转历史与 P2P 历史同步），避免他人误入看到之前的聊天与文件；点击顶栏 **「房间 xxx 🔒」** 可随时开启/关闭，状态实时同步给全房。
* **设备加入/离开横幅提醒**：有人进入或离开房间时，顶部立即弹出高亮横幅并在消息流留痕；点击顶栏 **「X 台在线 ▾」** 可查看房内所有在线设备及 P2P 状态，并可为本机设置**按房间持久化的自定义昵称**。
* **可选 Bark 推送通知**：支持在 `新建房间`、`新设备加入`、`手动清空`、`到期自动销毁`、`磁盘配额淘汰` 时异步推送通知到 iOS Bark，点通知直接跳转对应房间。

---

## 架构概览

```text
                ┌──────────────────────────────────────────────┐
                │            浏览器（PC / 手机 H5）              │
                │  WebRTC Mesh DataChannel（16KB 流式分片直传）  │
                └──────┬───────────────────────────────┬───────┘
                       │ 1. 信令 / 实时事件 (SSE)        │ 2. 离线或打洞失败时
                       │    POST /signal, GET /events   │    自动降级中转 (仅文字/图片)
                       ▼                               ▼
                ┌──────────────────────────────────────────────┐
                │          RoomDrop (Go 单二进制 · ~3MB RAM)    │
                │  - Hub: SSE 订阅 / 在线设备 / 信令转发         │
                │  - Store: 流式写盘 / 2h TTL / 2GB 配额淘汰     │
                │  - QR: 纯 Go SVG 二维码 (V1-V10)              │
                │  - Bark: 异步事件推送队列                      │
                └──────────────────────────────────────────────┘
```

---

## 快速开始

### 方式一：本地 Go 直接运行（开发/测试）

环境要求：Go `1.24+`（零第三方依赖，无需 `go get`）

```bash
# 运行全部单元测试（含竞态检测）
go test -race -v ./...

# 启动本地服务（默认监听 :9444）
go run .
```

打开浏览器访问 `http://localhost:9444` 即可体验。

### 方式二：Docker Compose 部署

```bash
# 如需启用 Bark 通知，先编辑 docker-compose.yml 填入 BARK_URL 与 PUBLIC_BASE_URL
docker compose up -d --build
```

默认将容器内 `9444` 映射到宿主机 `127.0.0.1:9444`，数据持久化在 `./data`。

---

## 生产环境部署（HTTPS + 反代）

> 强烈建议生产环境启用 **HTTPS**：现代浏览器在 HTTPS 下才允许原生 Clipboard API（手机端一键复制更稳），且数据传输更安全。

1. **反向代理（推荐 Caddy）**：参考 [deploy/Caddyfile.example](deploy/Caddyfile.example)
   * 关键配置：`flush_interval -1`（关闭缓冲以保证 SSE 实时推送）、`request_body { max_size 25MB }`（放行 20MB 原图上传）。
   * 若使用 Nginx 反代，需配置 `proxy_buffering off;`、`proxy_http_version 1.1;`、`proxy_read_timeout 3600s;`、`client_max_body_size 25m;`。
2. **与现有服务共用 443 端口（可选）**：
   * 如果服务器 443 端口已被其他 TLS 服务占用，可参考 [deploy/sni-nginx.conf.example](deploy/sni-nginx.conf.example) 用 Nginx `stream` + `ssl_preread` 按 SNI 域名做 L4 纯 TCP 透传，无需修改客户端端口。
3. **小内存 VPS 交叉编译加速部署（可选）**：
   ```bash
   CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o roomdrop-linux .
   ```

---

## 环境变量说明

完整示例见 [.env.example](.env.example)：

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `ADDR` | `:9444` | HTTP 监听地址（反代部署建议设为 `127.0.0.1:9444`） |
| `DATA_DIR` | `./data` | 持久化数据目录（存储房间元数据与中转图片） |
| `ROOM_TTL_SECONDS` | `7200` | 房间无活动自动销毁时长（秒，默认 2 小时） |
| `MAX_IMAGE_BYTES` | `20971520` | 中转模式下单张图片大小上限（默认 `20MB`） |
| `MAX_TOTAL_BYTES` | `2147483648` | 中转模式全站图片磁盘总配额（默认 `2GB`，超限自动淘汰最旧房间） |
| `PUBLIC_BASE_URL` | 空 | 公网访问根地址（如 `https://send.example.com`，用于 Bark 通知跳转链接） |
| `BARK_URL` | 空 | Bark 推送地址（如 `https://api.day.app/YOUR_KEY`，留空则禁用） |
| `BARK_GROUP` | `RoomDrop` | Bark 通知分组名 |
| `BARK_EVENTS` | `create,join,clear,expire,evict` | 启用的 Bark 推送事件（逗号分隔） |

---

## 接口与协议说明

### HTTP / SSE 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/`, `/r/{roomId}` | 返回内嵌 H5 单页应用 |
| `GET` | `/healthz` | 健康检查（返回 `200 ok`） |
| `GET` | `/api/qr?text=...` | 生成房间分享二维码（`image/svg+xml`） |
| `GET` | `/api/rooms/{roomId}` | 获取房间快照（`syncHistory=false` 时不返回历史消息） |
| `GET` | `/api/rooms/{roomId}/events` | SSE 实时事件流（`init` / `presence` / `signal` / `message` / `delete` / `clear` / `settings`） |
| `POST` | `/api/rooms/{roomId}/text` | 发送中转文字消息 |
| `POST` | `/api/rooms/{roomId}/images` | 流式上传中转原图（仅允许真实位图格式） |
| `GET` | `/api/rooms/{roomId}/files/{msgId}` | 获取中转原图（加 `?download=1` 触发直接下载） |
| `DELETE` | `/api/rooms/{roomId}/messages/{msgId}` | 删除单条消息及对应图片文件 |
| `DELETE` | `/api/rooms/{roomId}` | 清空房间内所有消息与磁盘文件 |
| `POST` | `/api/rooms/{roomId}/settings` | 切换房间设置（如 `{"syncHistory": true}`） |
| `POST` | `/api/rooms/{roomId}/rename` | 修改本机在当前房间的在线昵称 |
| `POST` | `/api/rooms/{roomId}/signal` | WebRTC 点对点信令定向转发（`offer` / `answer` / `ice`） |

### WebRTC DataChannel 协议（JSON 控制帧 + 二进制分片）
* 文本：`{"kind":"text","id","text","clientId","senderName","createdAt"}`
* 图片/文件：`img_start` / `file_start` → 若干 `16KB` `ArrayBuffer` 分片 → `img_end` / `file_end`（取消时发送 `transfer_cancel`）
* 同步控制：`sync_index` / `sync_fetch`（仅当房间开启 `syncHistory` 时生效）、`delete`、`clear`

---

## 安全与稳定性设计

* **图片格式强校验**：读取文件前 512 字节验证魔数，仅放行 `JPG / PNG / GIF / WebP / BMP / AVIF / HEIC`，明确拦截 `SVG / HTML / 可执行文件` 防止存储型 XSS。
* **流式落盘 + 并发限制**：图片上传不整包读入内存，流式写入临时文件后原子 `Rename`；同时限制最大 4 个并发大图上传，保护 1GB 内存 VPS。
* **路径隔离**：房间存储目录使用房间名 `SHA-256` 哈希，彻底杜绝路径遍历。
* **反代 IP 防伪造**：限流器仅在直连来源为本机回环（`127.0.0.1 / ::1`）时才信任 `X-Real-IP` / `X-Forwarded-For`。
* **移动端内存保护**：前端 P2P 历史同步缓存限制单文件 `≤ 30MB`、总计 `≤ 80MB`（FIFO 淘汰），避免手机浏览器内存溢出。

---

## 目录结构

```text
.
├── main.go                     # HTTP 路由、限流、SSE 推送、静态资源与服务启动
├── store.go                    # 房间与消息存储、流式写盘、2h 过期与 2GB 配额清理
├── hub.go                      # 房间在线设备表、SSE 广播与 WebRTC 定向信令转发
├── qr.go                       # 纯 Go 二维码 SVG 生成器（ISO V1-V10）
├── bark.go                     # Bark 异步推送队列
├── main_test.go                # 单元测试（覆盖核心接口、SSE、信令、隐私开关、Bark、QR）
├── web/
│   ├── index.html              # H5 页面结构（首页、房间聊天、弹窗、灯箱）
│   ├── style.css               # 移动端优先响应式样式与软键盘适配
│   └── app.js                  # SSE 同步、WebRTC Mesh P2P 分片传输、剪贴板与交互逻辑
├── deploy/
│   ├── Caddyfile.example       # Caddy 自动 HTTPS 反代配置示例
│   └── sni-nginx.conf.example  # 443 端口 SNI 分流配置示例
├── Dockerfile                  # 多阶段 Alpine 镜像构建
├── docker-compose.yml          # 容器编排模板
├── .env.example                # 环境变量参考
├── .dockerignore
├── .gitignore
└── README.md
```

---

## 常用开发命令

```bash
gofmt -w *.go
go vet ./...
go test -race -v ./...
```
