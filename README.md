<div align="center">

<pre>
┌─┐┌─┐┌─┐┬ ┬─┐ ┬┬─┐┌─┐┬ ┬
├┤ ├─┤└─┐└┬┘┌┴┬┘├┬┘├─┤└┬┘
└─┘┴ ┴└─┘ ┴ ┴ └─┴└─┴ ┴ ┴
</pre>

**简单、安全的 Xray 管理工具，从一台到多台服务器**

一条命令安装 · 失败自动回滚 · 网页管理用户和用量

[使用说明](docs/guide.md) · [Telegram 频道](https://t.me/easyxray) · [问题反馈](https://github.com/driftray/easyxray/issues)

</div>

---

easyxray 用 Bash 编写，支持 Reality、Hysteria2、XHTTP 等 5 种协议，用中文菜单管理用户、订阅和分流，也支持一键更新和备份迁移。

可选部署基于 Cloudflare Worker 的管理页面（免费版即可），集中管理一台或多台服务器：用量看板、用户管理、到期日、Telegram 通知、在线升级，以及多服务器合并订阅。

完整说明见 **[使用说明](docs/guide.md)**。版本发布、重要修复和安全提醒发布在 [Telegram 频道](https://t.me/easyxray)。

## 特点

- **修改安全**：所有修改先校验，失败不生效；启动失败自动回滚，保留最近 5 份快照。
- **安装与更新安全**：不运行第三方脚本，程序和 Xray 都校验 SHA256。
- **防主动探测**：所有 TCP 端口对外都是同一个 Nginx 网站，Hysteria2 也返回同一个伪装站。
- **多用户与订阅**：每个用户有独立的订阅地址，支持通用订阅和 mihomo 订阅。
- **自动切换节点**：mihomo 订阅自带「自动选择」和「故障切换」，节点不可用时自动切换到其他节点。
- **网页管理**（可选）：在管理页面中集中管理一台或多台服务器，用图表查看用量和服务器状态，见[网页管理](#网页管理)。
- **分流与屏蔽**：指定网站走 WARP、直连或直接屏蔽，规则直接写 `anthropic`、`openai` 等名称或域名；WARP 一键开启，可选连续不通时自动重启 Xray；默认屏蔽 BT 下载。
- **备份与迁移**：换服务器后沿用原来的用户和密钥，客户端不用重新导入。
- **中文菜单**：所有操作都用数字选择，也都有对应的命令。

## 支持的协议

| 协议 | 传输 | 默认端口 | 推荐安装 |
|---|---|---|:---:|
| VLESS + Reality + Vision | TCP | 443 | ✓ |
| Hysteria2 | UDP | 16384-16402 内随机 | ✓ |
| VLESS + XHTTP + TLS | TCP | 随机 | |
| VLESS + Reality + XHTTP | TCP | 随机 | |
| VLESS + TLS + Vision | TCP | 随机 | |

## 安装前准备

- 一台 VPS：Debian 12+ 或 Ubuntu 22.04+，x86_64 或 arm64，有独立公网 IPv4，暂不支持 NAT 和纯 IPv6。
- 一个解析到这台 VPS 的域名；没有域名时可以用[无域名安装](docs/guide.md#无域名安装)，但不推荐作为日常使用。
- 在云服务商的安全组放行 TCP 80、443 和 UDP 16384-16402；完全安装还需要 TCP 8000-8100。

## 快速开始

```bash
sudo -i
wget -N https://raw.githubusercontent.com/driftray/easyxray/main/install.sh && bash install.sh
```

按菜单选择「推荐安装」，输入域名即可。安装后用 `sudo ezx` 进入管理菜单，常用命令：

```bash
sudo ezx sub      # 查看订阅地址
sudo ezx doctor   # 诊断
sudo ezx update   # 更新
```

## 网页管理

在服务器上安装 easyxray，并部署一个 Cloudflare Worker（免费版即可），通过管理页面集中管理一台或多台服务器：

![管理页面的看板](docs/images/worker-board.png)

- **看板**：用图表查看每天的用量（最近 7、30 或 90 天，按服务器或用户分组）、用量排行和每台服务器的状态，并集中列出需要处理的问题
- **管理用户**：添加用户并选择服务器后，自动同步到对应服务器；停用或删除后，节点和订阅同时失效
- **添加服务器**：新服务器用一条命令完成安装和接入，选了「全部服务器」的用户自动加上
- **限定范围**：每个用户有独立的订阅地址，可以分别限定服务器和协议
- **用量和到期日**：查看每个用户在各台服务器上今天、本月和累计的用量，到期自动停用
- **Telegram 通知**：服务器掉线和恢复、接入和退出、升级结果、用户到期时发送通知
- **在线升级**：查看每台服务器的 easyxray 和 Xray 版本，有新版本时在管理页面中升级，无需登录服务器；升级失败时自动恢复原来的版本
- **应急服务器**：指定平时不使用的备用服务器，节点排在订阅最后，其他服务器都不可用时再用；没有域名的服务器也可以接入
- **合并订阅**：多台服务器的节点合并为一个订阅；mihomo 订阅支持自动选择延迟最低的节点，服务器不可用时自动切换到其他服务器
- **登录保护**：管理页面用密码登录，也可以改用 Cloudflare Access

Worker 只提供订阅和管理页面，不经过上网流量。

```bash
sudo ezx worker join https://sub.example.com 密钥   # 在服务器上运行管理页面显示的命令，接入统一管理
```

部署方法见[网页管理与合并订阅](extras/worker/README.md)。

## 客户端

| 客户端 | 平台 | 说明 |
|---|---|---|
| [Shadowrocket](https://apps.apple.com/us/app/shadowrocket/id932747118) | iOS、iPadOS、macOS | 在「设置 → TCP」选择较新的 TLS 指纹，例如 `chrome140` |
| [v2rayN](https://github.com/2dust/v2rayN/releases) | Windows、macOS、Linux | 使用默认设置 |
| [FlClash](https://github.com/chen08209/FlClash/releases) | Windows、macOS、Linux、Android | 导入 mihomo 订阅地址 |

sing-box 内核的客户端目前连不上 Reality，详见[客户端设置](docs/guide.md#客户端设置)。

## 文档

- [安装](docs/guide.md#安装)：非交互式安装、无域名安装、从备份恢复
- [客户端设置](docs/guide.md#客户端设置)：自动选择和故障切换、Hysteria2 带宽等设置
- [网页管理与合并订阅](extras/worker/README.md)：部署 Worker、管理用户、升级 easyxray、Telegram 通知
- [XHTTP 上下行分离（CloudFront）](extras/cloudfront/README.md)：上行直连、下行经过 CloudFront 的设置方法
- [菜单使用说明](docs/guide.md#菜单使用说明)
- [命令参考](docs/guide.md#命令参考)
- [工作原理](docs/guide.md#工作原理) 和 [文件位置](docs/guide.md#文件位置)
- [常见问题](docs/guide.md#常见问题)
- [更新](docs/guide.md#更新) 和 [卸载](docs/guide.md#卸载)

## 交流与反馈

- [Telegram 频道](https://t.me/easyxray)：版本发布、重要修复和安全提醒，使用问题可以在消息下方评论
- [GitHub Issues](https://github.com/driftray/easyxray/issues)：问题反馈和功能建议

反馈时请说明 easyxray 和系统的版本、操作步骤和完整的错误提示。不要公开订阅地址、分享链接、UUID、私钥和密码。

## 许可证

[GPL-3.0](LICENSE)

## 致谢

- [XTLS/Xray-core](https://github.com/XTLS/Xray-core)
- [mack-a/v2ray-agent](https://github.com/mack-a/v2ray-agent)：部分设计思路参考自该项目
