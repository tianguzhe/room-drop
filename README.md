# RoomDrop · 极简跨网房间快传

一个超轻量、零第三方依赖（纯 Go 标准库 + 原生 H5）的跨网络房间快传工具，专为**不同局域网之间（公司多网段 / 手机流量 ↔ 电脑）**随手互传文字、原图与文件而设计。

* **极简资源占用**：编译后单一静态二进制（约 7MB），运行时内存仅 **~3MB**，上传流式落盘，非常适合 1GB 内存的小型 VPS。
* **纯云端中继，稳定省心**：不依赖 WebRTC 打洞，任何网络环境（对称 NAT / 企业防火墙 / 蜂窝网络）开箱即用。
* **隐私优先 + 文件限时自动清理**：新建房间默认关闭历史同步；上传的普通文件上限 **99MB**，**10 分钟**后自动从云端删除并实时在界面标记为「已过期」；整个房间 2 小时无活动自动销毁。

---

## 核心特性

### 1. 房间与传输能力
* **免密即开即用**：首页支持输入任意房间号（支持数字、字母、中文）进入或自动新建，或一键生成 6 位易读随机房间码；本机浏览器自动记住最近使用过的房间。
* **扫码直达**：后端内置纯 Go 实现的二维码生成器（ISO/IEC 18004 V1–V10，支持长中文房间 URL），无需外部 CDN。
* **全中继多类型传输**：
  * **文字**：最高 5 万字，自动识别链接可点击，一键复制。
  * **原图**：支持 JPG/PNG/GIF/WebP/BMP/AVIF/HEIC，单张上限 `20MB`，魔数校验、原图不压缩，消息流内缩略预览 + 灯箱查看原图。
  * **任意文件**：支持点击 📎 或直接拖拽上传任意格式文件，单文件上限 **`99MB`**；上传后显示实时倒计时，**10 分钟到期后自动删除云端物理文件**，并通过 SSE 实时把前端界面更新为 **「已过期」**（禁用下载按钮，同时保留记录卡片供查看或手动删除）。
* **类微信文件传输助手体验**：
  * 桌面端支持 `Enter` 发送、`Shift+Enter` 换行、拖拽图片/文件、**`Ctrl+V / Cmd+V` 直接粘贴截图或文件**。
  * 上传进度条支持随时一键取消。
  * 手机端针对 iOS Safari / Android Chrome 软键盘做了 `visualViewport` 锁定，不缩放、不跳动。

### 2. 隐私保护与通知
* **默认关闭历史同步（`🔒`）**：新建房间默认不向后来加入的设备同步历史记录，避免他人误入看到之前的聊天与文件；点击顶栏 **「房间 xxx 🔒」** 可随时开启/关闭，状态实时同步给全房。
* **设备加入/离开横幅提醒**：有人进入或离开房间时，顶部立即弹出高亮横幅并在消息流留痕；点击顶栏 **「X 台在线 ▾」** 可查看房内所有在线设备，并可为本机设置**按房间持久化的自定义昵称**。
* **可选 Bark 推送通知**：支持在 `新建房间`、`新设备加入`、`手动清空`、`到期自动销毁`、`磁盘配额淘汰` 时异步推送通知到 iOS Bark，点通知直接跳转对应房间。

---

## 架构概览

```text
                ┌──────────────────────────────────────────────┐
                │            浏览器（PC / 手机 H5）              │
                │   SSE 实时接收事件 + 流式 Multipart 上传       │
                └──────────────────────┬───────────────────────┘
                                       │ HTTPS / SSE
                                       ▼
                ┌──────────────────────────────────────────────┐
                │          RoomDrop (Go 单二进制 · ~3MB RAM)    │
                │  - Hub: SSE 订阅 / 在线设备广播                │
                │  - Store: 流式写盘 / 文件 10m 自动删除 / 2h TTL │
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

### 方式二：Docker Compose 部署（推荐：直接拉取 GHCR 镜像）

推送代码到 `main` 分支或打 `v*` tag 时，GitHub Actions 会自动运行测试并构建 `linux/amd64` + `linux/arm64` 多架构镜像推送至 `ghcr.io/tianguzhe/room-drop:latest`。

```bash
# 首次启动或后续更新（零 VPS 编译开销）
docker compose pull && docker compose up -d
```

如需本地从源码构建，将 `docker-compose.yml` 中 `build: .` 取消注释后执行 `docker compose up -d --build`。

默认将容器内 `9444` 映射到宿主机 `127.0.0.1:9444`，数据持久化在 `./data`。

---

## 生产环境部署（HTTPS + 反代）

> 强烈建议生产环境启用 **HTTPS**：现代浏览器在 HTTPS 下才允许原生 Clipboard API（手机端一键复制更稳），且数据传输更安全。

1. **反向代理（推荐 Caddy）**：参考 [deploy/Caddyfile.example](deploy/Caddyfile.example)
   * 关键配置：`flush_interval -1`（关闭缓冲以保证 SSE 实时推送）、`request_body { max_size 110MB }`（放行 100MB 文件上传）。
   * 若使用 Nginx 反代，需配置 `proxy_buffering off;`、`proxy_http_version 1.1;`、`proxy_read_timeout 3600s;`、`client_max_body_size 110m;`、`proxy_request_buffering off;`。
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
| `DATA_DIR` | `./data` | 持久化数据目录（存储房间元数据、图片与限时文件） |
| `ROOM_TTL_SECONDS` | `7200` | 房间无活动自动销毁时长（秒，默认 2 小时） |
| `FILE_TTL_SECONDS` | `600` | 单个上传文件过期并自动从云端删除的时长（秒，默认 10 分钟） |
| `MAX_IMAGE_BYTES` | `20971520` | 单张原图大小上限（默认 `20MB`） |
| `MAX_FILE_BYTES` | `99000000` | 单个上传文件大小上限（默认 `99MB`，适配 Cloudflare 100MB 限制） |
| `MAX_TOTAL_BYTES` | `2147483648` | 全站磁盘总配额（默认 `2GB`，超限自动淘汰最旧房间） |
| `PUBLIC_BASE_URL` | 空 | 公网访问根地址（如 `https://send.example.com`，用于 Bark 通知跳转链接） |
| `BARK_URL` | 空 | Bark 推送地址（如 `https://api.day.app/YOUR_KEY`，留空则禁用） |
| `BARK_GROUP` | `RoomDrop` | Bark 通知分组名 |
| `BARK_EVENTS` | `create,join,clear,expire,evict` | 启用的 Bark 推送事件（逗号分隔） |

---

## 接口说明

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/`, `/r/{roomId}` | 返回内嵌 H5 单页应用 |
| `GET` | `/healthz` | 健康检查（返回 `200 ok`） |
| `GET` | `/api/qr?text=...` | 生成房间分享二维码（`image/svg+xml`） |
| `GET` | `/api/rooms/{roomId}` | 获取房间快照（`syncHistory=false` 时不返回历史消息） |
| `GET` | `/api/rooms/{roomId}/events` | SSE 实时事件流（`init` / `presence` / `message` / `file_expired` / `delete` / `clear` / `settings`） |
| `POST` | `/api/rooms/{roomId}/text` | 发送文字消息 |
| `POST` | `/api/rooms/{roomId}/images` | 流式上传原图（仅允许真实位图格式，最大 20MB） |
| `POST` | `/api/rooms/{roomId}/files` | 流式上传任意文件（最大 99MB，10 分钟后自动删盘并广播 `file_expired`） |
| `GET` | `/api/rooms/{roomId}/files/{msgId}` | 获取原图或下载文件（文件强制附件下载 + sandbox CSP；过期返回 `410 Gone`） |
| `DELETE` | `/api/rooms/{roomId}/messages/{msgId}` | 删除单条消息及对应云端文件 |
| `DELETE` | `/api/rooms/{roomId}` | 清空房间内所有消息与磁盘文件 |
| `POST` | `/api/rooms/{roomId}/settings` | 切换房间设置（如 `{"syncHistory": true}`） |
| `POST` | `/api/rooms/{roomId}/rename` | 修改本机在当前房间的在线昵称 |

---

## 安全与稳定性设计

* **流式落盘 + 并发限制**：大文件上传通过 `MultipartReader` 直接流式写入临时文件后原子 `Rename`，几乎不占内存；同时限制最大 4 个并发上传，保护 1GB 内存 VPS。
* **任意文件下载防 XSS**：普通文件下载强制 `Content-Type: application/octet-stream`、`Content-Disposition: attachment`、`Cache-Control: no-store`、`Content-Security-Policy: default-src 'none'; sandbox`，杜绝上传 HTML/SVG 触发存储型 XSS。
* **图片格式强校验**：图片接口读取前 512 字节验证魔数，仅放行真实位图格式（`JPG / PNG / GIF / WebP / BMP / AVIF / HEIC`）。
* **路径隔离**：房间存储目录使用房间名 `SHA-256` 哈希，彻底杜绝路径遍历。
* **反代 IP 防伪造**：限流器仅在直连来源为本机回环（`127.0.0.1 / ::1`）时才信任 `X-Real-IP` / `X-Forwarded-For`。

---

## 常用开发命令

```bash
gofmt -w *.go
go vet ./...
go test -race -v ./...
```
