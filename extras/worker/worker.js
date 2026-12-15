// easyxray 多服务器合并订阅（Cloudflare Worker）
//
// 从几台 easyxray 服务器的 JSON 订阅（https://域名/s/令牌/json）拉取节点，按每个人允许的协议和服务器过滤，
// 节点名改成「服务器名_协议」，再输出通用订阅（/s/令牌）和 mihomo 订阅（/s/令牌/mihomo）。
// 管理网页在 /admin，用 HTTP Basic 认证（密码是 Worker 的加密变量 ADMIN_PASSWORD），建议再用 Cloudflare Access 保护。
//
// 需要的绑定：KV 命名空间，变量名 EZX（保存配置和各服务器最近一次拉到的节点）；加密变量 ADMIN_PASSWORD。
// 可选：Cron 触发器（每 5 分钟）检查服务器、刷新节点；加密变量 TELEGRAM_BOT_TOKEN 用来发掉线通知。
// 部署方法见同目录的 README.md。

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
const CRON_REFRESH_MS = 29 * 60 * 1000; // 定时任务每次都检查服务器，但节点缓存约 30 分钟才写一次，节省 KV 写入次数
const ALERT_AFTER = 2; // 连续几次检查失败才通知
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
    await monitor(env);
  },
};

async function route(req, env, ctx) {
  const url = new URL(req.url);
  const path = url.pathname;
  const m = path.match(/^\/s\/([0-9a-f]{32})(\/mihomo)?$/);
  if (m && (req.method === 'GET' || req.method === 'HEAD')) {
    return subscription(env, m[1], Boolean(m[2]));
  }
  if (path === '/admin' || path.startsWith('/admin/')) {
    const denied = await checkAuth(req, env);
    if (denied) return denied;
    if (path === '/admin' || path === '/admin/') return html(ADMIN_HTML);
    if (path.startsWith('/admin/api/')) return api(req, env, url, path.slice('/admin/api/'.length));
  }
  return text('Not Found', 404);
}

// ---------- 认证 ----------

async function checkAuth(req, env) {
  if (!env.ADMIN_PASSWORD) return text('还没有设置加密变量 ADMIN_PASSWORD，管理页面已关闭', 503);
  if (!env.EZX) return text('还没有绑定 KV 命名空间（变量名 EZX）', 503);
  const header = req.headers.get('Authorization') || '';
  let password = '';
  if (header.startsWith('Basic ')) {
    try {
      const decoded = new TextDecoder().decode(Uint8Array.from(atob(header.slice(6)), (c) => c.charCodeAt(0)));
      password = decoded.slice(decoded.indexOf(':') + 1);
    } catch (e) {
      password = '';
    }
  }
  if (password && (await sameSecret(password, env.ADMIN_PASSWORD))) return null;
  return new Response('需要登录', {
    status: 401,
    headers: { 'WWW-Authenticate': 'Basic realm="easyxray", charset="UTF-8"', 'Content-Type': 'text/plain; charset=utf-8' },
  });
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

// ---------- 配置与节点缓存（KV） ----------

async function loadConfig(env) {
  const cfg = (await env.EZX.get('config', 'json')) || {};
  return { servers: Array.isArray(cfg.servers) ? cfg.servers : [], subs: Array.isArray(cfg.subs) ? cfg.subs : [], notify: { enabled: false, chatId: '', ...cfg.notify } };
}

async function saveConfig(env, cfg) {
  await env.EZX.put('config', JSON.stringify(cfg));
}

// 一台服务器的节点：缓存够新就直接用；否则重新拉取，失败时沿用上次拉到的节点
async function getNodes(env, server, force = false) {
  const key = 'cache:' + server.id;
  const old = await env.EZX.get(key, 'json');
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
    const nodes = data.nodes
      .filter((n) => n && typeof n.link === 'string' && typeof n.mihomo === 'string' && typeof n.label === 'string')
      .map((n) => ({ protocol: String(n.protocol || ''), label: n.label, link: n.link.trim(), mihomo: n.mihomo }));
    return { nodes, generator: String(data.generator || ''), error: '' };
  } catch (e) {
    return { nodes: [], generator: '', error: e && e.name === 'TimeoutError' ? '连接超时' : (e && e.message) || '连接失败' };
  }
}

// 把拉取结果写进缓存；失败时保留上次的节点
async function saveNodes(env, server, old, got) {
  const now = Date.now();
  const keep = old && old.url === server.url ? old : { nodes: [], fetchedAt: 0, generator: '' };
  const result = got.error
    ? { url: server.url, ok: false, nodes: keep.nodes, fetchedAt: keep.fetchedAt, checkedAt: now, error: got.error, generator: keep.generator }
    : { url: server.url, ok: true, nodes: got.nodes, fetchedAt: now, checkedAt: now, error: '', generator: got.generator };
  await env.EZX.put('cache:' + server.id, JSON.stringify(result));
  return result;
}

// ---------- 掉线检查与 Telegram 通知 ----------

// 定时任务：逐台检查 JSON 订阅和各 TCP 节点端口。连续 ALERT_AFTER 次失败发一条掉线通知，恢复后再发一条。
// 只在状态变化时写 KV。Worker 不支持 UDP，查不了 Hysteria2；检查从 Cloudflare 的网络发出，也发现不了国内被墙
async function monitor(env) {
  const cfg = await loadConfig(env);
  const states = (await env.EZX.get('monitor', 'json')) || {};
  const before = JSON.stringify(states);
  for (const id of Object.keys(states)) if (!cfg.servers.some((s) => s.id === id)) delete states[id];
  const messages = [];
  for (const server of cfg.servers) {
    const cached = await env.EZX.get('cache:' + server.id, 'json');
    const old = cached && cached.url === server.url ? cached : null;
    const { got, problems } = await inspect(env, server, old);
    if (!old || Date.now() - old.checkedAt >= CRON_REFRESH_MS || (!got.error && !old.ok)) await saveNodes(env, server, old, got);
    const st = states[server.id];
    if (problems.length === 0) {
      if (st && st.alerted) messages.push({ id: server.id, text: '🟢 ' + server.name + ' 已恢复\n中断约 ' + duration(Date.now() - st.since) });
      else delete states[server.id];
      continue;
    }
    const next = st || { fails: 0, since: Date.now(), alerted: false, reason: '' };
    next.fails = Math.min(next.fails + 1, ALERT_AFTER);
    if (!next.alerted) next.reason = problems.join('；');
    states[server.id] = next;
    if (next.fails >= ALERT_AFTER && !next.alerted) {
      messages.push({ id: server.id, down: true, text: '🔴 ' + server.name + ' 有问题\n' + problems.join('\n') + '\n开始时间：' + localTime(next.since) });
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
  if (after !== before) await env.EZX.put('monitor', after);
}

// 检查一台服务器：拉取订阅并试连各 TCP 端口；拉取失败时用上次的节点来试端口
async function inspect(env, server, old) {
  const got = await pull(server);
  const problems = got.error ? ['订阅：' + got.error] : [];
  const closed = await closedPorts(env, got.error ? (old ? old.nodes : []) : got.nodes);
  if (closed.length) problems.push('端口连不上：' + closed.join('、'));
  return { got, problems };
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

function localTime(ms) {
  return new Date(ms).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) + '（北京时间）';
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
  const servers = cfg.servers.filter((s) => !sub.servers || sub.servers.includes(s.id));
  const results = await Promise.all(servers.map((s) => getNodes(env, s)));
  const used = new Set();
  const nodes = [];
  servers.forEach((s, i) => {
    for (const n of results[i].nodes) {
      if (sub.protocols && !sub.protocols.includes(n.protocol)) continue;
      let name = s.name + '_' + n.label;
      for (let k = 2; used.has(name); k++) name = s.name + '_' + n.label + '_' + k;
      used.add(name);
      nodes.push({ server: s.name, protocol: n.protocol, name, link: renameLink(n.link, name), mihomo: renameMihomo(n.mihomo, name) });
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

async function subscription(env, token, mihomo) {
  if (!env.EZX) return text('Not Found', 404);
  const cfg = await loadConfig(env);
  const sub = cfg.subs.find((s) => s.token === token);
  if (!sub) return text('Not Found', 404);
  const nodes = await collectNodes(env, cfg, sub);
  // 一个节点都没有时返回错误，客户端会保留原来的节点
  if (nodes.length === 0) return text('暂时没有可用的节点', 503);
  const headers = { 'Cache-Control': 'no-store', 'profile-update-interval': '12' };
  if (!mihomo) {
    return new Response(base64Utf8(nodes.map((n) => n.link).join('\n') + '\n'), {
      headers: { ...headers, 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }
  return new Response(mihomoConfig(nodes), {
    headers: {
      ...headers,
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(sub.name) + '.yaml',
    },
  });
}

// 策略组：自动选择（延迟最低）、故障切换（按服务器顺序用第一个能连上的）、每台服务器各一个自动选择
function mihomoConfig(nodes) {
  const items = (list) => list.map((name) => '      - ' + JSON.stringify(name)).join('\n');
  const group = (name, type, list) =>
    ['  - name: ' + JSON.stringify(name), '    type: ' + type]
      .concat(type === 'select' ? [] : ['    url: ' + TEST_URL, '    interval: 300'])
      .concat(type === 'url-test' ? ['    tolerance: 50'] : [])
      .concat(['    proxies:', items(list)])
      .join('\n');
  const all = nodes.map((n) => n.name);
  const servers = [...new Set(nodes.map((n) => n.server))];
  const perServer = servers.length > 1 ? servers.map((s) => [s + '_自动选择', nodes.filter((n) => n.server === s).map((n) => n.name)]) : [];
  return [
    'proxies:',
    nodes.map((n) => n.mihomo).join('\n'),
    'proxy-groups:',
    group('节点选择', 'select', ['自动选择', '故障切换', ...perServer.map((g) => g[0]), ...all]),
    group('自动选择', 'url-test', all),
    group('故障切换', 'fallback', all),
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

async function api(req, env, url, action) {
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
    const result = await mutate(env, cfg, action, body || {});
    if (result.error) return json(result, 400);
    return json(result);
  }
  if (req.method === 'GET' && action === 'state') return json(await state(env, url));
  if (req.method === 'GET' && action === 'preview') {
    const cfg = await loadConfig(env);
    const sub = cfg.subs.find((s) => s.id === url.searchParams.get('id'));
    if (!sub) return json({ error: '没有这个订阅' }, 404);
    const nodes = await collectNodes(env, cfg, sub);
    return json({ nodes: nodes.map((n) => ({ server: n.server, protocol: n.protocol, name: n.name })) });
  }
  return json({ error: '未知操作' }, 404);
}

async function state(env, url) {
  const cfg = await loadConfig(env);
  const status = {};
  for (const s of cfg.servers) {
    const c = await env.EZX.get('cache:' + s.id, 'json');
    status[s.id] =
      c && c.url === s.url
        ? { ok: c.ok, nodes: c.nodes.length, protocols: [...new Set(c.nodes.map((n) => n.protocol))], fetchedAt: c.fetchedAt, checkedAt: c.checkedAt, error: c.error, generator: c.generator }
        : null;
  }
  const monitorState = (await env.EZX.get('monitor', 'json')) || {};
  const notify = { ...cfg.notify, tokenSet: Boolean(env.TELEGRAM_BOT_TOKEN) };
  return { base: url.origin, protocols: PROTOCOLS, servers: cfg.servers, subs: cfg.subs, status, monitor: monitorState, notify };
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

async function mutate(env, cfg, action, b) {
  const serverIds = cfg.servers.map((s) => s.id);
  switch (action) {
    case 'server-add':
    case 'server-update': {
      const name = cleanName(b.name);
      const target = String(b.url || '').trim();
      if (!name) return { error: '请填写服务器名称' };
      if (!/^https:\/\/[^/\s]+\/s\/[0-9a-f]{32}\/json$/.test(target)) {
        return { error: 'JSON 订阅地址格式应为 https://域名/s/令牌/json（在服务器上运行 ezx sub 查看）' };
      }
      if (cfg.servers.some((s) => s.name === name && s.id !== b.id)) return { error: '已经有同名的服务器' };
      if (action === 'server-add') {
        cfg.servers.push({ id: randomHex(8), name, url: target });
      } else {
        const s = cfg.servers.find((x) => x.id === b.id);
        if (!s) return { error: '没有这台服务器' };
        s.name = name;
        s.url = target;
      }
      await saveConfig(env, cfg);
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
      if (!serverIds.includes(b.id)) return { error: '没有这台服务器' };
      cfg.servers = cfg.servers.filter((s) => s.id !== b.id);
      for (const sub of cfg.subs) if (sub.servers) sub.servers = sub.servers.filter((id) => id !== b.id);
      await saveConfig(env, cfg);
      await env.EZX.delete('cache:' + b.id);
      return { ok: true };
    }
    case 'server-refresh': {
      const list = b.id ? cfg.servers.filter((s) => s.id === b.id) : cfg.servers;
      const results = await Promise.all(list.map((s) => getNodes(env, s, true)));
      return { ok: true, results: results.map((r, i) => ({ id: list[i].id, ok: r.ok, nodes: r.nodes.length, error: r.error })) };
    }
    case 'sub-add':
    case 'sub-update': {
      const name = cleanName(b.name);
      if (!name) return { error: '请填写名称' };
      const protocols = cleanList(b.protocols, PROTOCOL_IDS);
      const servers = cleanList(b.servers, serverIds);
      if (protocols && protocols.length === 0) return { error: '至少选择一个协议' };
      if (servers && servers.length === 0) return { error: '至少选择一台服务器' };
      if (action === 'sub-add') {
        cfg.subs.push({ id: randomHex(8), name, token: randomHex(32), protocols, servers });
      } else {
        const s = cfg.subs.find((x) => x.id === b.id);
        if (!s) return { error: '没有这个订阅' };
        Object.assign(s, { name, protocols, servers });
      }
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
      s.token = randomHex(32);
      await saveConfig(env, cfg);
      return { ok: true };
    }
    case 'check': {
      const results = [];
      for (const s of cfg.servers) {
        const old = await env.EZX.get('cache:' + s.id, 'json');
        results.push({ name: s.name, problems: (await inspect(env, s, old && old.url === s.url ? old : null)).problems });
      }
      return { ok: true, results };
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
      const error = await sendTelegram(env, cfg.notify.chatId, '✅ easyxray 合并订阅：测试通知');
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
<title>easyxray 合并订阅</title>
<style>
  :root { --fg: #1f2328; --dim: #656d76; --line: #d0d7de; --bg: #fff; --card: #f6f8fa; --ok: #1a7f37; --bad: #cf222e; --acc: #0969da; }
  @media (prefers-color-scheme: dark) { :root { --fg: #e6edf3; --dim: #8d96a0; --line: #30363d; --bg: #0d1117; --card: #161b22; --ok: #3fb950; --bad: #f85149; --acc: #4493f8; } }
  * { box-sizing: border-box; }
  body { margin: 0; font: 14px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; color: var(--fg); background: var(--bg); }
  main { max-width: 960px; margin: 0 auto; padding: 24px 16px 64px; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  h2 { font-size: 16px; margin: 32px 0 8px; }
  .dim { color: var(--dim); }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 8px; padding: 12px 14px; margin: 8px 0; }
  .row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  .grow { flex: 1 1 240px; min-width: 0; }
  .name { font-weight: 600; }
  .ok { color: var(--ok); } .bad { color: var(--bad); }
  input[type=text], input[type=url] { width: 100%; padding: 6px 8px; border: 1px solid var(--line); border-radius: 6px; background: var(--bg); color: var(--fg); font: inherit; }
  button { padding: 5px 12px; border: 1px solid var(--line); border-radius: 6px; background: var(--bg); color: var(--fg); font: inherit; cursor: pointer; }
  button:hover { border-color: var(--acc); }
  button.primary { background: var(--acc); border-color: var(--acc); color: #fff; }
  button.danger:hover { border-color: var(--bad); color: var(--bad); }
  label.chk { display: inline-flex; align-items: center; gap: 4px; margin-right: 12px; white-space: nowrap; }
  code { font: 12px ui-monospace, SFMono-Regular, Menlo, monospace; word-break: break-all; }
  .links { margin-top: 8px; display: grid; gap: 4px; }
  .msg { position: fixed; left: 50%; bottom: 24px; transform: translateX(-50%); background: var(--fg); color: var(--bg); padding: 8px 16px; border-radius: 6px; opacity: 0; transition: opacity .2s; pointer-events: none; }
  .msg.show { opacity: .92; }
  ul.preview { margin: 6px 0 0; padding-left: 20px; }
</style>
</head>
<body>
<main>
  <h1>easyxray 合并订阅</h1>
  <div class="dim">把几台 easyxray 服务器的节点合并成一个订阅，每个人一个订阅地址，可以限定协议和服务器。</div>

  <h2>服务器</h2>
  <div id="servers"></div>
  <div class="card">
    <div class="row">
      <div style="flex: 0 1 160px"><input id="srvName" type="text" placeholder="名称，例如 日本"></div>
      <div class="grow"><input id="srvUrl" type="url" placeholder="JSON 订阅地址 https://域名/s/令牌/json"></div>
      <button class="primary" id="srvAdd">添加服务器</button>
      <button id="srvRefresh">全部刷新</button>
    </div>
    <div class="dim" style="margin-top:6px">在服务器上运行 <code>ezx sub 用户</code> 查看 JSON 订阅地址。建议在每台服务器上建一个专门分享的用户。</div>
  </div>

  <h2>订阅</h2>
  <div id="subs"></div>
  <div class="card" id="subForm"></div>

  <h2>掉线通知</h2>
  <div class="card" id="notify"></div>
</main>
<div class="msg" id="msg"></div>
<script>
let S = null;
const $ = (id) => document.getElementById(id);
function el(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v !== false && v !== null && v !== undefined) e.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) e.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  return e;
}
function toast(t) { const m = $('msg'); m.textContent = t; m.classList.add('show'); clearTimeout(toast.t); toast.t = setTimeout(() => m.classList.remove('show'), 2200); }
async function call(action, body) {
  const res = await fetch('/admin/api/' + action, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'easyxray' }, body: JSON.stringify(body || {}) });
  const data = await res.json().catch(() => ({ error: '服务器返回的不是 JSON' }));
  if (!res.ok || data.error) { toast(data.error || ('请求失败：HTTP ' + res.status)); throw new Error(data.error); }
  return data;
}
async function load() {
  const res = await fetch('/admin/api/state');
  S = await res.json();
  render();
}
function ago(ms) {
  if (!ms) return '从未成功';
  const m = Math.round((Date.now() - ms) / 60000);
  return m < 1 ? '刚刚' : m < 60 ? m + ' 分钟前' : m < 1440 ? Math.round(m / 60) + ' 小时前' : Math.round(m / 1440) + ' 天前';
}
function protoTitle(id) { const p = S.protocols.find((x) => x[0] === id); return p ? p[1] : id; }
function copy(t) { navigator.clipboard.writeText(t).then(() => toast('已复制'), () => toast('复制失败，请手动选择')); }
function maskUrl(u) { return u.replace(/\\/s\\/([0-9a-f]{6})[0-9a-f]{26}\\/json$/, '/s/$1…/json'); }

function render() {
  const sv = $('servers');
  sv.replaceChildren();
  if (S.servers.length === 0) sv.append(el('div', { class: 'card dim' }, '还没有服务器，在下面添加。'));
  for (const s of S.servers) {
    const st = S.status[s.id];
    let info;
    if (!st) info = el('span', { class: 'dim' }, '还没有拉取');
    else if (st.ok) info = el('span', { class: 'ok' }, '正常 · ' + st.nodes + ' 个节点 · ' + ago(st.fetchedAt) + '更新');
    else info = el('span', { class: 'bad' }, '拉取失败：' + st.error + (st.nodes ? '（使用 ' + ago(st.fetchedAt) + '的 ' + st.nodes + ' 个节点）' : ''));
    const mon = S.monitor[s.id];
    sv.append(el('div', { class: 'card' },
      el('div', { class: 'row' },
        el('div', { class: 'grow' }, el('div', { class: 'name' }, s.name), el('code', { class: 'dim' }, maskUrl(s.url)), el('div', {}, info,
          st && st.protocols && st.protocols.length ? el('span', { class: 'dim' }, ' · ' + st.protocols.map(protoTitle).join('、')) : null),
          mon ? el('div', { class: 'bad' }, '检查发现问题：' + mon.reason + '（' + ago(mon.since) + '开始）') : null),
        s !== S.servers[0] ? el('button', { title: '排在前面的服务器，故障切换时优先使用', onclick: async () => { await call('server-up', { id: s.id }); await load(); } }, '上移') : null,
        el('button', { onclick: () => editServer(s) }, '修改'),
        el('button', { onclick: async () => { await call('server-refresh', { id: s.id }); await load(); toast('已刷新'); } }, '刷新'),
        el('button', { class: 'danger', onclick: async () => { if (confirm('删除服务器「' + s.name + '」？订阅里将不再有它的节点')) { await call('server-del', { id: s.id }); await load(); } } }, '删除'))));
  }

  const sb = $('subs');
  sb.replaceChildren();
  if (S.subs.length === 0) sb.append(el('div', { class: 'card dim' }, '还没有订阅，在下面添加。'));
  for (const sub of S.subs) {
    const base = S.base + '/s/' + sub.token;
    const desc = (sub.protocols ? sub.protocols.map(protoTitle).join('、') : '全部协议') + ' · ' +
      (sub.servers ? sub.servers.map((id) => (S.servers.find((x) => x.id === id) || { name: '?' }).name).join('、') : '全部服务器');
    const preview = el('div');
    sb.append(el('div', { class: 'card' },
      el('div', { class: 'row' },
        el('div', { class: 'grow' }, el('div', { class: 'name' }, sub.name), el('div', { class: 'dim' }, desc)),
        el('button', { onclick: () => subForm(sub) }, '修改'),
        el('button', { onclick: async () => {
          const r = await fetch('/admin/api/preview?id=' + encodeURIComponent(sub.id)).then((x) => x.json());
          preview.replaceChildren(r.nodes && r.nodes.length ? el('ul', { class: 'preview' }, r.nodes.map((n) => el('li', {}, n.name))) : el('div', { class: 'dim' }, '没有节点'));
        } }, '预览节点'),
        el('button', { onclick: async () => { if (confirm('重置「' + sub.name + '」的订阅地址？旧地址立即失效')) { await call('sub-token', { id: sub.id }); await load(); toast('已重置，请把新地址发给对方'); } } }, '重置地址'),
        el('button', { class: 'danger', onclick: async () => { if (confirm('删除订阅「' + sub.name + '」？对方将无法再更新订阅')) { await call('sub-del', { id: sub.id }); await load(); } } }, '删除')),
      el('div', { class: 'links' },
        el('div', { class: 'row' }, el('span', { class: 'dim', style: 'width:72px' }, '通用订阅'), el('code', { class: 'grow' }, base), el('button', { onclick: () => copy(base) }, '复制')),
        el('div', { class: 'row' }, el('span', { class: 'dim', style: 'width:72px' }, 'mihomo'), el('code', { class: 'grow' }, base + '/mihomo'), el('button', { onclick: () => copy(base + '/mihomo') }, '复制'))),
      preview));
  }
  subForm(null);
  notifyForm();
}

function notifyForm() {
  const n = S.notify;
  const chat = el('input', { type: 'text', placeholder: 'Chat ID', value: n.chatId });
  const on = el('input', { type: 'checkbox', checked: n.enabled });
  const found = el('div');
  const save = async () => { await call('notify-save', { enabled: on.checked, chatId: chat.value }); await load(); };
  $('notify').replaceChildren(
    n.tokenSet ? '' : el('div', { class: 'bad' }, '还没有设置机器人令牌：在 Worker 的「变量和机密」里添加机密 TELEGRAM_BOT_TOKEN。'),
    el('div', { class: 'dim' }, '每 5 分钟检查一次每台服务器的订阅和 TCP 端口，连续两次失败发 Telegram 通知，恢复后再发一条。查不了 Hysteria2（UDP），也发现不了在国内被墙。'),
    el('div', { class: 'row', style: 'margin-top:8px' },
      el('label', { class: 'chk' }, on, '开启通知'),
      el('div', { style: 'flex: 0 1 180px' }, chat),
      el('button', { class: 'primary', onclick: async () => { await save(); toast('已保存'); } }, '保存'),
      el('button', { onclick: async () => {
        const r = await call('notify-chats', {});
        found.replaceChildren(r.chats.length
          ? el('div', { class: 'row', style: 'margin-top:8px' }, el('span', { class: 'dim' }, '选择接收通知的人：'), r.chats.map((c) => el('button', { onclick: () => { chat.value = c.id; on.checked = true; toast('已填入，请点保存'); } }, c.name + (c.username ? ' @' + c.username : ''))))
          : el('div', { class: 'dim', style: 'margin-top:8px' }, '没有找到。先在 Telegram 里给机器人发一条消息，再点一次。'));
      } }, '查找 Chat ID'),
      el('button', { onclick: async () => { await save(); await call('notify-test', {}); toast('已发送，请看 Telegram'); } }, '发送测试通知'),
      el('button', { onclick: async () => {
        toast('正在检查…');
        const r = await call('check', {});
        found.replaceChildren(...r.results.map((x) => el('div', { class: x.problems.length ? 'bad' : 'ok' }, x.name + '：' + (x.problems.join('；') || '正常'))));
      } }, '立即检查')),
    found);
}

function editServer(s) {
  const name = prompt('服务器名称', s.name);
  if (name === null) return;
  const url = prompt('JSON 订阅地址', s.url);
  if (url === null) return;
  call('server-update', { id: s.id, name, url }).then(load);
}

function checks(items, selected, prefix) {
  return items.map(([id, title]) => el('label', { class: 'chk' }, el('input', { type: 'checkbox', value: id, 'data-group': prefix, checked: !selected || selected.includes(id) }), title));
}

function subForm(sub) {
  const f = $('subForm');
  const name = el('input', { type: 'text', placeholder: '名称，例如 小王', value: sub ? sub.name : '' });
  const protos = checks(S.protocols, sub ? sub.protocols : null, 'p');
  const servers = checks(S.servers.map((s) => [s.id, s.name]), sub ? sub.servers : null, 's');
  const picked = (group, all) => {
    const boxes = [...f.querySelectorAll('input[data-group="' + group + '"]')];
    const vals = boxes.filter((b) => b.checked).map((b) => b.value);
    return vals.length === boxes.length && all ? null : vals;
  };
  const submit = async () => {
    const body = { name: name.value, protocols: picked('p', true), servers: picked('s', true) };
    if (sub) body.id = sub.id;
    await call(sub ? 'sub-update' : 'sub-add', body);
    await load();
    toast(sub ? '已保存' : '已添加');
  };
  f.replaceChildren(
    el('div', { class: 'name' }, sub ? '修改订阅：' + sub.name : '添加订阅'),
    el('div', { style: 'margin:8px 0' }, name),
    el('div', {}, el('span', { class: 'dim' }, '协议：'), protos),
    el('div', {}, el('span', { class: 'dim' }, '服务器：'), servers.length ? servers : el('span', { class: 'dim' }, '先添加服务器')),
    el('div', { class: 'dim', style: 'margin:4px 0 8px' }, '全部勾选时，以后新加的服务器和协议也会自动包含。'),
    el('div', { class: 'row' }, el('button', { class: 'primary', onclick: submit }, sub ? '保存' : '添加订阅'), sub ? el('button', { onclick: () => subForm(null) }, '取消') : null));
}

$('srvAdd').addEventListener('click', async () => {
  await call('server-add', { name: $('srvName').value, url: $('srvUrl').value.trim() });
  $('srvName').value = ''; $('srvUrl').value = '';
  await load();
  const last = S.servers[S.servers.length - 1];
  if (last) { await call('server-refresh', { id: last.id }); await load(); }
  toast('已添加');
});
$('srvRefresh').addEventListener('click', async () => { await call('server-refresh', {}); await load(); toast('已刷新'); });
load();
</script>
</body>
</html>`;
