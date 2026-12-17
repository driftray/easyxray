// 在本机运行 worker.js：用内存模拟 KV 和 D1，供测试和预览管理页面用，不需要 Cloudflare 账号
// 用法：ADMIN_PASSWORD=密码 node extras/worker/dev.mjs [端口]    （需要 Node 22.13 或更新版本）
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import worker from './worker.js';

export class MemKV {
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

// 只实现 worker.js 用到的 D1 方法
export class MemD1 {
  constructor() {
    this.sql = new DatabaseSync(':memory:');
    this.writes = 0;
  }
  prepare(text) {
    const stmt = (args) => ({
      bind: (...a) => stmt(a),
      all: async () => ({ results: this.sql.prepare(text).all(...args) }),
      first: async () => this.sql.prepare(text).get(...args) || null,
      run: async () => {
        if (!/^CREATE/.test(text)) this.writes++;
        return this.sql.prepare(text).run(...args);
      },
    });
    return stmt([]);
  }
  async batch(list) {
    this.sql.exec('BEGIN');
    try {
      const out = [];
      for (const s of list) out.push(await s.run());
      this.sql.exec('COMMIT');
      return out;
    } catch (e) {
      this.sql.exec('ROLLBACK');
      throw e;
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const connect = () => ({ opened: Promise.resolve({}), closed: Promise.resolve(), close: async () => {} });
  const env = { EZX: new MemKV(), DB: new MemD1(), ADMIN_PASSWORD: process.env.ADMIN_PASSWORD, TEST_CONNECT: connect };
  const server = createServer(async (req, res) => {
    const body = await new Promise((ok) => {
      const parts = [];
      req.on('data', (c) => parts.push(c)).on('end', () => ok(Buffer.concat(parts)));
    });
    const init = { method: req.method, headers: req.headers };
    if (body.length) init.body = body;
    const r = await worker.fetch(new Request('http://' + req.headers.host + req.url, init), env, { waitUntil() {} });
    res.writeHead(r.status, Object.fromEntries(r.headers));
    res.end(Buffer.from(await r.arrayBuffer()));
  });
  server.listen(Number(process.argv[2] || 8787), '127.0.0.1', () => console.log('http://127.0.0.1:' + server.address().port + '/admin'));
}
