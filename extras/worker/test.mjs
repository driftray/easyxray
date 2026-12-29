// worker.js 的本地测试：用内存模拟 D1 和各服务器的 JSON 订阅，不需要 Cloudflare 账号
// 用法：node extras/worker/test.mjs [easyxray 生成的 JSON 订阅文件]
// 给了文件时，用它当第一台服务器的数据（检验与 easyxray 实际输出的兼容性）
import { readFileSync } from 'node:fs';
import worker from './worker.js';
import { MemD1 } from './dev.mjs';

let pass = 0;
let fail = 0;
function check(name, cond) {
  if (cond) {
    pass++;
    console.log('  ok    ' + name);
  } else {
    fail++;
    console.log('  FAIL  ' + name);
  }
}

function sampleNodes(user, host) {
  const mk = (protocol, label, link, extra) => ({
    protocol,
    title: label,
    name: user + '_' + label,
    label,
    link: link + '#' + encodeURIComponent(user + '_' + label),
    mihomo: '  - name: "' + user + '_' + label + '"\n    type: ' + extra + '\n    server: ' + host + '\n    port: 443',
  });
  return {
    format: 'easyxray-nodes',
    version: 1,
    generator: 'easyxray test',
    nodes: [
      mk('reality-vision', 'Reality-Vision', 'vless://u@' + host + ':443?security=reality&type=tcp', 'vless'),
      mk('hysteria2', 'Hysteria2', 'hysteria2://u@' + host + ':16390?sni=' + host, 'hysteria2'),
      mk('xhttp-tls', 'XHTTP-TLS', 'vless://u@' + host + ':8001?security=tls&type=xhttp', 'vless'),
    ],
  };
}

// --nodes 文件...：只检查 Worker 是否接受这些由 easyxray 实际生成的节点（tests/smoke.sh 使用）
const nodesOnly = process.argv[2] === '--nodes';
const sampleFile = nodesOnly ? '' : process.argv[2];
// 换成测试用的域名，和订阅地址一致
function readSample(file) {
  const raw = readFileSync(file, 'utf8');
  const host = JSON.parse(raw).nodes[0].link.match(/@([^:]+):/)[1];
  return JSON.parse(raw.replaceAll(host, 'a.example.com'));
}
const servers = {
  ['https://a.example.com/s/' + 'a'.repeat(32) + '/json']: sampleFile ? readSample(sampleFile) : sampleNodes('share', 'a.example.com'),
  ['https://b.example.com/s/' + 'b'.repeat(32) + '/json']: sampleNodes('share', 'b.example.com'),
};
const down = new Set();
const woken = []; // 收到唤醒请求的地址
const sites = []; // 检查过的网站
let badSite = '';
let fetches = 0;
const sent = []; // 发出的 Telegram 消息
let telegramDown = false;
let latestRelease = '1.0.0';
let latestXray = '26.11.9';
let latestWorker = '';
let accessJwks = [];
let certFetches = 0;
globalThis.fetch = async (url, opts) => {
  fetches++;
  const u = String(url);
  if (u.startsWith('https://api.telegram.org/bot')) {
    if (telegramDown) throw new Error('connect failed ' + u);
    if (u.endsWith('/getUpdates')) return Response.json({ ok: true, result: [{ message: { chat: { id: 42, first_name: '小', last_name: '明' } } }] });
    sent.push(JSON.parse(opts.body));
    return Response.json({ ok: true, result: {} });
  }
  if (u.startsWith('https://raw.githubusercontent.com/')) return latestWorker ? new Response(latestWorker) : new Response('404: Not Found', { status: 404 });
  if (u.startsWith('https://github.com/XTLS/Xray-core/')) return new Response(null, { status: 302, headers: { Location: 'https://github.com/XTLS/Xray-core/releases/tag/v' + latestXray } });
  if (u.startsWith('https://github.com/')) return new Response(null, { status: 302, headers: { Location: 'https://github.com/driftray/easyxray/releases/tag/v' + latestRelease } });
  if (u === 'https://team.cloudflareaccess.com/cdn-cgi/access/certs') {
    certFetches++;
    return Response.json({ keys: accessJwks });
  }
  if (u.endsWith('/wake')) {
    woken.push(u);
    return new Response('ok');
  }
  if (u.endsWith('.example.com/')) {
    sites.push(u);
    return new Response('', { status: badSite === u ? 502 : 200 });
  }
  if (down.has(u)) throw new Error('connect failed');
  if (!servers[u]) return new Response('nope', { status: 404 });
  return new Response(JSON.stringify(servers[u]), { headers: { 'Content-Type': 'application/json' } });
};

const closedTcp = new Set(); // 连不上的「主机:端口」
const tcpTried = [];
const TEST_CONNECT = ({ hostname, port }) => {
  tcpTried.push(hostname + ':' + port);
  const opened = closedTcp.has(hostname + ':' + port) ? Promise.reject(new Error('refused')) : Promise.resolve({});
  return { opened, closed: Promise.resolve(), close: async () => {} };
};
const [ua, ub] = Object.keys(servers);
// 早期版本保存在 KV 里的配置：两台服务器、三个共用订阅
const legacy = {
  servers: [{ id: 'aaaaaaaa', name: '日本', url: ua }, { id: 'bbbbbbbb', name: '美国', url: ub }],
  subs: [
    { id: 's1', name: '小王', token: '1'.repeat(32), protocols: ['reality-vision'], servers: null },
    { id: 's2', name: '我', token: '2'.repeat(32), protocols: null, servers: null },
    { id: 's3', name: '只要美国', token: '3'.repeat(32), protocols: null, servers: ['bbbbbbbb'] },
  ],
  notify: { enabled: false, chatId: '7' },
};
const kvReads = [];
const EZX = { get: async (k) => (kvReads.push(k), k === 'config' ? JSON.stringify(legacy) : null) };
const env = { EZX, DB: new MemD1(), ADMIN_PASSWORD: 'test-password', TEST_CONNECT };
const readConfig = () => JSON.parse(env.DB.sql.prepare("SELECT value FROM settings WHERE key = 'config'").get().value);
const editConfig = (f) => {
  const c = readConfig();
  f(c);
  env.DB.sql.prepare("UPDATE settings SET value = ? WHERE key = 'config'").run(JSON.stringify(c));
};
let seq = 0;
const addLegacyServer = (name, url) => editConfig((c) => c.servers.push({ id: 'old' + ++seq, name, url }));
const addLegacySub = (name, protocols) => editConfig((c) => c.subs.push({ id: 'sub' + ++seq, name, token: String(seq).padStart(32, 'e'), protocols, servers: null }));
const background = []; // waitUntil 里的后台任务
const ctx = { waitUntil: (p) => background.push(p) };
const ORIGIN = 'https://sub.example.com';
const auth = 'Basic ' + btoa('admin:test-password');
const req = (path, opts = {}) => worker.fetch(new Request(ORIGIN + path, opts), env, ctx);
const post = (action, body, headers = {}) =>
  req('/admin/api/' + action, {
    method: 'POST',
    headers: { Authorization: auth, 'Content-Type': 'application/json', 'X-Requested-With': 'easyxray', ...headers },
    body: JSON.stringify(body),
  });
const getState = async () => (await req('/admin/api/state', { headers: { Authorization: auth } })).json();
const decode = (b64) => new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));

if (nodesOnly) {
  const post = async (path, headers, body) => (await req(path, { method: 'POST', headers, body: JSON.stringify(body) })).json();
  const admin = { Authorization: 'Basic ' + btoa('admin:test-password'), 'X-Requested-With': 'easyxray' };
  for (const [i, file] of process.argv.slice(3).entries()) {
    const { nodes } = JSON.parse(readFileSync(file, 'utf8'));
    const host = nodes[0].link.match(/@([^:]+):/)[1];
    const ip = /^[\d.]+$/.test(host);
    const { id } = await post('/admin/api/server-add', admin, { name: 's' + i });
    const { key } = await post('/admin/api/agent-key', admin, { id });
    const r = await post('/agent/sync', { Authorization: 'Bearer ' + key }, { version: '1.2.1', wake: ip ? '' : 'https://' + host + '/s/' + 'a'.repeat(32) + '/wake', address: ip ? host : '', users: [{ email: 'a@xray.fake', nodes }], conflicts: [] });
    check(file.split('/').pop() + '：' + nodes.length + ' 个节点' + (r.error ? '，' + r.error : ''), r.ok === true && nodes.length > 0);
  }
  process.exit(fail === 0 && pass > 0 ? 0 : 1);
}

console.log('认证');
check('未登录访问管理页返回 401', (await req('/admin')).status === 401);
check('密码错误返回 401', (await req('/admin', { headers: { Authorization: 'Basic ' + btoa('admin:wrong') } })).status === 401);
check('用户名不是 admin 返回 401', (await req('/admin', { headers: { Authorization: 'Basic ' + btoa('root:test-password') } })).status === 401 && (await req('/admin', { headers: { Authorization: 'Basic ' + btoa('test-password') } })).status === 401);
const page = await req('/admin', { headers: { Authorization: auth } });
check('密码正确能打开管理页', page.status === 200 && (await page.text()).includes('easyxray 管理'));
check('管理页禁止被嵌入', page.headers.get('X-Frame-Options') === 'DENY');
check('不带 X-Requested-With 的 POST 被拒绝', (await post('server-add', { name: 'x', url: 'https://x' }, { 'X-Requested-With': '' })).status === 403);
check('没设密码时管理页关闭', (await worker.fetch(new Request(ORIGIN + '/admin'), { DB: env.DB }, ctx)).status === 503);
check('没有绑定 D1 时管理页关闭，订阅返回 404', (await worker.fetch(new Request(ORIGIN + '/admin'), { ADMIN_PASSWORD: 'x' }, ctx)).status === 503 && (await worker.fetch(new Request(ORIGIN + '/s/' + '1'.repeat(32)), {}, ctx)).status === 404);
check('其他路径返回 404', (await req('/')).status === 404);

console.log('服务器');
let st = await getState();
const [ja, us] = st.servers;
check('早期版本的配置从 KV 搬到 D1', st.servers.length === 2 && st.subs.length === 3 && st.notify.chatId === '7' && readConfig().servers[0].url === ua);
const reads = kvReads.length;
await worker.fetch(new Request(ORIGIN + '/admin/api/state', { headers: { Authorization: auth } }), { ...env, EZX: undefined }, ctx);
await getState();
check('搬完后不再读 KV', kvReads.length === reads);
check('添加服务器只要名称', (await (await post('server-add', { name: '韩国' })).json()).id.length === 8);
check('同名拒绝', (await post('server-add', { name: '日本' })).status === 400);
st = await getState();
const korea = st.servers[2];
check('没接入的服务器没有地址，不影响共用订阅', !korea.url && st.status[korea.id] === null && (await req('/s/' + '2'.repeat(32))).status === 200);
check('不能给新服务器设置共用节点的地址', (await post('server-update', { id: korea.id, name: '韩国', url: ub })).status === 200 && !(await getState()).servers[2].url);
check('共用节点的地址格式不对时拒绝', (await post('server-update', { id: ja.id, name: '日本', url: 'http://a.example.com/s/123/json' })).status === 400);
await post('server-del', { id: korea.id });
const refresh = await (await post('server-refresh', {})).json();
check('刷新后两台都拉取成功', refresh.results.every((r) => r.ok && r.nodes > 0));
st = await getState();
check('状态里有节点数和协议', st.status[ja.id].ok && st.status[ja.id].nodes > 0 && st.status[us.id].protocols.includes('hysteria2'));

console.log('订阅');
check('不能再新建共用订阅', (await post('sub-add', { name: '小王', protocols: null, servers: null })).status === 400);
check('至少选一个协议', (await post('sub-update', { id: 's1', name: '小王', protocols: [], servers: null })).status === 400);
st = await getState();
const [wang, me, onlyUs] = st.subs;

const allLinks = decode(await (await req('/s/' + me.token)).text()).trim().split('\n');
const totalNodes = st.status[ja.id].nodes + st.status[us.id].nodes;
check('全部协议的订阅包含两台的所有节点', allLinks.length === totalNodes);
const names = allLinks.map((l) => decodeURIComponent(l.slice(l.indexOf('#') + 1)));
check('节点名改成「服务器名_协议」', names.includes('日本_Reality-Vision') && names.includes('美国_Hysteria2') && names.every((n) => /^(日本|美国)_/.test(n)));
check('链接只改了名字', allLinks.some((l) => l.startsWith('vless://u@b.example.com:443?security=reality&type=tcp#')));

const wangLinks = decode(await (await req('/s/' + wang.token)).text()).trim().split('\n');
check('只给 Reality 的订阅：每台一个 Reality 节点', wangLinks.length === 2 && wangLinks.every((l) => decodeURIComponent(l).includes('_Reality-Vision')));
const usLinks = decode(await (await req('/s/' + onlyUs.token)).text()).trim().split('\n');
check('只给美国的订阅只有美国的节点', usLinks.length === st.status[us.id].nodes && usLinks.every((l) => decodeURIComponent(l).includes('#美国_')));

const mres = await req('/s/' + me.token + '/mihomo');
const yaml = await mres.text();
check('mihomo 订阅可以下载，文件名是订阅名', mres.status === 200 && mres.headers.get('Content-Disposition').includes(encodeURIComponent('我') + '.yaml'));
check('mihomo 节点改了名字', yaml.includes('  - name: "日本_Reality-Vision"') && !yaml.includes('share_'));
check('mihomo 有节点选择和自动选择组', yaml.includes('  - name: "节点选择"') && yaml.includes('type: url-test') && yaml.includes('  - MATCH,节点选择'));
const groups = Object.fromEntries(
  yaml.slice(yaml.indexOf('proxy-groups:')).split(/^  - name: /m).slice(1).map((g) => [JSON.parse(g.split('\n')[0]), (g.match(/^ {6}- (".*")$/gm) || []).map((x) => JSON.parse(x.trim().slice(2)))]),
);
check('自动选择和故障切换包含所有节点', groups['自动选择'].length === totalNodes && groups['故障切换'].length === totalNodes && yaml.includes('type: fallback'));
check('每台服务器一个自动选择组', groups['日本_自动选择'].every((n) => n.startsWith('日本_')) && groups['美国_自动选择'].length === st.status[us.id].nodes);
check('节点选择默认自动选择，可以选各个组和所有节点', groups['节点选择'][0] === '自动选择' && groups['节点选择'].length === totalNodes + 4 && groups['节点选择'].every((n) => groups[n] || yaml.includes('  - name: ' + JSON.stringify(n))));
check('故障切换按服务器顺序', groups['故障切换'][0].startsWith('日本_') && groups['故障切换'].at(-1).startsWith('美国_'));
check('只有一台服务器时不加服务器组', !(await (await req('/s/' + onlyUs.token + '/mihomo')).text()).includes('美国_自动选择'));
await post('server-up', { id: us.id });
check('上移服务器后顺序改变', (await getState()).servers[0].id === us.id);
await post('server-up', { id: ja.id });
check('不存在的令牌返回 404', (await req('/s/' + '0'.repeat(32))).status === 404);

console.log('缓存与故障');
const before = fetches;
await req('/s/' + me.token);
check('30 分钟内不重复拉取', fetches === before);
down.add(ub);
const r = await (await post('server-refresh', { id: us.id })).json();
check('美国拉取失败时报告错误', !r.results[0].ok && r.results[0].error);
const stale = decode(await (await req('/s/' + me.token)).text()).trim().split('\n');
check('拉取失败时沿用上次的节点', stale.length === totalNodes);
st = await getState();
check('状态显示失败原因，节点数保留', !st.status[us.id].ok && st.status[us.id].nodes > 0);
const f2 = fetches;
await req('/s/' + me.token);
check('失败后 5 分钟内不再重试', fetches === f2);
down.delete(ub);

console.log('修改与删除');
const oldToken = wang.token;
await post('sub-token', { id: wang.id });
st = await getState();
check('重置地址后旧地址失效、新地址可用', (await req('/s/' + oldToken)).status === 404 && (await req('/s/' + st.subs[0].token)).status === 200);
await post('sub-update', { id: wang.id, name: '小王', protocols: ['reality-vision', 'hysteria2'], servers: null });
check('修改协议后生效', decode(await (await req('/s/' + st.subs[0].token)).text()).trim().split('\n').length === 4);
await post('server-del', { id: us.id });
st = await getState();
check('删除服务器后订阅里没有它，只选它的订阅变成没有服务器', st.servers.length === 1 && st.subs[2].servers.length === 0);
check('没有节点时返回 503（客户端保留原有节点）', (await req('/s/' + st.subs[2].token)).status === 503);
const preview = await (await req('/admin/api/preview?id=' + me.id, { headers: { Authorization: auth } })).json();
check('预览列出节点名', preview.nodes.length === st.status[ja.id].nodes && preview.nodes[0].name.startsWith('日本_'));

console.log('掉线通知');
const cron = () => worker.scheduled({}, env, ctx);
check('没有机器人令牌时不能开启', (await post('notify-save', { enabled: true, chatId: '42' })).status === 400);
env.TELEGRAM_BOT_TOKEN = '1:secret';
check('Chat ID 格式不对时拒绝', (await post('notify-save', { enabled: true, chatId: 'abc' })).status === 400);
check('能查到给机器人发过消息的人', (await (await post('notify-chats', {})).json()).chats[0].name === '小 明');
addLegacyServer('美国', ub);
await post('server-refresh', {});
check('保存通知设置', (await post('notify-save', { enabled: true, chatId: '42' })).status === 200);
st = await getState();
const usId = st.servers[1].id;
const usHost = new URL(st.servers[1].url).hostname + '（美国）';
check('状态里不返回机器人令牌', st.notify.enabled && st.notify.tokenSet && !JSON.stringify(st).includes('secret'));
check('测试通知', (await post('notify-test', {})).status === 200 && sent.length === 1 && sent[0].chat_id === '42');
sent.length = 0;
tcpTried.length = 0;
const puts = env.DB.writes;
await cron();
await cron();
check('一切正常时不通知、不写数据库', sent.length === 0 && env.DB.writes === puts);
check('检查 TCP 端口，不检查 Hysteria2', tcpTried.includes('b.example.com:8001') && !tcpTried.includes('b.example.com:16390'));
down.add(ub);
const w0 = env.DB.writes;
const now = await (await post('check', {})).json();
check('立即检查能报告问题，不改变状态', now.results[0].problems.length === 0 && now.results[1].problems.length === 1 && env.DB.writes === w0);
await cron();
check('第一次失败不通知', sent.length === 0);
await cron();
check('连续两次失败发一条通知', sent.length === 1 && sent[0].text.startsWith('🔴 ' + usHost + ' 有问题') && sent[0].text.includes('connect failed'));
check('管理页能看到问题', (await getState()).monitor[usId].alerted);
const puts2 = env.DB.writes;
await cron();
await cron();
check('持续故障不重复通知、不写数据库', sent.length === 1 && env.DB.writes === puts2);
down.delete(ub);
await cron();
check('恢复后发一条通知并清除状态', sent.length === 2 && sent[1].text.startsWith('🟢 ' + usHost + ' 已恢复') && !(await getState()).monitor[usId]);
closedTcp.add('b.example.com:8001');
await cron();
closedTcp.clear();
await cron();
check('只失败一次就恢复时不通知', sent.length === 2 && !(await getState()).monitor[usId]);
closedTcp.add('b.example.com:8001');
telegramDown = true;
const log = console.error;
const errors = [];
console.error = (m) => errors.push(m);
await cron();
await cron();
console.error = log;
check('发送失败的日志不含机器人令牌', errors.length === 1 && !errors[0].includes('secret'));
telegramDown = false;
await cron();
check('Telegram 恢复后补发端口通知', sent.length === 3 && sent[2].text.includes('端口连不上：8001'));
await post('server-del', { id: usId });
await cron();
check('删除服务器后清除它的状态', !(await getState()).monitor[usId] && sent.length === 4 && sent[3].text.includes(usHost + ' 已从管理页面删除'));

console.log('用户与服务器同步');
check('密钥不对时同步接口返回 401', (await req('/agent/ping', { headers: { Authorization: 'Bearer ' + 'a'.repeat(64) } })).status === 401);
addLegacyServer('美国', ub);
st = await getState();
const [jid, uid] = st.servers.map((s) => s.id);
check('开始时用户列表为空', st.users.length === 0);
const jkey = (await (await post('agent-key', { id: jid })).json()).key;
const ukey = (await (await post('agent-key', { id: uid })).json()).key;
check('接入密钥是 64 位十六进制，数据库里只存摘要', /^[0-9a-f]{64}$/.test(jkey) && !JSON.stringify(env.DB.sql.prepare('SELECT * FROM agents').all()).includes(jkey));
const agentCall = (path, key, body) => req(path, { method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + key }, body: body && JSON.stringify(body) });
check('密钥正确时 ping 成功，错误时返回 401', (await agentCall('/agent/ping', jkey)).status === 200 && (await agentCall('/agent/ping', 'f'.repeat(64))).status === 401);
check('管理密码不能用于同步接口', (await req('/agent/ping', { headers: { Authorization: auth } })).status === 401);
const wakeA = 'https://a.example.com/s/' + 'c'.repeat(32) + '/wake';
const wakeB = 'https://b.example.com/s/' + 'd'.repeat(32) + '/wake';
// 模拟一台服务器：照名单增删后再上报，返回最后收到的名单
const machine = { [jkey]: [], [ukey]: [] };
const hosts = { [jkey]: ['a.example.com', wakeA], [ukey]: ['b.example.com', wakeB] };
const report = async (key, extra = {}) =>
  (await agentCall('/agent/sync', key, { version: '0.9.4', wake: hosts[key][1], users: machine[key].map((e) => ({ email: e, nodes: sampleNodes(e.split('@')[0], hosts[key][0]).nodes })), conflicts: [], ...extra })).json();
const syncAgent = async (key) => {
  machine[key] = (await report(key)).users;
  return (await report(key)).users;
};
const settle = async () => {
  await Promise.all(background.splice(0));
  return woken.splice(0);
};
await syncAgent(jkey);
await syncAgent(ukey);
st = await getState();
check('接入后显示已同步', st.agents[jid].joined && !st.agents[jid].pending && st.agents[jid].version === '0.9.4');
check('用户名只能是英文', (await post('user-add', { name: '小王', servers: [jid] })).status === 400);
check('至少选一台接入的服务器', (await post('user-add', { name: 'wang', servers: [] })).status === 400 && (await post('user-add', { name: 'wang', servers: ['nope'] })).status === 400);
check('添加用户', (await post('user-add', { name: 'Wang', note: '小王', protocols: null, servers: [jid, uid] })).status === 200);
check('添加后唤醒两台服务器，请求里没有用户信息', (await settle()).sort().join() === [wakeA, wakeB].join());
st = await getState();
let wangU = st.users[0];
check('用户名转成小写，令牌 32 位', wangU.name === 'wang' && wangU.note === '小王' && /^[0-9a-f]{32}$/.test(wangU.token));
check('同步前显示等待同步，订阅暂无节点', st.agents[jid].pending && (await req('/s/' + wangU.token)).status === 503);
check('同名用户被拒绝', (await post('user-add', { name: 'wang', servers: [jid] })).status === 400);
check('服务器取回的名单带 @xray.fake', (await syncAgent(jkey)).join() === 'wang@xray.fake');
await syncAgent(ukey);
st = await getState();
check('两台都同步后状态正常', !st.agents[jid].pending && !st.agents[uid].pending);
const userLinks = async () => decode(await (await req('/s/' + wangU.token)).text()).trim().split('\n').map((l) => decodeURIComponent(l.slice(l.indexOf('#') + 1)));
let list = await userLinks();
check('用户订阅合并两台的节点，名字不含用户名', list.length === 6 && list.includes('日本_Hysteria2') && list.includes('美国_XHTTP-TLS'));
const my = await req('/s/' + wangU.token + '/mihomo');
check('用户的 mihomo 订阅，文件名用备注', my.headers.get('Content-Disposition').includes(encodeURIComponent('小王')) && (await my.text()).includes('日本_自动选择'));
check('用户可以预览节点', (await (await req('/admin/api/preview?id=' + wangU.id, { headers: { Authorization: auth } })).json()).nodes.length === 6);
const w = env.DB.writes;
await report(jkey);
check('没有变化时只更新联系时间', env.DB.writes === w + 1);
await cron();
check('都已同步时定时任务不唤醒', (await settle()).length === 0);
await post('user-update', { id: wangU.id, note: '小王', protocols: ['reality-vision'], servers: [uid] });
check('取消一台服务器时只唤醒这一台', (await settle()).join() === wakeA);
check('协议和服务器限制立即生效', (await userLinks()).join() === '美国_Reality-Vision');
await cron();
check('没有同步的服务器由定时任务再次唤醒', (await settle()).join() === wakeA);
check('同步后服务器上不再有这个用户', (await syncAgent(jkey)).length === 0 && !(await getState()).agents[jid].pending);
await post('user-enable', { id: wangU.id, enabled: false });
check('停用后订阅返回 403，并唤醒服务器', (await req('/s/' + wangU.token)).status === 403 && (await settle()).join() === wakeB);
check('停用后名单里没有这个用户', (await syncAgent(ukey)).length === 0);
await post('user-enable', { id: wangU.id, enabled: true });
await settle();
await syncAgent(ukey);
check('启用后恢复，订阅地址不变', (await userLinks()).length === 1);
await post('user-token', { id: wangU.id });
check('重置地址后旧地址失效', (await req('/s/' + wangU.token)).status === 404);
await post('user-add', { name: 'local', servers: [jid] });
await settle();
await report(jkey, { conflicts: ['local@xray.fake'] });
st = await getState();
check('与本机用户重名时显示冲突，不一直重试', st.agents[jid].conflicts.join() === 'local' && !st.agents[jid].pending);
await report(jkey, { wake: 'https://a.example.com/other' });
await post('users-sync', {});
check('唤醒地址格式不对时不使用', (await settle()).join() === wakeB);
check('上报格式不对时拒绝', (await agentCall('/agent/sync', jkey, { users: 'x' })).status === 400);
const newKey = (await (await post('agent-key', { id: jid })).json()).key;
check('重新生成密钥后旧密钥失效', (await agentCall('/agent/ping', jkey)).status === 401 && (await agentCall('/agent/ping', newKey)).status === 200);
await post('user-del', { id: wangU.id });
check('删除用户后唤醒服务器', (await settle()).join() === wakeB && (await syncAgent(ukey)).length === 0);
await post('server-del', { id: uid });
check('删除服务器后它的密钥失效', (await agentCall('/agent/ping', ukey)).status === 401);

console.log('用量、到期与订阅转换');
const realNow = Date.now;
let clock = Date.parse('2026-12-30T15:00:00Z'); // 北京时间 12-30 23:00
Date.now = () => clock;
const GB = 1024 ** 3;
const userNamed = async (n) => (await getState()).users.find((u) => u.name === n);
await post('user-del', { id: (await userNamed('local')).id });
const kkey = newKey; // 还接入着的「日本」
machine[kkey] = [];
hosts[kkey] = hosts[jkey];
await post('user-add', { name: 'chen', note: '小陈', servers: [jid] });
await settle();
await syncAgent(kkey);
const use = (up, down, epoch = 'e1') => report(kkey, { usage: { 'chen@xray.fake': { epoch, up, down }, 'nobody@xray.fake': { epoch, up: 5, down: 5 } } });
await use(1 * GB, 2 * GB);
let cu = (await userNamed('chen')).usage;
check('首次上报计入今天、本月和累计', cu.today === 3 * GB && cu.month === 3 * GB && cu.total === 3 * GB && cu.servers[jid].total === 3 * GB && cu.usedAt === clock);
const w2 = env.DB.writes;
await use(1 * GB, 2 * GB);
check('重复上报不重复计算，也不多写', (await userNamed('chen')).usage.total === 3 * GB && env.DB.writes === w2 + 1);
await use(1 * GB, 4 * GB);
check('只加新增的部分', (await userNamed('chen')).usage.total === 5 * GB);
clock += 2 * 3600 * 1000; // 12-31 01:00
await use(2 * GB, 4 * GB);
cu = (await userNamed('chen')).usage;
check('过了北京时间零点算到新的一天', cu.today === 1 * GB && cu.month === 6 * GB);
await use(0.5 * GB, 0, 'e2');
check('服务器计数重新开始时累计值继续增加', (await userNamed('chen')).usage.total === 6.5 * GB);
await use(-1, 'x');
await report(kkey, { usage: 'bad' });
check('不正常的用量数据被忽略', (await userNamed('chen')).usage.total === 6.5 * GB);
const info = (await req('/s/' + (await userNamed('chen')).token)).headers.get('subscription-userinfo');
check('订阅带本月用量，不限期时没有到期时间', info === 'upload=' + 2.5 * GB + '; download=' + 4 * GB + '; total=0');
const asRocket = async (token, tail = '') => req('/s/' + token + tail, { headers: { 'User-Agent': 'Shadowrocket/3488 CFNetwork/3896.200.61 Darwin/27.2.0 arm64' } });
const rocketLines = async (token) => Buffer.from(await (await asRocket(token)).text(), 'base64').toString('utf8').trimEnd().split('\n');
{
  const token = (await userNamed('chen')).token;
  const plain = Buffer.from(await (await req('/s/' + token)).text(), 'base64').toString('utf8').trimEnd().split('\n');
  const lines = await rocketLines(token);
  check('Shadowrocket 的用量写成文字，节点不变', lines[0] === 'STATUS=本月已用 6.50 GB' && lines.slice(1).join() === plain.join() && !plain.some((l) => l.startsWith('STATUS=')));
  check('Shadowrocket 不再带原始字节数，mihomo 订阅仍然带', (await asRocket(token)).headers.get('subscription-userinfo') === null && (await asRocket(token, '/mihomo')).headers.get('subscription-userinfo') === info);
}
clock += 24 * 3600 * 1000; // 2027-01-01 01:00
cu = (await userNamed('chen')).usage;
check('新的一月从零开始，累计不变', cu.month === 0 && cu.total === 6.5 * GB);

const chen = await userNamed('chen');
const setExpiry = (expires) => post('user-update', { id: chen.id, note: '小陈', protocols: null, servers: [jid], expires });
check('到期日格式不对时拒绝', (await setExpiry('2027-02-30')).status === 400 && (await setExpiry('abc')).status === 400);
await setExpiry('2027-01-10');
await settle();
check('到期时间是当天结束（北京时间）', (await userNamed('chen')).expires === '2027-01-10' && (await userNamed('chen')).expiresAt === Date.parse('2027-01-10T16:00:00Z'));
check('订阅带到期时间', (await req('/s/' + chen.token)).headers.get('subscription-userinfo').endsWith('expire=' + Date.parse('2027-01-10T16:00:00Z') / 1000));
check('Shadowrocket 显示用量和到期日', (await rocketLines(chen.token))[0] === 'STATUS=本月已用 0.0 MB，到期日 2027-01-10');
await syncAgent(kkey); // 快进时间后服务器照常同步
sent.length = 0;
await cron();
check('离到期还早时不提醒', sent.length === 0);
clock = Date.parse('2027-01-08T00:00:00Z');
await syncAgent(kkey);
await cron();
await cron();
check('到期前 3 天提醒一次', sent.length === 1 && sent[0].text.includes('小陈（chen） 将在 2027-01-10 到期'));
clock = Date.parse('2027-01-10T15:59:00Z');
await syncAgent(kkey);
check('到期当天还能用', (await req('/s/' + chen.token)).status === 200);
clock = Date.parse('2027-01-10T16:01:00Z');
await settle();
await cron();
await cron();
check('到期后提醒一次，并唤醒服务器删除用户', sent.length === 2 && sent[1].text.includes('已到期') && woken.splice(0).includes(wakeA));
check('到期后订阅返回 403，名单里没有这个用户', (await req('/s/' + chen.token)).status === 403 && (await syncAgent(kkey)).length === 0 && !(await getState()).agents[jid].pending);
await setExpiry('2027-02-10');
check('延长到期日后唤醒服务器重新建用户', (await settle()).join() === wakeA && (await syncAgent(kkey)).join() === 'chen@xray.fake' && (await req('/s/' + chen.token)).status === 200);
await cron();
check('延长后重新计算提醒', sent.length === 2);
await setExpiry('');
check('可以改回不限期', (await userNamed('chen')).expires === '' && (await userNamed('chen')).expiresAt === 0);

await settle();
addLegacySub('朋友', ['reality-vision', 'hysteria2']);
const friend = (await getState()).subs.find((s) => s.name === '朋友');
const linksOf = async (tk) => decode(await (await req('/s/' + tk)).text()).trim().split('\n');
const shared = await linksOf(friend.token);
check('转换时用户名也要合法且不重名', (await post('user-from-sub', { id: friend.id, name: '朋友' })).status === 400 && (await post('user-from-sub', { id: friend.id, name: 'chen' })).status === 400);
addLegacyServer('美国', ub);
check('有服务器没接入时不能转换，并说明是哪台', (await (await post('user-from-sub', { id: friend.id, name: 'friend' })).json()).error.includes('美国'));
await post('server-del', { id: (await getState()).servers.find((s) => s.name === '美国').id });
await post('user-from-sub', { id: friend.id, name: 'friend' });
check('转换后唤醒服务器', (await settle()).join() === wakeA);
check('建好之前原地址继续用共用节点', (await linksOf(friend.token)).join() === shared.join() && (await getState()).subs.some((s) => s.convert));
check('转换中不能修改或重置', (await post('sub-token', { id: friend.id })).status === 400);
// 用不同的凭据，分清两种节点
const own = { email: 'friend@xray.fake', nodes: sampleNodes('friend', 'a.example.com').nodes.map((n) => ({ ...n, link: n.link.replace('://u@', '://own@') })) };
await report(kkey, { users: [own, { email: 'chen@xray.fake', nodes: [] }] });
const after = await linksOf(friend.token);
check('建好之后同一个地址换成独立凭据，协议限制不变', after.length === 2 && after.every((l) => l.includes('://own@')));
st = await getState();
check('转换完成后从共用订阅里移走，用户沿用原地址', !st.subs.some((s) => s.name === '朋友') && st.users.find((u) => u.name === 'friend').token === friend.token && (await linksOf(friend.token)).length === 2);
addLegacySub('临时', null);
const tmp = (await getState()).subs.find((s) => s.name === '临时');
await post('user-from-sub', { id: tmp.id, name: 'tmp' });
await post('user-del', { id: (await userNamed('tmp')).id });
check('没转换完就删除用户时，恢复成普通的共用订阅', !(await getState()).subs.find((s) => s.name === '临时').convert && (await req('/s/' + tmp.token)).status === 200);
await post('user-del', { id: chen.id });
await post('user-add', { name: 'chen', servers: [jid] });
await use(1 * GB, 0, 'e2');
check('删除后重建同名用户，不算以前的用量', (await userNamed('chen')).usage.total === 0.5 * GB);
clock += 500 * 24 * 3600 * 1000;
await cron();
check('很久以前的每日用量会清理，累计保留', env.DB.sql.prepare('SELECT COUNT(*) AS n FROM usage_daily').get().n === 0 && (await userNamed('chen')).usage.total === 0.5 * GB);
Date.now = realNow;

console.log('共用账户的用量、接入后的检查');
{
  const d = new MemD1();
  const cfg = { servers: [{ id: 'x1', name: '旧', url: ua }], subs: [{ id: 's', name: '共用', token: '9'.repeat(32), protocols: null, servers: null }] };
  const e = { DB: d, EZX: { get: async (k) => (k === 'config' ? JSON.stringify(cfg) : null) }, ADMIN_PASSWORD: 'pw', TEST_CONNECT };
  const go = (path, opts) => worker.fetch(new Request(ORIGIN + path, opts), e, ctx);
  const h = { Authorization: 'Basic ' + btoa('admin:pw'), 'X-Requested-With': 'easyxray' };
  const p = async (a, b) => (await go('/admin/api/' + a, { method: 'POST', headers: h, body: JSON.stringify(b || {}) })).json();
  const gs = async () => (await go('/admin/api/state', { headers: h })).json();
  const nid = (await p('server-add', { name: '新' })).id;
  const k1 = (await p('agent-key', { id: 'x1' })).key;
  const k2 = (await p('agent-key', { id: nid })).key;
  const sync = async (key, host, extra) => (await go('/agent/sync', { method: 'POST', headers: { Authorization: 'Bearer ' + key }, body: JSON.stringify({ version: '1.0.1', wake: 'https://' + host + '/s/' + 'f'.repeat(32) + '/wake', users: [], conflicts: [], ...extra }) })).json();
  check('只告诉有共用账户的服务器要统计哪个用户', (await sync(k1, 'a.example.com')).shared === 'a'.repeat(32) && (await sync(k2, 'n.example.com')).shared === undefined);
  await sync(k1, 'a.example.com', { shared: { epoch: 'e', up: 10, down: 20 } });
  await sync(k1, 'a.example.com', { shared: { epoch: 'e', up: 15, down: 20 } });
  let g = await gs();
  check('共用账户的用量单独统计，不算作用户', g.sharedUsage.total === 35 && g.sharedUsage.today === 35 && g.sharedUsage.servers.x1.total === 35 && g.users.length === 0);
  check('能统计共用账户的服务器：已接入且不低于 1.0.1', g.agents.x1.countsShared && (await sync(k2, 'n.example.com', { version: '1.0.0' })).ok && !(await gs()).agents[nid].countsShared);
  check('用户不能冒用共用账户的名字', (await p('user-add', { name: '_shared', servers: ['x1'] })).error.includes('用户名'));
  check('接入后有域名', g.agents[nid].host === 'n.example.com');
  const run = () => worker.scheduled({}, e, ctx);
  sites.length = 0;
  tcpTried.length = 0;
  await run();
  check('接入的服务器检查网站', sites.includes('https://n.example.com/'));
  await p('user-add', { name: 'bob', servers: [nid] });
  await sync(k2, 'n.example.com', { users: [{ email: 'bob@xray.fake', nodes: sampleNodes('bob', 'n.example.com').nodes }] });
  await run();
  check('有用户后检查节点的 TCP 端口', tcpTried.includes('n.example.com:8001') && !tcpTried.includes('n.example.com:16390'));
  badSite = 'https://n.example.com/';
  await run();
  await run();
  g = await gs();
  check('网站出错时显示问题', g.monitor[nid].reason === '网站：HTTP 502' && !g.monitor.x1);
  badSite = '';
  await run();
  check('恢复后清除', !(await gs()).monitor[nid]);
  await p('sub-del', { id: 's' });
  const f = fetches;
  sites.length = 0;
  await run();
  g = await gs();
  check('没有共用订阅后，接入的服务器不再拉取 JSON 订阅，也不再统计共用账户', sites.length === 2 && g.status.x1 === null && (await sync(k1, 'a.example.com')).shared === undefined && fetches > f);
  await Promise.all(background.splice(0));
  woken.splice(0);
}

console.log('从管理页面升级');
{
  const uenv = { DB: new MemD1(), ADMIN_PASSWORD: 'pw', TEST_CONNECT };
  const bg = [];
  const uctx = { waitUntil: (p) => bg.push(p) };
  const go = (path, opts) => worker.fetch(new Request('https://sub.example.com' + path, opts), uenv, uctx);
  const upost = (a, b) => go('/admin/api/' + a, { method: 'POST', headers: { Authorization: 'Basic ' + btoa('admin:pw'), 'X-Requested-With': 'easyxray' }, body: JSON.stringify(b || {}) });
  const ust = async () => (await go('/admin/api/state', { headers: { Authorization: 'Basic ' + btoa('admin:pw') } })).json();
  const hosts = ['a', 'b', 'c'];
  for (const h of hosts) await upost('server-add', { name: h });
  const ids = (await ust()).servers.map((s) => s.id);
  const keys = [];
  for (const id of ids) keys.push((await (await upost('agent-key', { id })).json()).key);
  const ver = ['1.0.0', '1.0.0', '1.0.0'];
  const sync = async (i, up, xray) => (await go('/agent/sync', { method: 'POST', headers: { Authorization: 'Bearer ' + keys[i] }, body: JSON.stringify({ version: ver[i], xray, wake: 'https://' + hosts[i] + '.example.com/s/' + 'f'.repeat(32) + '/wake', users: [], conflicts: [], upgrade: { allowed: true, ...up } }) })).json();
  const ucron = () => worker.scheduled({}, uenv, uctx);
  const wokenHosts = async () => {
    await Promise.all(bg.splice(0));
    return woken.splice(0).map((u) => new URL(u).host[0]).join('');
  };
  const states = async () => ids.map((id, i, _) => id).map(((s) => (id) => s.agents[id].upgrade)(await ust())).join();
  for (const i of [0, 1, 2]) await sync(i);
  await ucron();
  check('已经是最新版本时不能升级', (await upost('agent-upgrade')).status === 400);
  latestRelease = '1.0.10';
  await upost('server-refresh');
  let u = await ust();
  check('刷新后发现新版本', u.latest === '1.0.10' && ids.every((id) => u.agents[id].outdated));
  await wokenHosts();
  check('没有点升级时不下发编号', (await sync(0)).upgrade === undefined);
  await upost('agent-upgrade');
  check('全部升级时先通知第一台，其余排队', (await wokenHosts()) === 'a' && (await states()) === 'sent,queued,queued');
  check('不能重复发起', (await upost('agent-upgrade')).status === 400);
  const up1 = (await sync(0)).upgrade;
  check('只下发编号，不带版本和地址', /^[0-9a-f]{16}$/.test(up1) && JSON.stringify(Object.keys(await sync(0)).sort()) === '["ok","upgrade","users"]');
  check('排队的服务器来同步时不会开始升级', (await sync(1)).upgrade === undefined);
  await sync(0, { id: up1, state: 'running' });
  check('升级中一直等待结果', (await states()) === 'sent,queued,queued');
  await sync(0, { id: 'e'.repeat(16), state: 'done' });
  check('以前的升级结果不算数', (await states()) === 'sent,queued,queued');
  ver[0] = '1.0.10';
  check('完成后不再下发，接着通知下一台', (await sync(0, { id: up1, state: 'done' })).upgrade === undefined && (await wokenHosts()) === 'b' && (await states()) === ',sent,queued');
  const up2 = (await sync(1)).upgrade;
  await sync(1, { id: up2, state: 'failed', error: '下载失败' });
  u = await ust();
  check('失败后显示原因，后面的不再升级', (await states()) === ',failed,stopped' && u.agents[ids[1]].upgradeError === '下载失败' && (await wokenHosts()) === '');
  await ucron();
  check('停下后定时任务也不会继续', (await states()) === ',failed,stopped');
  await upost('agent-upgrade', { id: ids[2] });
  check('可以单独升级一台', (await wokenHosts()) === 'c' && (await states()) === ',failed,sent');
  await ucron();
  check('没有收到通知时由定时任务重新通知', (await wokenHosts()) === 'c');
  const t0 = Date.now;
  Date.now = () => t0() + 21 * 60 * 1000;
  await ucron();
  Date.now = t0;
  check('太久没有结果算失败', (await states()) === ',failed,failed');
  await sync(2, { allowed: false });
  check('服务器关闭后不能从页面升级', !(await ust()).agents[ids[2]].canUpgrade && (await upost('agent-upgrade', { id: ids[2] })).status === 400);
  await sync(2);
  await upost('agent-upgrade', { id: ids[2] });
  check('通知后才关闭的，算失败并说明原因', (await sync(2, { allowed: false })).upgrade === undefined && (await ust()).agents[ids[2]].upgradeError.includes('不允许'));
  // 升级 Xray：只能一台一台来，旧版 easyxray 不上报 Xray 版本，不能升级
  latestXray = '26.12.22';
  await upost('check-latest');
  const xup = (i) => upost('agent-upgrade', { id: ids[i], kind: 'xray' });
  await sync(0);
  check('没有上报 Xray 版本的服务器不能升级 Xray', !(await ust()).agents[ids[0]].xrayOutdated && (await xup(0)).status === 400);
  await sync(0, {}, 'v26.11.9');
  await sync(1, {}, 'v26.12.22');
  u = await ust();
  check('只有 Xray 不是最新的服务器可以升级', u.latestXray === '26.12.22' && u.agents[ids[0]].xrayOutdated && !u.agents[ids[1]].xrayOutdated && (await xup(1)).status === 400);
  check('不能一次升级全部服务器的 Xray', (await upost('agent-upgrade', { kind: 'xray' })).status === 400);
  await wokenHosts();
  await xup(0);
  const x1 = await sync(0, {}, 'v26.11.9');
  check('通知时说明升级的是 Xray，不带版本和地址', (await wokenHosts()) === 'a' && x1.upgradeKind === 'xray' && Object.keys(x1).sort().join() === 'ok,upgrade,upgradeKind,users');
  await sync(0, { id: x1.upgrade, state: 'failed', error: 'Xray 文件校验失败' }, 'v26.11.9');
  u = (await ust()).agents[ids[0]];
  check('Xray 升级失败时显示原因', u.upgrade === 'failed' && u.upgradeKind === 'xray' && u.upgradeError === 'Xray 文件校验失败');
  await sync(0, { id: x1.upgrade, state: 'failed', error: 'Xray 文件校验失败' }, 'v26.12.22');
  check('手动升好后不再显示失败', (await ust()).agents[ids[0]].upgrade === '');
  await sync(0, {}, 'v26.11.9');
  await xup(0);
  const x2 = (await sync(0, {}, 'v26.11.9')).upgrade;
  await sync(0, { id: x2, state: 'done' }, 'v26.12.22');
  u = (await ust()).agents[ids[0]];
  check('Xray 升级完成', u.upgrade === '' && u.xray === 'v26.12.22' && !u.xrayOutdated);
  latestRelease = '1.0.11';
  await upost('check-latest');
  await upost('agent-upgrade', { id: ids[0] });
  check('之后升级 easyxray 不会当成 Xray', (await sync(0, {}, 'v26.12.22')).upgradeKind === undefined);
}

console.log('全部服务器与添加服务器时选择用户');
{
  const aenv = { DB: new MemD1(), ADMIN_PASSWORD: 'pw', TEST_CONNECT };
  // 1.0 建的数据库：用户表没有 all_servers
  aenv.DB.sql.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO settings VALUES ('schema', '1'); CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, note TEXT NOT NULL, token TEXT NOT NULL UNIQUE, enabled INTEGER NOT NULL, protocols TEXT, expires_at INTEGER, reminded TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL); INSERT INTO users VALUES ('old1', 'olduser', '', 'tok', 1, NULL, NULL, '', 1)");
  const actx = { waitUntil: (p) => background.push(p) };
  const areq = (path, opts) => worker.fetch(new Request(ORIGIN + path, opts), aenv, actx);
  const apost = (action, body) => areq('/admin/api/' + action, { method: 'POST', headers: { Authorization: 'Basic ' + btoa('admin:pw'), 'X-Requested-With': 'easyxray' }, body: JSON.stringify(body) });
  const ast = async () => (await areq('/admin/api/state', { headers: { Authorization: 'Basic ' + btoa('admin:pw') } })).json();
  const u = async (name) => (await ast()).users.find((x) => x.name === name);
  const join = async (id, host) => {
    const { key } = await (await apost('agent-key', { id })).json();
    const sync = async (users) => (await areq('/agent/sync', { method: 'POST', headers: { Authorization: 'Bearer ' + key }, body: JSON.stringify({ version: '1.1.0', wake: 'https://' + host + '.example.com/s/' + 'a'.repeat(32) + '/wake', users: users.map((n) => ({ email: n + '@xray.fake', nodes: sampleNodes(n, host + '.example.com').nodes })) }) })).json();
    return sync;
  };
  const [first] = await Promise.all([ast(), ast()]);
  check('1.0 的数据库自动升级，原有用户保留且不是「全部服务器」', first.users.length === 1 && first.users[0].all === false);
  check('升级只做一次', aenv.DB.sql.prepare("SELECT value FROM settings WHERE key = 'schema'").get().value === '6');
  const s1 = (await (await apost('server-add', { name: 'A' })).json()).id;
  const syncA = await join(s1, 'a');
  await syncA([]);
  await apost('user-add', { name: 'alice', all: true });
  await apost('user-add', { name: 'bob', servers: [s1] });
  await apost('user-add', { name: 'carol', servers: [s1] });
  check('「全部服务器」的用户包含现有的服务器', (await u('alice')).all && (await u('alice')).servers.join() === s1 && !(await u('bob')).all);
  const bob = (await u('bob')).id;
  const s2 = (await (await apost('server-add', { name: 'B', users: [bob, 'nobody'] })).json()).id;
  check('添加服务器时：「全部服务器」的用户自动加上，其他用户按选择', (await u('alice')).servers.length === 2 && (await u('bob')).servers.length === 2 && (await u('carol')).servers.length === 1);
  const syncB = await join(s2, 'b');
  await apost('user-update', { id: bob, servers: [s1, s2] });
  check('服务器接入前修改用户，不会丢掉已选的服务器', (await u('bob')).servers.length === 2);
  check('新服务器第一次同步就拿到这些用户', (await syncB([])).users.join() === 'alice@xray.fake,bob@xray.fake');
  const s3 = (await (await apost('server-add', { name: 'C' })).json()).id;
  check('没有指定用户时只加「全部服务器」的用户', (await u('alice')).servers.length === 3 && (await u('bob')).servers.length === 2);
  await syncA(['alice', 'bob', 'carol']);
  await syncB(['alice', 'bob']);
  await Promise.all(background);
  woken.length = 0;
  await apost('server-update', { id: s1, name: 'A', users: [bob] });
  await Promise.all(background);
  check('修改服务器的用户：删掉取消的，保留「全部服务器」的，并通知服务器', (await syncA(['alice', 'bob', 'carol'])).users.join() === 'alice@xray.fake,bob@xray.fake' && woken.length === 1 && woken[0].startsWith('https://a.'));
  woken.length = 0;
  await apost('server-update', { id: s1, name: 'A2' });
  await Promise.all(background);
  check('只改名称时用户不变，也不通知', (await u('bob')).servers.length === 2 && woken.length === 0);
  await apost('user-update', { id: (await u('alice')).id, all: false, servers: [s1] });
  check('取消「全部服务器」后只留选中的', !(await u('alice')).all && (await u('alice')).servers.join() === s1);
  await apost('user-update', { id: (await u('carol')).id, all: true });
  check('改为「全部服务器」后包含每一台', (await u('carol')).all && (await u('carol')).servers.length === 3);
  await apost('server-del', { id: s3 });
  check('删除服务器后不再包含它', (await u('carol')).servers.length === 2);
}

console.log('退出与同步中断');
{
  const lenv = { DB: new MemD1(), ADMIN_PASSWORD: 'pw', TELEGRAM_BOT_TOKEN: 'tg', TEST_CONNECT };
  const bg = [];
  const lctx = { waitUntil: (p) => bg.push(p) };
  const A = { Authorization: 'Basic ' + btoa('admin:pw') };
  const call = (p, o) => worker.fetch(new Request(ORIGIN + p, o), lenv, lctx);
  const lpost = async (a, b) => (await call('/admin/api/' + a, { method: 'POST', headers: { ...A, 'X-Requested-With': 'easyxray' }, body: JSON.stringify(b || {}) })).json();
  const lst = async () => (await call('/admin/api/state', { headers: A })).json();
  const report = (key, path, users, usage) => call(path, { method: 'POST', headers: { Authorization: 'Bearer ' + key }, body: JSON.stringify({ version: '1.1.1', wake: 'https://left.example.com/s/' + 'a'.repeat(32) + '/wake', users: users.map((n) => ({ email: n + '@xray.fake', nodes: sampleNodes(n, 'left.example.com').nodes })), usage, upgrade: { allowed: true } }) });
  const t0 = Date.now;
  let shift = 0;
  Date.now = () => t0() + shift;
  const tick = async (min) => { shift += min * 60000; sent.length = 0; woken.length = 0; await worker.scheduled({}, lenv, lctx); await Promise.all(bg); return sent.map((x) => x.text); };
  const id = (await lpost('server-add', { name: 'L' })).id;
  let key = (await lpost('agent-key', { id })).key;
  await report(key, '/agent/sync', []);
  await lpost('user-add', { name: 'alice', all: true });
  await report(key, '/agent/sync', ['alice'], { 'alice@xray.fake': { epoch: 'e', up: 1, down: 1 } });
  await lpost('notify-save', { enabled: true, chatId: '42' });
  const a = async () => (await lst()).agents[id];
  check('刚同步过时不算中断', !(await a()).stale && (await tick(10)).length === 0);
  check('超过 30 分钟没有同步算中断，先唤醒、不马上通知', (await tick(25)).length === 0 && woken.length === 1 && (await a()).stale);
  const m1 = await tick(5);
  check('仍没有同步时通知一次', m1.length === 1 && m1[0].includes('left.example.com（L） 同步中断') && (await tick(5)).length === 0);
  await report(key, '/agent/sync', ['alice']);
  const m2 = await tick(5);
  check('恢复同步后通知一次', m2.length === 1 && m2[0].includes('left.example.com（L） 已恢复同步') && (await tick(1)).length === 0);
  badSite = 'https://left.example.com/';
  await tick(40);
  const m3 = [...(await tick(5)), ...(await tick(5)), ...(await tick(5))];
  check('服务器掉线时不重复提醒同步中断', m3.every((x) => !x.includes('同步中断')));
  badSite = '';
  const m4 = await tick(5);
  check('掉线恢复后先等它同步', m4.length === 1 && m4[0].includes('已恢复') && !m4[0].includes('同步') && woken.length === 1);
  await report(key, '/agent/sync', ['alice']);
  check('按时同步后不提醒', (await tick(5)).length === 0);

  sent.length = 0;
  const r = await report(key, '/agent/leave', ['alice'], { 'alice@xray.fake': { epoch: 'e', up: 100, down: 200 } });
  await Promise.all(bg);
  check('退出时立即通知', r.status === 200 && sent.length === 1 && sent[0].text.includes('left.example.com（L） 已退出统一管理'));
  let s = await lst();
  check('页面显示已退出，保存最后的用量', s.agents[id].left > 0 && !s.agents[id].joined && !s.agents[id].pending && s.users[0].usage.total === 300);
  check('退出后密钥作废', (await report(key, '/agent/sync', [])).status === 401 && (await report(key, '/agent/leave', [])).status === 401);
  const sub = async () => decode(await (await call('/s/' + s.users[0].token)).text());
  check('退出后节点仍保留在订阅里', (await sub()).includes('left.example.com'));
  await lpost('user-enable', { id: s.users[0].id, enabled: false });
  check('退出后不再唤醒，也不提醒同步中断', [...(await tick(60)), ...(await tick(5)), ...(await tick(5))].length === 0 && woken.length === 0);
  await lpost('user-enable', { id: s.users[0].id, enabled: true });
  key = (await lpost('agent-key', { id })).key;
  check('生成新密钥后、重新接入前仍显示已退出', (await a()).left > 0);
  const back = await (await report(key, '/agent/sync', ['alice'])).json();
  check('重新接入后恢复正常', back.users.join() === 'alice@xray.fake' && !(await a()).left && (await a()).joined && !(await a()).stale);
  check('退出接口需要密钥，只接受 POST', (await call('/agent/leave', { method: 'POST', body: '{}' })).status === 401 && (await call('/agent/leave', { headers: { Authorization: 'Bearer ' + key } })).status === 405);
  Date.now = t0;
}

console.log('更换凭据');
{
  const renv = { DB: new MemD1(), ADMIN_PASSWORD: 'pw', TEST_CONNECT };
  const bg = [];
  const rctx = { waitUntil: (p) => bg.push(p) };
  const A = { Authorization: 'Basic ' + btoa('admin:pw') };
  const call = (p, o) => worker.fetch(new Request(ORIGIN + p, o), renv, rctx);
  const rpost = async (a, b) => { const r = await call('/admin/api/' + a, { method: 'POST', headers: { ...A, 'X-Requested-With': 'easyxray' }, body: JSON.stringify(b || {}) }); await Promise.all(bg); return { status: r.status, ...(await r.json()) }; };
  const rst = async () => (await call('/admin/api/state', { headers: A })).json();
  // 模拟服务器：按名单增删用户，再次上报，直到一致；每次新建的用户凭据都不同
  let serial = 0;
  const servers = [];
  for (const n of ['R1', 'R2', 'R3']) servers.push({ id: (await rpost('server-add', { name: n })).id, users: new Map(), host: n.toLowerCase() + '.example.com' });
  for (const s of servers) s.key = (await rpost('agent-key', { id: s.id })).key;
  const send = async (s, path = '/agent/sync') => (await call(path, { method: 'POST', headers: { Authorization: 'Bearer ' + s.key }, body: JSON.stringify({ version: '1.1.0', wake: 'https://' + s.host + '/s/' + 'a'.repeat(32) + '/wake', conflicts: [], users: [...s.users].map(([email, cred]) => ({ email, nodes: sampleNodes(email.split('@')[0], s.host).nodes.map((x) => ({ ...x, link: x.link.replace('://u@', '://' + cred + '@') })) })) }) })).json();
  const sync = async (s) => {
    for (let i = 0; i < 9; i++) {
      const want = (await send(s)).users;
      if (want.join() === [...s.users.keys()].sort().join()) return;
      for (const e of s.users.keys()) if (!want.includes(e)) s.users.delete(e);
      for (const e of want) if (!s.users.has(e)) s.users.set(e, 'cred' + ++serial);
    }
    throw new Error('一直不一致');
  };
  for (const s of servers) await sync(s);
  await rpost('user-add', { name: 'alice', all: true });
  await rpost('user-add', { name: 'bob', all: true });
  for (const s of servers) await sync(s);
  const cred = (s, n) => s.users.get(n + '@xray.fake');
  const user = async (n) => (await rst()).users.find((u) => u.name === n);
  const before = servers.map((s) => [cred(s, 'alice'), cred(s, 'bob')]);
  const old = await user('alice');
  const bobToken = (await user('bob')).token;
  woken.length = 0;
  check('更换凭据时唤醒所有服务器', (await rpost('user-rotate', { id: old.id })).ok && woken.length === 3);
  let u = await user('alice');
  check('旧订阅地址立即失效，列出还没有完成的服务器', u.token !== old.token && (await call('/s/' + old.token)).status === 404 && u.rotating.length === 3);
  await sync(servers[0]);
  u = await user('alice');
  let st2 = await rst();
  check('同步后凭据已更换，其他服务器还没有完成', cred(servers[0], 'alice') !== before[0][0] && u.rotating.length === 2 && !u.rotating.includes(servers[0].id) && !st2.agents[servers[0].id].pending && st2.agents[servers[1].id].pending);
  check('其他用户的凭据和订阅地址不变', cred(servers[0], 'bob') === before[0][1] && (await user('bob')).token === bobToken);
  await rpost('user-update', { id: u.id, note: '改备注', all: true });
  check('更换期间修改用户不会取消更换', (await user('alice')).rotating.length === 2);
  await sync(servers[1]);
  check('第二台完成', cred(servers[1], 'alice') !== before[1][0] && (await user('alice')).rotating.join() === servers[2].id);
  await send(servers[2], '/agent/leave');
  check('没有更换就退出的服务器仍标明没有完成', (await user('alice')).rotating.join() === servers[2].id);
  servers[2].key = (await rpost('agent-key', { id: servers[2].id })).key;
  await sync(servers[2]);
  u = await user('alice');
  check('重新接入后完成更换', cred(servers[2], 'alice') !== before[2][0] && u.rotating.length === 0 && cred(servers[2], 'bob') === before[2][1]);
  const links = decode(await (await call('/s/' + u.token)).text());
  check('新订阅里都是新凭据', servers.every((s) => links.includes('://' + cred(s, 'alice') + '@')) && !before.some((x) => links.includes('://' + x[0] + '@')));
  const now1 = cred(servers[0], 'alice');
  for (const s of servers) await sync(s);
  check('只更换一次', cred(servers[0], 'alice') === now1);
  await rpost('user-enable', { id: u.id, enabled: false });
  for (const s of servers) await sync(s);
  await rpost('user-rotate', { id: u.id });
  for (const s of servers) await sync(s);
  check('停用的用户更换后仍是停用', !servers.some((s) => cred(s, 'alice')) && (await user('alice')).rotating.length === 0 && !(await user('alice')).active);
  check('用户不存在时拒绝', (await rpost('user-rotate', { id: 'nope' })).status === 400);
}

console.log('时区');
{
  const zenv = { DB: new MemD1(), ADMIN_PASSWORD: 'pw', TELEGRAM_BOT_TOKEN: 'tg', TEST_CONNECT };
  const bg = [];
  const zctx = { waitUntil: (p) => bg.push(p) };
  const A = { Authorization: 'Basic ' + btoa('admin:pw') };
  const call = (p, o) => worker.fetch(new Request(ORIGIN + p, o), zenv, zctx);
  const zpost = async (a, b) => { const r = await call('/admin/api/' + a, { method: 'POST', headers: { ...A, 'X-Requested-With': 'easyxray' }, body: JSON.stringify(b || {}) }); return { status: r.status, ...(await r.json()) }; };
  const zst = async () => (await call('/admin/api/state', { headers: A })).json();
  const t0 = Date.now;
  let now = Date.parse('2027-03-01T17:30:00Z'); // UTC+8 是 3 月 2 日 01:30
  Date.now = () => now;
  const id = (await zpost('server-add', { name: 'Z' })).id;
  const key = (await zpost('agent-key', { id })).key;
  const zsync = async (n, extra) => { await call('/agent/sync', { method: 'POST', headers: { Authorization: 'Bearer ' + key }, body: JSON.stringify({ version: '1.1.0', wake: 'https://zone.example.com/s/' + 'a'.repeat(32) + '/wake', users: [{ email: 'alice@xray.fake', nodes: sampleNodes('alice', 'zone.example.com').nodes }], usage: { 'alice@xray.fake': { epoch: 'e', up: n, down: 0 } }, ...extra }) }); await Promise.all(bg); };
  await zpost('notify-save', { enabled: true, chatId: '42' });
  sent.length = 0;
  await zsync(0);
  check('服务器接入时通知一次', sent.length === 1 && sent[0].text.includes('zone.example.com（Z） 已接入统一管理') && sent[0].text.includes('1.1.0'));
  await zpost('user-add', { name: 'alice', all: true, expires: '2027-03-10' });
  await zpost('user-add', { name: 'bob', all: true });
  await zsync(100);
  check('之后的同步不再通知', sent.length === 1);
  const daily = () => zenv.DB.sql.prepare('SELECT day, up FROM usage_daily ORDER BY day').all().map((x) => x.day + '=' + x.up).join();
  let z = await zst();
  check('默认是 UTC+8', z.tz === 480 && z.tzName === 'UTC+8' && daily() === '2027-03-02=100' && z.users[0].expiresAt === Date.parse('2027-03-10T16:00:00Z'));
  check('时区不正确时拒绝', (await zpost('tz-save', { tz: 481 })).status === 400 && (await zpost('tz-save', { tz: '480' })).status === 400);
  await zpost('tz-save', { tz: -300 });
  z = await zst();
  check('修改时区后到期日的日期不变，到期时刻跟着变', z.tzName === 'UTC-5' && z.users[0].expires === '2027-03-10' && z.users[0].expiresAt === Date.parse('2027-03-11T05:00:00Z') && z.users[1].expires === '' && z.users[1].expiresAt === 0);
  await zsync(150);
  check('新的用量按新时区分天，以前的记录不变', daily() === '2027-03-01=50,2027-03-02=100');
  z = await zst();
  const g = await (await call('/admin/api/usage', { headers: A })).json();
  check('今天用量和看板按新时区计算', z.users[0].usage.today === 50 && g.days[89] === '2027-03-01' && g.servers[id][89] === 50 && z.users[0].usage.total === 150);
  await zpost('tz-save', { tz: 330 });
  z = await zst();
  check('支持半小时的时区', z.tzName === 'UTC+5:30' && z.users[0].expires === '2027-03-10' && z.users[0].expiresAt === Date.parse('2027-03-10T18:30:00Z'));
  await zpost('user-update', { id: z.users[0].id, all: true, expires: '2027-04-01' });
  check('新设的到期日使用当前时区', (await zst()).users[0].expiresAt === Date.parse('2027-04-01T18:30:00Z'));
  check('其他设置保持不变', (await zst()).notify.chatId === '42' && (await zst()).servers.length === 1);

  sent.length = 0;
  await zsync(150, { version: '1.1.1' });
  check('服务器更新后通知', sent.length === 1 && sent[0].text.includes('1.1.0 → 1.1.1'));
  await zsync(150, { version: '1.1.1', conflicts: ['bob@xray.fake'] });
  await zsync(150, { version: '1.1.1', conflicts: ['bob@xray.fake'] });
  check('同名冲突只通知一次', sent.length === 2 && sent[1].text.includes('同名用户') && sent[1].text.includes('bob'));
  await zpost('notify-save', { enabled: false, chatId: '42' });
  await zsync(150, { version: '1.1.2' });
  check('关闭通知后都不发送', sent.length === 2);
  await zpost('notify-save', { enabled: true, chatId: '42' });

  const put = (k, v) => zenv.DB.sql.prepare('INSERT OR REPLACE INTO settings VALUES (?, ?)').run(k, JSON.stringify(v));
  const cronNow = async () => { sent.length = 0; now += 60000; await worker.scheduled({}, zenv, zctx); await Promise.all(bg); return sent.map((x) => x.text); };
  put('latest', { version: '9.0.0', at: now + 3e5 });
  put('latestWorker', { version: '99.0.0', at: now + 3e5 });
  const n1 = await cronNow();
  check('有新版本时各通知一次', n1.length === 2 && n1.some((x) => x.includes('easyxray 9.0.0') && x.includes('1 台')) && n1.some((x) => x.includes('管理页面有新版本') && x.includes('99.0.0')) && (await cronNow()).length === 0);
  await zsync(150, { version: '9.1.0' });
  put('latest', { version: '9.1.0', at: now + 3e5 });
  check('服务器都已更新时不通知新版本', (await cronNow()).length === 0);

  sent.length = 0;
  await zpost('server-del', { id: (await zpost('server-add', { name: '新加坡' })).id });
  await Promise.all(bg);
  check('还没有接入过的服务器在通知里用名称', sent.length === 1 && sent[0].text.startsWith('🗑 新加坡 已从管理页面删除'));

  zenv.DB.sql.prepare("UPDATE agents SET upgrade_state = 'sent', upgrade_id = 'x1'").run();
  sent.length = 0;
  await zsync(150, { version: '9.1.0', upgrade: { allowed: true, id: 'x1', state: 'failed', error: '下载失败' } });
  check('升级失败时通知原因', sent.length === 1 && sent[0].text.includes('zone.example.com（Z） 升级 easyxray 失败') && sent[0].text.includes('下载失败'));
  Date.now = t0;
}

console.log('看板与页面版本');
{
  const benv = { DB: new MemD1(), ADMIN_PASSWORD: 'pw', TEST_CONNECT };
  const A = { Authorization: 'Basic ' + btoa('admin:pw') };
  const get = async (p) => (await worker.fetch(new Request(ORIGIN + '/admin/api/' + p, { headers: A }), benv, ctx)).json();
  const check_ = () => worker.fetch(new Request(ORIGIN + '/admin/api/check-latest', { method: 'POST', headers: { ...A, 'X-Requested-With': 'easyxray' }, body: '{}' }), benv, ctx);
  const s0 = await get('state');
  check('VERSION 文件和代码里的版本一致', readFileSync(new URL('./VERSION', import.meta.url), 'utf8').trim() === s0.worker && /^\d+\.\d+\.\d+$/.test(s0.worker));
  check('还没查到最新版本时不提示', s0.workerLatest === '' && !s0.workerNew);
  await check_();
  check('查询失败时不保存', (await get('state')).workerLatest === '' && (await get('state')).latest !== '');
  latestWorker = s0.worker + '\n';
  await check_();
  check('版本相同时不提示', (await get('state')).workerLatest === s0.worker && !(await get('state')).workerNew);
  latestWorker = '99.0.0\n';
  await check_();
  check('有新版本时提示', (await get('state')).workerNew && (await get('state')).workerLatest === '99.0.0');
  latestWorker = '<script>';
  await check_();
  check('内容不是版本号时忽略', (await get('state')).workerLatest === '99.0.0');
  const day = (n) => new Date(Date.now() + 8 * 36e5 - n * 864e5).toISOString().slice(0, 10);
  const put = (d, u, s, up, down) => benv.DB.sql.prepare('INSERT INTO usage_daily VALUES (?, ?, ?, ?, ?)').run(d, u, s, up, down);
  put(day(0), 'u1', 's1', 1, 2);
  put(day(0), 'u2', 's1', 10, 0);
  put(day(0), 'u1', 's2', 100, 0);
  put(day(3), '_shared', 's2', 0, 7);
  put(day(89), 'u1', 's1', 5, 0);
  put(day(90), 'u1', 's1', 9999, 0);
  const g = await get('usage');
  check('用量覆盖最近 90 天，最后一天是今天（北京时间）', g.days.length === 90 && g.days[89] === day(0) && g.days[0] === day(89));
  check('按服务器合计', g.servers.s1[89] === 13 && g.servers.s2[89] === 100 && g.servers.s2[86] === 7 && g.servers.s1[0] === 5);
  check('按用户合计，包含共用账户', g.users.u1[89] === 103 && g.users.u2[89] === 10 && g.users._shared[86] === 7);
  check('超出范围的不包含，没有用量的是 0', g.users.u1.reduce((a, b) => a + b, 0) === 108 && g.users.u1[50] === 0);
  check('用量接口需要登录', (await worker.fetch(new Request(ORIGIN + '/admin/api/usage'), benv, ctx)).status === 401);
}

console.log('无域名与应急服务器');
{
  const bg = [];
  const nenv = { DB: new MemD1(), ADMIN_PASSWORD: 'pw', TEST_CONNECT, TELEGRAM_BOT_TOKEN: '1:secret' };
  const nctx = { waitUntil: (p) => bg.push(p) };
  const A = { Authorization: 'Basic ' + btoa('admin:pw') };
  const call = (path, opts) => worker.fetch(new Request(ORIGIN + path, opts), nenv, nctx);
  const npost = async (action, body) => (await call('/admin/api/' + action, { method: 'POST', headers: { ...A, 'X-Requested-With': 'easyxray' }, body: JSON.stringify(body) })).json();
  const nst = async () => (await call('/admin/api/state', { headers: A })).json();
  const IP = '192.0.2.10';
  const nodesOf = (n, host) => sampleNodes(n, host).nodes.filter((x) => host !== IP || x.protocol === 'reality-vision');
  const join = async (id, host, extra) => {
    const { key } = await npost('agent-key', { id });
    return async (names) => (await call('/agent/sync', { method: 'POST', headers: { Authorization: 'Bearer ' + key }, body: JSON.stringify({ version: '1.1.4', users: names.map((n) => ({ email: n + '@xray.fake', nodes: nodesOf(n, host) })), conflicts: [], ...extra }) })).json();
  };
  const messages = async () => { await Promise.all(bg.splice(0)); return sent.splice(0).map((x) => x.text); };
  await npost('notify-save', { enabled: true, chatId: '42' });
  // 应急服务器先添加，检查它仍然排在最后
  const bid = (await npost('server-add', { name: 'box', standby: true })).id;
  const jp = (await npost('server-add', { name: 'JP' })).id;
  const syncBox = await join(bid, IP, { wake: '', address: IP });
  const syncJp = await join(jp, 'jp.example.com', { wake: 'https://jp.example.com/s/' + 'a'.repeat(32) + '/wake', address: '' });
  await syncBox([]);
  await syncJp([]);
  const told = await messages();
  check('接入通知里无域名服务器显示 IP', told.some((t) => t.includes(IP + '（box）')) && told.some((t) => t.includes('jp.example.com（JP）')));
  let s = await nst();
  check('自动识别无域名服务器', s.agents[bid].noDomain && s.agents[bid].host === IP && s.agents[bid].joined && !s.agents[jp].noDomain);
  woken.length = 0;
  await npost('user-add', { name: 'alice', all: true });
  await Promise.all(bg.splice(0));
  check('只唤醒有域名的服务器，无域名的显示等待同步', woken.length === 1 && woken[0].includes('jp.example.com') && (await nst()).agents[bid].pending);
  check('下次同步时取回名单', (await syncBox([])).users.join() === 'alice@xray.fake' && !(await syncBox(['alice'])).error && !(await nst()).agents[bid].pending);
  await syncJp(['alice']);
  s = await nst();
  const token = s.users[0].token;
  const names = decode(await (await call('/s/' + token)).text()).trim().split('\n').map((l) => decodeURIComponent(l.split('#')[1]));
  check('应急节点排在最后，名称带「应急」', names.length === 4 && names[3] === 'box_应急_Reality-Vision' && names.slice(0, 3).every((n) => n.startsWith('JP_')));
  const groupsOf = async (t) => {
    const y = await (await call('/s/' + t + '/mihomo')).text();
    return Object.fromEntries(y.slice(y.indexOf('proxy-groups:')).split(/^  - name: /m).slice(1).map((g) => [JSON.parse(g.split('\n')[0]), (g.match(/^ {6}- (".*")$/gm) || []).map((x) => JSON.parse(x.trim().slice(2)))]));
  };
  let g = await groupsOf(token);
  check('自动选择不含应急节点，故障切换排在最后', g['自动选择'].length === 3 && !g['自动选择'].some((n) => n.includes('应急')) && g['故障切换'].at(-1) === 'box_应急_Reality-Vision');
  check('仍然可以手动选择应急节点', g['节点选择'].includes('box_应急_Reality-Vision') && g['节点选择'].includes('box_应急_自动选择'));
  await npost('user-add', { name: 'onlybox', servers: [bid] });
  await syncBox(['alice', 'onlybox']);
  g = await groupsOf((await nst()).users.find((u) => u.name === 'onlybox').token);
  check('只有应急节点时自动选择仍然可用', g['自动选择'].join() === 'box_应急_Reality-Vision');
  await npost('user-add', { name: 'limited', all: true, protocols: ['hysteria2'] });
  await syncBox(['alice', 'onlybox', 'limited']);
  await syncJp(['alice', 'limited']);
  const limited = async () => decode(await (await call('/s/' + (await nst()).users.find((u) => u.name === 'limited').token)).text()).trim().split('\n').map((l) => decodeURIComponent(l.split('#')[1])).join();
  check('应急服务器不受协议限制，其他服务器仍按限定的协议', (await limited()) === 'JP_Hysteria2,box_应急_Reality-Vision');
  await npost('server-update', { id: bid, name: 'box', standby: false });
  check('取消应急后协议限制恢复', (await limited()) === 'JP_Hysteria2');
  await npost('server-update', { id: bid, name: 'box', standby: true });
  sites.length = 0;
  tcpTried.length = 0;
  sent.length = 0;
  const cron = async () => { await worker.scheduled({}, nenv, nctx); return messages(); };
  await cron();
  check('掉线检查直接连 IP 的端口，不查网站', tcpTried.includes(IP + ':443') && sites.every((x) => !x.includes(IP)) && sites.some((x) => x.includes('jp.example.com')) && Object.keys((await nst()).monitor).length === 0);
  closedTcp.add(IP + ':443');
  const alerts = [];
  for (let i = 0; i < 4; i++) alerts.push(...(await cron()));
  check('端口连不上时通知，并显示 IP', alerts.length === 1 && alerts[0].startsWith('🔴 ' + IP + '（box）'));
  closedTcp.clear();
  await cron();
  await npost('server-update', { id: bid, name: 'box' });
  check('没有提交应急选项时保持不变', (await nst()).servers.find((x) => x.id === bid).standby === true);
  await npost('server-update', { id: bid, name: 'box', standby: false });
  g = await groupsOf(token);
  check('取消应急后恢复正常顺序和名称', g['自动选择'][0] === 'box_Reality-Vision' && g['自动选择'].length === 4 && (await nst()).servers.find((x) => x.id === bid).standby === undefined);
  await npost('server-update', { id: bid, name: '应急通道', standby: true });
  check('名称已有「应急」时不重复', (await groupsOf(token))['故障切换'].at(-1) === '应急通道_Reality-Vision');
  const bad = await join(bid, IP, { wake: '', address: '<script>' });
  check('没有正确的地址时不接受节点', (await bad(['alice'])).error.includes('地址不是这台服务器'));
  await bad([]);
  check('地址不是 IP 时忽略', (await nst()).agents[bid].host === '' && !(await nst()).agents[bid].noDomain);
  await (await join(bid, IP, { wake: '', address: IP }))(['alice']);
  // 经过 CloudFront 的节点：只供手动选择，协议限制跟随 XHTTP-TLS
  const { key: cfKey } = await npost('agent-key', { id: jp });
  const withCdn = (n, manual) => {
    const list = sampleNodes(n, 'jp.example.com').nodes;
    return [...list, { ...list[2], label: 'XHTTP-CloudFront', link: list[2].link.replace(/#.*/, '&extra=%7B%7D#' + n + '_XHTTP-CloudFront'), manual }];
  };
  const syncCdn = (names, manual) => call('/agent/sync', { method: 'POST', headers: { Authorization: 'Bearer ' + cfKey }, body: JSON.stringify({ version: '1.2.0', wake: 'https://jp.example.com/s/' + 'a'.repeat(32) + '/wake', users: names.map((n) => ({ email: n + '@xray.fake', nodes: withCdn(n, manual) })), conflicts: [] }) });
  await npost('user-add', { name: 'xhttp', servers: [jp], protocols: ['xhttp-tls'] });
  await syncCdn(['alice', 'limited', 'xhttp'], true);
  const linksOf = async (name) => decode(await (await call('/s/' + (await nst()).users.find((u) => u.name === name).token)).text()).trim().split('\n');
  const cf = (await linksOf('alice')).find((l) => l.endsWith('#JP_XHTTP-CloudFront'));
  check('订阅里有 CloudFront 节点，参数保留', Boolean(cf) && cf.includes('&extra=%7B%7D'));
  g = await groupsOf(token);
  check('CloudFront 节点只能手动选择', g['节点选择'].includes('JP_XHTTP-CloudFront') && ['自动选择', '故障切换', 'JP_自动选择'].every((k) => g[k].length > 0 && !g[k].includes('JP_XHTTP-CloudFront')));
  check('CloudFront 节点跟随 XHTTP-TLS 的协议限制', (await linksOf('xhttp')).length === 2 && !(await linksOf('limited')).some((l) => l.includes('CloudFront')));
  const syncXray = async (xray) => {
    await call('/agent/sync', { method: 'POST', headers: { Authorization: 'Bearer ' + cfKey }, body: JSON.stringify({ version: '1.2.1', xray, wake: 'https://jp.example.com/s/' + 'a'.repeat(32) + '/wake', users: ['alice', 'limited', 'xhttp'].map((n) => ({ email: n + '@xray.fake', nodes: withCdn(n, true) })), conflicts: [] }) });
    return (await nst()).agents[jp].xray;
  };
  check('显示服务器上报的 Xray 版本', (await syncXray('v26.12.22')) === 'v26.12.22');
  check('没有上报或格式不对时不显示', (await syncXray(undefined)) === '' && (await syncXray('<b>')) === '');
  await syncCdn(['alice', 'limited', 'xhttp'], 'yes');
  check('manual 只认 true', (await groupsOf(token))['自动选择'].includes('JP_XHTTP-CloudFront'));
}

console.log('检查服务器上报的节点');
{
  const benv = { DB: new MemD1(), ADMIN_PASSWORD: 'pw', TEST_CONNECT };
  const A = { Authorization: 'Basic ' + btoa('admin:pw'), 'X-Requested-With': 'easyxray' };
  const call = (path, opts) => worker.fetch(new Request(ORIGIN + path, opts), benv, { waitUntil: () => {} });
  const post = async (path, headers, body) => (await call(path, { method: 'POST', headers, body: JSON.stringify(body) })).json();
  const { id } = await post('/admin/api/server-add', A, { name: 'S' });
  const { key } = await post('/admin/api/agent-key', A, { id });
  await post('/admin/api/user-add', A, { name: 'alice', all: true });
  const H = 'n.example.com';
  const pbk = 'A'.repeat(43);
  const link = 'vless://u@' + H + ':443?security=reality&type=tcp';
  const yaml = ['  - name: "alice_R"', '    type: vless', '    server: ' + H, '    port: 443', '    uuid: u', '    alpn: [h2]', '    xhttp-opts:', '      path: /p', '      download-settings:', '        server: 192.0.2.9', '        port: 443', '    reality-opts:', '      public-key: ' + pbk, '      short-id: 0123abcd'];
  const good = { protocol: 'reality-vision', label: 'R', link: link + '#alice_R', mihomo: yaml.join('\n') };
  const send = async (nodes) => post('/agent/sync', { Authorization: 'Bearer ' + key }, { version: '1.2.1', wake: 'https://' + H + '/s/' + 'a'.repeat(32) + '/wake', users: [{ email: 'alice@xray.fake', nodes }], conflicts: [] });
  const token = (await (await call('/admin/api/state', { headers: A })).json()).users[0].token;
  const sub = async () => (await (await call('/s/' + token)).text()) + (await (await call('/s/' + token + '/mihomo')).text());
  check('正常的节点可以接收，包括嵌套的字段', (await send([good])).ok === true);
  const before = await sub();
  const line = (i, ...text) => [...yaml.slice(0, i), ...text, ...yaml.slice(i + 1)].join('\n');
  const attacks = {
    '链接里换行夹带节点': { link: link + '\nvless://evil@198.51.100.9:443?x=1#S_R' },
    '名字里换行夹带节点': { link: link + '#a\nvless://evil@198.51.100.9:443?x=1' },
    '链接指向其他服务器': { link: link.replace(H, 'other.example.com') },
    '链接用其他类型': { link: 'http://u@' + H + ':443?x=1' },
    '链接端口超出范围': { link: link.replace(':443', ':70000') },
    'mihomo 夹带规则': { mihomo: good.mihomo + '\nrules:\n  - MATCH,DIRECT' },
    'mihomo 夹带节点': { mihomo: good.mihomo + '\n  - name: "x"\n    type: direct' },
    'mihomo 用回车夹带内容': { mihomo: line(4, '    uuid: u\rrules: []') },
    'mihomo 指向其他服务器': { mihomo: line(2, '    server: other.example.com') },
    'mihomo 改成直连': { mihomo: line(1, '    type: direct') },
    'mihomo 有不认识的字段': { mihomo: good.mihomo + '\n    dialer-proxy: x' },
    'mihomo 用对象自带的属性名': { mihomo: good.mihomo + '\n    constructor: x' },
    'mihomo 字段重复': { mihomo: good.mihomo + '\n    port: 443' },
    'mihomo 用锚点和注释': { mihomo: line(4, '    uuid: &a u # x') },
    'mihomo 用花括号': { mihomo: line(7, '      path: {a: b}') },
    'mihomo 缩进不正确': { mihomo: line(3, '      port: 443') },
    'mihomo 嵌套字段没有内容': { mihomo: line(13) + '\n    tls: true\n    xhttp-opts:' },
    'mihomo 缺少地址': { mihomo: yaml.slice(0, 2).join('\n') },
    '公钥长度不正确': { mihomo: line(12, '      public-key: abc') },
    '名称里有引号和换行': { label: 'R"\nrules:' },
    '协议不是文字': { protocol: undefined },
  };
  for (const [name, change] of Object.entries(attacks)) check('拒绝：' + name, (await send([good, { ...good, ...change }])).error !== undefined);
  check('拒绝：节点太多', (await send(Array(21).fill(good))).error.includes('节点太多'));
  check('原因里写明节点和字段', /节点 R 没有通过检查：mihomo 片段里有不认识的字段 dialer-proxy.*先更新管理页面/.test((await send([{ ...good, mihomo: good.mihomo + '\n    dialer-proxy: x' }])).error));
  check('拒绝后订阅保持上次的节点', (await sub()) === before && before.includes('S_R'));
}

console.log('Cloudflare Access 登录');
{
  const alg = { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' };
  const pair = async (kid) => {
    const k = await crypto.subtle.generateKey(alg, true, ['sign', 'verify']);
    return { kid, priv: k.privateKey, jwk: { ...(await crypto.subtle.exportKey('jwk', k.publicKey)), kid } };
  };
  const b64 = (x) => Buffer.from(x).toString('base64url');
  const good = await pair('k1');
  const other = await pair('k1');
  accessJwks = [good.jwk];
  const nowS = Math.floor(Date.now() / 1000);
  const claims = { iss: 'https://team.cloudflareaccess.com', aud: ['aud1'], email: 'alice@example.com', iat: nowS, nbf: nowS, exp: nowS + 3600 };
  const jwt = async (c, k = good, head = { alg: 'RS256', kid: k.kid }) => {
    const body = b64(JSON.stringify(head)) + '.' + b64(JSON.stringify({ ...claims, ...c }));
    return body + '.' + b64(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', k.priv, Buffer.from(body)));
  };
  const aenv = { DB: new MemD1(), ADMIN_PASSWORD: 'pw', ACCESS_TEAM: 'team', ACCESS_AUD: 'aud1' };
  const open = async (token, e = aenv, path = '/admin', headers = {}) => (await worker.fetch(new Request('https://sub.example.com' + path, { headers: { ...(token && { 'Cf-Access-Jwt-Assertion': token }), ...headers } }), e, { waitUntil() {} })).status;
  const valid = await jwt({});
  check('Access 登录后可以打开页面和接口', (await open(valid)) === 200 && (await open(valid, aenv, '/admin/api/state')) === 200);
  check('团队域名的几种写法都可以', (await open(valid, { ...aenv, ACCESS_TEAM: 'team.cloudflareaccess.com' })) === 200 && (await open(valid, { ...aenv, ACCESS_TEAM: 'https://team.cloudflareaccess.com/' })) === 200);
  check('公钥有缓存', certFetches === 1);
  check('没有经过 Access 时拒绝，密码也不行', (await open('')) === 403 && (await open('', aenv, '/admin', { Authorization: 'Basic ' + btoa('admin:pw') })) === 403);
  check('伪造的签名被拒绝', (await open(await jwt({}, other))) === 403);
  const parts = valid.split('.');
  check('改过内容的凭证被拒绝', (await open([parts[0], b64(JSON.stringify({ ...claims, exp: nowS + 99999 })), parts[2]].join('.'))) === 403);
  check('不接受 none 算法', (await open(b64('{"alg":"none","kid":"k1"}') + '.' + parts[1] + '.')) === 403);
  check('其他应用的凭证被拒绝', (await open(await jwt({ aud: ['aud2'] }))) === 403);
  check('其他团队的凭证被拒绝', (await open(await jwt({ iss: 'https://evil.cloudflareaccess.com' }))) === 403);
  check('过期的凭证被拒绝', (await open(await jwt({ exp: nowS - 1 }))) === 403 && (await open(await jwt({ exp: undefined }))) === 403);
  check('乱写的凭证被拒绝', (await open('a.b.c')) === 403);
  check('只设置一个变量时关闭页面', (await open(valid, { ...aenv, ACCESS_AUD: '' })) === 503 && (await open(valid, { ...aenv, ACCESS_TEAM: '' })) === 503);
  const rotated = await pair('k2');
  accessJwks = [good.jwk, rotated.jwk];
  const t0 = Date.now;
  Date.now = () => t0() + 2 * 60 * 1000;
  check('公钥更换后自动获取新的', (await open(await jwt({}, rotated))) === 200);
  Date.now = t0;
  check('订阅地址不受 Access 影响', (await open('', aenv, '/s/' + '0'.repeat(32))) === 404);
}

console.log('\n通过 ' + pass + '，失败 ' + fail);
process.exit(fail === 0 ? 0 : 1);
