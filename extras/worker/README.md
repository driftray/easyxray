# 多服务器合并订阅（Cloudflare Worker）

把几台 easyxray 服务器的节点合并成一个订阅，在客户端里按网络情况切换不同服务器。每个人一个订阅地址，可以分别限定协议和服务器，例如朋友只给几台服务器的 Reality-Vision，自己用全部协议。

- 订阅地址：`https://你的域名/s/令牌`（通用订阅）和 `https://你的域名/s/令牌/mihomo`（mihomo 订阅）
- 节点名称为「服务器名_协议」，mihomo 订阅里可以选「自动选择」（延迟最低的节点，默认）、「故障切换」（按服务器顺序用第一个能连上的节点）、「服务器名_自动选择」（只在这台服务器里选），也可以手动选节点
- 管理页面：`https://你的域名/admin`，可以添加服务器和订阅、查看每台服务器最近一次拉取的结果、复制订阅地址
- 每台服务器的节点缓存 30 分钟；某台服务器暂时连不上时，继续使用它上一次的节点

Worker 只在客户端更新订阅时转发节点列表，不经过你的上网流量。

## 准备

- easyxray 0.9.0 或更新版本（提供 JSON 订阅），每台服务器运行 `ezx update` 更新
- 一个托管在 Cloudflare 上的域名，用一个子域名给 Worker，例如 `sub.example.com`。`workers.dev` 默认域名在国内无法访问
- 每台服务器的 JSON 订阅地址：建议在每台服务器上建一个专门用来分享的用户，然后查看它的地址：

```bash
ezx user add share@xray.fake
ezx sub share@xray.fake        # 订阅地址下方显示 JSON 订阅地址，形如 https://域名/s/令牌/json
```

合并订阅里所有人共用这个用户的凭据。「只给 Reality」只是订阅里不放其他节点，用户的 UUID 在其他 VLESS 协议上同样可以使用。

## 部署

以下操作都在 Cloudflare 控制台中完成，菜单名称可能随 Cloudflare 改版略有不同。

1. **创建 KV 命名空间**：Workers 和 Pages → KV（或「存储和数据库」→ KV）→ 创建命名空间，名称例如 `easyxray-merge`。
2. **创建 Worker**：Workers 和 Pages → 创建 → Worker，选择 Hello World 模板，名称例如 `easyxray-merge`，部署。然后点「编辑代码」，用本目录 [`worker.js`](worker.js) 的全部内容替换编辑器中的代码，再次部署。
3. **绑定 KV**：进入这个 Worker → 设置 → 绑定 → 添加 → KV 命名空间。变量名称填 `EZX`，命名空间选第 1 步创建的。
4. **设置管理密码**：设置 → 变量和机密 → 添加，类型选「机密」（Secret），名称填 `ADMIN_PASSWORD`，值填一个足够长的随机密码。
5. **绑定域名**：设置 → 域和路由 → 添加 → 自定义域，填 `sub.example.com`。建议同时关闭 `workers.dev` 和预览 URL。
6. **定时检查（可选）**：设置 → 触发事件 → Cron 触发器，填 `*/5 * * * *`。每 5 分钟检查一次服务器，约每 30 分钟刷新一次节点缓存。
7. **用 Cloudflare Access 保护管理页面（推荐）**：Zero Trust → Access → 应用程序 → 添加 → 自托管。域名填 `sub.example.com`，路径填 `admin`；策略选「允许」，包含条件选「电子邮件」，填你自己的邮箱。之后打开管理页面要先用邮箱验证码登录，再输入管理密码。只保护 `admin` 路径，`/s/` 下的订阅地址要保持公开，否则客户端无法更新订阅。

## 使用

1. 打开 `https://sub.example.com/admin`，用户名随意，密码是 `ADMIN_PASSWORD`。
2. 在「服务器」中逐台添加：名称（例如「日本」，会出现在节点名里）和 JSON 订阅地址。添加后自动拉取一次，显示节点数和协议。
3. 在「订阅」中添加：填名称，勾选允许的协议和服务器。全部勾选时，以后新加的服务器和协议也会自动包含。
4. 服务器的先后顺序就是「故障切换」的优先顺序，用「上移」把最常用的放在最前面。
5. 复制通用订阅或 mihomo 订阅地址发给对方。

- **停止某人使用**：删除他的订阅，或者「重置地址」后不再发给他。他已经导入的节点仍然可以连接，要彻底停用，需要在各台服务器上运行 `ezx rekey`（所有人都要更新订阅）。
- **服务器换了密钥或端口**：在管理页面点「刷新」，客户端更新订阅即可。
- **更新 Worker**：重复第 2 步，用新版 `worker.js` 替换代码后部署，配置保存在 KV 中，不受影响。

## 掉线通知（可选）

服务器掉线时用 Telegram 通知你，恢复后再通知一次。需要先完成部署第 6 步。

1. 在 Telegram 中找 [@BotFather](https://t.me/BotFather)，发送 `/newbot` 创建一个机器人，得到令牌。
2. 在 Worker 的「变量和机密」中添加机密 `TELEGRAM_BOT_TOKEN`，值填这个令牌。
3. 在 Telegram 中打开你的机器人，给它发一条消息。
4. 打开管理页面的「掉线通知」，点「查找 Chat ID」，选择自己，勾选「开启通知」并保存，再点「发送测试通知」确认能收到。

每次检查每台服务器的 JSON 订阅和各个 TCP 节点的端口，连续两次失败才通知。它有两个限制：

- Worker 不支持 UDP，查不了 Hysteria2
- 检查从 Cloudflare 的网络发出，发现不了服务器在国内被墙；端口能连上，也不代表节点一定能用

## 用量与隐私

- 免费版 Worker 每次运行最多发出 50 个请求，每台服务器的检查约用 5 个，所以掉线通知适合 8 台以内的服务器。
- Cloudflare 免费版：Worker 每天 10 万次请求；KV 每天 1000 次写入，每台服务器平时约每 30 分钟写一次，几台服务器加几个人完全够用。
- 节点凭据（UUID、Reality 公钥、Hysteria2 密码等）会保存在 Cloudflare 的 KV 中并经过 Worker，私钥不会。请给 Cloudflare 账号开启两步验证。

## 本地测试

```bash
node extras/worker/test.mjs                        # 用模拟数据测试
node extras/worker/test.mjs /etc/easyxray/subscribe/令牌.json   # 用 easyxray 实际生成的 JSON 测试
```
