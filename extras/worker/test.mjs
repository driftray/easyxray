// worker.js 的本地测试：用内存模拟 KV 和各服务器的 JSON 订阅，不需要 Cloudflare 账号
// 用法：node extras/worker/test.mjs [easyxray 生成的 JSON 订阅文件]
// 给了文件时，用它当第一台服务器的数据（检验与 easyxray 实际输出的兼容性）
import { readFileSync } from 'node:fs';
import worker from './worker.js';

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

class MemKV {
  constructor() {
    this.m = new Map();
    this.puts = 0;
  }
  async get(k, type) {
    const v = this.m.get(k);
    if (v === undefined) return null;
    return type === 'json' ? JSON.parse(v) : v;
  }
  async put(k, v) {
    this.puts++;
    this.m.set(k, v);
  }
  async delete(k) {
    this.m.delete(k);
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

const sampleFile = process.argv[2];
const servers = {
  ['https://a.example.com/s/' + 'a'.repeat(32) + '/json']: sampleFile ? JSON.parse(readFileSync(sampleFile, 'utf8')) : sampleNodes('share', 'a.example.com'),
  ['https://b.example.com/s/' + 'b'.repeat(32) + '/json']: sampleNodes('share', 'b.example.com'),
};
const down = new Set();
let fetches = 0;
const sent = []; // 发出的 Telegram 消息
let telegramDown = false;
globalThis.fetch = async (url, opts) => {
  fetches++;
  const u = String(url);
  if (u.startsWith('https://api.telegram.org/bot')) {
    if (telegramDown) throw new Error('connect failed ' + u);
    if (u.endsWith('/getUpdates')) return Response.json({ ok: true, result: [{ message: { chat: { id: 42, first_name: '小', last_name: '明' } } }] });
    sent.push(JSON.parse(opts.body));
    return Response.json({ ok: true, result: {} });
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
const env = { EZX: new MemKV(), ADMIN_PASSWORD: 'test-password', TEST_CONNECT };
const ctx = { waitUntil() {} };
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

console.log('认证');
check('未登录访问管理页返回 401', (await req('/admin')).status === 401);
check('密码错误返回 401', (await req('/admin', { headers: { Authorization: 'Basic ' + btoa('admin:wrong') } })).status === 401);
const page = await req('/admin', { headers: { Authorization: auth } });
check('密码正确能打开管理页', page.status === 200 && (await page.text()).includes('easyxray 合并订阅'));
check('管理页禁止被嵌入', page.headers.get('X-Frame-Options') === 'DENY');
check('不带 X-Requested-With 的 POST 被拒绝', (await post('server-add', { name: 'x', url: 'https://x' }, { 'X-Requested-With': '' })).status === 403);
check('没设密码时管理页关闭', (await worker.fetch(new Request(ORIGIN + '/admin'), { EZX: env.EZX }, ctx)).status === 503);
check('其他路径返回 404', (await req('/')).status === 404);

console.log('服务器');
const ua = Object.keys(servers)[0];
const ub = Object.keys(servers)[1];
check('地址格式不对时拒绝', (await post('server-add', { name: '日本', url: 'http://a.example.com/s/123/json' })).status === 400);
check('添加第一台', (await post('server-add', { name: '日本', url: ua })).status === 200);
check('同名拒绝', (await post('server-add', { name: '日本', url: ub })).status === 400);
check('添加第二台', (await post('server-add', { name: '美国', url: ub })).status === 200);
let st = await getState();
const [ja, us] = st.servers;
const refresh = await (await post('server-refresh', {})).json();
check('刷新后两台都拉取成功', refresh.results.every((r) => r.ok && r.nodes > 0));
st = await getState();
check('状态里有节点数和协议', st.status[ja.id].ok && st.status[ja.id].nodes > 0 && st.status[us.id].protocols.includes('hysteria2'));

console.log('订阅');
check('至少选一个协议', (await post('sub-add', { name: '小王', protocols: [], servers: null })).status === 400);
await post('sub-add', { name: '小王', protocols: ['reality-vision'], servers: null });
await post('sub-add', { name: '我', protocols: null, servers: null });
await post('sub-add', { name: '只要美国', protocols: null, servers: [us.id] });
st = await getState();
const [wang, me, onlyUs] = st.subs;
check('订阅令牌是 32 位十六进制且各不相同', st.subs.every((s) => /^[0-9a-f]{32}$/.test(s.token)) && new Set(st.subs.map((s) => s.token)).size === 3);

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
await post('server-add', { name: '美国', url: ub });
await post('server-refresh', {});
check('保存通知设置', (await post('notify-save', { enabled: true, chatId: '42' })).status === 200);
st = await getState();
const usId = st.servers[1].id;
check('状态里不返回机器人令牌', st.notify.enabled && st.notify.tokenSet && !JSON.stringify(st).includes('secret'));
check('测试通知', (await post('notify-test', {})).status === 200 && sent.length === 1 && sent[0].chat_id === '42');
sent.length = 0;
tcpTried.length = 0;
const puts = env.EZX.puts;
await cron();
await cron();
check('一切正常时不通知、不写 KV', sent.length === 0 && env.EZX.puts === puts);
check('检查 TCP 端口，不检查 Hysteria2', tcpTried.includes('b.example.com:8001') && !tcpTried.includes('b.example.com:16390'));
down.add(ub);
const now = await (await post('check', {})).json();
check('立即检查能报告问题，不改变状态', now.results[0].problems.length === 0 && now.results[1].problems.length === 1 && env.EZX.puts === puts);
await cron();
check('第一次失败不通知', sent.length === 0);
await cron();
check('连续两次失败发一条通知', sent.length === 1 && sent[0].text.startsWith('🔴 美国') && sent[0].text.includes('connect failed'));
check('管理页能看到问题', (await getState()).monitor[usId].alerted);
const puts2 = env.EZX.puts;
await cron();
await cron();
check('持续故障不重复通知、不写 KV', sent.length === 1 && env.EZX.puts === puts2);
down.delete(ub);
await cron();
check('恢复后发一条通知并清除状态', sent.length === 2 && sent[1].text.startsWith('🟢 美国') && !(await getState()).monitor[usId]);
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
check('删除服务器后清除它的状态', !(await getState()).monitor[usId] && sent.length === 3);

console.log('\n通过 ' + pass + '，失败 ' + fail);
process.exit(fail === 0 ? 0 : 1);
