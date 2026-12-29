# easyxray 使用说明

- [特点](#特点)
- [支持的协议](#支持的协议)
- [安装前准备](#安装前准备)
- [安装](#安装)
  - [交互式安装](#交互式安装)
  - [非交互式安装](#非交互式安装)
  - [无域名安装](#无域名安装)
  - [手动安装](#手动安装)
  - [从备份恢复](#从备份恢复)
- [客户端设置](#客户端设置)
  - [推荐客户端](#推荐客户端)
  - [mihomo 策略组](#mihomo-策略组)
  - [网页管理与合并订阅](#网页管理与合并订阅)
  - [Hysteria2 带宽](#hysteria2-带宽)
- [菜单使用说明](#菜单使用说明)
- [命令参考](#命令参考)
- [工作原理](#工作原理)
- [文件位置](#文件位置)
- [常见问题](#常见问题)
- [更新](#更新)
- [卸载](#卸载)

## 特点

- **修改安全**：所有修改先经过 `xray run -test` 和 `nginx -t` 校验，通过后才替换；替换后服务启动失败或端口没有监听，自动恢复到上一份配置。保留最近 5 份快照，可以随时回滚。
- **安装与更新安全**：不运行第三方安装脚本或二进制。easyxray 自身从本仓库的 GitHub Release 下载并校验 SHA256；证书使用系统软件源中的 `certbot` 申请，密钥为 ECDSA P-384（以前申请的 P-256 证书在下次自动续期时换成 P-384）；Xray 从官方 GitHub Release 下载，并用官方 `.dgst` 文件校验 SHA256；geo 数据与 Xray 官方发布包同源，校验 SHA256 并确认当前规则可用后才替换；WARP 直接调用 Cloudflare 的注册接口。
- **运行安全**：Xray 以专用的 `easyxray` 用户运行，只授予监听低端口和创建 WARP 网卡两项权限。状态文件和证书私钥只有 root 和服务用户可读。系统的 MPTCP 默认关闭，Xray 不低于安全版本 v26.10.31（见 [XTLS/Xray-core#7291](https://github.com/XTLS/Xray-core/pull/7291)）。服务器做 MPTCP 多路聚合时可以用 `ezx mptcp on` 开启；自己在 sysctl 里设置过 `net.mptcp.enabled` 的，easyxray 不修改。
- **防主动探测**：所有 TCP 端口对外都表现为同一个 Nginx 网站，使用同一张证书，同样支持 HTTP/2。Reality 未通过认证的连接转给本机 Nginx；XHTTP-TLS 由 Nginx 处理 TLS 后转发给 Xray；VLESS-TLS-Vision 按协商结果回落到 Nginx。
- **少暴露端口**：推荐安装只启用两个协议。除 Reality-Vision 固定使用 443 外，其他协议的端口在指定范围内随机选择。
- **独立的密钥**：Reality 密钥、shortId、XHTTP 路径和 Hysteria2 混淆密码都在安装时随机生成，可以随时重新生成。
- **多用户**：用户以邮箱区分，每个用户有独立的订阅地址。
- **自动切换节点**：mihomo 订阅自带「自动选择」和「故障切换」，见[mihomo 策略组](#mihomo-策略组)。
- **网页管理**（可选）：部署基于 Cloudflare Worker 的管理页面，集中管理一台或多台服务器，支持用量看板、用户管理、到期日、Telegram 通知、在线升级和多服务器合并订阅。见[网页管理与合并订阅](#网页管理与合并订阅)。
- **分流与屏蔽**：指定网站走 WARP、从服务器直连，或直接屏蔽，匹配顺序为屏蔽、直连、WARP。一键开启 WARP，默认将 `geosite:cn`、`geoip:cn` 分流到 WARP，优先走 WARP 的 IPv6、不通时用 IPv4。添加规则时直接写 `anthropic`、`openai` 等名称即可，会自动在 geosite 列表中查找。geo 数据每周自动更新。
- **屏蔽 BT**：默认屏蔽 BT 下载，避免 VPS 收到版权投诉。
- **备份与迁移**：一条命令导出备份，在新服务器上恢复后沿用原来的用户和密钥，客户端不用重新导入。
- **中文菜单**：所有操作都用数字选择，删除前需要确认。

## 支持的协议

| 编号 | 协议 | 传输 | 默认端口 | 推荐安装 | 适用场景 |
|---|---|---|---|:---:|---|
| 1 | VLESS + Reality + Vision | TCP | 443 | ✓ | 日常使用，速度快、CPU 占用低 |
| 2 | Hysteria2 | UDP | 16384-16402 内随机 | ✓ | 丢包较多或 UDP 表现更好的线路 |
| 3 | VLESS + XHTTP + TLS | TCP | 随机 | | 备用 |
| 4 | VLESS + Reality + XHTTP | TCP | 随机 | | 备用 |
| 5 | VLESS + TLS + Vision | TCP | 随机 | | 备用 |

随机端口默认在 `8000-8100` 范围内选择空闲端口（Hysteria2 在 `16384-16402` 内），选定后固定不变。XHTTP-TLS 的端口由 Nginx 监听，XHTTP 路径转发给 Xray，其他路径返回伪装站点。

Hysteria2 的端口、Salamander 混淆（默认关闭）、端口跳跃（默认关闭）和服务端带宽（默认不设置）可以在「协议管理」里修改。从旧版本升级时保持原样。

## 安装前准备

1. **一台 VPS**：Debian 12+ 或 Ubuntu 22.04+，x86_64 或 arm64，可以使用 root，有独立的公网 IPv4。暂不支持：
   - **NAT VPS**（多台共用一个公网 IPv4，只分配部分转发端口）：申请证书需要 80 端口，Reality-Vision 需要 443 端口。
   - **纯 IPv6 VPS**：GitHub 不支持 IPv6，无法下载 easyxray 和 Xray。
2. **一个域名**：A 记录解析到这台 VPS 的公网 IP。没有域名时可以使用[无域名安装](#无域名安装)。
3. **在云服务商的安全组中放行端口**：

   | 协议 | 端口 | 用途 |
   |---|---|---|
   | TCP | 80 | 申请和续期证书 |
   | TCP | 443 | Reality-Vision |
   | UDP | 16384-16402 | Hysteria2 |
   | TCP | 8000-8100 | 其他协议（安装完成后可以只保留实际使用的端口） |

   系统自带的防火墙（ufw / firewalld / iptables）由 easyxray 自动配置。

4. **服务器上没有安装其他代理管理脚本或面板**，以免端口和证书冲突。

## 安装

以 root 身份下载并运行安装脚本 `install.sh`：

```bash
sudo -i
wget -N https://raw.githubusercontent.com/driftray/easyxray/main/install.sh && bash install.sh
```

已经是 root 时不需要 `sudo -i`。没有 wget 时用 curl：

```bash
curl -fsSLO https://raw.githubusercontent.com/driftray/easyxray/main/install.sh && bash install.sh
```

以后每次都可以用同一条命令：没有安装时进行安装，已经安装时进入管理菜单，有新版本时会提示。安装完成后也可以直接使用 `easyxray` 或快捷命令 `ezx`，下文以 `ezx` 为例。

安装脚本先检查环境，有问题时列出后停止；全部通过后从 GitHub Release 下载程序包，校验 SHA256 后开始安装：

```
检查环境
  ✓ root 权限
  ✓ 系统 Debian 12+ / Ubuntu 22.04+
  ✓ CPU 架构 x86_64 / arm64
  ✓ systemd
  ✓ 没有发现其他代理脚本或面板
  ✓ TCP 443 空闲（Reality-Vision）
  ✓ TCP 80 可用（申请证书）
  ✓ IPv4 网络
  ✓ 磁盘剩余空间 ≥ 300 MB
  ✓ 下载工具 curl
  ✓ 可以访问 github.com

下载 easyxray
  ✓ SHA256 校验通过
  ✓ 已解压到 /opt/easyxray
```

安装过程依次完成：安装软件包 → 下载并校验 Xray → 申请证书 → 开启 BBR → 配置日志轮转 → 生成配置并启动服务。完成后显示各协议的端口、需要在安全组放行的端口，以及第一个用户的订阅地址和二维码。

证书由 Let's Encrypt 签发，安装即表示同意其[服务条款](https://letsencrypt.org/repository/)。安装中途失败时，按提示处理后重新运行同一条命令即可继续，已生成的密钥、端口和用户会保留。

### 交互式安装

不带参数运行 `bash install.sh`，环境检查和下载完成后进入安装菜单：

```
╭────────────────────────────────────────────────────────
│
│   ┌─┐┌─┐┌─┐┬ ┬─┐ ┬┬─┐┌─┐┬ ┬
│   ├┤ ├─┤└─┐└┬┘┌┴┬┘├┬┘├─┤└┬┘
│   └─┘┴ ┴└─┘ ┴ ┴ └─┴└─┴ ┴ ┴
│   简单、安全的 Xray 管理工具，从一台到多台服务器
│   一条命令安装 · 失败自动回滚 · 网页管理用户和用量
│
├────────────────────────────────────────────────────────
│ 还没有安装，请选择安装方式：
├────────────────────────────────────────────────────────
│ 1  推荐安装
│    Reality-Vision + Hysteria2，暴露的端口最少
│ 2  完全安装
│    全部 5 个协议
│ 3  无域名安装
│    不推荐，只在没有域名时使用
│ 4  从备份恢复
│    沿用备份里的用户、密钥和端口，客户端不用重新导入
│ 0  退出
╰────────────────────────────────────────────────────────
```

选择 1 或 2，按提示输入域名和第一个用户的邮箱（直接回车自动生成）即可。

### 非交互式安装

在 `install.sh` 后面加上安装参数，全程不提问，适合自动化部署：

```bash
# 推荐安装：Reality-Vision + Hysteria2
bash install.sh --domain box.example.com

# 完全安装：全部 5 个协议，并指定第一个用户的邮箱
bash install.sh --domain box.example.com --full --email alice@example.com

# 不保存脚本，下载后直接运行
curl -fsSL https://raw.githubusercontent.com/driftray/easyxray/main/install.sh | bash -s -- --domain box.example.com --full
```

| 参数 | 说明 |
|---|---|
| `--domain 域名` | 必填，已解析到本机的域名 |
| `--full` | 安装全部 5 个协议 |
| `--protocols a,b` | 指定要安装的协议，例如 `--protocols reality-vision,xhttp-tls`。无域名安装必须包含 `reality-vision` |
| `--port-range 起-止` | 随机端口的范围，默认 `8000-8100` |
| `--email 邮箱` | 第一个用户的邮箱，不填时自动生成 `随机前缀@xray.fake` |
| `--worker 地址 密钥` | 安装后接入 Worker，不创建本机用户。完整的命令在 Worker 管理页面添加服务器时显示。已经安装时只接入。不能和 `--email` 同时使用 |
| `--hy2-port 端口` | Hysteria2 的端口，不填时在 `16384-16402` 内随机选择 |
| `--hy2-hop 起-止` | 打开 Hysteria2 端口跳跃，例如 `16384-16402` |
| `--hy2-bandwidth 上行,下行` | Hysteria2 服务端带宽上限（Mbps），可选；写 `test` 时现场测速 |
| `--version 版本` | 安装指定版本，例如 `--version v1.2.3`，不填时安装最新版本 |
| `--restore 备份文件` | 从备份恢复，见[从备份恢复](#从备份恢复) |
| `--no-domain` | 无域名安装，见[无域名安装](#无域名安装) |
| `--target 域名` | 无域名安装的伪装域名，不填时自动推荐 |
| `--address IP` | 无域名安装时客户端连接的 IP，不填时自动获取 |

已经安装时带参数运行只会提示已安装，不会重复安装；带 `--worker` 时接入 Worker。

### 无域名安装

在没有域名或需要应急通道时使用，日常使用推荐域名安装。只安装 Reality，借用第三方网站伪装，比使用自己的域名更容易被识别：

```bash
bash install.sh --no-domain                                  # 只装 Reality-Vision，自动推荐伪装域名
bash install.sh --no-domain --full --target www.example.com  # 加上 Reality-XHTTP，指定伪装域名
```

也可以在安装菜单中选择「3 无域名安装」。伪装域名需要支持 TLS 1.3 和 HTTP/2，且不在 Cloudflare 后面，可以用 `ezx target probe [域名]` 探测，`ezx target set 域名` 更换。未通过认证的回落连接传输一定量后会限速，限速参数每台服务器各不相同。

可以接入 Worker（需要 easyxray 1.1.4 和管理页面 2.4.0 或更新版本），节点会出现在用户的订阅里。每 10 分钟同步一次，运行 `ezx worker sync` 立即同步。

限制：只能用 Reality 协议；本机不提供订阅地址，没有接入 Worker 时需要逐条导入分享链接；改用域名需要完全卸载后重新安装。

### 手动安装

不使用安装脚本时，按以下步骤安装：

```bash
sudo -i
apt-get update && apt-get install -y curl ca-certificates
mkdir -p /opt/easyxray && cd /opt/easyxray
curl -fLO https://github.com/driftray/easyxray/releases/latest/download/easyxray.tar.gz
curl -fLO https://github.com/driftray/easyxray/releases/latest/download/easyxray.tar.gz.sha256
sha256sum -c easyxray.tar.gz.sha256 && tar -xzf easyxray.tar.gz && rm -f easyxray.tar.gz*
/opt/easyxray/easyxray
```

### 从备份恢复

换服务器时，先在旧服务器上导出备份（菜单「7 备份与回滚 → 2 导出备份」，或 `ezx backup`），把备份文件复制到新服务器，再把域名解析到新服务器的 IP，然后运行：

```bash
bash install.sh --restore /root/easyxray-backup-20261027-120000.tar.gz
```

也可以不带参数运行 `bash install.sh`，在安装菜单中选择「4 从备份恢复」。恢复后沿用原来的用户、密钥、端口和分流规则，证书在新服务器上重新申请，客户端不需要重新导入订阅（无域名安装因为 IP 变了，需要重新导入节点）。

备份文件包含全部用户和密钥，请妥善保管。

## 客户端设置

查看订阅地址：

```bash
sudo ezx sub
```

将订阅地址导入客户端。节点名称格式为「用户名_协议名」，例如 `alice_Reality-Vision`。

### 推荐客户端

| 客户端 | 平台 | 获取 | 设置 |
|---|---|---|---|
| Shadowrocket | iOS、iPadOS、macOS（Apple 芯片） | [App Store](https://apps.apple.com/us/app/shadowrocket/id932747118)（付费，需非中国大陆区账号） | 在「设置 → TCP」中选择支持 X25519MLKEM768 的较新 TLS 指纹，例如 `chrome140`、`safari26_3` |
| v2rayN | Windows、macOS、Linux | [GitHub](https://github.com/2dust/v2rayN/releases) | 使用默认设置 |
| FlClash | Windows、macOS、Linux、Android | [GitHub](https://github.com/chen08209/FlClash/releases) | 导入 mihomo 订阅地址。macOS 首次打开如果提示无法验证，在「系统设置 → 隐私与安全性」中选择「仍要打开」 |

其他 mihomo 内核的客户端（如 Clash Verge）也使用专用的 mihomo 订阅地址，配置已包含连接 Reality 需要的设置，mihomo v1.19.33 上 5 个协议均已测试通过。

sing-box 内核的客户端（如 Hiddify、Karing）目前还不支持 Xray 26.9.8 起 Reality 要求的 X25519MLKEM768（[SagerNet/sing-box#4520](https://github.com/SagerNet/sing-box/issues/4520)），sing-box v1.14.4 实测无法连接 Reality-Vision，Reality-XHTTP 依赖同样的握手，可以改用 Hysteria2、XHTTP-TLS 或 VLESS-TLS-Vision。

### mihomo 策略组

mihomo 订阅里的 `easyxray` 策略组可以选：

- **自动选择**（默认）：使用中每 5 分钟测试一次，用延迟最低的节点
- **故障切换**：按节点顺序用第一个能连上的，不会因为延迟变化而更换；前面的节点恢复后会换回去
- 任意一个节点：固定用它

正在用的节点连不上时，通常十几秒内换到其他节点；只有少量请求时，最长可能要等约 5 分钟。更新订阅后，客户端可能保留以前手动选的节点，需要手动切换到「自动选择」。通用订阅没有策略组。

### 网页管理与合并订阅

基于 Cloudflare Worker 的管理页面，可以集中管理一台或多台服务器。部署方法见 [extras/worker/README.md](../extras/worker/README.md)。

- 看板用图表显示每天的用量、用户和服务器的用量排行、服务器状态，以及需要处理的问题
- 添加、停用和删除用户，自动同步到选中的服务器；查看每个用户的用量，设置到期日
- 新服务器用一条命令完成安装和接入，选了「全部服务器」的用户自动加上
- 查看每台服务器的 easyxray 和 Xray 版本，有新版本时在管理页面中升级，无需登录服务器。Xray 只能逐台升级
- 指定应急服务器，节点排在订阅最后，其他服务器都不可用时再用；无域名安装的服务器也可以接入
- 定时检查服务器，掉线和恢复、接入和退出、升级结果、用户到期时发 Telegram 通知
- 多台服务器的节点合并为一个订阅，每个用户有独立的订阅地址，可以分别限定协议和服务器。mihomo 订阅还支持在指定服务器内自动选择节点
- 管理页面用密码登录，也可以改用 Cloudflare Access

### Hysteria2 带宽

Hysteria2 默认使用 BBR，不用填写带宽。丢包率高的线路可以在客户端填写上下行带宽来启用 Brutal：按自己宽带的实际速度填写，下行建议填实测下载速度的 80%~90%。

服务端带宽是可选设置，作为 Brutal 的速度上限，默认不设置。用 `ezx protocol set hysteria2 bandwidth` 设置，可以填 VPS 官方标称带宽或现场测速。Xray 低于 v26.12.22 时，服务端和客户端都设置带宽才会启用 Brutal，用 `ezx xray use` 更新。

代理网站的 HTTP/3 时 Brutal 效果有限，所以新安装默认打开 QUIC 屏蔽（对所有协议生效），从旧版本升级的可以手动打开。修改 Hysteria2 的端口、混淆或端口跳跃后，在客户端中更新订阅。

## 菜单使用说明

运行 `sudo ezx` 进入主菜单：

```
╭────────────────────────────────────────────────────────
│
│   ┌─┐┌─┐┌─┐┬ ┬─┐ ┬┬─┐┌─┐┬ ┬
│   ├┤ ├─┤└─┐└┬┘┌┴┬┘├┬┘├─┤└┬┘
│   └─┘┴ ┴└─┘ ┴ ┴ └─┴└─┴ ┴ ┴
│   简单、安全的 Xray 管理工具，从一台到多台服务器
│   一条命令安装 · 失败自动回滚 · 网页管理用户和用量
│
├────────────────────────────────────────────────────────
│ 域名   box.example.com
│ 状态   ● Xray v26.10.31 运行中    用户 1    ● WARP 已开启
├────────────────────────────────────────────────────────
│ ● Reality-Vision      TCP 443
│ ● Hysteria2           UDP 16391
│ ○ XHTTP-TLS           未开启
│ ○ Reality-XHTTP       未开启
│ ○ VLESS-TLS-Vision    未开启
├────────────────────────────────────────────────────────
│ 日常
│ 1  查看订阅            2  用户管理
│ 配置
│ 3  协议管理            4  分流管理
│ 维护
│ 5  诊断与日志          6  版本更新
│ 7  备份与回滚          8  卸载
│ 0  退出
╰────────────────────────────────────────────────────────
```

在所有子菜单中，输入 0 或直接回车返回上一级。

### 1. 查看订阅

显示用户的订阅地址、二维码和各协议的分享链接。有多个用户时先选择用户，直接回车显示全部。每个用户的令牌不同，有两个订阅地址：

- 通用订阅（Shadowrocket、v2rayN）：`https://你的域名/s/随机令牌`
- mihomo 订阅（FlClash、Clash Verge 等）：`https://你的域名/s/随机令牌/mihomo`

无域名安装时显示为「查看分享链接」。

### 2. 用户管理

```
│ 用户管理
├────────────────────────────────────────────────────────
│ 1  alice@example.com
│ 2  k7f3q9x2@xray.fake
├────────────────────────────────────────────────────────
│ 1  添加用户            2  删除用户
│ 3  接入 Worker，在网页上管理用户和用量
│ 0  返回
```

| 选项 | 说明 |
|---|---|
| 1 添加用户 | 输入邮箱，直接回车则自动生成 `随机前缀@xray.fake`，添加后显示该用户的订阅 |
| 2 删除用户 | 输入用户编号并确认，该用户从所有协议中删除，订阅地址同时失效。至少保留一个用户 |
| 3 接入 Worker | 粘贴 Worker 管理页面上显示的命令，之后在那里统一管理用户。有本机用户时询问是否删除，默认保留 |
| 3 立即同步 | 接入 Worker 后显示。立即与 Worker 同步一次用户和用量 |
| 4 退出 Worker | 接入 Worker 后显示。不再同步，并通知管理页面；Worker 添加的用户保留在这台服务器上，重新接入同一个 Worker 时自动恢复管理 |
| 5 关闭从管理页面升级 | 接入 Worker 后显示。关闭后，管理页面不能升级这台服务器的 easyxray 和 Xray；再选一次重新允许 |

由 Worker 添加的用户标有「由 Worker 管理」，只能在 Worker 的管理页面删除。

### 3. 协议管理

```
│ 协议管理
├────────────────────────────────────────────────────────
│ 1  ● Reality-Vision      TCP 443
│ 2  ● Hysteria2           UDP 16391
│ 3  ○ XHTTP-TLS           未开启
│ 4  ○ Reality-XHTTP       未开启
│ 5  ○ VLESS-TLS-Vision    未开启
│ 6  重新生成所有协议的密钥
│ 0  返回
```

输入 1-5 开启或关闭对应协议，关闭前需要确认；输入 6 重新生成密钥。Hysteria2 开启后，选择它进入设置：

```
│ Hysteria2  UDP 16391
├────────────────────────────────────────────────────────
│ 混淆       关
│ 端口跳跃   关
│ 带宽       未设置
├────────────────────────────────────────────────────────
│ 1  打开混淆            2  打开端口跳跃
│ 3  修改端口            4  设置带宽
│ 5  关闭 Hysteria2
│ 0  返回
```

打开端口跳跃后，在云服务商的安全组中放行整段 UDP 端口。

XHTTP-TLS 开启后，选择它可以增加 CloudFront 节点（上行直连，下行经过 CloudFront），需要先在 AWS 创建分配，见 [XHTTP 上下行分离](../extras/cloudfront/README.md)。

- 首次开启时自动分配端口并生成密钥；关闭后再开启，沿用原来的端口和密钥。
- 有域名时 Reality-Vision 也可以关闭，关闭后 TCP 443 由 Nginx 直接提供伪装站和订阅，订阅地址不变；无域名模式不能关闭。至少要保留一个协议。
- 开启新协议后，在云服务商的安全组中放行它的端口，然后在客户端中更新订阅。
- 重新生成密钥会更换 Reality 密钥和 shortId、XHTTP 路径、Hysteria2 混淆密码，完成后逐个协议说明旧的分享链接是否失效。端口、用户和订阅地址不变，客户端更新订阅即可。
- Hysteria2（未开启混淆）和 VLESS-TLS-Vision 只验证用户的 UUID，重新生成密钥后旧链接仍然可用。分享链接泄露时需要更换用户凭据：由 Worker 管理的用户在管理页面点「更换凭据」；本机用户先用 `ezx user add` 新建，再用 `ezx user del` 删除原来的，新用户的订阅地址也是新的。

### 4. 分流管理

```
│ 分流管理
├────────────────────────────────────────────────────────
│ ● WARP 已开启
│    1  geosite:anthropic
│    2  geosite:cn
│    3  geoip:cn
├────────────────────────────────────────────────────────
│ WARP
│ 1  关闭 WARP           2  优先 IPv6：开
│ 3  添加 WARP 规则      4  删除 WARP 规则
│ 8  重新选择 WARP 地址
│ 直连与屏蔽
│ 5  直连 / 屏蔽规则
│ 6  QUIC 屏蔽：开       7  BT 屏蔽：开
│ 0  返回
```

| 选项 | 说明 |
|---|---|
| 1 开启 / 关闭 WARP | 开启时注册一个免费的 WARP 设备（不需要 Cloudflare 账号），并默认将 `geosite:cn`、`geoip:cn` 分流到 WARP。关闭时删除 WARP 出口和所有 WARP 规则，需要确认。开启时会测试几个 WARP 地址，自动选用连接稳定的。没有开启时不显示 2-4 和 8 |
| 2 优先 IPv6 | 开启时经 WARP 的网站优先用 IPv6 访问，IPv6 连不上或网站没有 IPv6 时用 IPv4。新开启的 WARP 默认打开；以前开启的 WARP 保持只用 IPv4，可在这里打开 |
| 3 添加 WARP 规则 | 输入规则，多个用逗号分隔，写法见下表 |
| 4 删除 WARP 规则 | 输入列表中的编号，可以一次删除多条，例如 `1,3` |
| 5 直连 / 屏蔽规则 | 添加或删除走直连、或直接屏蔽的规则，写法相同 |
| 6 QUIC 屏蔽 | 阻止经过代理访问目标 UDP 443，让使用 HTTP/3 的网站和应用改走 TCP，默认开启。对所有协议和用户生效，不影响客户端连接 Hysteria2 节点 |
| 7 BT 屏蔽 | 默认开启，屏蔽 BT 下载。只能识别未加密的 BT 流量 |
| 8 重新选择 WARP 地址 | 经过 WARP 的网站打不开时使用。重新测试几个 WARP 地址，换成连接稳定的，大约需要 1 分钟，完成后重启 Xray |

规则按「屏蔽 → 直连 → WARP」的顺序匹配，与添加的先后无关：同一个网站同时匹配多条规则时，前面的生效。例如 `geosite:cn` 走 WARP 时，可以添加直连规则 `example.cn`，让它不走 WARP。给 WARP 的域名规则开例外时请写域名，写 IP 段不起作用。

规则写法：

| 写法 | 含义 |
|---|---|
| `anthropic`、`openai`、`netflix` | geosite 分类，自动在 geosite 列表中查找，不存在时提示 |
| `example.com` | 该域名及其所有子域名 |
| `1.2.3.0/24` | IP 段 |
| `geoip:cn`、`full:www.example.com` | 带前缀的写法，原样使用 |

### 5. 诊断与日志

进入后先运行诊断，一次检查以下项目，每项显示「正常 / 注意 / 有问题」：

- Xray、Nginx 的运行状态和版本
- 各协议端口是否由 Xray 监听
- BBR、MPTCP、系统防火墙
- 证书剩余天数、日志级别和日志占用空间
- WARP 和 QUIC 屏蔽状态
- Xray 配置与状态文件是否一致

| 选项 | 说明 |
|---|---|
| 1 查看错误日志 | 显示 Xray 错误日志的最后 50 行 |
| 2 打开 / 关闭调试日志 | 输入开启的分钟数（直接回车为 30 分钟），临时将日志级别调到 debug 并开启访问日志，到时自动恢复 |

调试时实时查看日志：

```bash
tail -f /etc/easyxray/log/error.log /etc/easyxray/log/access.log
```

### 6. 版本更新

显示 easyxray、Xray 和 geo 数据的版本。

| 选项 | 说明 |
|---|---|
| 1 更新 easyxray | 更新到最新发布版本，见[更新](#更新) |
| 2 更新 Xray | 列出当前版本和最新正式版（不包括预发布版本），确认后更新。新装时也安装最新正式版 |
| 3 Xray 换到指定版本 | 输入版本号，不能低于安全版本 v26.10.31 |
| 4 更新 geo 数据 | 从 [XTLS/Xray-rules-dat](https://github.com/XTLS/Xray-rules-dat)（与 Xray 官方发布包相同的来源）下载 geoip / geosite 数据，校验 SHA256 并确认当前规则可用后替换 |
| 5 geo 自动更新 | 默认开启，每周日凌晨自动更新一次 |

切换 Xray 前备份当前的 Xray；新版本无法加载当前配置时，自动换回原来的版本。

### 7. 备份与回滚

| 选项 | 说明 |
|---|---|
| 1 恢复上一份配置 | 将状态文件和全部配置恢复到上一次修改之前。最多保留 5 份快照，可以连续恢复。恢复后启动失败时自动换回恢复前的配置，快照保留 |
| 2 导出备份 | 保存到 `/root/easyxray-backup-日期.tar.gz`，用于[从备份恢复](#从备份恢复) |

### 8. 卸载

| 选项 | 说明 |
|---|---|
| 1 保留配置卸载 | 停止服务，保留用户、端口、密钥和证书，之后重新安装即可恢复 |
| 2 完全卸载 | 删除全部配置、程序和证书 |

详见[卸载](#卸载)。

## 命令参考

所有菜单操作都有对应的命令。除 `help` 外，命令需要 root 权限。

```bash
ezx                                   # 进入菜单
ezx help                              # 查看帮助
ezx help protocol                     # 查看某个命令的参数（install、protocol、route）

# 协议
ezx protocol list
ezx protocol enable xhttp-tls          # 开启，自动分配端口
ezx protocol enable xhttp-tls --port 8088
ezx protocol disable xhttp-tls
ezx protocol set hysteria2 port 16390  # 修改 Hysteria2 端口
ezx protocol set hysteria2 obfs on     # Hysteria2 混淆（off 为关闭）
ezx protocol set hysteria2 hop on      # 端口跳跃，默认 16384-16402，也可以写范围（off 为关闭）
ezx protocol set hysteria2 bandwidth 1000 1000  # 服务端上行、下行带宽上限（Mbps，可选），test 为现场测速，off 为清除
ezx protocol set xhttp-tls cdn dxxxxxxxx.cloudfront.net  # 增加下行经过 CloudFront 的节点，后面可以加下行地址（off 为关闭）
ezx target probe [域名]                # 无域名安装：探测伪装域名
ezx target set www.example.com         # 无域名安装：更换伪装域名

# 用户与订阅
ezx user list
ezx user add alice@example.com
ezx user add                          # 自动生成邮箱
ezx user del alice@example.com
ezx worker join https://sub.example.com 密钥   # 接入 Worker，在网页上管理用户
ezx worker status                     # 查看同步状态
ezx worker sync                       # 立即同步
ezx worker upgrade off                # 不允许从管理页面升级 easyxray 和 Xray，on 为允许（默认）
ezx worker leave                      # 退出并通知管理页面，Worker 添加的用户保留
ezx sub                               # 所有用户的订阅
ezx sub alice@example.com

# 分流
ezx warp setup                        # 开启 WARP
ezx warp remove                       # 关闭 WARP，同时删除 WARP 规则
ezx warp ipv6 on                      # WARP 优先 IPv6，不通时用 IPv4（off 为只用 IPv4），规则不变
ezx warp endpoint                     # WARP 不通时重新选择地址
ezx route list
ezx route add warp anthropic,openai,example.com   # 这些网站走 WARP
ezx route add direct example.org      # 从服务器直连
ezx route add block ads.example.com   # 屏蔽
ezx route del warp openai             # 删除指定规则
ezx route del warp                    # 删除 WARP 的全部规则，WARP 仍然开启
ezx route quic block                  # 开启 QUIC 屏蔽
ezx route quic allow                  # 关闭 QUIC 屏蔽
ezx route bt allow                    # 关闭 BT 屏蔽（block 为开启）

# 维护
ezx doctor                            # 诊断
ezx apply                             # 根据状态文件重新生成配置
ezx rollback                          # 恢复上一份配置
ezx backup                            # 导出备份，恢复用 ezx install --restore 备份文件
ezx rekey                             # 重新生成所有协议的密钥，之后需要在客户端中更新订阅
ezx geo update                        # 更新 geo 数据
ezx geo auto off                      # 关闭 geo 数据自动更新（on 为开启）
ezx mptcp on                          # 开启系统的 MPTCP（默认关闭，off 为关闭）
ezx update                            # 更新 easyxray 到最新发布版本
ezx update v1.2.3                     # 更新或换回指定版本
ezx xray version
ezx xray use                          # 更新到 Xray 最新正式版（也可以写版本号），确认后切换，-y 不确认
ezx log debug 30                      # 开启调试日志 30 分钟
ezx log normal
ezx log show
ezx uninstall                         # 询问卸载方式
ezx uninstall --keep-config           # 保留配置卸载
ezx uninstall --purge                 # 完全卸载
```

- 协议名称：`reality-vision`、`hysteria2`、`xhttp-tls`、`reality-xhttp`、`vless-tls-vision`
- 出口名称：`direct`（直连）、`block`（屏蔽）、`warp`（WARP，1.2.3 及更早的版本写 `warp-ipv4`，新版本两种都可以）

## 工作原理

```
修改 state.json → 生成到临时目录 → xray run -test / nginx -t → 保存快照 → 替换并重启 → 健康检查
                                          │                                         │
                                       校验失败                                 启动失败
                                          ▼                                         ▼
                                    不做任何修改                             恢复上一份快照
```

- **状态文件** `/etc/easyxray/state.json` 是唯一的数据来源，记录域名、用户、各协议的端口和密钥、分流规则和 WARP 设置。
- **每次修改都整体重新生成** Xray 配置、Nginx 配置和订阅文件，相同的状态始终生成相同的配置。
- **同一时间只进行一个修改**：菜单、命令行和 geo 定时更新同时修改配置时，后开始的操作提示「另一个 easyxray 操作正在进行」，等前一个完成后再继续。
- 请通过菜单或命令修改设置，不要手动编辑 `/etc/easyxray/xray/` 下的文件，否则下次修改时会被覆盖。

## 文件位置

| 路径 | 内容 |
|---|---|
| `/opt/easyxray/` | easyxray 和 Xray 程序，geo 数据在 `bin/` 下 |
| `/etc/easyxray/state.json` | 状态文件 |
| `/etc/easyxray/xray/` | 生成的 Xray 配置 |
| `/etc/easyxray/tls/` | 证书，续期后自动更新 |
| `/etc/easyxray/subscribe/` | 订阅文件 |
| `/etc/easyxray/www/site/` | 伪装站，可以替换为自己的网站文件 |
| `/etc/easyxray/log/` | Xray 日志，每周轮转 |
| `/etc/easyxray/snapshots/` | 最近 5 份配置快照 |
| `/etc/nginx/conf.d/easyxray.conf` | 生成的 Nginx 配置 |
| `/etc/systemd/system/easyxray.service` | Xray 服务 |
| `/etc/systemd/system/easyxray-geo.timer` | geo 数据每周自动更新 |
| `/etc/systemd/system/easyxray-worker.*` | 与 Worker 同步用户和用量（接入后才有） |
| `/etc/systemd/system/easyxray-hop.service` | Hysteria2 端口跳跃的转发规则 |
| `/etc/sysctl.d/99-easyxray.conf` | 内核参数：BBR、关闭 MPTCP |
| `/root/easyxray-backup-*.tar.gz` | 导出的备份文件 |

## 常见问题

**证书申请失败**

确认域名已解析到这台服务器，并且云服务商的安全组放行了 TCP 80。处理后重新运行同一条安装命令即可继续。

**客户端无法连接**

1. 运行 `sudo ezx doctor`，确认所有项目都是「正常」。
2. 确认云服务商的安全组放行了各协议的端口，Hysteria2 使用 UDP。
3. 在客户端中更新订阅。

**速度慢**

运行 `sudo ezx doctor` 确认 BBR 已开启、网卡队列是 fq。线路丢包较多时，可以尝试 Hysteria2，并在客户端设置带宽。

## 更新

```bash
sudo ezx update
```

也可以在菜单中选择「6 版本更新 → 1 更新 easyxray」。更新过程：

1. 从 GitHub Release 下载最新版本的 `easyxray.tar.gz`，校验 SHA256，校验不通过时不做任何修改。
2. 新程序先完整放到 `/opt/easyxray.new`，再一次性换成 `/opt/easyxray`，`bin/` 中的 Xray 保留不动。上一版保留在 `/opt/easyxray.prev`。
3. 用新版本重新生成配置。新配置没有通过校验时，自动换回原来的程序和配置。
4. Xray 低于安全版本 v26.10.31 时自动更新到最新正式版，并关闭系统的 MPTCP。

状态文件、用户、端口和密钥都不受影响，客户端不需要重新导入订阅。

Linux 内核的安全漏洞只能通过系统更新修复，建议定期运行 `apt update && apt upgrade`，安装了新内核后重启服务器。

## 卸载

```bash
sudo ezx uninstall
```

运行后选择卸载方式，也可以直接用 `--keep-config` 或 `--purge` 指定。

**保留配置卸载**（`--keep-config`）

停止并删除 Xray 服务，删除 Nginx 配置、防火墙规则、端口跳跃规则、日志轮转配置和证书续期钩子。以下内容保留：

- 状态文件和全部数据 `/etc/easyxray`，包括用户、端口、密钥和分流规则
- 程序目录 `/opt/easyxray` 和 `ezx` 命令
- Let's Encrypt 证书

之后运行 `sudo ezx`，选择「1 恢复安装」，或运行 `sudo ezx install`，不需要再填域名。原来的用户、端口、密钥和开启的协议保持不变，客户端不需要重新导入订阅。

**完全卸载**（`--purge`）

在保留配置卸载的基础上，再删除：

- 状态文件和全部数据 `/etc/easyxray`
- 程序目录 `/opt/easyxray` 和 `easyxray`、`ezx` 命令
- 本域名的 Let's Encrypt 证书
- 运行 Xray 的 `easyxray` 系统用户
- easyxray 的 MPTCP 设置，恢复系统默认

用户、密钥删除后无法恢复，重新安装后客户端需要重新导入订阅。Nginx、certbot 等系统软件包和 BBR 设置会保留。

要换一个域名或改成无域名安装，需要先完全卸载。
