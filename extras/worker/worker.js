// easyxray 管理页面（Cloudflare Worker）
//
// 在 /admin 统一管理一台或多台 easyxray 服务器：添加用户、勾选服务器，接入的服务器自动建好同名用户，并把节点和用量报上来（/agent/）。
// 每个用户一个订阅地址（/s/令牌 和 /s/令牌/mihomo），合并各台服务器的节点，节点名是「服务器名_协议」。
//
// 登录：用户名 admin，密码是加密变量 ADMIN_PASSWORD（HTTP Basic 认证）。也可以改用 Cloudflare Access：设置变量 ACCESS_TEAM（团队域名）和
//       ACCESS_AUD（应用的 AUD 标记）后，只接受 Access 签发的登录凭证，不再使用密码。
// 绑定：D1 数据库，变量名 DB，保存全部数据。
// 可选：Cron 触发器（每 5 分钟）检查服务器、处理到期；加密变量 TELEGRAM_BOT_TOKEN 用来发通知。
//
// 共用订阅是早期版本的功能，已有的可以继续使用或转为用户，不能新建。它的节点来自服务器的 JSON 订阅（servers.url），
// 一台服务器上的所有共用订阅用的是同一个用户（共用账户）。
// 部署方法见同目录的 README.md。

// 管理页面自己的版本，和 easyxray 的版本无关。修改时同时改 VERSION 文件，已部署的页面靠它检查新版本
const WORKER_VERSION = '2.6.1';
const PROTOCOLS = [
  ['reality-vision', 'Reality-Vision'],
  ['hysteria2', 'Hysteria2'],
  ['xhttp-tls', 'XHTTP-TLS'],
  ['reality-xhttp', 'Reality-XHTTP'],
  ['vless-tls-vision', 'VLESS-TLS-Vision'],
];
const PROTOCOL_IDS = PROTOCOLS.map((p) => p[0]);
const FRESH_MS = 30 * 60 * 1000; // 节点缓存 30 分钟内直接用
const RETRY_MS = 5 * 60 * 1000; // 拉取失败后 5 分钟内不再重试，先用上次的节点
const FETCH_TIMEOUT_MS = 10 * 1000;
const CONNECT_TIMEOUT_MS = 8 * 1000;
const CRON_REFRESH_MS = 29 * 60 * 1000; // 定时任务每次都检查服务器，但节点缓存约 30 分钟才写一次，减少写入次数
const ALERT_AFTER = 2; // 连续几次检查失败才通知
const ADMIN_USER = 'admin';
const USER_DOMAIN = '@xray.fake'; // 服务器上的用户是「用户名@xray.fake」
const MAX_REPORT = 4 * 1024 * 1024;
const RELEASES_URL = 'https://github.com/driftray/easyxray/releases/latest';
const XRAY_RELEASES_URL = 'https://github.com/XTLS/Xray-core/releases/latest';
const WORKER_VERSION_URL = 'https://raw.githubusercontent.com/driftray/easyxray/main/extras/worker/VERSION';
const LATEST_MS = 6 * 60 * 60 * 1000; // 多久检查一次 easyxray 和管理页面的新版本
const STALE_MS = 30 * 60 * 1000; // 服务器每 10 分钟同步一次，多久没有同步算中断
const UPGRADE_TIMEOUT_MS = 20 * 60 * 1000; // 通知升级后多久没有结果算失败
// 可选的时区，和 UTC 相差的分钟数
const TIMEZONES = [...Array.from({ length: 27 }, (_, i) => (i - 12) * 60), -570, -210, 210, 270, 330, 345, 390, 570, 630, 765].sort((a, b) => a - b);
const TEST_URL = 'https://www.gstatic.com/generate_204';

export default {
  async fetch(request, env, ctx) {
    try {
      return await route(request, env, ctx);
    } catch (e) {
      return text('服务器内部错误：' + (e && e.message ? e.message : String(e)), 500);
    }
  },
  async scheduled(event, env, ctx) {
    await Promise.all([monitor(env), maintainUsers(env), checkLatest(env, false).then(() => announceVersions(env))]);
  },
};

async function route(req, env, ctx) {
  const url = new URL(req.url);
  const path = url.pathname;
  const m = path.match(/^\/s\/([0-9a-f]{32})(\/mihomo)?$/);
  if (m && (req.method === 'GET' || req.method === 'HEAD')) {
    return subscription(env, m[1], Boolean(m[2]), /shadowrocket/i.test(req.headers.get('User-Agent') || ''));
  }
  if (path === '/agent/ping' || path === '/agent/sync' || path === '/agent/leave') return agent(req, env, ctx, path);
  if (path === '/admin' || path.startsWith('/admin/')) {
    const denied = await checkAuth(req, env);
    if (denied) return denied;
    if (path === '/admin' || path === '/admin/') return html(ADMIN_HTML);
    if (path.startsWith('/admin/api/')) return api(req, env, ctx, url, path.slice('/admin/api/'.length));
  }
  return text('Not Found', 404);
}

// ---------- 认证 ----------

async function checkAuth(req, env) {
  if (!env.DB) return text('还没有绑定 D1 数据库（变量名 DB）', 503);
  if (env.ACCESS_TEAM || env.ACCESS_AUD) {
    if (!env.ACCESS_TEAM || !env.ACCESS_AUD) return text('变量 ACCESS_TEAM 和 ACCESS_AUD 需要同时设置，管理页面已关闭', 503);
    const error = await accessError(req, env);
    return error ? text('没有通过 Cloudflare Access 登录：' + error, 403) : null;
  }
  if (!env.ADMIN_PASSWORD) return text('还没有设置管理密码（加密变量 ADMIN_PASSWORD），管理页面已关闭', 503);
  const header = req.headers.get('Authorization') || '';
  let login = '';
  if (header.startsWith('Basic ')) {
    try {
      login = new TextDecoder().decode(Uint8Array.from(atob(header.slice(6)), (c) => c.charCodeAt(0)));
    } catch (e) {
      login = '';
    }
  }
  if (await sameSecret(login, ADMIN_USER + ':' + env.ADMIN_PASSWORD)) return null;
  return new Response('需要登录', {
    status: 401,
    headers: { 'WWW-Authenticate': 'Basic realm="easyxray", charset="UTF-8"', 'Content-Type': 'text/plain; charset=utf-8' },
  });
}

// Access 的登录凭证（JWT）：核对签名、签发者、应用和有效期。返回错误原因，空为通过。
// 只看有没有 Access 的请求头不够：Access 被关掉或路径配错时，任何人都可以自己带上这个请求头
async function accessError(req, env) {
  const team = 'https://' + String(env.ACCESS_TEAM).trim().replace(/^https:\/\//, '').replace(/\/+$/, '').replace(/^([^.]+)$/, '$1.cloudflareaccess.com');
  const parts = (req.headers.get('Cf-Access-Jwt-Assertion') || '').split('.');
  if (parts.length !== 3) return '请求没有经过 Access，请检查 Access 应用的域名和路径';
  const bytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  try {
    const [head, claims] = parts.slice(0, 2).map((p) => JSON.parse(new TextDecoder().decode(bytes(p))));
    if (head.alg !== 'RS256') return '签名算法不正确';
    const key = await accessKey(team, String(head.kid));
    if (!key || !(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, bytes(parts[2]), new TextEncoder().encode(parts[0] + '.' + parts[1])))) return '签名不正确';
    const now = Date.now() / 1000;
    if (claims.iss !== team) return '团队域名不一致';
    if (![].concat(claims.aud).includes(String(env.ACCESS_AUD).trim())) return 'AUD 标记不一致';
    if (!(claims.exp > now) || claims.nbf > now + 60) return '登录已过期，请刷新页面';
    return '';
  } catch (e) {
    return '凭证无法验证';
  }
}

// Access 的公钥，约 6 周更换一次。缓存 1 小时；遇到不认识的编号时重新获取，每分钟最多一次
const accessKeys = { team: '', at: 0, keys: new Map() };
async function accessKey(team, kid) {
  const age = Date.now() - accessKeys.at;
  if (accessKeys.team !== team || age > 60 * 60 * 1000 || (!accessKeys.keys.has(kid) && age > 60 * 1000)) {
    const res = await fetch(team + '/cdn-cgi/access/certs', { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const keys = new Map();
    for (const k of (await res.json()).keys) {
      keys.set(k.kid, await crypto.subtle.importKey('jwk', { kty: k.kty, n: k.n, e: k.e }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']));
    }
    Object.assign(accessKeys, { team, at: Date.now(), keys });
  }
  return accessKeys.keys.get(kid);
}

// 比较两段文字的 SHA-256，避免按字符比较泄露时间差
async function sameSecret(a, b) {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(a)), crypto.subtle.digest('SHA-256', enc.encode(b))]);
  const u = new Uint8Array(x);
  const v = new Uint8Array(y);
  let diff = 0;
  for (let i = 0; i < u.length; i++) diff |= u[i] ^ v[i];
  return diff === 0;
}

// ---------- 配置与节点缓存 ----------
//
// 保存在 settings 表，值是 JSON：config 配置，monitor 掉线检查的状态，latest 和 latestWorker 最新版本，cache:服务器 id 共用节点

async function getSetting(env, key) {
  const r = await (await db(env)).prepare('SELECT value FROM settings WHERE key = ?').bind(key).first();
  return r ? JSON.parse(r.value) : null;
}

async function allSettings(env) {
  return Object.fromEntries((await rows((await db(env)).prepare('SELECT key, value FROM settings'))).map((x) => [x.key, JSON.parse(x.value)]));
}

async function putSetting(env, key, value) {
  await (await db(env)).prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').bind(key, JSON.stringify(value)).run();
}

function cleanConfig(c) {
  const cfg = c || {};
  return { tz: TIMEZONES.includes(cfg.tz) ? cfg.tz : 480, servers: Array.isArray(cfg.servers) ? cfg.servers : [], subs: Array.isArray(cfg.subs) ? cfg.subs : [], notify: { enabled: false, chatId: '', ...cfg.notify } };
}
const loadConfig = async (env) => cleanConfig(await getSetting(env, 'config'));
const saveConfig = (env, cfg) => putSetting(env, 'config', cfg);

// 还要不要用这台服务器的共用节点：有共用订阅，或者还没有接入、只能靠它检查服务器
const usesShared = (cfg, server, joined) => Boolean(server.url) && (cfg.subs.length > 0 || !joined);

// 一台服务器的共用节点：缓存够新就直接用；否则重新拉取，失败时沿用上次拉到的节点
async function getNodes(env, server, old, force = false) {
  const now = Date.now();
  if (!force && old && old.url === server.url) {
    if (old.ok && now - old.fetchedAt < FRESH_MS) return old;
    if (!old.ok && now - old.checkedAt < RETRY_MS) return old;
  }
  return saveNodes(env, server, old, await pull(server));
}

// 从服务器拉取 JSON 订阅，返回 { nodes, generator, error }，error 为空表示成功
async function pull(server) {
  try {
    const res = await fetch(server.url, {
      headers: { 'User-Agent': 'easyxray-merge', Accept: 'application/json' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      cache: 'no-store', // 不经过 Cloudflare 缓存，否则源站出故障时可能拿到旧内容
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    if (!data || data.format !== 'easyxray-nodes' || !Array.isArray(data.nodes)) throw new Error('返回的不是 easyxray 的 JSON 订阅');
    return { nodes: cleanNodes(data.nodes, new URL(server.url).hostname), generator: String(data.generator || ''), error: '' };
  } catch (e) {
    return { nodes: [], generator: '', error: e && e.name === 'TimeoutError' ? '连接超时' : (e && e.message) || '连接失败' };
  }
}

// ---------- 检查节点 ----------
//
// 节点会合并到用户的订阅里，和其他服务器的节点放在一起，所以不能原样接收：一台服务器被入侵后，可以借换行往订阅里添加别的节点或规则，
// 也可以用写错的内容让整个订阅无法导入。这里只接受 easyxray 会生成的写法，有一处不符合就整份拒绝，继续使用上次的节点。
// easyxray 的 mihomo 片段增加字段时，要同时加到这里，并且先更新管理页面

const MAX_NODES = 20; // 一个用户在一台服务器上的节点数
const LINK = /^(?:vless|hysteria2):\/\/[^\s@/?#]+@([A-Za-z0-9.-]+):(\d{1,5})\?[!-"$-~]*(?:#[^\s\x00-\x1f\x7f]*)?$/;
const HOST = /^[A-Za-z0-9.-]+$/;
const BOOL = /^(true|false)$/;
const WORD = /^[a-z0-9-]+$/;
const ALPN = /^\[(h2|h3|http\/1\.1)(, ?(h2|h3|http\/1\.1))*\]$/;
const PATH = /^\/[A-Za-z0-9/._~-]*$/;
const PORT = { test: (v) => /^\d{1,5}$/.test(v) && Number(v) >= 1 && Number(v) <= 65535 };
// mihomo 片段允许的字段和值，嵌套的对象是下一级
const MIHOMO = {
  type: /^(vless|hysteria2)$/, server: HOST, port: PORT, uuid: /^[A-Za-z0-9-]+$/, password: /^[A-Za-z0-9._~+/=-]+$/,
  network: /^(tcp|xhttp)$/, flow: WORD, 'packet-encoding': WORD, udp: BOOL, tls: BOOL, servername: HOST, sni: HOST, alpn: ALPN, 'client-fingerprint': WORD,
  obfs: WORD, 'obfs-password': /^[A-Za-z0-9._~+/=-]+$/, ports: /^\d{1,5}(-\d{1,5})?(,\d{1,5}(-\d{1,5})?)*$/, 'hop-interval': /^\d{1,5}$/,
  'reality-opts': { 'public-key': /^[A-Za-z0-9_-]{43}$/, 'short-id': /^([0-9a-f]{2}){1,8}$/, 'support-x25519mlkem768': BOOL },
  'xhttp-opts': {
    path: PATH, host: HOST, mode: WORD,
    'download-settings': { path: PATH, host: HOST, server: HOST, port: PORT, tls: BOOL, alpn: ALPN, servername: HOST, 'client-fingerprint': WORD },
  },
};

// 检查 mihomo 片段，返回最外层的字段；不符合时抛出错误。第一行是名字，之后每级缩进多 2 格，同一级的字段不能重复
function parseMihomo(snippet) {
  const [first, ...lines] = snippet.replace(/\n+$/, '').split('\n');
  if (!/^ {2}- name: "[^"\\\x00-\x1f\x7f]*"$/.test(first)) throw new Error('mihomo 片段的第一行不正确');
  const stack = [{ fields: MIHOMO, seen: {} }];
  let open = false; // 上一行是不是嵌套字段的开头
  for (const line of lines) {
    const m = line.match(/^( +)([a-z0-9-]+):(?: (.+))?$/);
    const level = m ? (m[1].length - 4) / 2 : -1;
    if (open ? level !== stack.length - 1 : !(Number.isInteger(level) && level >= 0 && level < stack.length)) throw new Error('mihomo 片段的格式不正确');
    stack.length = level + 1;
    const { fields, seen } = stack[level];
    const rule = Object.hasOwn(fields, m[2]) ? fields[m[2]] : null;
    if (!rule) throw new Error('mihomo 片段里有不认识的字段 ' + m[2].slice(0, 40));
    open = !rule.test;
    if (Object.hasOwn(seen, m[2]) || (open ? m[3] !== undefined : !rule.test(m[3] || ''))) throw new Error('mihomo 片段的 ' + m[2] + ' 不正确');
    seen[m[2]] = m[3] || '';
    if (open) stack.push({ fields: rule, seen: {} });
  }
  if (open) throw new Error('mihomo 片段不完整');
  return stack[0].seen;
}

// 检查一个用户在一台服务器上的节点，host 是这台服务器的域名或 IP。不符合时抛出错误
function cleanNodes(list, host) {
  if (list.length > MAX_NODES) throw new Error('节点太多');
  return list.map((n) => {
    if (!n || typeof n.link !== 'string' || typeof n.mihomo !== 'string' || typeof n.label !== 'string') throw new Error('节点格式不正确');
    if (!/^[A-Za-z0-9-]{1,40}$/.test(n.label)) throw new Error('节点名称不正确');
    try {
      if (typeof n.protocol !== 'string' || !/^[a-z0-9-]{1,40}$/.test(n.protocol)) throw new Error('协议不正确');
      const link = n.link.trim();
      const m = link.length <= 4096 && link.match(LINK);
      if (!m || !PORT.test(m[2])) throw new Error('分享链接的格式不正确');
      const mihomo = n.mihomo.length <= 4096 ? parseMihomo(n.mihomo) : {};
      if (!mihomo.type || !mihomo.server || !mihomo.port) throw new Error('mihomo 片段不完整');
      if ([m[1], mihomo.server].some((h) => h.toLowerCase() !== host.toLowerCase())) throw new Error('地址不是这台服务器');
      return { protocol: n.protocol, label: n.label, link, mihomo: n.mihomo, ...(n.manual === true ? { manual: true } : {}) };
    } catch (e) {
      throw new Error('节点 ' + n.label + ' 没有通过检查：' + e.message);
    }
  });
}

// 把拉取结果写进缓存；失败时保留上次的节点
async function saveNodes(env, server, old, got) {
  const now = Date.now();
  const keep = old && old.url === server.url ? old : { nodes: [], fetchedAt: 0, generator: '' };
  const result = got.error
    ? { url: server.url, ok: false, nodes: keep.nodes, fetchedAt: keep.fetchedAt, checkedAt: now, error: got.error, generator: keep.generator }
    : { url: server.url, ok: true, nodes: got.nodes, fetchedAt: now, checkedAt: now, error: '', generator: got.generator };
  await putSetting(env, 'cache:' + server.id, result);
  return result;
}

// ---------- 用户与服务器同步（D1） ----------
//
// users 用户，all_servers 为 1 时包含全部服务器、以后添加的也自动加上。user_servers 用户在哪些服务器上（rotate 为 1 时正在更换凭据：名单里先不列出，等服务器删掉这个用户后再列出，重建时凭据就是新的），agents 接入的服务器（left_at 是退出的时间，stale 是同步中断的提醒进度：waiting 再等一次，alerted 已通知），user_nodes 服务器报上来的节点。
// usage_last 每台服务器最近报上来的累计值，usage_daily 每天的用量（按设置的时区分天）。共用账户的用量记在 SHARED 名下。
// 服务器实际有的用户（agents.reported）和应有的不同，就是还没同步，定时任务会再唤醒它。

const SCHEMA_VERSION = 6;
const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
  "CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, note TEXT NOT NULL, token TEXT NOT NULL UNIQUE, enabled INTEGER NOT NULL, protocols TEXT, expires_at INTEGER, reminded TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, all_servers INTEGER NOT NULL DEFAULT 0)",
  'CREATE TABLE IF NOT EXISTS user_servers (user_id TEXT NOT NULL, server_id TEXT NOT NULL, rotate INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (user_id, server_id))',
  "CREATE TABLE IF NOT EXISTS agents (server_id TEXT PRIMARY KEY, key_hash TEXT NOT NULL UNIQUE, wake_url TEXT NOT NULL DEFAULT '', address TEXT NOT NULL DEFAULT '', reported TEXT NOT NULL DEFAULT '[]', conflicts TEXT NOT NULL DEFAULT '[]', version TEXT NOT NULL DEFAULT '', xray TEXT NOT NULL DEFAULT '', last_seen INTEGER NOT NULL DEFAULT 0, can_upgrade INTEGER NOT NULL DEFAULT 0, upgrade_state TEXT NOT NULL DEFAULT '', upgrade_kind TEXT NOT NULL DEFAULT '', upgrade_id TEXT NOT NULL DEFAULT '', upgrade_error TEXT NOT NULL DEFAULT '', upgrade_at INTEGER NOT NULL DEFAULT 0, left_at INTEGER NOT NULL DEFAULT 0, stale TEXT NOT NULL DEFAULT '')",
  'CREATE TABLE IF NOT EXISTS user_nodes (server_id TEXT NOT NULL, name TEXT NOT NULL, nodes TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (server_id, name))',
  'CREATE TABLE IF NOT EXISTS usage_last (server_id TEXT NOT NULL, name TEXT NOT NULL, user_id TEXT NOT NULL, epoch TEXT NOT NULL, up INTEGER NOT NULL, down INTEGER NOT NULL, total_up INTEGER NOT NULL, total_down INTEGER NOT NULL, used_at INTEGER NOT NULL, PRIMARY KEY (server_id, name))',
  'CREATE TABLE IF NOT EXISTS usage_daily (day TEXT NOT NULL, user_id TEXT NOT NULL, server_id TEXT NOT NULL, up INTEGER NOT NULL, down INTEGER NOT NULL, PRIMARY KEY (day, user_id, server_id))',
];
const SHARED = '_shared'; // 用户名不能以 _ 开头，不会重名
const DAY_MS = 24 * 60 * 60 * 1000;
const KEEP_DAYS = 400; // 每天的用量保留多久，累计值一直保留
const REMIND_MS = 3 * DAY_MS; // 到期前多久提醒
// 没有停用也没有到期的用户；绑定参数是当前时间
const ACTIVE = 'u.enabled = 1 AND (u.expires_at IS NULL OR u.expires_at > ?)';

// 毫秒时间在时区 tz（和 UTC 相差的分钟数）里的日期 YYYY-MM-DD
const dayOf = (ms, tz) => new Date(ms + tz * 60000).toISOString().slice(0, 10);
const ready = new WeakMap();

// 每个实例第一次用到时检查一次，没有建过表才建；失败时下次重试
async function db(env) {
  if (!ready.has(env.DB)) ready.set(env.DB, prepareDb(env));
  try {
    await ready.get(env.DB);
  } catch (e) {
    ready.delete(env.DB);
    throw e;
  }
  return env.DB;
}

async function prepareDb(env) {
  const d = env.DB;
  const r = await d.prepare("SELECT value FROM settings WHERE key = 'schema'").first().catch(() => null);
  if (r && Number(r.value) >= SCHEMA_VERSION) return;
  await d.batch(SCHEMA.map((s) => d.prepare(s)));
  // 早期版本建的表没有这些列；已经有时会报重复，忽略
  for (const col of ["agents ADD COLUMN address TEXT NOT NULL DEFAULT ''", 'users ADD COLUMN all_servers INTEGER NOT NULL DEFAULT 0', 'agents ADD COLUMN left_at INTEGER NOT NULL DEFAULT 0', "agents ADD COLUMN stale TEXT NOT NULL DEFAULT ''", 'user_servers ADD COLUMN rotate INTEGER NOT NULL DEFAULT 0', "agents ADD COLUMN xray TEXT NOT NULL DEFAULT ''", "agents ADD COLUMN upgrade_kind TEXT NOT NULL DEFAULT ''"]) {
    await d.prepare('ALTER TABLE ' + col).run().catch((e) => {
      if (!/duplicate column/i.test(String(e && e.message))) throw e;
    });
  }
  const put = (k, v) => d.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)').bind(k, v);
  const moved = [];
  if (env.EZX) {
    // 1.0.0 及以前把配置保存在 KV（变量名 EZX），第一次运行时搬到 D1
    const config = await env.EZX.get('config');
    const keys = ['config', 'monitor', 'latest', ...(config ? JSON.parse(config).servers || [] : []).map((s) => 'cache:' + s.id)];
    for (const k of keys) {
      const v = k === 'config' ? config : await env.EZX.get(k);
      if (v) moved.push(put(k, v));
    }
  }
  await d.batch([...moved, d.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('schema', ?)").bind(String(SCHEMA_VERSION))]);
}

const rows = async (stmt) => (await stmt.all()).results;

async function sha256Hex(s) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
  return [...d].map((x) => x.toString(16).padStart(2, '0')).join('');
}

// 一台服务器上应有的用户名
async function wantedUsers(d, serverId) {
  const r = await rows(d.prepare('SELECT u.name FROM users u JOIN user_servers s ON s.user_id = u.id WHERE s.server_id = ? AND s.rotate = 0 AND ' + ACTIVE + ' ORDER BY u.name').bind(serverId, Date.now()));
  return r.map((x) => x.name);
}

// 服务器用自己的密钥来同步：报上实际有的用户和节点，取回应有的名单
async function agent(req, env, ctx, path) {
  const m = (req.headers.get('Authorization') || '').match(/^Bearer ([0-9a-f]{64})$/);
  if (!env.DB || !m) return json({ error: '未授权' }, 401);
  const d = await db(env);
  const a = await d.prepare('SELECT * FROM agents WHERE key_hash = ?').bind(await sha256Hex(m[1])).first();
  if (!a) return json({ error: '未授权' }, 401);
  if (path === '/agent/ping') return json({ ok: true });
  if (req.method !== 'POST') return json({ error: '请求方法不正确' }, 405);
  const raw = await req.text();
  if (raw.length > MAX_REPORT) return json({ error: '上报内容太大' }, 413);
  let body;
  try {
    body = JSON.parse(raw);
  } catch (e) {
    return json({ error: '请求内容不是 JSON' }, 400);
  }
  if (!body || !Array.isArray(body.users)) return json({ error: '上报内容格式不正确' }, 400);

  const userName = (email) => (typeof email === 'string' && email.endsWith(USER_DOMAIN) ? email.slice(0, -USER_DOMAIN.length) : '');
  const conflicts = (Array.isArray(body.conflicts) ? body.conflicts : []).map(userName).filter(Boolean);

  const cfg = await loadConfig(env);
  const server = cfg.servers.find((s) => s.id === a.server_id);
  const wake = String(body.wake || '');
  const wakeOk = /^https:\/\/[A-Za-z0-9.-]+(:\d+)?\/s\/[0-9a-f]{32}\/wake$/.test(wake);
  // 无域名模式的服务器没有唤醒地址，只报公网 IP，靠每 10 分钟的定时同步
  const address = !wakeOk && /^\d{1,3}(\.\d{1,3}){3}$/.test(body.address) ? body.address : '';
  const reported = new Map();
  try {
    const host = wakeOk ? new URL(wake).hostname : address;
    for (const u of body.users) if (u && userName(u.email) && Array.isArray(u.nodes)) reported.set(userName(u.email), JSON.stringify(cleanNodes(u.nodes, host)));
  } catch (e) {
    return json({ error: e.message + '。如果刚更新过 easyxray，请先更新管理页面' }, 400);
  }
  const label = server && serverLabel(server, agentHost(wakeOk || address ? { wake_url: wakeOk ? wake : '', address } : a));

  // 只写有变化的内容，节省 D1 写入次数
  const old = new Map((await rows(d.prepare('SELECT name, nodes FROM user_nodes WHERE server_id = ?').bind(a.server_id))).map((x) => [x.name, x.nodes]));
  const now = Date.now();
  const xray = /^v\d+\.\d+\.\d+$/.test(body.xray) ? body.xray : '';
  const up = body.upgrade && typeof body.upgrade === 'object' ? body.upgrade : {};
  const batch = [
    d
      .prepare('UPDATE agents SET wake_url = ?, address = ?, reported = ?, conflicts = ?, version = ?, xray = ?, last_seen = ?, can_upgrade = ?, left_at = 0 WHERE server_id = ?')
      .bind(wakeOk ? wake : '', address, JSON.stringify([...reported.keys()].sort()), JSON.stringify(conflicts.sort()), String(body.version || '').slice(0, 20), xray, now, up.allowed === true ? 1 : 0, a.server_id),
  ];
  for (const [name, nodes] of reported) {
    if (old.get(name) !== nodes) batch.push(d.prepare('INSERT OR REPLACE INTO user_nodes (server_id, name, nodes, updated_at) VALUES (?, ?, ?, ?)').bind(a.server_id, name, nodes, now));
  }
  for (const name of old.keys()) if (!reported.has(name)) batch.push(d.prepare('DELETE FROM user_nodes WHERE server_id = ? AND name = ?').bind(a.server_id, name));
  // 正在更换凭据的用户已经从服务器上删掉：重新列进名单，让服务器重建
  for (const u of await rows(d.prepare('SELECT u.id, u.name FROM users u JOIN user_servers s ON s.user_id = u.id WHERE s.server_id = ? AND s.rotate = 1').bind(a.server_id))) {
    if (!reported.has(u.name)) batch.push(d.prepare('UPDATE user_servers SET rotate = 0 WHERE server_id = ? AND user_id = ?').bind(a.server_id, u.id));
  }
  batch.push(...(await usageWrites(d, a.server_id, body.usage, body.shared, userName, now, cfg.tz)));
  if (path === '/agent/leave') {
    // 服务器退出：最后上报一次，然后作废密钥。用户留在服务器上，节点仍然可用，所以继续保留在订阅里
    batch.push(d.prepare("UPDATE agents SET left_at = ?, stale = '', key_hash = 'left:' || server_id, can_upgrade = 0, upgrade_state = '', upgrade_error = '' WHERE server_id = ?").bind(now, a.server_id));
    await d.batch(batch);
    if (server) ctx.waitUntil(notify(env, cfg, '🟡 ' + label + ' 已退出统一管理\n在管理页面添加、停用和删除用户不再影响这台服务器'));
    return json({ ok: true });
  }
  // 升级失败后在服务器上手动升好了，不再显示失败
  if (a.upgrade_state === 'failed' && (a.upgrade_kind === 'xray' ? a.xray !== xray : a.version !== String(body.version || ''))) batch.push(d.prepare("UPDATE agents SET upgrade_state = '', upgrade_error = '' WHERE server_id = ?").bind(a.server_id));
  await d.batch(batch);
  if (server) {
    const version = String(body.version || '').slice(0, 20);
    const clash = conflicts.filter((n) => !JSON.parse(a.conflicts).includes(n));
    if (!a.last_seen || a.left_at) ctx.waitUntil(notify(env, cfg, '🟢 ' + label + ' 已接入统一管理' + (version ? '\neasyxray ' + version : '')));
    else if (a.version && version && a.version !== version) ctx.waitUntil(notify(env, cfg, '🔄 ' + label + ' 的 easyxray 已更新：' + a.version + ' → ' + version));
    if (a.xray && xray && a.xray !== xray) ctx.waitUntil(notify(env, cfg, '🔄 ' + label + ' 的 Xray 已更换：' + a.xray + ' → ' + xray));
    if (clash.length) ctx.waitUntil(notify(env, cfg, '⚠️ ' + label + ' 上已有同名用户，没有添加：' + clash.join('、')));
  }
  const upgrade = await upgradeResult(env, ctx, d, cfg, a, up);
  // 告诉服务器哪个用户是共用账户（它的订阅令牌），让它也统计用量
  const shared = server && cfg.subs.length > 0 && (String(server.url || '').match(/\/s\/([0-9a-f]{32})\/json$/) || [])[1];
  return json({ ok: true, users: (await wantedUsers(d, a.server_id)).map((n) => n + USER_DOMAIN), ...(shared && { shared }), ...(upgrade && { upgrade, ...(a.upgrade_kind === 'xray' && { upgradeKind: 'xray' }) }) });
}

// ---------- 升级 easyxray ----------
//
// 只告诉服务器「可以升级了」和一个编号，版本和下载地址由服务器自己决定（官方仓库的最新版本）。
// agents.upgrade_kind：xray 为升级 Xray，空为升级 easyxray。只有会上报 Xray 版本的服务器（easyxray 1.2.1 起）认识它。
// agents.upgrade_state：queued 排队，sent 已通知，failed 失败，stopped 因前一台失败而没有升级，空为没有。
// 一次只升级一台，有一台失败就不再继续。

// 处理服务器报上来的升级结果。还没有结果时返回编号，让服务器（再次）确认要升级
async function upgradeResult(env, ctx, d, cfg, a, up) {
  if (a.upgrade_state !== 'sent') return '';
  const mine = up.id === a.upgrade_id;
  if (mine && up.state === 'done') {
    await d.prepare("UPDATE agents SET upgrade_state = '' WHERE server_id = ?").bind(a.server_id).run();
    const next = await nextUpgrade(d, cfg);
    if (next) ctx.waitUntil(wake(env, [next]));
    return '';
  }
  const error = up.allowed !== true ? '这台服务器不允许从管理页面升级' : mine && up.state === 'failed' ? String(up.error || '升级失败').slice(0, 200) : '';
  if (!error) return a.upgrade_id;
  ctx.waitUntil(notify(env, cfg, await failUpgrade(d, cfg, a.server_id, error)));
  return '';
}

// 记下失败，后面排队的不再升级。返回要发的通知
async function failUpgrade(d, cfg, serverId, error) {
  const waiting = (await d.prepare("SELECT COUNT(*) AS n FROM agents WHERE upgrade_state = 'queued'").first()).n;
  await d.batch([
    d.prepare("UPDATE agents SET upgrade_state = 'failed', upgrade_error = ? WHERE server_id = ?").bind(error, serverId),
    d.prepare("UPDATE agents SET upgrade_state = 'stopped' WHERE upgrade_state = 'queued'"),
  ]);
  const server = cfg.servers.find((s) => s.id === serverId);
  const a = await d.prepare('SELECT wake_url, address, upgrade_kind FROM agents WHERE server_id = ?').bind(serverId).first();
  return '⚠️ ' + (server ? serverLabel(server, agentHost(a)) : serverId) + ' 升级 ' + (a.upgrade_kind === 'xray' ? 'Xray' : 'easyxray') + ' 失败\n' + error + (waiting ? '\n后面 ' + waiting + ' 台没有升级' : '');
}

// 没有正在升级的服务器时，从排队的里面取下一台，返回它的 id
async function nextUpgrade(d, cfg) {
  const queued = (await rows(d.prepare("SELECT server_id FROM agents WHERE upgrade_state = 'queued'"))).map((a) => a.server_id);
  const next = cfg.servers.find((s) => queued.includes(s.id));
  if (!next) return '';
  const id = randomHex(16);
  // 条件写在同一条语句里，两个请求同时到来时也只会有一台
  await d.prepare("UPDATE agents SET upgrade_state = 'sent', upgrade_id = ?, upgrade_error = '', upgrade_at = ? WHERE server_id = ? AND upgrade_state = 'queued' AND NOT EXISTS (SELECT 1 FROM agents WHERE upgrade_state = 'sent')").bind(id, Date.now(), next.id).run();
  return (await d.prepare('SELECT 1 FROM agents WHERE upgrade_id = ?').bind(id).first()) ? next.id : '';
}

// 定时任务：太久没有结果的算失败；返回需要再次唤醒的服务器
async function maintainUpgrades(env, d, cfg) {
  const sent = await d.prepare("SELECT server_id, upgrade_at FROM agents WHERE upgrade_state = 'sent'").first();
  if (sent && Date.now() - sent.upgrade_at > UPGRADE_TIMEOUT_MS) {
    await notify(env, cfg, await failUpgrade(d, cfg, sent.server_id, '20 分钟内没有结果，请登录服务器查看'));
    return [];
  }
  const id = sent ? sent.server_id : await nextUpgrade(d, cfg);
  return id ? [id] : [];
}

// a 比 b 新
function newer(a, b) {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number));
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
}

// 官方仓库的最新版本；查不到时沿用上次的
async function checkLatest(env, force) {
  const all = await allSettings(env);
  const check = async (key, url, find) => {
    if (!force && all[key] && Date.now() - all[key].at < LATEST_MS) return;
    try {
      const res = await fetch(url, { redirect: 'manual', headers: { 'User-Agent': 'easyxray-merge' }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      const m = (await find(res)).match(/^\d+\.\d+\.\d+$/);
      if (m) await putSetting(env, key, { version: m[0], at: Date.now() });
    } catch (e) {
      console.error('检查新版本失败：' + e.message);
    }
  };
  await Promise.all([
    check('latest', RELEASES_URL, (res) => (res.headers.get('Location') || '').split('/tag/v')[1] || ''),
    check('latestXray', XRAY_RELEASES_URL, (res) => (res.headers.get('Location') || '').split('/tag/v')[1] || ''),
    check('latestWorker', WORKER_VERSION_URL, async (res) => (res.ok ? (await res.text()).slice(0, 20).trim() : '')),
  ]);
}

// 有新版本时通知，每个版本只通知一次。所有服务器都已经是新版本时不通知
async function announceVersions(env) {
  const all = await allSettings(env);
  const cfg = cleanConfig(all.config);
  if (!cfg.notify.enabled) return;
  const told = all.announced || {};
  const next = { ...told };
  if (all.latest && told.easyxray !== all.latest.version) {
    const v = all.latest.version;
    const n = Object.values(await agentStates(await db(env))).filter((a) => a.joined && newer(v, a.version)).length;
    if (n && !(await notify(env, cfg, '🆕 easyxray ' + v + ' 已发布，' + n + ' 台服务器可以升级'))) next.easyxray = v;
  }
  if (all.latestWorker && told.worker !== all.latestWorker.version && newer(all.latestWorker.version, WORKER_VERSION)) {
    if (!(await notify(env, cfg, '🆕 管理页面有新版本：' + WORKER_VERSION + ' → ' + all.latestWorker.version))) next.worker = all.latestWorker.version;
  }
  if (JSON.stringify(next) !== JSON.stringify(told)) await putSetting(env, 'announced', next);
}

// 服务器报上来的是累计值，和上次的差就是新增的用量，所以重复上报、漏报一次都不会算错。
// epoch 变了说明服务器上的计数从 0 重新开始。返回要执行的写入
// shared 是共用账户的累计值
async function usageWrites(d, serverId, usage, shared, userName, now, tz) {
  const list = Object.entries(usage && typeof usage === 'object' ? usage : {}).map(([email, u]) => [userName(email), u]);
  if (shared) list.push([SHARED, shared]);
  if (list.length === 0) return [];
  const ids = new Map((await rows(d.prepare('SELECT id, name FROM users'))).map((u) => [u.name, u.id])).set(SHARED, SHARED);
  const last = new Map((await rows(d.prepare('SELECT * FROM usage_last WHERE server_id = ?').bind(serverId))).map((x) => [x.name, x]));
  const valid = (n) => Number.isSafeInteger(n) && n >= 0;
  const out = [];
  for (const [name, u] of list) {
    const id = ids.get(name);
    if (!id || !u || !valid(u.up) || !valid(u.down) || typeof u.epoch !== 'string' || u.epoch.length > 32) continue;
    const old = last.get(name);
    const same = old && old.epoch === u.epoch;
    const up = Math.max(0, same ? u.up - old.up : u.up);
    const down = Math.max(0, same ? u.down - old.down : u.down);
    if (same && old.user_id === id && up + down === 0) continue;
    const mine = old && old.user_id === id ? old : { total_up: 0, total_down: 0, used_at: 0 };
    out.push(
      d
        .prepare('INSERT OR REPLACE INTO usage_last (server_id, name, user_id, epoch, up, down, total_up, total_down, used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(serverId, name, id, u.epoch, u.up, u.down, mine.total_up + up, mine.total_down + down, up + down > 0 ? now : mine.used_at),
    );
    if (up + down > 0) {
      out.push(
        d
          .prepare('INSERT INTO usage_daily (day, user_id, server_id, up, down) VALUES (?, ?, ?, ?, ?) ON CONFLICT (day, user_id, server_id) DO UPDATE SET up = up + excluded.up, down = down + excluded.down')
          .bind(dayOf(now, tz), id, serverId, up, down),
      );
    }
  }
  return out;
}

// 各用户的用量（上传 + 下载，字节）：{ 用户 id: { today, month, total, usedAt, servers: { 服务器 id: { today, month, total } } } }
async function usageSummary(d, tz) {
  const out = {};
  const today = dayOf(Date.now(), tz);
  const add = (userId, serverId, part) => {
    const u = (out[userId] = out[userId] || { today: 0, month: 0, total: 0, usedAt: 0, servers: {} });
    const s = (u.servers[serverId] = u.servers[serverId] || { today: 0, month: 0, total: 0 });
    for (const [k, v] of Object.entries(part)) {
      u[k] += v;
      s[k] += v;
    }
    return u;
  };
  for (const r of await rows(d.prepare('SELECT user_id, server_id, SUM(up + down) AS month, SUM(CASE WHEN day = ? THEN up + down ELSE 0 END) AS today FROM usage_daily WHERE day >= ? GROUP BY user_id, server_id').bind(today, today.slice(0, 8) + '01'))) {
    add(r.user_id, r.server_id, { today: r.today, month: r.month });
  }
  for (const r of await rows(d.prepare('SELECT user_id, server_id, total_up + total_down AS total, used_at FROM usage_last'))) {
    const u = add(r.user_id, r.server_id, { total: r.total });
    u.usedAt = Math.max(u.usedAt, r.used_at);
  }
  return out;
}

// 看板用的每天用量：{ days: 最近 USAGE_DAYS 天的日期, servers: { id: [每天] }, users: { id: [每天] } }
const USAGE_DAYS = 90;
async function usageByDay(d, tz) {
  const now = Date.now();
  const days = Array.from({ length: USAGE_DAYS }, (_, i) => dayOf(now - (USAGE_DAYS - 1 - i) * DAY_MS, tz));
  const at = new Map(days.map((x, i) => [x, i]));
  const read = async (col) => {
    const out = {};
    for (const r of await rows(d.prepare('SELECT ' + col + ' AS id, day, SUM(up + down) AS n FROM usage_daily WHERE day >= ? GROUP BY ' + col + ', day').bind(days[0]))) {
      if (at.has(r.day)) (out[r.id] = out[r.id] || days.map(() => 0))[at.get(r.day)] = r.n;
    }
    return out;
  };
  const [servers, users] = await Promise.all([read('server_id'), read('user_id')]);
  return { days, servers, users };
}

// 通知服务器来同步。请求里不带任何内容；失败也不要紧，定时任务会再试，服务器每 10 分钟也会自己来
async function wake(env, serverIds) {
  const d = await db(env);
  const agents = (await rows(d.prepare("SELECT server_id, wake_url FROM agents WHERE wake_url != '' AND left_at = 0"))).filter((a) => serverIds.includes(a.server_id));
  await Promise.all(
    agents.map((a) =>
      fetch(a.wake_url, { headers: { 'User-Agent': 'easyxray-merge' }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), cache: 'no-store', redirect: 'manual' }).catch(() => {}),
    ),
  );
}

// 各台接入的服务器是否已经同步：{ 服务器 id: { pending, conflicts, lastSeen, version, joined, host, noDomain } }
async function agentStates(d) {
  const wanted = {};
  for (const r of await rows(d.prepare('SELECT s.server_id, u.name FROM users u JOIN user_servers s ON s.user_id = u.id WHERE s.rotate = 0 AND ' + ACTIVE).bind(Date.now()))) {
    (wanted[r.server_id] = wanted[r.server_id] || []).push(r.name);
  }
  const out = {};
  for (const a of await rows(d.prepare('SELECT * FROM agents'))) {
    const conflicts = JSON.parse(a.conflicts);
    const want = (wanted[a.server_id] || []).filter((n) => !conflicts.includes(n)).sort();
    out[a.server_id] = { pending: !a.left_at && JSON.stringify(want) !== a.reported, left: a.left_at, stale: a.last_seen > 0 && !a.left_at && Date.now() - a.last_seen > STALE_MS, staleNotice: a.stale, reported: JSON.parse(a.reported), conflicts, lastSeen: a.last_seen, host: agentHost(a), noDomain: Boolean(a.address), version: a.version, xray: a.xray, joined: a.last_seen > 0 && !a.left_at, canUpgrade: Boolean(a.can_upgrade), upgrade: a.upgrade_state, upgradeKind: a.upgrade_kind, upgradeError: a.upgrade_error };
  }
  return out;
}

// 定时任务：唤醒没有同步的服务器（包括有用户刚到期的）、完成订阅转换、提醒到期、清理很久以前的用量
async function maintainUsers(env) {
  const d = await db(env);
  const states = await agentStates(d);
  const cfg = await loadConfig(env);
  const upgrading = await maintainUpgrades(env, d, cfg);
  const behind = Object.keys(states).filter((id) => states[id].pending || states[id].stale || upgrading.includes(id));
  if (behind.length) await wake(env, behind);
  await finishConversions(env, d, cfg);
  await remindExpiry(env, d, cfg);
  await remindStale(env, d, cfg, states);
  await d.prepare('DELETE FROM usage_daily WHERE day < ?').bind(dayOf(Date.now() - KEEP_DAYS * DAY_MS, cfg.tz)).run();
}

// 接入的服务器的域名，无域名模式是 IP；a 是 agents 表里的一行
const agentHost = (a) => (a && a.wake_url ? new URL(a.wake_url).host : (a && a.address) || '');

// 通知里用「域名（名称）」表示服务器，还不知道域名时只用名称
function serverLabel(server, agentAddress) {
  const host = agentAddress ? agentAddress.replace(/:\d+$/, '') : server.url ? new URL(server.url).hostname : server.name;
  return host === server.name ? host : host + '（' + server.name + '）';
}

async function notify(env, cfg, message) {
  if (!cfg.notify.enabled || !cfg.notify.chatId || !env.TELEGRAM_BOT_TOKEN) return '';
  const error = await sendTelegram(env, cfg.notify.chatId, message);
  if (error) console.error('Telegram 通知发送失败：' + error);
  return error;
}

// 太久没有同步时提醒。每次都先唤醒一次，下次检查时仍没有同步才通知；服务器已经掉线时不重复提醒
async function remindStale(env, d, cfg, states) {
  const down = (await getSetting(env, 'monitor')) || {};
  for (const server of cfg.servers) {
    const a = states[server.id];
    if (!a) continue;
    let next = a.staleNotice;
    if (!a.stale) {
      if (next === 'alerted' && !a.left && (await notify(env, cfg, '🟢 ' + serverLabel(server, a.host) + ' 已恢复同步'))) continue;
      next = '';
    } else if (next === '' && !down[server.id]) {
      next = 'waiting';
    } else if (next === 'waiting') {
      if (down[server.id]) next = '';
      else if (await notify(env, cfg, '🟠 ' + serverLabel(server, a.host) + ' 同步中断\n最近同步：' + localTime(a.lastSeen, cfg.tz) + '\n节点可能仍然可用，但用户的改动不会生效。请在服务器上运行 ezx doctor')) continue;
      else next = 'alerted';
    }
    if (next !== a.staleNotice) await d.prepare('UPDATE agents SET stale = ? WHERE server_id = ?').bind(next, server.id).run();
  }
}

// 到期前 3 天和到期时各提醒一次，修改到期日后重新计算
async function remindExpiry(env, d, cfg) {
  if (!cfg.notify.enabled || !cfg.notify.chatId || !env.TELEGRAM_BOT_TOKEN) return;
  const now = Date.now();
  for (const u of await rows(d.prepare('SELECT id, name, note, expires_at, reminded FROM users WHERE enabled = 1 AND expires_at < ?').bind(now + REMIND_MS))) {
    const stage = u.expires_at <= now ? 'expired' : 'soon';
    if (u.reminded === stage) continue;
    const who = u.note ? u.note + '（' + u.name + '）' : u.name;
    const error = await sendTelegram(env, cfg.notify.chatId, stage === 'expired' ? '⛔ ' + who + ' 已到期，已自动停用' : '⏰ ' + who + ' 将在 ' + dayOf(u.expires_at - 1, cfg.tz) + ' 到期');
    if (!error) await d.prepare('UPDATE users SET reminded = ? WHERE id = ?').bind(stage, u.id).run();
  }
}

// 用户是否已经在所有选中的服务器上建好。还没接入的服务器不等
async function userReady(d, user) {
  const have = new Set((await rows(d.prepare('SELECT server_id FROM user_nodes WHERE name = ?').bind(user.name))).map((x) => x.server_id));
  const joined = new Set((await rows(d.prepare('SELECT server_id FROM agents WHERE last_seen > 0 AND left_at = 0'))).map((x) => x.server_id));
  const need = user.servers.filter((id) => joined.has(id));
  return need.length > 0 && need.every((id) => have.has(id));
}

// 共用订阅转为用户：用户在各台服务器上建好之前，原地址继续用共用节点；建好之后删掉共用订阅，同一个地址改由用户提供
async function finishConversions(env, d, cfg) {
  if (!cfg.subs.some((s) => s.convert)) return;
  const users = await listUsers(d, cfg.tz);
  const done = new Set();
  for (const s of cfg.subs) {
    if (!s.convert) continue;
    const u = users.find((x) => x.id === s.convert);
    if (u && (await userReady(d, u))) done.add(s.id);
  }
  if (done.size === 0) return;
  cfg.subs = cfg.subs.filter((s) => !done.has(s.id));
  await saveConfig(env, cfg);
}

async function listUsers(d, tz) {
  const servers = {};
  const rotating = {};
  for (const r of await rows(d.prepare('SELECT user_id, server_id, rotate FROM user_servers'))) {
    (servers[r.user_id] = servers[r.user_id] || []).push(r.server_id);
    if (r.rotate) (rotating[r.user_id] = rotating[r.user_id] || []).push(r.server_id);
  }
  return (await rows(d.prepare('SELECT * FROM users ORDER BY created_at, name'))).map((u) => ({
    id: u.id,
    name: u.name,
    note: u.note,
    token: u.token,
    enabled: Boolean(u.enabled),
    expires: u.expires_at ? dayOf(u.expires_at - 1, tz) : '',
    expiresAt: u.expires_at || 0,
    active: Boolean(u.enabled) && (!u.expires_at || u.expires_at > Date.now()),
    protocols: u.protocols ? JSON.parse(u.protocols) : null,
    all: Boolean(u.all_servers),
    servers: servers[u.id] || [],
    rotating: rotating[u.id] || [], // 旧凭据还没有失效的服务器
  }));
}

// 一个用户在各台服务器上的节点，按管理页面里服务器的顺序
async function userNodes(env, cfg, user) {
  const d = await db(env);
  const saved = new Map((await rows(d.prepare('SELECT server_id, nodes FROM user_nodes WHERE name = ?').bind(user.name))).map((x) => [x.server_id, JSON.parse(x.nodes)]));
  const servers = standbyLast(cfg.servers).filter((s) => user.servers.includes(s.id) && saved.has(s.id));
  return mergeNodes(servers, servers.map((s) => saved.get(s.id)), user.protocols);
}

// 「2027-01-31」→ 这一天在时区 tz 里结束的时间；空为不限期。格式不对时返回 NaN
function parseExpiry(v, tz) {
  const s = String(v || '').trim();
  if (!s) return null;
  const ms = /^\d{4}-\d{2}-\d{2}$/.test(s) ? Date.parse(s + 'T00:00:00Z') - tz * 60000 : NaN;
  return Number.isFinite(ms) && dayOf(ms, tz) === s ? ms + DAY_MS : NaN;
}

const cleanUserName = (v) => String(v || '').trim().toLowerCase();

async function userNameError(d, name) {
  if (!/^[a-z0-9][a-z0-9._-]{0,31}$/.test(name)) return '用户名只能用英文字母、数字和 . _ -，最多 32 个字符';
  if (await d.prepare('SELECT 1 FROM users WHERE name = ?').bind(name).first()) return '已经有同名的用户';
  return '';
}

function insertUser(d, u) {
  return [
    d.prepare('INSERT INTO users (id, name, note, token, enabled, protocols, expires_at, created_at, all_servers) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)').bind(u.id, u.name, u.note, u.token, u.protocols && JSON.stringify(u.protocols), u.expiresAt, Date.now(), u.all ? 1 : 0),
    ...u.servers.map((s) => d.prepare('INSERT INTO user_servers (user_id, server_id) VALUES (?, ?)').bind(u.id, s)),
  ];
}

async function mutateUsers(env, ctx, cfg, action, b) {
  const d = await db(env);
  const later = (ids) => {
    if (ids.length) ctx.waitUntil(wake(env, ids));
    return { ok: true };
  };
  const joined = (await rows(d.prepare('SELECT server_id FROM agents WHERE left_at = 0'))).map((a) => a.server_id);
  const user = b.id ? (await listUsers(d, cfg.tz)).find((u) => u.id === b.id) : null;
  switch (action) {
    case 'agent-key': {
      if (!cfg.servers.some((s) => s.id === b.id)) return { error: '没有这台服务器' };
      const key = randomHex(64);
      await d.prepare('INSERT INTO agents (server_id, key_hash) VALUES (?, ?) ON CONFLICT (server_id) DO UPDATE SET key_hash = excluded.key_hash').bind(b.id, await sha256Hex(key)).run();
      return { ok: true, key };
    }
    case 'user-add':
    case 'user-update': {
      const protocols = cleanList(b.protocols, PROTOCOL_IDS);
      const all = b.all === true;
      // 还没接入的服务器，只有「全部服务器」或者在添加服务器时选过才会有
      const servers = all ? cfg.servers.map((s) => s.id) : cleanList(b.servers, [...joined, ...(user ? user.servers : [])]) || [];
      if (protocols && protocols.length === 0) return { error: '至少选择一个协议' };
      if (servers.length === 0) return { error: '至少选择一台已接入的服务器' };
      const note = cleanName(b.note);
      const expiresAt = parseExpiry(b.expires, cfg.tz);
      if (Number.isNaN(expiresAt)) return { error: '到期日格式不正确' };
      if (action === 'user-add') {
        const name = cleanUserName(b.name);
        const error = await userNameError(d, name);
        if (error) return { error };
        await d.batch(insertUser(d, { id: randomHex(16), name, note, token: randomHex(32), protocols, servers, all, expiresAt }));
        return later(servers);
      }
      if (!user) return { error: '没有这个用户' };
      await d.batch([
        d.prepare('UPDATE users SET note = ?, protocols = ?, reminded = CASE WHEN expires_at IS ? THEN reminded ELSE \'\' END, expires_at = ?, all_servers = ? WHERE id = ?').bind(note, protocols && JSON.stringify(protocols), expiresAt, expiresAt, all ? 1 : 0, user.id),
        // 只改有变化的，不影响正在更换的凭据
        ...user.servers.filter((s) => !servers.includes(s)).map((s) => d.prepare('DELETE FROM user_servers WHERE user_id = ? AND server_id = ?').bind(user.id, s)),
        ...servers.map((s) => d.prepare('INSERT OR IGNORE INTO user_servers (user_id, server_id) VALUES (?, ?)').bind(user.id, s)),
      ]);
      const before = user.servers;
      if ((user.expiresAt || null) !== expiresAt) return later([...new Set([...before, ...servers])]); // 可能从到期变成有效，或者相反
      return later([...servers.filter((s) => !before.includes(s)), ...before.filter((s) => !servers.includes(s))]);
    }
    case 'user-enable': {
      if (!user) return { error: '没有这个用户' };
      await d.prepare('UPDATE users SET enabled = ? WHERE id = ?').bind(b.enabled ? 1 : 0, user.id).run();
      return later(user.servers);
    }
    case 'user-token': {
      if (!user) return { error: '没有这个用户' };
      await d.prepare('UPDATE users SET token = ? WHERE id = ?').bind(randomHex(32), user.id).run();
      return { ok: true };
    }
    case 'user-rotate': {
      // 订阅地址立即更换；节点凭据在各台服务器同步后更换。已经退出或者联系不上的服务器，等它下次同步
      if (!user) return { error: '没有这个用户' };
      if (cfg.subs.some((s) => s.convert === user.id)) return { error: '这个用户正在转换，完成后再操作' };
      await d.batch([
        d.prepare('UPDATE users SET token = ? WHERE id = ?').bind(randomHex(32), user.id),
        d.prepare('UPDATE user_servers SET rotate = 1 WHERE user_id = ? AND server_id IN (SELECT server_id FROM agents WHERE last_seen > 0)').bind(user.id),
      ]);
      return later(user.servers);
    }
    case 'user-del': {
      if (!user) return { error: '没有这个用户' };
      // usage_last 留着：以后再建同名用户时，靠它分清哪些用量是以前的
      await d.batch(['users WHERE id', 'user_servers WHERE user_id', 'usage_daily WHERE user_id'].map((t) => d.prepare('DELETE FROM ' + t + ' = ?').bind(user.id)));
      const sub = cfg.subs.find((s) => s.convert === user.id);
      if (sub) {
        // 还没转换完就删除：恢复成普通的共用订阅
        delete sub.convert;
        await saveConfig(env, cfg);
      }
      return later(user.servers);
    }
    case 'user-from-sub': {
      const sub = cfg.subs.find((s) => s.id === b.id);
      if (!sub) return { error: '没有这个订阅' };
      if (sub.convert) return { error: '这个订阅正在转换' };
      const all = !sub.servers;
      const now = sub.servers || cfg.servers.filter((s) => s.url).map((s) => s.id); // 现在订阅里有节点的服务器
      if (now.length === 0) return { error: '这个订阅里没有服务器' };
      const servers = all ? cfg.servers.map((s) => s.id) : now;
      const states = await agentStates(d);
      const missing = cfg.servers.filter((s) => now.includes(s.id) && !(states[s.id] && states[s.id].joined)).map((s) => s.name);
      if (missing.length) return { error: '请先接入这些服务器：' + missing.join('、') };
      const name = cleanUserName(b.name);
      const error = await userNameError(d, name);
      if (error) return { error };
      const id = randomHex(16);
      await d.batch(insertUser(d, { id, name, note: sub.name, token: sub.token, protocols: sub.protocols, servers, all, expiresAt: null }));
      sub.convert = id;
      await saveConfig(env, cfg);
      return later(servers);
    }
    case 'agent-upgrade': {
      // 给了 id 时只升级这一台，否则是全部。Xray 只能一台一台升级：能启动不代表每个协议都正常，要先试一台
      const xray = b.kind === 'xray';
      if (xray && !b.id) return { error: '请选择一台服务器' };
      const latest = await getSetting(env, xray ? 'latestXray' : 'latest');
      const states = await agentStates(d);
      const ids = cfg.servers.map((s) => s.id).filter((id) => {
        const a = states[id];
        return (!b.id || b.id === id) && a && a.joined && a.canUpgrade && latest && (xray ? a.xray && newer(latest.version, a.xray.slice(1)) : newer(latest.version, a.version)) && !['queued', 'sent'].includes(a.upgrade);
      });
      if (ids.length === 0) return { error: '没有需要升级的服务器' };
      await d.batch([d.prepare("UPDATE agents SET upgrade_state = '' WHERE upgrade_state = 'stopped'"), ...ids.map((id) => d.prepare("UPDATE agents SET upgrade_state = 'queued', upgrade_kind = ?, upgrade_error = '' WHERE server_id = ?").bind(xray ? 'xray' : '', id))]);
      const next = await nextUpgrade(d, cfg);
      return later(next ? [next] : []);
    }
    case 'users-sync':
      return later(joined);
    default:
      return { error: '未知操作' };
  }
}

// 设置一台服务器上有哪些用户。选了「全部服务器」的用户始终包含；ids 不是数组时只处理这些用户
async function setServerUsers(env, serverId, ids) {
  const d = await db(env);
  const users = await listUsers(d, 0); // 用不到日期
  const want = users.filter((u) => u.all || (Array.isArray(ids) ? ids.includes(u.id) : u.servers.includes(serverId)));
  const add = want.filter((u) => !u.servers.includes(serverId));
  const del = users.filter((u) => u.servers.includes(serverId) && !want.includes(u));
  const batch = [
    ...add.map((u) => d.prepare('INSERT OR IGNORE INTO user_servers (user_id, server_id) VALUES (?, ?)').bind(u.id, serverId)),
    ...del.map((u) => d.prepare('DELETE FROM user_servers WHERE user_id = ? AND server_id = ?').bind(u.id, serverId)),
  ];
  if (batch.length) await d.batch(batch);
  return batch.length > 0;
}

// 删除服务器时清掉它的密钥和用户记录
async function dropAgent(env, serverId) {
  const d = await db(env);
  await d.batch(['agents', 'user_servers', 'user_nodes'].map((t) => d.prepare('DELETE FROM ' + t + ' WHERE server_id = ?').bind(serverId)));
}

// ---------- 掉线检查与 Telegram 通知 ----------

// 定时任务：逐台检查网站和各 TCP 节点端口。连续 ALERT_AFTER 次失败发一条掉线通知，恢复后再发一条。
// 只在状态变化时写数据库。Worker 不支持 UDP，查不了 Hysteria2；检查从 Cloudflare 的网络发出，也发现不了国内被墙
async function monitor(env) {
  const all = await allSettings(env);
  const cfg = cleanConfig(all.config);
  const agents = await checkTargets(env);
  const states = all.monitor || {};
  const before = JSON.stringify(states);
  for (const id of Object.keys(states)) if (!cfg.servers.some((s) => s.id === id)) delete states[id];
  const messages = [];
  for (const server of cfg.servers) {
    const old = sharedCache(all, server);
    const { got, problems } = await inspect(env, cfg, server, agents[server.id], old);
    if (got && (!old || Date.now() - old.checkedAt >= CRON_REFRESH_MS || (!got.error && !old.ok))) await saveNodes(env, server, old, got);
    const st = states[server.id];
    const label = serverLabel(server, agents[server.id] && agents[server.id].host);
    if (problems.length === 0) {
      if (st && st.alerted) messages.push({ id: server.id, text: '🟢 ' + label + ' 已恢复\n中断约 ' + duration(Date.now() - st.since) });
      else delete states[server.id];
      continue;
    }
    const next = st || { fails: 0, since: Date.now(), alerted: false, reason: '' };
    next.fails = Math.min(next.fails + 1, ALERT_AFTER);
    if (!next.alerted) next.reason = problems.join('；');
    states[server.id] = next;
    if (next.fails >= ALERT_AFTER && !next.alerted) {
      messages.push({ id: server.id, down: true, text: '🔴 ' + label + ' 有问题\n' + problems.join('\n') + '\n开始时间：' + localTime(next.since, cfg.tz) });
    }
  }
  const active = cfg.notify.enabled && cfg.notify.chatId && env.TELEGRAM_BOT_TOKEN;
  for (const m of messages) {
    if (active) {
      const error = await sendTelegram(env, cfg.notify.chatId, m.text);
      if (error) {
        console.error('Telegram 通知发送失败：' + error);
        continue; // 状态不变，下次检查时重发
      }
      if (m.down) states[m.id].alerted = true;
    }
    if (!m.down) delete states[m.id];
  }
  const after = JSON.stringify(states);
  if (after !== before) await putSetting(env, 'monitor', states);
}

// 这台服务器的共用节点缓存，换过地址的不算
const sharedCache = (all, server) => {
  const c = all['cache:' + server.id];
  return c && c.url === server.url ? c : null;
};

// 接入的服务器要检查什么：{ 服务器 id: { host, site, nodes } }，节点取自其中一个用户。无域名模式没有网站，只查端口
async function checkTargets(env) {
  const d = await db(env);
  const nodes = new Map((await rows(d.prepare('SELECT server_id, nodes FROM user_nodes GROUP BY server_id'))).map((x) => [x.server_id, JSON.parse(x.nodes)]));
  return Object.fromEntries((await rows(d.prepare("SELECT server_id, wake_url, address FROM agents WHERE wake_url != '' OR address != ''"))).map((a) => [a.server_id, { host: agentHost(a), site: a.wake_url !== '', nodes: nodes.get(a.server_id) || [] }]));
}

// 检查一台服务器的网站和各 TCP 端口。用到共用节点的拉取 JSON 订阅，同时更新节点；拉取失败时用上次的节点来试端口。
// 还没有接入、也没有共用节点的不检查
async function inspect(env, cfg, server, target, old) {
  const got = usesShared(cfg, server, Boolean(target)) ? await pull(server) : null;
  const site = got ? got.error : target && target.site ? await siteError(target.host) : '';
  const problems = site ? ['网站：' + site] : [];
  const nodes = [...(target ? target.nodes : []), ...(got ? (got.error ? (old ? old.nodes : []) : got.nodes) : [])];
  const closed = await closedPorts(env, nodes);
  if (closed.length) problems.push('端口连不上：' + closed.join('、'));
  return { got, problems };
}

async function siteError(host) {
  try {
    const res = await fetch('https://' + host + '/', { headers: { 'User-Agent': 'easyxray-merge' }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), cache: 'no-store', redirect: 'manual' });
    if (res.body) await res.body.cancel();
    return res.status >= 500 ? 'HTTP ' + res.status : '';
  } catch (e) {
    return e && e.name === 'TimeoutError' ? '连接超时' : (e && e.message) || '连接失败';
  }
}

// 节点里连不上的 TCP 端口（同一端口只查一次，失败的再试一次）
async function closedPorts(env, nodes) {
  const targets = new Map();
  for (const n of nodes) {
    const m = n.link.match(/^vless:\/\/[^@]+@(\[[^\]]+\]|[^:/?#]+):(\d+)/);
    if (m) targets.set(m[1] + ':' + m[2], { hostname: m[1], port: Number(m[2]) });
  }
  if (targets.size === 0) return [];
  // 本地测试没有 cloudflare:sockets，由 env 传入替代的 connect
  const connect = env.TEST_CONNECT || (await import('cloudflare:sockets')).connect;
  const results = await Promise.all([...targets.values()].map(async (t) => ((await tcpOpen(connect, t)) || (await tcpOpen(connect, t)) ? 0 : t.port)));
  return results.filter(Boolean).sort((a, b) => a - b);
}

async function tcpOpen(connect, target) {
  let socket;
  let timer;
  try {
    socket = connect(target);
    if (socket.closed) socket.closed.catch(() => {});
    await Promise.race([
      socket.opened,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), CONNECT_TIMEOUT_MS);
      }),
    ]);
    return true;
  } catch (e) {
    return false;
  } finally {
    clearTimeout(timer);
    if (socket) Promise.resolve(socket.close()).catch(() => {});
  }
}

function duration(ms) {
  const m = Math.max(1, Math.round(ms / 60000));
  return m < 60 ? m + ' 分钟' : Math.floor(m / 60) + ' 小时 ' + (m % 60) + ' 分钟';
}

// 480 → 「UTC+8」，330 → 「UTC+5:30」
function tzName(tz) {
  const m = Math.abs(tz);
  return 'UTC' + (tz < 0 ? '-' : '+') + Math.floor(m / 60) + (m % 60 ? ':' + (m % 60) : '');
}

function localTime(ms, tz) {
  return new Date(ms + tz * 60000).toISOString().slice(0, 16).replace('T', ' ') + '（' + tzName(tz) + '）';
}

// 调用 Telegram Bot API；错误信息里不带请求地址，因为地址里有机器人令牌
async function telegram(env, method, body) {
  if (!env.TELEGRAM_BOT_TOKEN) return { error: '还没有设置加密变量 TELEGRAM_BOT_TOKEN' };
  try {
    const res = await fetch('https://api.telegram.org/bot' + env.TELEGRAM_BOT_TOKEN + '/' + method, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const data = await res.json();
    return data.ok ? { result: data.result } : { error: 'Telegram 返回错误：' + (data.description || res.status) };
  } catch (e) {
    return { error: '连接 Telegram 失败' };
  }
}

async function sendTelegram(env, chatId, message) {
  return (await telegram(env, 'sendMessage', { chat_id: chatId, text: message })).error || '';
}

// ---------- 订阅 ----------

async function collectNodes(env, cfg, sub) {
  const servers = standbyLast(cfg.servers).filter((s) => s.url && (!sub.servers || sub.servers.includes(s.id)));
  const all = await allSettings(env);
  const results = await Promise.all(servers.map((s) => getNodes(env, s, sharedCache(all, s))));
  return mergeNodes(servers, results.map((r) => r.nodes), sub.protocols);
}

// 应急服务器（standby）在订阅里始终排在最后
const standbyLast = (servers) => [...servers.filter((s) => !s.standby), ...servers.filter((s) => s.standby)];

// 合并几台服务器的节点，只留允许的协议（null 为全部），节点名改成「服务器名_协议」，应急服务器是「服务器名_应急_协议」。
// 应急服务器不受协议限制，列出全部节点
function mergeNodes(servers, lists, protocols) {
  const used = new Set();
  const nodes = [];
  servers.forEach((s, i) => {
    const server = s.standby && !s.name.includes('应急') ? s.name + '_应急' : s.name;
    for (const n of lists[i]) {
      if (protocols && !s.standby && !protocols.includes(n.protocol)) continue;
      let name = server + '_' + n.label;
      for (let k = 2; used.has(name); k++) name = server + '_' + n.label + '_' + k;
      used.add(name);
      nodes.push({ server, standby: Boolean(s.standby), manual: Boolean(n.manual), protocol: n.protocol, name, link: renameLink(n.link, name), mihomo: renameMihomo(n.mihomo, name) });
    }
  });
  return nodes;
}

function renameLink(link, name) {
  const i = link.indexOf('#');
  return (i >= 0 ? link.slice(0, i) : link) + '#' + encodeURIComponent(name);
}

// mihomo 片段第一行固定是「  - name: "..."」，换成新名字；JSON 字符串也是合法的 YAML 双引号字符串
function renameMihomo(snippet, name) {
  return snippet.replace(/^ {2}- name: .*$/m, '  - name: ' + JSON.stringify(name)).replace(/\s+$/, '');
}

async function subscription(env, token, mihomo, shadowrocket) {
  if (!env.DB) return text('Not Found', 404);
  const cfg = await loadConfig(env);
  let sub = cfg.subs.find((s) => s.token === token);
  let user = null;
  if (!sub || sub.convert) {
    const d = await db(env);
    user = (await listUsers(d, cfg.tz)).find((u) => u.token === token) || null;
    if (sub && user && (await userReady(d, user))) sub = null;
    if (sub) user = null;
  }
  if (!sub && !user) return text('Not Found', 404);
  if (user && !user.active) return text(user.enabled ? '已到期' : '已停用', 403);
  const nodes = sub ? await collectNodes(env, cfg, sub) : await userNodes(env, cfg, user);
  // 一个节点都没有时返回错误，客户端会保留原来的节点
  if (nodes.length === 0) return text('暂时没有可用的节点', 503);
  const headers = { 'Cache-Control': 'no-store', 'profile-update-interval': '12' };
  const usage = user ? await monthUsage(await db(env), user, cfg.tz) : null;
  // Shadowrocket 不会换算不限量的 subscription-userinfo，直接显示原文；改用它支持的 STATUS 行，放在节点前面
  const status = usage && shadowrocket && !mihomo ? 'STATUS=' + usageText(usage, user, cfg.tz) + '\n' : '';
  if (usage && !status) headers['subscription-userinfo'] = userInfo(usage, user);
  if (!mihomo) {
    return new Response(base64Utf8(status + nodes.map((n) => n.link).join('\n') + '\n'), {
      headers: { ...headers, 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }
  return new Response(mihomoConfig(nodes), {
    headers: {
      ...headers,
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(sub ? sub.name : user.note || user.name) + '.yaml',
    },
  });
}

// 用户本月的用量（字节）
const monthUsage = (d, user, tz) =>
  d.prepare('SELECT COALESCE(SUM(up), 0) AS up, COALESCE(SUM(down), 0) AS down FROM usage_daily WHERE user_id = ? AND day >= ?').bind(user.id, dayOf(Date.now(), tz).slice(0, 8) + '01').first();

// 客户端据此显示本月用量和到期日；total=0 表示不限量
const userInfo = (r, user) => 'upload=' + r.up + '; download=' + r.down + '; total=0' + (user.expiresAt ? '; expire=' + Math.floor(user.expiresAt / 1000) : '');

// 同样的内容写成文字，用量是上传加下载，和管理页面一致
function usageText(r, user, tz) {
  const gb = (r.up + r.down) / 1024 ** 3;
  const size = gb >= 1 ? gb.toFixed(2) + ' GB' : (gb * 1024).toFixed(gb * 1024 >= 10 ? 0 : 1) + ' MB';
  return '本月已用 ' + size + (user.expiresAt ? '，到期日 ' + dayOf(user.expiresAt - 1, tz) : '');
}

// 策略组：自动选择（延迟最低，不含应急服务器）、故障切换（按服务器顺序用第一个能连上的，应急服务器在最后）、每台服务器各一个自动选择
function mihomoConfig(nodes) {
  const items = (list) => list.map((name) => '      - ' + JSON.stringify(name)).join('\n');
  const group = (name, type, list) =>
    ['  - name: ' + JSON.stringify(name), '    type: ' + type]
      .concat(type === 'select' ? [] : ['    url: ' + TEST_URL, '    interval: 300'])
      .concat(type === 'url-test' ? ['    tolerance: 50'] : [])
      .concat(['    proxies:', items(list)])
      .join('\n');
  const all = nodes.map((n) => n.name);
  const auto = nodes.filter((n) => !n.manual); // 只供手动选择的节点（例如经过 CloudFront 的）不参与自动选择和故障切换
  const regular = auto.filter((n) => !n.standby).map((n) => n.name);
  const autoAll = auto.length ? auto.map((n) => n.name) : all;
  const servers = [...new Set(auto.map((n) => n.server))];
  const perServer = servers.length > 1 ? servers.map((s) => [s + '_自动选择', auto.filter((n) => n.server === s).map((n) => n.name)]) : [];
  return [
    'proxies:',
    nodes.map((n) => n.mihomo).join('\n'),
    'proxy-groups:',
    group('节点选择', 'select', ['自动选择', '故障切换', ...perServer.map((g) => g[0]), ...all]),
    group('自动选择', 'url-test', regular.length ? regular : autoAll),
    group('故障切换', 'fallback', autoAll),
    ...perServer.map((g) => group(g[0], 'url-test', g[1])),
    'rules:',
    '  - MATCH,节点选择',
    '',
  ].join('\n');
}

function base64Utf8(s) {
  const bytes = new TextEncoder().encode(s);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

// ---------- 管理接口 ----------

async function api(req, env, ctx, url, action) {
  if (req.method === 'POST') {
    // 只接受管理页面自己发出的请求：跨站表单无法带这个请求头
    if (req.headers.get('X-Requested-With') !== 'easyxray') return json({ error: '请求来源不正确' }, 403);
    let body = {};
    try {
      body = await req.json();
    } catch (e) {
      return json({ error: '请求内容不是 JSON' }, 400);
    }
    const cfg = await loadConfig(env);
    const b = body || {};
    const result = /^(user|users|agent)-/.test(action) ? await mutateUsers(env, ctx, cfg, action, b) : await mutate(env, ctx, cfg, action, b);
    if (result.error) return json(result, 400);
    return json(result);
  }
  if (req.method === 'GET' && action === 'state') return json(await state(env, url));
  if (req.method === 'GET' && action === 'usage') return json(await usageByDay(await db(env), (await loadConfig(env)).tz));
  if (req.method === 'GET' && action === 'preview') {
    const cfg = await loadConfig(env);
    const id = url.searchParams.get('id');
    const sub = cfg.subs.find((s) => s.id === id);
    const user = !sub ? (await listUsers(await db(env), cfg.tz)).find((u) => u.id === id) : null;
    if (!sub && !user) return json({ error: '没有这个订阅' }, 404);
    const nodes = sub ? await collectNodes(env, cfg, sub) : await userNodes(env, cfg, user);
    return json({ nodes: nodes.map((n) => ({ server: n.server, protocol: n.protocol, name: n.name })) });
  }
  return json({ error: '未知操作' }, 404);
}

async function state(env, url) {
  const d = await db(env);
  const all = await allSettings(env);
  const cfg = cleanConfig(all.config);
  await finishConversions(env, d, cfg);
  const agents = await agentStates(d);
  const targets = await checkTargets(env);
  for (const [id, a] of Object.entries(agents)) {
    a.outdated = Boolean(all.latest && a.joined && newer(all.latest.version, a.version));
    a.xrayOutdated = Boolean(all.latestXray && a.joined && a.xray && newer(all.latestXray.version, a.xray.slice(1)));
    a.countsShared = a.joined && !newer('1.0.1', a.version); // 1.0.1 起能统计共用账户
    a.protocols = targets[id] ? [...new Set(targets[id].nodes.map((n) => n.protocol))] : [];
  }
  // 共用节点的状态，不再用到时为 null
  const status = {};
  for (const s of cfg.servers) {
    const c = usesShared(cfg, s, agents[s.id] && agents[s.id].joined) ? sharedCache(all, s) : null;
    status[s.id] = c && { ok: c.ok, nodes: c.nodes.length, protocols: [...new Set(c.nodes.map((n) => n.protocol))], fetchedAt: c.fetchedAt, checkedAt: c.checkedAt, error: c.error };
  }
  const usage = await usageSummary(d, cfg.tz);
  const none = { today: 0, month: 0, total: 0, usedAt: 0, servers: {} };
  const users = (await listUsers(d, cfg.tz)).map((u) => ({ ...u, usage: usage[u.id] || none }));
  return {
    tz: cfg.tz, tzName: tzName(cfg.tz), timezones: TIMEZONES.map((m) => [m, tzName(m)]), base: url.origin, protocols: PROTOCOLS, servers: cfg.servers, subs: cfg.subs, status, monitor: all.monitor || {}, users, agents,
    sharedUsage: usage[SHARED] || none, notify: { ...cfg.notify, tokenSet: Boolean(env.TELEGRAM_BOT_TOKEN) }, latest: all.latest ? all.latest.version : '', latestXray: all.latestXray ? all.latestXray.version : '',
    worker: WORKER_VERSION, workerLatest: all.latestWorker ? all.latestWorker.version : '', workerNew: Boolean(all.latestWorker && newer(all.latestWorker.version, WORKER_VERSION)),
  };
}

function cleanName(v) {
  return String(v || '').trim().replace(/\s+/g, ' ').slice(0, 40);
}

// null 表示全部；否则只保留认识的值
function cleanList(v, allowed) {
  if (v === null || v === undefined) return null;
  if (!Array.isArray(v)) return [];
  return [...new Set(v.map(String))].filter((x) => allowed.includes(x));
}

async function mutate(env, ctx, cfg, action, b) {
  const serverIds = cfg.servers.map((s) => s.id);
  switch (action) {
    case 'server-add':
    case 'server-update': {
      const name = cleanName(b.name);
      if (!name) return { error: '请填写服务器名称' };
      if (cfg.servers.some((s) => s.name === name && s.id !== b.id)) return { error: '已经有同名的服务器' };
      if (action === 'server-add') {
        const id = randomHex(8);
        cfg.servers.push({ id, name, ...(b.standby === true && { standby: true }) });
        await saveConfig(env, cfg);
        await setServerUsers(env, id, b.users);
        return { ok: true, id };
      }
      const s = cfg.servers.find((x) => x.id === b.id);
      if (!s) return { error: '没有这台服务器' };
      // 只有早期版本添加的服务器才有共用节点的地址
      if (s.url && b.url !== undefined) {
        const target = String(b.url).trim();
        if (!/^https:\/\/[^/\s]+\/s\/[0-9a-f]{32}\/json$/.test(target)) return { error: 'JSON 订阅地址格式应为 https://域名/s/令牌/json' };
        s.url = target;
      }
      s.name = name;
      if (b.standby === true) s.standby = true;
      else if (b.standby === false) delete s.standby;
      await saveConfig(env, cfg);
      if (Array.isArray(b.users) && (await setServerUsers(env, s.id, b.users))) ctx.waitUntil(wake(env, [s.id]));
      return { ok: true };
    }
    case 'server-up': {
      const i = serverIds.indexOf(b.id);
      if (i < 0) return { error: '没有这台服务器' };
      if (i > 0) cfg.servers.splice(i - 1, 0, cfg.servers.splice(i, 1)[0]);
      await saveConfig(env, cfg);
      return { ok: true };
    }
    case 'server-del': {
      const gone = cfg.servers.find((s) => s.id === b.id);
      if (!gone) return { error: '没有这台服务器' };
      const agentRow = await (await db(env)).prepare('SELECT wake_url, address FROM agents WHERE server_id = ?').bind(b.id).first();
      cfg.servers = cfg.servers.filter((s) => s.id !== b.id);
      for (const sub of cfg.subs) if (sub.servers) sub.servers = sub.servers.filter((id) => id !== b.id);
      await saveConfig(env, cfg);
      await (await db(env)).prepare('DELETE FROM settings WHERE key = ?').bind('cache:' + b.id).run();
      await dropAgent(env, b.id);
      ctx.waitUntil(notify(env, cfg, '🗑 ' + serverLabel(gone, agentHost(agentRow)) + ' 已从管理页面删除'));
      return { ok: true };
    }
    case 'server-refresh': {
      // 通知接入的服务器来同步；用到共用节点的重新拉取
      const list = b.id ? cfg.servers.filter((s) => s.id === b.id) : cfg.servers;
      const all = await allSettings(env);
      const targets = await checkTargets(env);
      ctx.waitUntil(wake(env, list.map((s) => s.id)));
      const shared = list.filter((s) => usesShared(cfg, s, Boolean(targets[s.id])));
      const results = await Promise.all(shared.map((s) => getNodes(env, s, sharedCache(all, s), true)));
      if (!b.id) await checkLatest(env, true);
      return { ok: true, results: results.map((r, i) => ({ id: shared[i].id, ok: r.ok, nodes: r.nodes.length, error: r.error })) };
    }
    case 'sub-update': {
      const name = cleanName(b.name);
      if (!name) return { error: '请填写名称' };
      const protocols = cleanList(b.protocols, PROTOCOL_IDS);
      const servers = cleanList(b.servers, serverIds);
      if (protocols && protocols.length === 0) return { error: '至少选择一个协议' };
      if (servers && servers.length === 0) return { error: '至少选择一台服务器' };
      const s = cfg.subs.find((x) => x.id === b.id);
      if (!s) return { error: '没有这个订阅' };
      if (s.convert) return { error: '这个订阅正在转换为用户，完成后再操作' };
      Object.assign(s, { name, protocols, servers });
      await saveConfig(env, cfg);
      return { ok: true };
    }
    case 'sub-del': {
      if (!cfg.subs.some((s) => s.id === b.id)) return { error: '没有这个订阅' };
      cfg.subs = cfg.subs.filter((s) => s.id !== b.id);
      await saveConfig(env, cfg);
      return { ok: true };
    }
    case 'sub-token': {
      const s = cfg.subs.find((x) => x.id === b.id);
      if (!s) return { error: '没有这个订阅' };
      if (s.convert) return { error: '这个订阅正在转换为用户，完成后再操作' };
      s.token = randomHex(32);
      await saveConfig(env, cfg);
      return { ok: true };
    }
    case 'check-latest':
      await checkLatest(env, true);
      return { ok: true };
    case 'check': {
      const all = await allSettings(env);
      const targets = await checkTargets(env);
      const list = cfg.servers.filter((s) => targets[s.id] || s.url);
      const results = [];
      for (const s of list) results.push({ name: s.name, problems: (await inspect(env, cfg, s, targets[s.id], sharedCache(all, s))).problems });
      return { ok: true, results };
    }
    case 'tz-save': {
      if (!TIMEZONES.includes(b.tz)) return { error: '时区不正确' };
      const move = (cfg.tz - b.tz) * 60000;
      if (move === 0) return { ok: true };
      cfg.tz = b.tz;
      // 到期日的日期不变，改成在新时区的这一天结束时到期
      const d = await db(env);
      await d.batch([
        d.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').bind('config', JSON.stringify(cfg)),
        d.prepare('UPDATE users SET expires_at = expires_at + ? WHERE expires_at IS NOT NULL').bind(move),
      ]);
      return { ok: true };
    }
    case 'notify-save': {
      const chatId = String(b.chatId || '').trim();
      if (chatId && !/^-?\d{1,20}$/.test(chatId)) return { error: 'Chat ID 应该是一串数字' };
      if (b.enabled && !chatId) return { error: '请先填写 Chat ID' };
      if (b.enabled && !env.TELEGRAM_BOT_TOKEN) return { error: '还没有设置加密变量 TELEGRAM_BOT_TOKEN' };
      cfg.notify = { enabled: Boolean(b.enabled), chatId };
      await saveConfig(env, cfg);
      return { ok: true };
    }
    case 'notify-chats': {
      const r = await telegram(env, 'getUpdates', { allowed_updates: ['message'] });
      if (r.error) return r;
      const chats = new Map();
      for (const u of r.result) {
        const c = u.message && u.message.chat;
        if (c) chats.set(c.id, { id: String(c.id), name: c.title || [c.first_name, c.last_name].filter(Boolean).join(' ') || c.username || '', username: c.username || '' });
      }
      return { ok: true, chats: [...chats.values()] };
    }
    case 'notify-test': {
      if (!cfg.notify.chatId) return { error: '请先填写并保存 Chat ID' };
      const error = await sendTelegram(env, cfg.notify.chatId, '✅ easyxray：测试通知');
      return error ? { error } : { ok: true };
    }
    default:
      return { error: '未知操作' };
  }
}

function randomHex(len) {
  const bytes = crypto.getRandomValues(new Uint8Array(len / 2));
  return [...bytes].map((x) => x.toString(16).padStart(2, '0')).join('');
}

// ---------- 响应 ----------

function text(body, status = 200) {
  return new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
}

function html(body) {
  return new Response(body, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'",
    },
  });
}

// ---------- 管理页面 ----------

const ADMIN_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>easyxray 管理</title>
<style>
  :root {
    color-scheme: light dark;
    --bg: #f4f6f5; --panel: #fff; --sunk: #f4f6f5; --line: #dfe4e2; --line-strong: #c3ccc8;
    --fg: #17211e; --dim: #5d6b66; --acc: #0b6b53; --acc-fg: #fff; --acc-soft: #e2f0eb;
    --ok: #16794f; --warn: #8f5a00; --bad: #b3261e; --warn-soft: #fbf0da; --bad-soft: #fbe6e4;
    /* 图表：按固定顺序使用，相邻颜色对色盲也能区分；s0 是「其他」 */
    --s0: #9aa39f; --s1: #257de0; --s2: #f47230; --s3: #00b894; --s4: #f2a600; --s5: #ee7fac; --s6: #008a17; --s7: #6a4ce2; --s8: #ec4647;
    --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #101513; --panel: #181f1c; --sunk: #111714; --line: #2a3430; --line-strong: #43514b;
      --fg: #e4ebe8; --dim: #94a39d; --acc: #4cc49d; --acc-fg: #07231a; --acc-soft: #16332a;
      --ok: #55c796; --warn: #e3b04b; --bad: #f28b82; --warn-soft: #33290f; --bad-soft: #3a1c1a;
      --s0: #7d8a85; --s1: #338ced; --s2: #e76624; --s3: #00a888; --s4: #d28e05; --s5: #e24d8b; --s6: #0aac23; --s7: #9887ef; --s8: #eb6263;
    }
  }
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  body { margin: 0; font: 15px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; color: var(--fg); background: var(--bg); }
  button, input { font: inherit; color: inherit; }
  :focus-visible { outline: 2px solid var(--acc); outline-offset: 2px; }
  .wrap { max-width: 1040px; margin: 0 auto; padding: 0 20px; }

  header { background: var(--panel); border-bottom: 1px solid var(--line); position: sticky; top: 0; z-index: 2; }
  .top { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; padding: 12px 0; }
  .top .seg { margin-left: auto; }
  .top h1 { font-size: 17px; margin: 0; font-weight: 650; }
  .top .sum { color: var(--dim); font-size: 13px; }
  .top .sum.err { color: var(--bad); }
  nav { display: flex; gap: 24px; margin-bottom: 18px; border-bottom: 1px solid var(--line); overflow-x: auto; }
  nav button { background: none; border: 0; border-bottom: 2px solid transparent; padding: 8px 0 10px; color: var(--dim); cursor: pointer; white-space: nowrap; }
  nav button:hover { color: var(--fg); }
  nav button[aria-selected=true] { color: var(--fg); font-weight: 600; border-color: var(--acc); }
  nav button:focus-visible { outline-offset: -2px; }
  nav .n { color: var(--dim); font-weight: 400; margin-left: 5px; font-variant-numeric: tabular-nums; }
  nav .alert::after { content: ""; display: inline-block; width: 7px; height: 7px; border-radius: 50%; background: var(--bad); margin-left: 5px; vertical-align: 2px; }

  main.wrap { padding-top: 20px; padding-bottom: 60px; }
  .head { display: flex; flex-wrap: wrap; gap: 8px 16px; align-items: center; margin-bottom: 14px; }
  .head p { margin: 0; color: var(--dim); flex: 1 1 320px; font-size: 14px; }
  .btns { display: flex; flex-wrap: wrap; gap: 8px; }

  .btn { padding: 6px 13px; border: 1px solid var(--line-strong); border-radius: 7px; background: var(--panel); cursor: pointer; white-space: nowrap; font-size: 14px; }
  .btn:hover { border-color: var(--acc); color: var(--acc); }
  .btn:disabled { opacity: .5; cursor: default; }
  .btn.main { background: var(--acc); border-color: var(--acc); color: var(--acc-fg); font-weight: 600; }
  .btn.main:hover { filter: brightness(1.08); color: var(--acc-fg); }
  .btn.danger { color: var(--bad); }
  .btn.danger:hover { border-color: var(--bad); color: var(--bad); }
  .btn.main.danger { background: var(--bad); border-color: var(--bad); color: var(--panel); }

  .list { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; overflow: hidden; }
  .item + .item { border-top: 1px solid var(--line); }
  .line { display: flex; align-items: center; gap: 12px; padding-right: 14px; }
  .line:hover { background: var(--sunk); }
  .open { flex: 1; min-width: 0; display: grid; grid-template-columns: minmax(130px, 1fr) minmax(0, 2fr) 108px; gap: 2px 16px; align-items: center; padding: 13px 4px 13px 16px; background: none; border: 0; text-align: left; cursor: pointer; }
  .open:focus-visible { outline-offset: -3px; border-radius: 10px; }
  .who { min-width: 0; overflow-wrap: anywhere; }
  .who b { font-weight: 600; }
  .who span { color: var(--dim); margin-left: 6px; }
  .what { color: var(--dim); font-size: 14px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .quick { min-width: 56px; text-align: right; }
  .arrow { width: 8px; height: 8px; border-right: 1.5px solid var(--dim); border-bottom: 1.5px solid var(--dim); transform: rotate(45deg) translate(-2px, -2px); transition: transform .15s; margin: 0 4px; flex: none; }
  [aria-expanded=true] .arrow { transform: rotate(225deg) translate(-2px, -2px); }
  .state { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
  .state .arrow { margin-left: auto; }

  .hint.under { margin: -6px 0 14px; }
  .chip { display: inline-block; padding: 0 6px; border: 1px solid var(--line-strong); border-radius: 5px; font-size: 12px; line-height: 18px; color: var(--dim); white-space: nowrap; }
  .tag { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; white-space: nowrap; color: var(--dim); }
  .tag::before { content: ""; width: 8px; height: 8px; border-radius: 50%; background: var(--line-strong); }
  .tag.ok { color: var(--ok); } .tag.ok::before { background: var(--ok); }
  .tag.warn { color: var(--warn); } .tag.warn::before { background: var(--warn); }
  .tag.bad { color: var(--bad); } .tag.bad::before { background: var(--bad); }

  .more { padding: 4px 16px 16px; border-top: 1px dashed var(--line); background: var(--sunk); }
  dl { display: grid; grid-template-columns: 84px minmax(0, 1fr); gap: 8px 14px; margin: 12px 0 14px; font-size: 14px; }
  dt { color: var(--dim); }
  dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
  dd .tag { margin-right: 16px; color: var(--fg); }
  dd .tag.warn { color: var(--warn); } dd .tag.bad { color: var(--bad); }
  .use { border-collapse: collapse; width: 100%; max-width: 460px; font-size: 14px; font-variant-numeric: tabular-nums; }
  .use th { color: var(--dim); font-weight: 400; text-align: right; padding: 0 0 4px 16px; }
  .use td { text-align: right; padding: 3px 0 3px 16px; border-top: 1px solid var(--line); }
  .use th:first-child, .use td:first-child { text-align: left; padding-left: 0; }
  .use tr.all td { font-weight: 600; }
  .copy { display: flex; gap: 10px; align-items: center; }
  .copy code { flex: 1; min-width: 0; }
  code { font: 13px/1.5 var(--mono); overflow-wrap: anywhere; }
  .link { background: none; border: 0; padding: 0; color: var(--acc); cursor: pointer; font-size: 14px; white-space: nowrap; }
  .link:hover { text-decoration: underline; }
  .err { color: var(--bad); }

  .empty { padding: 36px 20px; text-align: center; color: var(--dim); }
  .empty b { display: block; color: var(--fg); font-weight: 600; margin-bottom: 4px; }
  .empty .btn { margin-top: 14px; }
  .note { background: var(--warn-soft); border-radius: 8px; padding: 10px 14px; margin-bottom: 14px; font-size: 14px; }

  dialog { width: min(520px, calc(100vw - 32px)); border: 1px solid var(--line); border-radius: 12px; padding: 0; background: var(--panel); color: var(--fg); }
  dialog::backdrop { background: rgb(0 0 0 / .45); }
  dialog form { padding: 20px 22px; margin: 0; }
  dialog h2 { margin: 0 0 14px; font-size: 17px; }
  dialog p { margin: 0 0 14px; color: var(--dim); font-size: 14px; }
  .field { margin-bottom: 16px; }
  .field > label, legend { display: block; font-weight: 600; font-size: 14px; margin-bottom: 5px; padding: 0; }
  fieldset { border: 0; padding: 0; margin: 0 0 16px; min-width: 0; }
  .hint { color: var(--dim); font-size: 13px; margin-top: 5px; }
  input[type=text], input[type=url] { width: 100%; padding: 8px 10px; border: 1px solid var(--line-strong); border-radius: 7px; background: var(--panel); }
  select { padding: 8px 10px; border: 1px solid var(--line-strong); border-radius: 7px; background: var(--panel); color: var(--fg); font: inherit; min-width: 170px; }
  input[type=date] { padding: 7px 10px; border: 1px solid var(--line-strong); border-radius: 7px; background: var(--panel); min-width: 170px; }
  input:disabled { background: var(--sunk); color: var(--dim); }
  .checks { display: flex; flex-wrap: wrap; gap: 8px; }
  .checks label { display: inline-flex; align-items: center; gap: 7px; padding: 5px 11px; border: 1px solid var(--line-strong); border-radius: 7px; cursor: pointer; font-size: 14px; }
  .checks label:has(:checked) { border-color: var(--acc); background: var(--acc-soft); }
  .checks input { accent-color: var(--acc); margin: 0; }
  .cmd { display: block; background: var(--sunk); border: 1px solid var(--line); border-radius: 7px; padding: 10px 12px; margin-bottom: 14px; user-select: all; }
  .foot { display: flex; justify-content: flex-end; gap: 8px; margin-top: 20px; }

  .panel { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 18px 20px; margin-bottom: 16px; }
  .panel h2 { font-size: 15px; margin: 0 0 12px; }
  .switch { display: flex; gap: 8px; align-items: center; margin-bottom: 14px; }
  .switch input { accent-color: var(--acc); width: 16px; height: 16px; margin: 0; }
  .results { list-style: none; margin: 14px 0 0; padding: 0; display: grid; gap: 6px; }

  #msg { position: fixed; left: 50%; bottom: 28px; transform: translateX(-50%); background: var(--fg); color: var(--bg); padding: 9px 18px; border-radius: 8px; font-size: 14px; max-width: calc(100vw - 40px); border: 0; margin: 0; inset-block-start: auto; }

  .seg { display: inline-flex; border: 1px solid var(--line-strong); border-radius: 8px; padding: 2px; background: var(--sunk); }
  .seg button { border: 0; background: none; border-radius: 6px; padding: 4px 13px; font-size: 14px; color: var(--dim); cursor: pointer; white-space: nowrap; }
  .seg button:hover { color: var(--fg); }
  .seg button[aria-pressed=true] { background: var(--panel); color: var(--fg); font-weight: 600; box-shadow: 0 0 0 1px var(--line-strong); }

  .tiles { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 16px; margin-bottom: 20px; }
  .tile { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 14px 18px; display: grid; gap: 2px; }
  .tile span, .tile small { color: var(--dim); font-size: 13px; }
  .tile small.err { color: var(--bad); }
  .tile b { font-size: 27px; line-height: 1.25; font-weight: 650; }
  .filters { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; margin-bottom: 12px; }
  .filters .hint { margin: 0; }
  .charthead { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 14px; }
  .charthead h2 { margin: 0; }
  .plot { position: relative; min-height: 240px; }
  .plot svg { display: block; width: 100%; border-radius: 4px; }
  .plot text { fill: var(--dim); font-size: 12px; font-variant-numeric: tabular-nums; }
  .plot .grid { stroke: var(--line); } .plot .base { stroke: var(--line-strong); }
  .plot .col { transition: opacity .12s; } .plot .col.dim { opacity: .35; }
  .tip { position: absolute; top: 6px; pointer-events: none; background: var(--panel); border: 1px solid var(--line-strong); border-radius: 8px; padding: 8px 12px; font-size: 13px; box-shadow: 0 4px 14px rgb(0 0 0 / .14); white-space: nowrap; }
  .tip > div { display: flex; align-items: center; gap: 7px; }
  .tip .tiphead { justify-content: space-between; gap: 18px; color: var(--dim); }
  .tip b { color: var(--fg); font-weight: 600; } .tip span { color: var(--dim); }
  .tip i { width: 12px; height: 3px; border-radius: 2px; }
  .legend { list-style: none; display: flex; flex-wrap: wrap; gap: 4px 18px; margin: 10px 0 0; padding: 0; font-size: 13px; color: var(--dim); }
  .legend li { display: flex; align-items: center; gap: 6px; }
  .legend i { width: 10px; height: 10px; border-radius: 3px; }
  .data { margin-top: 12px; font-size: 14px; } .data summary { color: var(--dim); cursor: pointer; width: max-content; font-size: 13px; }
  .scroll { overflow: auto; max-height: 320px; margin-top: 8px; }
  .use.wide { max-width: none; } .use.wide th, .use.wide td { white-space: nowrap; }
  .two { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0 16px; }
  .rank { list-style: none; margin: 0; padding: 0; display: grid; gap: 9px; font-size: 14px; }
  .rank li { display: grid; grid-template-columns: minmax(0, 92px) minmax(0, 1fr) 68px; gap: 10px; align-items: center; }
  .rank .nm { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .rank .val { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .rank i { display: block; height: 14px; min-width: 2px; border-radius: 0 4px 4px 0; background: var(--s1); }
  .boxes { display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: 12px; }
  .box { border: 1px solid var(--line); border-radius: 8px; padding: 12px 14px; min-width: 0; }
  .boxtop { display: flex; justify-content: space-between; gap: 10px; } .boxtop b { font-weight: 600; min-width: 0; overflow-wrap: anywhere; }
  .spark { display: flex; align-items: flex-end; gap: 2px; height: 40px; margin: 10px 0 2px; border-bottom: 1px solid var(--line-strong); }
  .spark i { flex: 1; background: var(--s1); border-radius: 2px 2px 0 0; }
  .box .hint { margin-top: 3px; }
  .todo { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
  .todo li { display: flex; justify-content: space-between; align-items: baseline; gap: 14px; }
  .todo .tag { white-space: normal; align-items: baseline; }
  details.pick { margin-bottom: 16px; } details.pick summary { cursor: pointer; font-size: 14px; } details.pick .checks { margin-top: 10px; }
  details.pick .link { margin-top: 8px; }
  a.link { text-decoration: none; }
  footer { color: var(--dim); font-size: 13px; margin-top: 28px; display: flex; flex-wrap: wrap; gap: 4px 14px; }
  footer .link { font-size: 13px; }

  @media (max-width: 760px) { .tiles { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; } .two { grid-template-columns: minmax(0, 1fr); } }
  @media (max-width: 640px) {
    .tile { padding: 12px 14px; } .tile b { font-size: 22px; } .panel { padding: 16px 14px; }
    .wrap { padding: 0 14px; }
    .open { grid-template-columns: minmax(0, 1fr) auto; padding-left: 14px; }
    .what { grid-column: 1 / -1; grid-row: 2; }
    .line .quick { display: none; }
    dl { grid-template-columns: 1fr; gap: 2px; }
    dd { margin-bottom: 10px; }
  }
  @media (prefers-reduced-motion: reduce) { * { transition: none !important; } }
</style>
</head>
<body>
<header>
  <div class="wrap">
    <div class="top"><h1>easyxray 管理</h1><span class="sum" id="sum"></span><div class="seg" id="modes" role="group" aria-label="页面"></div></div>
  </div>
</header>
<main class="wrap">
  <nav role="tablist" id="tabs" hidden></nav>
  <div id="view"></div>
  <footer id="foot"></footer>
</main>
<dialog id="dlg"></dialog>
<div id="msg" popover="manual" role="status"></div>
<script>
let S = null;
let U = null; // 看板的每天用量
let tab = location.hash.slice(1) || 'board'; // board 是看板，其他是管理里的标签
let manage = 'users'; // 管理里上次打开的标签
const opened = new Set(); // 展开的条目，重新渲染后保持
const previews = {}; // 已经查看过的节点列表
const $ = (id) => document.getElementById(id);

function el(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v !== false && v !== null && v !== undefined) e.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(3)) if (kid !== null && kid !== undefined && kid !== false) e.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  return e;
}
const btn = (label, onclick, cls) => el('button', { type: 'button', class: 'btn ' + (cls || ''), onclick }, label);
const chip = (label) => el('span', { class: 'chip' }, label);
const tag = (kind, label) => el('span', { class: 'tag ' + kind }, label);

function toast(t) {
  const m = $('msg');
  m.textContent = t;
  if (m.matches(':popover-open')) m.hidePopover();
  m.showPopover(); // 放在最上层，弹窗打开时也能看到
  clearTimeout(toast.t);
  toast.t = setTimeout(() => m.hidePopover(), 2600);
}
function copy(t) { navigator.clipboard.writeText(t).then(() => toast('已复制'), () => toast('复制失败，请手动选择')); }

// ---------- 请求 ----------

async function call(action, body) {
  let res;
  try {
    res = await fetch('/admin/api/' + action, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'easyxray' }, body: JSON.stringify(body || {}) });
  } catch (e) {
    throw new Error('连接失败，登录可能已过期，请刷新页面');
  }
  const data = await res.json().catch(() => ({ error: '服务器返回的不是 JSON' }));
  if (!res.ok || data.error) throw new Error(data.error || '请求失败：HTTP ' + res.status);
  return data;
}
async function load() {
  const get = async (x) => (await fetch('/admin/api/' + x)).json();
  [S, U] = await Promise.all([get('state'), get('usage')]);
  render();
}
// 执行一个操作，成功后刷新页面并提示，失败时提示原因
async function act(action, body, done) {
  try {
    const r = await call(action, body);
    await load();
    if (done) toast(done);
    return r;
  } catch (e) {
    toast(e.message);
    return null;
  }
}
// 修改用户后服务器很快会来同步，过一会儿自动刷新状态，最多 10 次
let polls = 0;
function watch(min) {
  polls = 10;
  let least = min || 1;
  clearTimeout(watch.t);
  const step = async () => {
    if (polls-- <= 0) return;
    await load().catch(() => {});
    if (upgrading()) polls = 10; // 升级比较慢，一直刷新到有结果
    if (--least > 0 || upgrading() || S.subs.some((x) => x.convert) || Object.values(S.agents).some((a) => a.joined && a.pending)) watch.t = setTimeout(step, upgrading() ? 5000 : 2500);
  };
  watch.t = setTimeout(step, 2500);
}
const upgrading = () => Object.values(S.agents).some((a) => a.upgrade === 'queued' || a.upgrade === 'sent');

// ---------- 弹窗 ----------

// submit 返回 Promise，失败时把原因显示在弹窗里，不关闭
function dialog(title, content, label, submit, opts) {
  const d = $('dlg');
  const error = el('div', { class: 'err', role: 'alert' });
  const ok = label ? el('button', { class: 'btn main ' + (opts && opts.danger ? 'danger' : '') }, label) : null;
  const form = el('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      if (ok) ok.disabled = true;
      error.textContent = '';
      try {
        await submit(form);
        d.close();
      } catch (x) {
        error.textContent = x.message;
      }
      if (ok) ok.disabled = false;
    },
  }, el('h2', {}, title), content, error, el('div', { class: 'foot' }, btn(label ? '取消' : '完成', () => d.close()), ok));
  d.replaceChildren(form);
  if (!d.open) d.showModal();
}
function ask(title, message, label, run) { dialog(title, el('p', {}, message), label, run, { danger: true }); }
async function then(promise, done, sync) {
  const r = await promise;
  await load();
  toast(done);
  if (sync) watch();
  return r;
}

function field(label, input, hint) {
  input.id = 'f-' + (field.n = (field.n || 0) + 1);
  return el('div', { class: 'field' }, el('label', { for: input.id }, label), input, hint ? el('div', { class: 'hint' }, hint) : null);
}
function checks(label, items, selected, group, hint) {
  return el('fieldset', {}, label ? el('legend', {}, label) : null,
    items.length ? el('div', { class: 'checks' }, items.map(([id, title]) => el('label', {}, el('input', { type: 'checkbox', value: id, 'data-group': group, checked: !selected || selected.includes(id) }), title))) : null,
    hint ? el('div', { class: 'hint' }, hint) : null);
}
// 勾选的值；全部勾选且 all 为真时返回 null（以后新加的也包含）
function picked(form, group, all) {
  const boxes = [...form.querySelectorAll('input[data-group="' + group + '"]')];
  const vals = boxes.filter((b) => b.checked).map((b) => b.value);
  return all && vals.length === boxes.length ? null : vals;
}

// ---------- 文字 ----------

function ago(ms) {
  if (!ms) return '从未';
  const m = Math.round((Date.now() - ms) / 60000);
  return m < 1 ? '刚刚' : m < 60 ? m + ' 分钟前' : m < 1440 ? Math.round(m / 60) + ' 小时前' : Math.round(m / 1440) + ' 天前';
}
function protoTitle(id) { const p = S.protocols.find((x) => x[0] === id); return p ? p[1] : id; }
const protoText = (list) => (list ? list.map(protoTitle).join('、') : '全部协议');
const serverName = (id) => (S.servers.find((x) => x.id === id) || { name: '已删除' }).name;

// 字节数，按 1024 换算
function size(n) {
  if (!n) return '0';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1000 && i < 4) { n /= 1024; i++; }
  return (i < 2 || n >= 100 ? Math.round(n) : n.toFixed(n < 10 ? 2 : 1)) + ' ' + units[i];
}
// 离到期还有几天，当天为 0，不限期为 null
const daysLeft = (u) => (u.expiresAt ? Math.floor((u.expiresAt - Date.now()) / 86400000) : null);

// 用户在一台服务器上的状态：[样式, 文字]
function userOn(u, id) {
  const a = S.agents[id];
  if (u.rotating.includes(id)) return ['warn', a && a.left ? '已退出，旧凭据仍有效' : a && a.stale ? '同步中断，旧凭据仍有效' : '正在更换凭据'];
  if (a && a.left) return ['', '已退出'];
  if (!a || !a.joined) return ['', '未接入'];
  if (a.conflicts.includes(u.name)) return ['bad', '同名冲突'];
  if (a.reported.includes(u.name) !== u.active) return ['warn', '等待同步'];
  return u.active ? ['ok', ''] : ['', ''];
}
function userState(u) {
  const all = u.servers.map((id) => userOn(u, id));
  if (all.some((x) => x[0] === 'bad')) return tag('bad', '有问题');
  if (u.rotating.length) return tag('warn', '正在更换凭据');
  if (all.some((x) => x[0] === 'warn')) return tag('warn', '等待同步');
  if (!u.enabled) return tag('', '已停用');
  if (!u.active) return tag('', '已到期');
  const left = daysLeft(u);
  return left !== null && left <= 3 ? tag('warn', left === 0 ? '今天到期' : left + ' 天后到期') : tag('ok', '正常');
}
function serverState(s) {
  const st = S.status[s.id];
  const a = S.agents[s.id];
  if (S.monitor[s.id] || (st && !st.ok)) return ['bad', '有问题'];
  if (a && a.left) return ['warn', '已退出'];
  if (!s.url && !(a && a.joined)) return ['', '未接入'];
  if (a && a.stale) return ['bad', '同步中断'];
  if (a && a.joined && a.conflicts.length) return ['bad', '同名冲突'];
  if (a && a.upgrade === 'failed') return ['bad', '升级失败'];
  if (a && a.upgrade === 'sent') return ['warn', '正在升级'];
  if (a && a.upgrade === 'queued') return ['warn', '等待升级'];
  if (a && a.joined && a.pending) return ['warn', '等待同步'];
  return ['ok', '正常'];
}

// ---------- 页面 ----------

const TABS = [
  ['users', '用户', () => S.users.length, viewUsers],
  ['servers', '服务器', () => S.servers.length, viewServers],
  ['subs', '共用订阅', () => S.subs.length, viewSubs],
  ['notify', '设置', () => null, viewNotify],
];

function go(id) {
  tab = id;
  history.replaceState(null, '', '#' + id);
  render();
  scrollTo(0, 0);
}

function render() {
  const tabs = TABS.filter((t) => t[0] !== 'subs' || S.subs.length); // 共用订阅只保留已有的，没有时不显示
  const board = tab === 'board';
  if (!board) {
    if (!tabs.some((t) => t[0] === tab)) tab = S.servers.length === 0 ? 'servers' : 'users';
    manage = tab;
  }
  const bad = S.servers.filter((s) => serverState(s)[0] === 'bad').length;
  $('sum').textContent = S.servers.length === 0 ? '' : bad ? bad + ' 台服务器有问题' : S.servers.length + ' 台服务器';
  $('sum').className = 'sum' + (bad ? ' err' : '');
  $('modes').replaceChildren(...[['board', '看板'], [board ? manage : tab, '管理']].map(([id, title]) => el('button', { type: 'button', 'aria-pressed': String((id === 'board') === board), onclick: () => go(id) }, title)));
  $('tabs').hidden = board;
  $('tabs').replaceChildren(...tabs.map(([id, title, count]) => el('button', {
    type: 'button', role: 'tab', 'aria-selected': String(id === tab), onclick: () => go(id),
  }, title, count() === null ? null : el('span', { class: 'n' + (id === 'servers' && bad ? ' alert' : '') }, count()))));
  $('foot').replaceChildren(el('span', {}, '管理页面 ' + S.worker), S.workerNew ? el('span', {}, '有新版本 ' + S.workerLatest + '，', updateLink()) : S.workerLatest ? el('span', {}, '已是最新版本') : '',
    btn2('检查更新', () => act('check-latest', {}).then((r) => r && toast(S.workerNew ? '管理页面有新版本 ' + S.workerLatest : '管理页面已是最新版本'))));
  // 正在通知页填写时不重画，以免丢掉输入
  if (tab === 'notify' && $('view').dataset.tab === 'notify' && $('view').contains(document.activeElement)) return;
  $('view').dataset.tab = tab;
  $('view').replaceChildren(...(board ? viewBoard() : TABS.find((t) => t[0] === tab)[3]()).filter(Boolean));
}

function head(text, ...buttons) { return el('div', { class: 'head' }, el('p', {}, text), el('div', { class: 'btns' }, buttons)); }
function empty(title, text, button) { return el('div', { class: 'list' }, el('div', { class: 'empty' }, el('b', {}, title), text, button ? el('div', {}, button) : null)); }

// 一行：点击展开详情，右边可以放一个常用操作
function item(id, name, note, what, state, quick, more) {
  const isOpen = opened.has(id);
  const toggle = () => { if (opened.has(id)) opened.delete(id); else opened.add(id); render(); $('row-' + id).focus(); };
  return el('div', { class: 'item' },
    el('div', { class: 'line' },
      el('button', { type: 'button', class: 'open', id: 'row-' + id, 'aria-expanded': String(isOpen), onclick: toggle },
        el('span', { class: 'who' }, el('b', {}, name), note && note.length ? (Array.isArray(note) ? note : el('span', {}, note)) : null),
        el('span', { class: 'what' }, what),
        el('span', { class: 'state' }, state, el('span', { class: 'arrow' }))),
      quick ? el('span', { class: 'quick' }, quick) : null),
    isOpen ? el('div', { class: 'more' }, more()) : null);
}
function facts(pairs) { return el('dl', {}, pairs.filter(Boolean).map(([k, v]) => [el('dt', {}, k), el('dd', {}, v)])); }
function copyLine(text) { return el('div', { class: 'copy' }, el('code', {}, text), el('button', { type: 'button', class: 'link', onclick: () => copy(text) }, '复制')); }
function nodeLine(id) {
  const show = async () => {
    const r = await (await fetch('/admin/api/preview?id=' + encodeURIComponent(id))).json();
    previews[id] = (r.nodes || []).map((n) => n.name);
    render();
  };
  if (!previews[id]) return el('button', { type: 'button', class: 'link', onclick: show }, '查看节点');
  return previews[id].length ? previews[id].join('、') : '没有节点';
}
function subFacts(token, id) {
  const base = S.base + '/s/' + token;
  return [['通用订阅', copyLine(base)], ['mihomo', copyLine(base + '/mihomo')], ['节点', nodeLine(id)]];
}

// ---------- 看板 ----------
// 只看不改。用量来自 /admin/api/usage：days 是日期，servers 和 users 是 { id: 每天的用量 }

let range = Number(localStorage.getItem('range')) || 0; // 看最近几天，0 为还没选过
let by = localStorage.getItem('by') === 'users' ? 'users' : 'servers';
let tableOpen = false;
const SHARED = '_shared';
const add = (list) => list.reduce((n, x) => n + x, 0);
const userName = (id) => (id === SHARED ? '共用账户' : (S.users.find((u) => u.id === id) || { name: '已删除' }).name);
const nameOf = (kind, id) => (kind === 'users' ? userName(id) : serverName(id));
const shortDay = (d) => Number(d.slice(5, 7)) + '/' + Number(d.slice(8));

// 图例和颜色：颜色跟着服务器或用户走，换时间范围时不变。超过 8 个时，用量最少的合并为「其他」
function series(kind) {
  const order = (kind === 'users' ? S.users : S.servers).map((x) => x.id);
  const ids = Object.keys(U[kind]).sort((a, b) => (order.indexOf(a) + 1 || 999) - (order.indexOf(b) + 1 || 999));
  const all = [...order, ...ids.filter((id) => !order.includes(id))];
  const slots = all.length <= 8 ? all : ids; // 放得下时，还没有用量的也占一个颜色
  const top = ids.length <= 8 ? ids : [...ids].sort((a, b) => add(U[kind][b]) - add(U[kind][a])).slice(0, 7);
  const shown = slots.filter((id) => !ids.includes(id) || top.includes(id));
  const list = ids.filter((id) => top.includes(id)).map((id) => ({ name: nameOf(kind, id), color: 'var(--s' + (shown.indexOf(id) + 1) + ')', data: U[kind][id].slice(-range) }));
  const rest = ids.filter((id) => !top.includes(id));
  if (rest.length) list.push({ name: '其他 ' + rest.length + ' 个', color: 'var(--s0)', data: U.days.slice(-range).map((_, i) => add(rest.map((id) => U[kind][id].slice(-range)[i]))) });
  return list;
}

function viewBoard() {
  if (S.servers.length === 0) return [empty('还没有服务器', '接入服务器后，这里显示状态和用量。', btn('去添加服务器', () => go('servers'), 'main'))];
  const first = U.days.findIndex((_, i) => Object.values(U.servers).some((v) => v[i] > 0));
  const days = first < 0 ? 0 : U.days.length - first; // 有统计的天数
  if (!range) range = days > 10 ? 30 : 7;
  const sum = (from, to) => add(Object.values(U.servers).map((v) => add(v.slice(from, to))));
  const n = U.days.length;
  const month = U.days[n - 1].slice(0, 7);
  const m0 = U.days.findIndex((d) => d.startsWith(month));
  const last = U.days[m0 - 1].slice(0, 7);
  const bad = S.servers.filter((s) => serverState(s)[0] === 'bad').length;
  const off = S.servers.filter((s) => ['未接入', '已退出'].includes(serverState(s)[1])).length;
  const live = S.users.filter((u) => u.active);
  const used = S.users.filter((u) => u.usage.today > 0).length;
  const tile = (label, value, note, cls) => el('div', { class: 'tile' }, el('span', {}, label), el('b', {}, value), el('small', { class: cls || '' }, note));
  return [
    notices(),
    el('div', { class: 'tiles' },
      tile('服务器', (S.servers.length - bad - off) + ' / ' + S.servers.length, bad ? bad + ' 台有问题' : off ? off + ' 台未接入' : '全部正常', bad ? 'err' : ''),
      tile('今天用量', size(sum(n - 1, n)), '昨天 ' + size(sum(n - 2, n - 1))),
      tile('本月用量', size(sum(m0, n)), '上月 ' + size(sum(U.days.findIndex((d) => d.startsWith(last)), m0))),
      tile('今天使用过的用户', used + ' / ' + S.users.length, live.length === S.users.length ? '全部有效' : (S.users.length - live.length) + ' 个已停用或到期')),
    el('div', { class: 'filters' },
      choice('时间', [[7, '7 天'], [30, '30 天'], [90, '90 天']], range, (v) => { range = v; localStorage.setItem('range', v); render(); }),
      el('span', { class: 'hint' }, days ? '用量是上传加下载，按 ' + S.tzName + ' 统计' + (days < range ? '，从 ' + shortDay(U.days[first]) + ' 开始' : '') : '还没有用量')),
    usageChart(),
    el('div', { class: 'two' }, rank('用户用量', 'users'), rank('服务器用量', 'servers')),
    el('section', { class: 'panel' }, el('h2', {}, '服务器状态'), el('div', { class: 'boxes' }, S.servers.map(serverBox))),
  ];
}

// 一组单选按钮
function choice(label, items, value, pick) {
  return el('div', { class: 'seg', role: 'group', 'aria-label': label }, items.map(([v, t]) => el('button', { type: 'button', 'aria-pressed': String(v === value), onclick: () => pick(v) }, t)));
}

// 需要处理的事，没有时不显示
function notices() {
  const list = [];
  const line = (kind, text, to, label) => list.push(el('li', {}, tag(kind, text), btn2(label || '查看', () => go(to))));
  for (const s of S.servers) {
    const [kind, t] = serverState(s);
    const a = S.agents[s.id];
    if (t === '已退出') line('warn', s.name + ' ' + ago(a.left) + '退出了统一管理，用户的改动不再生效', 'servers');
    else if (t === '同步中断') line('bad', s.name + '：' + ago(a.lastSeen) + '同步过，之后没有再联系，用户的改动不会生效', 'servers');
    else if (kind === 'bad') line('bad', s.name + '：' + (S.monitor[s.id] ? S.monitor[s.id].reason + '，' + ago(S.monitor[s.id].since) + '开始' : t), 'servers');
  }
  for (const u of S.users) {
    if (u.rotating.length) line('warn', u.name + ' 的旧凭据在这些服务器上还没有失效：' + u.rotating.map(serverName).join('、'), 'users');
    const left = daysLeft(u);
    if (u.enabled && left !== null && left <= 7) line('warn', u.name + (left < 0 ? ' 已到期' : left === 0 ? ' 今天到期' : ' 还有 ' + left + ' 天到期'), 'users');
  }
  const old = S.servers.filter((s) => S.agents[s.id] && S.agents[s.id].outdated).length;
  if (old) line('warn', old + ' 台服务器可以升级到 easyxray ' + S.latest, 'servers');
  if (S.workerNew) list.push(el('li', {}, tag('warn', '管理页面有新版本 ' + S.workerLatest), updateLink()));
  return list.length ? el('section', { class: 'panel' }, el('h2', {}, '需要处理'), el('ul', { class: 'todo' }, list)) : null;
}
const btn2 = (label, onclick) => el('button', { type: 'button', class: 'link', onclick }, label);
const updateLink = () => el('a', { class: 'link', href: 'https://github.com/driftray/easyxray/blob/main/extras/worker/README.md#更新-worker', target: '_blank', rel: 'noopener' }, '更新方法');

// 用量排行，横条长度按最大的一个换算
function rank(title, kind) {
  const rows = Object.entries(U[kind]).map(([id, v]) => [nameOf(kind, id), add(v.slice(-range))]).filter((r) => r[1] > 0).sort((a, b) => b[1] - a[1]);
  const top = rows.slice(0, 8);
  const rest = rows.slice(8);
  if (rest.length) top.push(['其他 ' + rest.length + ' 个', add(rest.map((r) => r[1]))]);
  const max = Math.max(...top.map((r) => r[1]), 1);
  return el('section', { class: 'panel' }, el('h2', {}, title),
    top.length ? el('ol', { class: 'rank' }, top.map(([name, v]) => el('li', {}, el('span', { class: 'nm', title: name }, name), el('span', { class: 'track' }, el('i', { style: 'width:' + (v / max * 100).toFixed(1) + '%' })), el('span', { class: 'val' }, size(v))))) : el('p', { class: 'hint' }, '这段时间没有用量'));
}

function serverBox(s) {
  const a = S.agents[s.id];
  const v = (U.servers[s.id] || U.days.map(() => 0)).slice(-14);
  const max = Math.max(...v, 1);
  return el('div', { class: 'box' },
    el('div', { class: 'boxtop' }, el('b', {}, s.name), tag(...serverState(s))),
    el('div', { class: 'spark', role: 'img', 'aria-label': '最近 14 天用量，今天 ' + size(v[13]) }, v.map((x, i) => el('i', { title: shortDay(U.days[U.days.length - 14 + i]) + '：' + size(x), style: 'height:' + (x ? Math.max(x / max * 100, 6) : 0).toFixed(0) + '%' }))),
    el('div', { class: 'hint' }, '今天 ' + size(v[13])),
    a && a.joined ? el('div', { class: 'hint' }, a.reported.length + ' 个用户 · ' + ago(a.lastSeen) + '同步') : null);
}

function usageChart() {
  const list = series(by);
  const days = U.days.slice(-range);
  const svg = svgEl('svg', { tabindex: 0, role: 'img', 'aria-label': '每天用量柱状图，用左右方向键查看每一天' });
  const tip = el('div', { class: 'tip', hidden: true });
  const plot = el('div', { class: 'plot' }, svg, tip);
  new ResizeObserver(() => drawChart(svg, tip, list, days)).observe(plot);
  const table = el('details', { class: 'data', open: tableOpen }, el('summary', {}, '数据表'), el('div', { class: 'scroll' }, el('table', { class: 'use wide' },
    el('tr', {}, ['日期', ...list.map((x) => x.name), '合计'].map((t) => el('th', { scope: 'col' }, t))),
    days.map((d, i) => [d, ...list.map((x) => size(x.data[i])), size(add(list.map((x) => x.data[i])))]).reverse().map((r) => el('tr', {}, r.map((x) => el('td', {}, x)))))));
  table.addEventListener('toggle', () => { tableOpen = table.open; });
  return el('section', { class: 'panel' },
    el('div', { class: 'charthead' }, el('h2', {}, '每天用量'), choice('分组', [['servers', '按服务器'], ['users', '按用户']], by, (v) => { by = v; localStorage.setItem('by', v); render(); })),
    plot,
    el('ul', { class: 'legend' }, list.map((x) => el('li', {}, el('i', { style: 'background:' + x.color }), x.name))),
    table);
}

function svgEl(name, attrs) {
  const e = document.createElementNS('http://www.w3.org/2000/svg', name);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  return e;
}

// 坐标轴的整数刻度：1、2、5 乘以 10 的倍数，单位按 1024 换算
function axis(max) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (max / 1024 ** i >= 1000 && i < 4) i++;
  if (i < 2) i = 2; // 用量很少时也从 MB 开始
  const unit = 1024 ** i;
  const raw = Math.max(max / unit, 0.01) / 4;
  const p = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((x) => x * p).find((x) => x >= raw);
  const count = Math.max(1, Math.ceil(max / unit / step - 1e-9));
  return Array.from({ length: count + 1 }, (_, k) => ({ value: k * step * unit, label: k ? Number((k * step).toFixed(3)) + ' ' + units[i] : '0' }));
}

function drawChart(svg, tip, list, days) {
  const W = svg.parentNode.clientWidth;
  if (!W) return;
  const H = 240, left = 62, top = 10, bottom = 26;
  const totals = days.map((_, i) => add(list.map((x) => x.data[i])));
  const ticks = axis(Math.max(...totals));
  const max = ticks[ticks.length - 1].value;
  const y = (v) => top + (H - top - bottom) * (1 - v / max);
  const band = (W - left) / days.length;
  const w = Math.max(2, Math.min(24, band * 0.7));
  svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
  svg.style.height = H + 'px';
  const label = (x, yy, t, anchor) => { const e = svgEl('text', { x, y: yy, 'text-anchor': anchor }); e.textContent = t; return e; };
  const out = [];
  for (const t of ticks) out.push(svgEl('line', { x1: left, x2: W, y1: y(t.value), y2: y(t.value), class: t.value ? 'grid' : 'base' }), label(left - 8, y(t.value) + 4, t.label, 'end'));
  const every = Math.ceil(days.length / Math.max(2, Math.floor((W - left) / 56)));
  const groups = days.map((d, i) => {
    const g = svgEl('g', { class: 'col' });
    const x = left + band * i + (band - w) / 2;
    const parts = list.map((s) => ({ v: s.data[i], color: s.color })).filter((p) => p.v > 0);
    let sum = 0;
    parts.forEach((p, k) => {
      const y1 = y(sum);
      sum += p.v;
      const isTop = k === parts.length - 1;
      const y0 = Math.min(y(sum) + (isTop ? 0 : 2), y1 - (isTop ? 1 : 0)); // 段与段之间留 2px
      if (y1 - y0 <= 0) return;
      const r = isTop ? Math.min(4, w / 2, y1 - y0) : 0;
      g.append(svgEl('path', { d: 'M' + x + ' ' + y1 + 'V' + (y0 + r) + 'q0 ' + -r + ' ' + r + ' ' + -r + 'h' + (w - 2 * r) + 'q' + r + ' 0 ' + r + ' ' + r + 'V' + y1 + 'z', style: 'fill:' + p.color }));
    });
    if ((days.length - 1 - i) % every === 0) out.push(label(Math.min(left + band * (i + 0.5), W - 16), H - 8, shortDay(d), 'middle'));
    return g;
  });
  svg.replaceChildren(...out, ...groups);
  let now = -1;
  const show = (i) => {
    now = Math.max(0, Math.min(days.length - 1, i));
    groups.forEach((g, k) => g.classList.toggle('dim', k !== now));
    const rows = list.filter((s) => s.data[now] > 0).sort((a, b) => b.data[now] - a.data[now]);
    tip.replaceChildren(el('div', { class: 'tiphead' }, days[now], el('b', {}, size(totals[now]))), ...(rows.length > 1 ? rows.map((s) => el('div', {}, el('i', { style: 'background:' + s.color }), el('b', {}, size(s.data[now])), el('span', {}, s.name))) : rows.map((s) => el('div', {}, el('i', { style: 'background:' + s.color }), el('span', {}, s.name)))));
    tip.hidden = false;
    const c = left + band * (now + 0.5);
    tip.style.left = Math.max(0, Math.min(W - tip.offsetWidth, c > W / 2 ? c - tip.offsetWidth - 16 : c + 16)) + 'px';
  };
  const hide = () => { now = -1; tip.hidden = true; groups.forEach((g) => g.classList.remove('dim')); };
  svg.onpointermove = (e) => { const x = e.clientX - svg.getBoundingClientRect().left; if (x < left) hide(); else show(Math.floor((x - left) / band)); };
  svg.onpointerleave = hide;
  svg.onblur = hide;
  svg.onkeydown = (e) => {
    const d = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (!d) return;
    e.preventDefault();
    show(now < 0 ? days.length - 1 : now + d);
  };
}

// ---------- 用户 ----------

// 用户选的协议在这些服务器上都没有开启（例如无域名服务器只有 Reality）。应急服务器不受协议限制
const isStandby = (id) => S.servers.some((s) => s.id === id && s.standby);
const noNodes = (u) => (u.protocols ? u.servers.filter((id) => !isStandby(id) && S.agents[id] && S.agents[id].protocols.length && !S.agents[id].protocols.some((p) => u.protocols.includes(p))) : []);

function viewUsers() {
  const joined = S.servers.some((s) => S.agents[s.id] && S.agents[s.id].joined);
  if (!joined) return [empty('先接入一台服务器', '接入后，在这里添加的用户会自动建到服务器上。', btn('去接入服务器', () => go('servers'), 'main'))];
  const add = btn('添加用户', () => userDialog(null), 'main');
  if (S.users.length === 0) return [empty('还没有用户', '添加后，选中的服务器会自动建好这个用户。', add)];
  return [
    head('本月共用 ' + size(S.users.reduce((n, u) => n + u.usage.month, 0)) + '，今天 ' + size(S.users.reduce((n, u) => n + u.usage.today, 0)) + '（上传加下载）。', btn('刷新用量', () => act('users-sync', {}, '正在从服务器读取…').then((r) => r && watch(3))), add),
    el('div', { class: 'list' }, S.users.map((u) => item(
      u.id, u.name, u.note, '本月 ' + size(u.usage.month) + ' · ' + (u.all ? '全部服务器' : u.servers.map(serverName).join('、') || '没有服务器') + (u.expires ? ' · ' + u.expires + ' 到期' : ''), userState(u),
      btn('复制订阅', () => copy(S.base + '/s/' + u.token)),
      () => [
        facts([
          ['服务器', u.servers.map((id) => { const [kind, t] = userOn(u, id); return tag(kind, serverName(id) + (t ? '（' + t + '）' : '')); })],
          ['协议', [protoText(u.protocols), noNodes(u).length ? el('div', { class: 'hint' }, '这些服务器没有开启所选的协议，订阅里没有它们的节点：' + noNodes(u).map(serverName).join('、')) : null]],
          ['到期日', u.expires || '不限期'],
          ['用量', usageTable(u)],
          ['最近使用', u.usage.usedAt ? ago(u.usage.usedAt) : '还没有使用过'],
          ...subFacts(u.token, u.id),
        ]),
        el('div', { class: 'btns' },
          btn('修改', () => userDialog(u)),
          btn('重置订阅地址', () => ask('重置「' + u.name + '」的订阅地址？', '旧地址立即失效，需要把新地址发给对方。已经导入的节点不受影响。', '重置', () => then(call('user-token', { id: u.id }), '已重置，请把新地址发给对方'))),
          btn('更换凭据', () => ask('更换「' + u.name + '」的凭据？', '订阅地址和节点凭据都会更换，用于链接泄露或设备丢失。旧订阅地址立即失效，旧节点在各台服务器同步后失效，需要把新地址发给对方重新导入。所在服务器上其他人的连接会短暂中断。', '更换', () => then(call('user-rotate', { id: u.id }), '正在更换，请把新地址发给对方', true))),
          u.enabled
            ? btn('停用', () => ask('停用「' + u.name + '」？', '节点和订阅都会失效，以后可以重新启用。所在服务器上其他人的连接会短暂中断。', '停用', () => then(call('user-enable', { id: u.id, enabled: false }), '已停用', true)))
            : btn('启用', () => act('user-enable', { id: u.id, enabled: true }, '已启用').then((r) => r && watch())),
          btn('删除', () => ask('删除「' + u.name + '」？', '节点和订阅都会失效，无法恢复。所在服务器上其他人的连接会短暂中断。', '删除', () => then(call('user-del', { id: u.id }), '已删除', true)), 'danger')),
      ]))),
  ];
}

function usageTable(u) {
  const ids = [...new Set([...u.servers, ...Object.keys(u.usage.servers)])];
  const zero = { today: 0, month: 0, total: 0 };
  const row = (name, x, cls) => el('tr', { class: cls || '' }, el('td', {}, name), el('td', {}, size(x.today)), el('td', {}, size(x.month)), el('td', {}, size(x.total)));
  return el('table', { class: 'use' },
    el('tr', {}, ['服务器', '今天', '本月', '累计'].map((t) => el('th', { scope: 'col' }, t))),
    ids.map((id) => row(serverName(id), u.usage.servers[id] || zero)),
    ids.length > 1 ? row('合计', u.usage, 'all') : null);
}

function userDialog(u) {
  const name = el('input', { type: 'text', placeholder: 'xiaowang', value: u ? u.name : '', disabled: Boolean(u), maxlength: 32, autocapitalize: 'off', autocomplete: 'off', spellcheck: 'false' });
  const note = el('input', { type: 'text', placeholder: '小王', value: u ? u.note : '', autocomplete: 'off' });
  const expires = el('input', { type: 'date', value: u ? u.expires : '' });
  const list = S.servers.filter((s) => S.agents[s.id] && (S.agents[s.id].joined || (u && u.servers.includes(s.id))));
  const all = el('input', { type: 'checkbox', checked: u ? u.all : true });
  const servers = checks('服务器', list.map((s) => [s.id, s.name]), u ? u.servers : null, 's', list.length < S.servers.length ? '没有接入的服务器不显示，先在「服务器」中接入' : u ? '取消勾选会从那台服务器上删除这个用户' : '');
  const pick = () => { servers.hidden = all.checked; };
  all.addEventListener('change', pick);
  pick();
  dialog(u ? '修改用户' : '添加用户', [
    field('用户名', name, u ? '用户名不能修改' : '英文字母、数字和 . _ -'),
    field('备注（可选）', note),
    field('到期日（可选）', expires, '这一天结束后（' + S.tzName + '）自动停用，到期前 3 天发 Telegram 提醒。留空为不限期'),
    el('label', { class: 'switch' }, all, '全部服务器，以后添加的也自动加上'),
    servers,
    checks('协议', S.protocols, u ? u.protocols : null, 'p', '只影响订阅里列出哪些节点' + (S.servers.some((s) => s.standby) ? '。应急服务器不受限制，列出全部节点' : '')),
  ], u ? '保存' : '添加', (form) => then(
    call(u ? 'user-update' : 'user-add', { id: u ? u.id : undefined, name: name.value, note: note.value, expires: expires.value, all: all.checked, servers: picked(form, 's'), protocols: picked(form, 'p', true) })
      .then(() => { if (u) delete previews[u.id]; }), u ? '已保存' : '已添加，正在同步到服务器', true));
}

// ---------- 服务器 ----------

const isNoDomain = (s) => Boolean(S.agents[s.id] && S.agents[s.id].noDomain);
const serverChips = (s) => [isNoDomain(s) ? chip('无域名') : null, s.standby ? chip('应急') : null].filter(Boolean);

// 可以从这里升级的服务器
const canUpgrade = (s, xray) => { const a = S.agents[s.id]; return Boolean(a && a.joined && (xray ? a.xrayOutdated : a.outdated) && a.canUpgrade && a.upgrade !== 'queued' && a.upgrade !== 'sent'); };

// xray 为 true 时是 Xray 的版本，否则是 easyxray 的
function versionInfo(a, xray) {
  const version = xray ? a.xray : a.version;
  const latest = xray ? 'v' + S.latestXray : S.latest;
  if (!version) return '未知';
  const upgrade = (a.upgradeKind === 'xray') === Boolean(xray) ? a.upgrade : '';
  const note = upgrade === 'sent' ? tag('warn', a.noDomain ? '下次同步时升级到 ' + latest + '，最多约 10 分钟' : '正在升级到 ' + latest)
    : upgrade === 'queued' ? tag('warn', '等待升级')
    : upgrade === 'failed' ? el('div', { class: 'err' }, '升级失败：' + a.upgradeError)
    : upgrade === 'stopped' ? el('div', { class: 'hint' }, '前一台升级失败，没有升级这台')
    : (xray ? a.xrayOutdated : a.outdated) ? tag('warn', '有新版本 ' + latest + (a.canUpgrade ? '' : '，这台服务器不允许从这里升级')) : null;
  return [version + ' ', note];
}
function xrayDialog(s) {
  dialog('升级「' + s.name + '」的 Xray？', [
    el('p', {}, '从 ' + S.agents[s.id].xray + ' 升级到 v' + S.latestXray + '。服务器从 Xray 官方 GitHub 下载并校验，新版本无法启动时自动换回原来的版本。升级时连接会短暂中断。'),
    el('p', {}, '个别协议不正常时不会自动换回。请先升级一台，确认客户端能用后再升级其他服务器。'),
  ], '升级', () => then(call('agent-upgrade', { id: s.id, kind: 'xray' }), '已开始升级', true));
}
function upgradeDialog(s) {
  const n = S.servers.filter((x) => canUpgrade(x)).length;
  dialog(s ? '升级「' + s.name + '」？' : '升级 ' + n + ' 台服务器？', [
    el('p', {}, '升级到 easyxray ' + S.latest + '。服务器从 GitHub 下载并校验，失败时自动恢复原来的版本。升级时连接可能会短暂中断。'),
    s ? null : el('p', {}, '逐台升级，任意一台失败时停止。'),
  ], '升级', () => then(call('agent-upgrade', s ? { id: s.id } : {}), '已开始升级', true));
}

function viewServers() {
  const add = btn('添加服务器', () => serverDialog(null), 'main');
  if (S.servers.length === 0) return [empty('还没有服务器', '添加后在服务器上运行一条命令接入。', add)];
  const allJoined = S.servers.every((s) => S.agents[s.id] && S.agents[s.id].joined);
  return [
    head('节点按这个顺序排列，mihomo 的「故障切换」优先使用前面的服务器。' + (S.servers.some((s) => s.standby) ? '应急服务器始终排在最后。' : ''), btn('全部刷新', () => { toast('正在刷新…'); act('server-refresh', {}, '已刷新').then((r) => r && watch(2)); }),
      S.servers.some((x) => canUpgrade(x)) ? btn('全部升级', () => upgradeDialog(null)) : null, add),
    el('div', { class: 'list' }, S.servers.map((s, i) => {
      const st = S.status[s.id];
      const mon = S.monitor[s.id];
      const a = S.agents[s.id];
      const joined = a && a.joined;
      const host = (a && a.host) || (s.url ? new URL(s.url).host : '');
      const sync = a && a.left ? [tag('warn', '已退出'), ago(a.left) + '在服务器上退出。原有用户留在服务器上，改动不再生效。可以重新接入，或删除这台服务器'] : !joined ? '未接入' : [a.stale ? tag('bad', '同步中断') : tag(a.pending ? 'warn' : 'ok', a.pending ? '等待同步' : '已同步'), a.reported.length + ' 个用户，' + ago(a.lastSeen) + '联系过',
        a.noDomain && !a.stale ? el('div', { class: 'hint' }, '无域名服务器每 10 分钟同步一次，' + (a.pending ? '改动最多约 10 分钟后生效' : '不能立即刷新')) : null,
        a.stale ? el('div', { class: 'err' }, '请在服务器上运行 ezx doctor 查看原因') : null,
        a.conflicts.length ? el('div', { class: 'err' }, '服务器上已有同名用户，没有添加：' + a.conflicts.join('、')) : null];
      return item(s.id, s.name, serverChips(s), [host, ...(joined ? [a.reported.length + ' 个用户', a.version && a.version + (a.outdated ? '（可升级）' : ''), a.xray && 'Xray ' + a.xray.slice(1) + (a.xrayOutdated ? '（可升级）' : '')] : [a && a.left ? '已退出' : '未接入'])].filter(Boolean).join(' · '), tag(...serverState(s)),
        // 有服务器没接入时，其他行也留出按钮的位置，保持对齐
        !allJoined ? (joined ? ' ' : btn('接入', () => joinDialog(s))) : null,
        () => [
          facts([
            mon ? ['问题', el('span', { class: 'err' }, mon.reason + '（' + ago(mon.since) + '开始）')] : null,
            ['用户同步', sync],
            joined && a.protocols.length ? ['协议', protoText(a.protocols)] : null,
            s.standby ? ['应急', '不受用户的协议限制，列出全部节点。不参与 mihomo 的「自动选择」，在「故障切换」中最后使用'] : null,
            joined ? ['easyxray', versionInfo(a)] : null,
            joined && a.xray ? ['Xray', versionInfo(a, true)] : null,
            st ? ['共用节点', [st.ok ? null : el('div', { class: 'err' }, '拉取失败：' + st.error), st.nodes + ' 个，' + ago(st.fetchedAt) + '更新']] : null,
          ]),
          el('div', { class: 'btns' },
            canUpgrade(s) ? btn('升级', () => upgradeDialog(s), 'main') : null,
            canUpgrade(s, true) ? btn('升级 Xray', () => xrayDialog(s)) : null,
            btn('修改', () => serverDialog(s)),
            (joined && !a.noDomain) || st ? btn('刷新', () => act('server-refresh', { id: s.id }, '已刷新').then((r) => r && joined && watch(2))) : null,
            i > 0 ? btn('上移', () => act('server-up', { id: s.id }, '已上移')) : null,
            btn(joined ? '重新接入' : '接入', () => (joined
              ? ask('重新接入「' + s.name + '」？', '会生成新密钥，旧密钥立即失效，需要在服务器上重新运行命令。已有用户不受影响。', '生成新密钥', () => { setTimeout(() => joinDialog(s)); return Promise.resolve(); })
              : joinDialog(s))),
            btn('删除', () => ask('删除服务器「' + s.name + '」？', '所有订阅里都不再有它的节点。' + (joined && a.reported.length ? '服务器上由这里添加的 ' + a.reported.length + ' 个用户不会自动删除。' : ''), '删除', () => then(call('server-del', { id: s.id }), '已删除')), 'danger')),
        ]);
    })),
  ];
}

// 这台服务器上的用户。选了「全部服务器」的自动包含，其他的收起来，需要时再展开选择
function pickUsers(s) {
  const all = S.users.filter((u) => u.all).length;
  const rest = S.users.filter((u) => !u.all);
  const line = all ? el('p', {}, (s ? '包含 ' : '将自动加入 ') + all + ' 个选了「全部服务器」的用户。') : null;
  if (rest.length === 0) return line;
  const on = s ? rest.filter((u) => u.servers.includes(s.id)).map((u) => u.id) : [];
  const title = el('summary');
  const list = checks('', rest.map((u) => [u.id, u.name]), on, 'u', s ? '取消勾选会从这台服务器上删除这个用户' : '');
  const boxes = [...list.querySelectorAll('input')];
  const count = () => { title.textContent = (all ? '另外 ' : '') + rest.length + ' 个用户需要手动选择，已选 ' + boxes.filter((b) => b.checked).length + ' 个'; };
  list.addEventListener('change', count);
  count();
  list.append(btn2('全选', () => { for (const b of boxes) b.checked = true; count(); }));
  return [line, el('details', { class: 'pick' }, title, list)];
}

function serverDialog(s) {
  const name = el('input', { type: 'text', placeholder: '日本', value: s ? s.name : '', autocomplete: 'off' });
  // 早期版本添加的服务器，还有共用订阅时可以修改共用节点的地址
  const url = s && s.url && S.subs.length ? el('input', { type: 'url', value: s.url, autocomplete: 'off' }) : null;
  const standby = el('input', { type: 'checkbox', checked: Boolean(s && s.standby) });
  dialog(s ? '修改服务器' : '添加服务器', [
    field('名称', name, '显示在节点名里，例如「日本_Hysteria2」'),
    el('label', { class: 'switch' }, standby, '作为应急服务器'),
    el('div', { class: 'hint under' }, '节点名带「应急」，排在订阅最后，不受用户的协议限制。不参与 mihomo 的「自动选择」，在「故障切换」中最后使用'),
    url ? field('共用节点的 JSON 订阅地址', url, '用于共用订阅') : null,
    pickUsers(s),
  ], s ? '保存' : '添加', async (form) => {
    const r = await call(s ? 'server-update' : 'server-add', { id: s ? s.id : undefined, name: name.value, url: url ? url.value.trim() : undefined, standby: standby.checked, users: picked(form, 'u') });
    if (url) await call('server-refresh', { id: s.id });
    await then(Promise.resolve(), s ? '已保存' : '已添加', Boolean(s));
    if (!s) setTimeout(() => joinDialog(S.servers.find((x) => x.id === r.id)));
  });
}

// 新服务器用一条命令安装并接入；已经安装 easyxray 的只需要接入
async function joinDialog(s) {
  try {
    const link = S.base + ' ' + (await call('agent-key', { id: s.id })).key;
    const a = S.agents[s.id];
    const had = Boolean(s.url || (a && (a.joined || a.left)));
    const mode = (value, text) => el('label', {}, el('input', { type: 'radio', name: 'mode', value, checked: (value === 'join') === had, onchange: show }), text);
    const host = el('input', { type: 'text', placeholder: 'box.example.com', autocapitalize: 'off', autocomplete: 'off', spellcheck: 'false', oninput: show });
    const full = el('input', { type: 'checkbox', onchange: show });
    const bare = el('input', { type: 'checkbox', checked: Boolean(a && a.noDomain), onchange: show });
    const hostField = field('服务器的域名', host, '先把这个域名解析到服务器的 IP');
    const fullText = el('span');
    const fresh = el('div', {}, hostField, el('label', { class: 'switch' }, bare, '无域名安装'),
      el('div', { class: 'hint under' }, '节点直接连接服务器的 IP，域名不可用时仍能使用。只有 Reality 协议，每 10 分钟同步一次'), el('label', { class: 'switch' }, full, fullText));
    const code = el('code', { class: 'cmd' });
    const copyBtn = btn('复制命令', () => copy(code.textContent), 'main');
    const box = el('div', {}, el('fieldset', {}, el('legend', {}, '服务器'), el('div', { class: 'checks' }, mode('install', '还没有安装 easyxray'), mode('join', '已经安装 easyxray'))), fresh,
      el('p', {}, '在这台服务器上用 root 运行下面的命令。密钥只显示这一次，不要发给别人。'), code, copyBtn);
    function show() {
      const install = box.querySelector('input[name=mode]:checked').value === 'install';
      const name = host.value.trim().toLowerCase();
      const ok = /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\\.)+[a-z]{2,}$/.test(name);
      fresh.hidden = !install;
      hostField.hidden = bare.checked;
      fullText.textContent = bare.checked ? '同时安装 Reality-XHTTP（默认只安装 Reality-Vision）' : '安装全部 5 个协议（默认只安装 Reality-Vision 和 Hysteria2）';
      copyBtn.disabled = install && !ok && !bare.checked;
      code.textContent = !install ? 'ezx worker join ' + link
        : ok || bare.checked ? 'wget -N https://raw.githubusercontent.com/driftray/easyxray/main/install.sh && bash install.sh ' + (bare.checked ? '--no-domain' : '--domain ' + name) + (full.checked ? ' --full' : '') + ' --worker ' + link
        : '填写域名后显示命令';
    }
    show();
    dialog('接入「' + s.name + '」', box);
    $('dlg').addEventListener('close', () => load().then(watch), { once: true });
  } catch (e) {
    toast(e.message);
  }
}

// ---------- 共用订阅 ----------

function viewSubs() {
  const u = S.sharedUsage;
  const sources = S.servers.filter((s) => s.url);
  const counted = sources.filter((s) => u.servers[s.id] || (S.agents[s.id] && S.agents[s.id].countsShared));
  const missing = sources.filter((s) => !counted.includes(s)).map((s) => s.name);
  return [
    head('这些订阅共用每台服务器上的同一个账户，不能分别统计和停用。转为用户后有独立的凭据，订阅地址不变。', btn('刷新用量', () => act('users-sync', {}, '正在从服务器读取…').then((r) => r && watch(3)))),
    el('section', { class: 'panel' },
      el('h2', {}, '共用账户的用量'),
      usageTable({ servers: counted.map((s) => s.id), usage: u }),
      missing.length ? el('div', { class: 'hint' }, '还没有统计：' + missing.join('、') + '。服务器接入并升级到最新版本后开始统计。') : null),
    el('div', { class: 'list' }, S.subs.map((sub) => item(
      sub.id, sub.name, '', (sub.servers ? sub.servers.map(serverName).join('、') || '没有服务器' : '全部服务器') + ' · ' + protoText(sub.protocols), sub.convert ? tag('warn', '正在转换') : null,
      btn('复制订阅', () => copy(S.base + '/s/' + sub.token)),
      () => [
        facts([
          ['服务器', sub.servers ? sub.servers.map(serverName).join('、') || '没有服务器' : '全部服务器'],
          ['协议', protoText(sub.protocols)],
          ...subFacts(sub.token, sub.id),
        ]),
        sub.convert ? el('p', { class: 'hint', style: 'margin:0' }, '正在各台服务器上建立用户。完成前这个地址继续使用共用节点，完成后自动移到「用户」，地址不变。') : el('div', { class: 'btns' },
          btn('修改', () => subDialog(sub)),
          btn('转为用户', () => convertDialog(sub)),
          btn('重置订阅地址', () => ask('重置「' + sub.name + '」的订阅地址？', '旧地址立即失效，需要把新地址发给对方。已经导入的节点不受影响。', '重置', () => then(call('sub-token', { id: sub.id }), '已重置，请把新地址发给对方'))),
          btn('删除', () => ask('删除订阅「' + sub.name + '」？', '对方将无法再更新订阅，已经导入的节点仍然可以使用。', '删除', () => then(call('sub-del', { id: sub.id }), '已删除')), 'danger')),
      ]))),
  ];
}

function convertDialog(sub) {
  const name = el('input', { type: 'text', placeholder: 'xiaowang', maxlength: 32, autocapitalize: 'off', autocomplete: 'off', spellcheck: 'false' });
  dialog('把「' + sub.name + '」转为用户', [
    el('p', {}, '订阅地址不变，不用重新发给对方。转换后有独立的凭据，可以单独查看用量、停用和设置到期日。'),
    field('用户名', name, '英文字母、数字和 . _ -'),
    sub.servers ? null : el('p', {}, '这个订阅包含全部服务器。转换后仍然包含全部服务器，以后添加的也自动加上。'),
  ], '转换', () => then(call('user-from-sub', { id: sub.id, name: name.value }), '正在转换', true));
}

function subDialog(sub) {
  const name = el('input', { type: 'text', value: sub.name, autocomplete: 'off' });
  dialog('修改订阅', [
    field('名称', name),
    checks('服务器', S.servers.filter((s) => s.url).map((s) => [s.id, s.name]), sub.servers, 's'),
    checks('协议', S.protocols, sub.protocols, 'p'),
  ], '保存', (form) => then(
    call('sub-update', { id: sub.id, name: name.value, servers: picked(form, 's', true), protocols: picked(form, 'p', true) })
      .then(() => { delete previews[sub.id]; }), '已保存'));
}

// ---------- 设置 ----------

function viewNotify() {
  const n = S.notify;
  const chat = el('input', { type: 'text', placeholder: '123456789', value: n.chatId, inputmode: 'numeric', autocomplete: 'off' });
  const on = el('input', { type: 'checkbox', checked: n.enabled });
  const zone = el('select', {}, S.timezones.map(([m, t]) => el('option', { value: m, selected: m === S.tz }, t)));
  const people = el('div');
  const results = el('ul', { class: 'results' });
  const body = () => ({ enabled: on.checked, chatId: chat.value });
  const run = async (f) => { try { await f(); } catch (e) { toast(e.message); } };
  const find = () => run(async () => {
    const r = await call('notify-chats', {});
    people.replaceChildren(r.chats.length
      ? el('div', { class: 'btns', style: 'margin-top:10px' }, r.chats.map((c) => btn(c.name + (c.username ? ' @' + c.username : ''), () => { chat.value = c.id; on.checked = true; people.replaceChildren(); toast('已填入，请保存'); })))
      : el('div', { class: 'hint' }, '没有找到。先在 Telegram 里给机器人发一条消息，再查找一次。'));
  });
  return [
    el('section', { class: 'panel' },
      el('h2', {}, '时区'),
      field('用量统计和到期日使用的时区', zone, '修改后，新的用量按新时区分天，以前的记录不变；到期日的日期不变'),
      el('div', { class: 'btns', style: 'margin-top:14px' }, btn('保存', () => run(async () => { await call('tz-save', { tz: Number(zone.value) }); await load(); toast('已保存'); }), 'main'))),
    n.tokenSet ? null : el('div', { class: 'note' }, '还没有设置机器人令牌：在 Worker 的「变量和机密」里添加机密 TELEGRAM_BOT_TOKEN。'),
    el('section', { class: 'panel' },
      el('h2', {}, 'Telegram 通知'),
      el('label', { class: 'switch' }, on, '开启通知'),
      el('div', { class: 'hint', style: 'margin:0 0 12px' }, '服务器掉线、同步中断和恢复，接入、退出和删除，版本更新和升级失败，同名冲突，用户到期，以及有新版本时通知。'),
      field('Chat ID', chat),
      people,
      el('div', { class: 'btns', style: 'margin-top:14px' },
        btn('保存', () => run(async () => { await call('notify-save', body()); toast('已保存'); }), 'main'),
        btn('查找 Chat ID', find),
        btn('发送测试通知', () => run(async () => { await call('notify-save', body()); await call('notify-test', {}); toast('已发送，请看 Telegram'); })))),
    el('section', { class: 'panel' },
      el('h2', {}, '检查服务器'),
      el('div', { class: 'hint', style: 'margin:0 0 12px' }, '每 5 分钟检查一次网站和 TCP 端口，连续两次失败才通知。查不了 Hysteria2（UDP），也发现不了在国内被墙。'),
      btn('立即检查', () => run(async () => {
        results.replaceChildren(el('li', { class: 'hint' }, '正在检查…'));
        const r = await call('check', {});
        results.replaceChildren(...r.results.map((x) => el('li', {}, tag(x.problems.length ? 'bad' : 'ok', x.name + '：' + (x.problems.join('；') || '正常')))));
      })), results),
  ].filter(Boolean);
}

addEventListener('hashchange', () => { tab = location.hash.slice(1) || 'board'; render(); });
// 看板打开时每分钟更新一次
setInterval(() => { if (S && tab === 'board' && !document.hidden) load().catch(() => {}); }, 60000);
load().then(() => { if (upgrading()) watch(); }).catch(() => { $('view').replaceChildren(empty('没有读到数据', '请刷新页面重试。')); });
</script>
</body>
</html>`;
