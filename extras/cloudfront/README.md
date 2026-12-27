# XHTTP 上下行分离（CloudFront）

上行直连服务器，下行经过 Amazon CloudFront。适用于服务器到客户端的下载线路较差、而 CloudFront 节点到客户端的线路较好的情况。

```text
上行：客户端 ───────────────→ 服务器（XHTTP-TLS 端口）
下行：客户端 ←── CloudFront ←── 服务器（同一个端口）
```

需要先创建 CloudFront 分配，再用一条命令增加节点。原来的节点不受影响。

## 限制

- 只支持 **XHTTP-TLS**。Reality、TLS-Vision 和 Hysteria2 不能经过 CloudFront；WebSocket 和 gRPC 的上下行在同一条连接里，不能分离。
- 需要域名安装的服务器，无域名安装不支持。
- **不能应对服务器 IP 被封**：上行仍然直连，IP 无法访问时节点不可用。
- **不减少服务器的流量**：下行数据仍由服务器发出，再经过 CloudFront。
- 下行连续一段时间没有数据时，CloudFront 会断开连接，时长由下面的「响应超时」决定。网页、下载和视频不受影响，长时间空闲的连接（例如 SSH）需要重新连接。
- CloudFront 国际版在中国大陆没有节点，速度取决于运营商和地区，使用前应与直连对比。
- 每台服务器只能设置一个 CloudFront 域名和下行地址。

## 费用

以下为 2026 年 12 月的情况，以 [CloudFront 定价页](https://aws.amazon.com/cloudfront/pricing/)为准。

| 计费方案 | 每月额度 | 超出后 | WAF |
|---|---|---|---|
| 按量付费 | 发往客户端的流量 1 TB，1000 万次请求 | 按量收费，亚洲节点约每 GB 0.12 美元 | 可以不启用；启用后另外收费 |
| 固定费率 Free | 100 GB，100 万次请求 | 不收费，长期超出可能降低性能 | 必须启用 |

- 上行经过 CloudFront 时，CloudFront 发往服务器的流量另外计费（日本、香港约每 GB 0.06 美元）。本文的上行是直连，不产生这项费用。
- 使用按量付费时，建议在 AWS 的「账单与成本管理」中设置预算提醒。提醒只发送通知，不会停止服务。
- 使用前请自行确认用途符合 AWS 的服务条款。

## 1. 开启 XHTTP-TLS

```bash
sudo ezx protocol enable xhttp-tls     # 已经开启的可以跳过
sudo ezx protocol list                 # 查看 XHTTP-TLS 的端口
```

在云服务商的安全组放行这个 TCP 端口。服务器域名的 DNS 记录需要直接指向服务器；使用 Cloudflare DNS 时设为「仅 DNS」。

## 2. 创建 CloudFront 分配

在 AWS 控制台打开 CloudFront → 创建分配。新账号提示需要验证时，在 AWS Support 提交「账户和账单」类工单申请开通。控制台的选项名称和位置可能随版本变化。

**源站**

| 选项 | 值 |
|---|---|
| 源域（Origin domain） | 服务器的域名，例如 `vps.example.com`，手动输入 |
| 协议 | 仅 HTTPS |
| HTTPS 端口 | XHTTP-TLS 的端口，例如 `8087` |
| 最低源 SSL 协议 | TLSv1.2 |
| 源路径（Origin path） | 留空 |
| 响应超时（Response timeout） | 60 秒 |
| 保持连接超时（Keep-alive timeout） | 60 秒 |

**默认缓存行为**

| 选项 | 值 |
|---|---|
| 自动压缩对象 | 否 |
| 查看器协议策略 | 仅 HTTPS |
| 允许的 HTTP 方法 | GET、HEAD、OPTIONS、PUT、POST、PATCH、DELETE |
| 缓存策略 | `CachingDisabled` |
| 源请求策略 | `AllViewerExceptHostHeader` |

源请求策略不能选 `AllViewer`：它会把 CloudFront 的域名作为 Host 发给服务器，与服务器上的配置不一致。

**其他设置**

| 选项 | 值 |
|---|---|
| WAF | 按量付费时不启用 |
| 价格级别 | 包含亚洲的级别，或使用所有边缘站点 |
| HTTP 版本 | 支持 HTTP/2 |
| 备用域名和证书 | 留空，使用默认的 `dxxxxxxxx.cloudfront.net` |

创建后等待状态变为已部署，记下分配域名，然后检查回源：

```bash
curl -sI https://dxxxxxxxx.cloudfront.net/
```

返回 `200` 表示回源正常，内容是服务器的伪装站。`x-amz-cf-pop` 是当前使用的节点，前三个字母为机场代码，例如 `HKG` 为香港、`NRT` 为东京。返回 `502` 时检查源域、端口和安全组。

## 3. 增加 CloudFront 节点

需要 easyxray 1.2.0 或更新的版本。在服务器上运行：

```bash
sudo ezx protocol set xhttp-tls cdn dxxxxxxxx.cloudfront.net
```

也可以在菜单「协议管理 → XHTTP-TLS」中设置。脚本先检查通过 CloudFront 能否访问这台服务器，成功后增加一个名为 `XHTTP-CloudFront` 的节点，原来的 XHTTP-TLS 节点保留，端口和 Xray 配置不变。

- 节点出现在 `ezx sub`、本机订阅和 Worker 的合并订阅中，客户端更新订阅即可。Worker 限定协议时，它跟随 XHTTP-TLS。
- 在 mihomo 中只能手动选择，不参与「自动选择」和「故障切换」，避免自动使用 CloudFront 的流量。管理页面需要 2.5.0 或更新的版本。
- 支持 v2rayN（Xray 内核）、Shadowrocket 和 mihomo（已测试 v1.19.36）。

需要指定 CloudFront 节点时，在后面加上下行地址：

```bash
sudo ezx protocol set xhttp-tls cdn dxxxxxxxx.cloudfront.net 192.0.2.10
```

指定 IP 不是 AWS 支持的用法，IP 变化后需要重新设置；默认域名没有这个问题。

### 单独生成链接

不同运营商默认分到的节点不同。每台服务器只能设置一个下行地址，需要多个时，用本目录的 [`link.sh`](link.sh) 单独生成链接：

```bash
wget -N https://raw.githubusercontent.com/driftray/easyxray/main/extras/cloudfront/link.sh
bash link.sh dxxxxxxxx.cloudfront.net 192.0.2.10
```

按提示粘贴 `ezx sub` 中的 XHTTP-TLS 链接。脚本需要 `jq`，只转换文本，不联网，也不修改服务器。生成的链接不会进入订阅，需要手动导入。链接包含节点凭据，不要公开。

### 手动填写

**v2rayN**：复制原来的 XHTTP-TLS 节点，在传输设置的 `extra` 中填写，`path` 与原节点相同：

```json
{
  "downloadSettings": {
    "address": "dxxxxxxxx.cloudfront.net",
    "port": 443,
    "network": "xhttp",
    "security": "tls",
    "tlsSettings": {
      "serverName": "dxxxxxxxx.cloudfront.net",
      "alpn": ["h2"],
      "fingerprint": "chrome"
    },
    "xhttpSettings": {
      "host": "dxxxxxxxx.cloudfront.net",
      "path": "/原节点的path",
      "mode": "auto"
    }
  }
}
```

**Shadowrocket**：复制原来的 XHTTP-TLS 节点，在 XHTTP 设置的末尾填写以下 4 项，其他不变：

| 字段 | 值 |
|---|---|
| DownloadTargetHost | `dxxxxxxxx.cloudfront.net`，或指定的节点 IP |
| DownloadTargetPort | `443` |
| DownloadServerName | `dxxxxxxxx.cloudfront.net` |
| DownloadHTTPHost | `dxxxxxxxx.cloudfront.net` |

通过订阅或链接导入时，这 4 项会自动填写。

## 4. 确认下行经过 CloudFront

使用新节点下载文件，同时在服务器上运行，把 `8087` 换成 XHTTP-TLS 的端口：

```bash
ss -Htn state established '( sport = :8087 )' | awk '{print $4}' | sed 's/:[0-9]*$//' | sort | uniq -c
```

- 除了客户端的公网 IP，还有属于 Amazon 的 IP：分离已生效。
- 只有客户端的 IP：客户端没有使用下行设置，下行仍是直连。

出口 IP 在两种情况下都是服务器的 IP，不能用来判断。确认生效后，再与原来的 XHTTP-TLS 节点交替测速，建议包含晚高峰。

## 常见问题

| 现象 | 处理 |
|---|---|
| 能连接，但没有下载速度 | 检查 `path` 是否与原节点一致，源请求策略是否为 `AllViewerExceptHostHeader` |
| 返回 `403` | 检查允许的 HTTP 方法；上行误走 CloudFront 时，WAF 会拦截超过 8 KB 的请求 |
| 返回 `502` | 检查源域、HTTPS 端口、安全组和服务器证书 |
| 空闲后断开 | 由响应超时引起，重新连接即可 |

## 停用

```bash
sudo ezx protocol set xhttp-tls cdn off
```

客户端更新订阅后，CloudFront 节点消失。然后在 CloudFront 控制台停用分配，等待部署完成后删除。
