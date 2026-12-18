#!/usr/bin/env bash
# 测试 tools/announce.sh：内容转换，以及发送成功和失败时的结果（用本机的假接口，不连接 Telegram）
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd)
T=$(mktemp -d)
srv=''
trap '[[ -z "${srv}" ]] || kill "${srv}" 2>/dev/null; rm -rf "${T}"' EXIT
pass=0 fail=0
check() {
    local name=$1
    shift
    if "$@" >/dev/null 2>&1; then pass=$((pass + 1)); printf '  ok    %s\n' "${name}"; else fail=$((fail + 1)); printf '  FAIL  %s\n' "${name}"; fi
}
release() { jq -n --arg b "$1" --arg t "${2:-v1.2.3}" --argjson d "${3:-false}" '{tag_name: $t, html_url: ("https://github.com/o/r/releases/tag/" + $t), body: $b, draft: $d, prerelease: false}' >"${T}/r.json"; }
out() { bash "${HERE}/tools/announce.sh" --print "${T}/r.json"; }
send() { TELEGRAM_BOT_TOKEN=123:secret EZ_TG_API="http://127.0.0.1:${port}" bash "${HERE}/tools/announce.sh" @example "${T}/r.json" >"${T}/log" 2>&1; }

release $'## 新功能\r\n\r\n- 支持 **粗体** 和 `a<b && "c"`\r\n- 见[文档](https://example.com/a?b=1&c=2#更新)\r\n\r\n普通 <b>文字</b>'
out >"${T}/o"
check "标题和版本" grep -qx '<b>easyxray 1.2.3 已发布</b>' "${T}/o"
check "小标题" grep -qx '<b>新功能</b>' "${T}/o"
check "列表、粗体和代码，特殊字符已转义" grep -qxF '• 支持 <b>粗体</b> 和 <code>a&lt;b &amp;&amp; &quot;c&quot;</code>' "${T}/o"
check "链接" grep -qxF '• 见<a href="https://example.com/a?b=1&amp;c=2#更新">文档</a>' "${T}/o"
check "说明里的 HTML 不生效" grep -qxF '普通 &lt;b&gt;文字&lt;/b&gt;' "${T}/o"
check "带升级方法和链接" grep -q 'releases/tag/v1.2.3' "${T}/o"
release "$(for i in $(seq 400); do echo "- 第 ${i} 项 <更新> 内容说明"; done)"
check "太长时截断，不超过 Telegram 的限制" bash -c "n=\$(bash ${HERE}/tools/announce.sh --print ${T}/r.json | sed 's/<[^>]*>//g' | jq -Rrs length) && ((n > 2000 && n < 4096)) && bash ${HERE}/tools/announce.sh --print ${T}/r.json | grep -qx '…'"
release ''
check "没有更新说明时也能生成" out
release x v1.2.3 true
check "草稿不发送" bash -c "! bash ${HERE}/tools/announce.sh --print ${T}/r.json"
release x 'v1.2.3-rc1'
check "测试版不发送" bash -c "! bash ${HERE}/tools/announce.sh --print ${T}/r.json"

cat >"${T}/s.mjs" <<'JS'
import { createServer } from 'node:http';
import { writeFileSync, existsSync } from 'node:fs';
const dir = process.argv[2];
createServer(async (q, r) => {
  let b = '';
  for await (const c of q) b += c;
  writeFileSync(dir + '/got.json', JSON.stringify({ url: q.url, body: JSON.parse(b) }));
  const bad = existsSync(dir + '/bad');
  r.writeHead(bad ? 400 : 200).end(JSON.stringify(bad ? { ok: false, description: 'Bad Request: chat not found' } : { ok: true }));
}).listen(0, '127.0.0.1', function () { writeFileSync(dir + '/port', String(this.address().port)); });
JS
node "${T}/s.mjs" "${T}" &
srv=$!
for _ in $(seq 100); do [[ -s "${T}/port" ]] && break; sleep 0.1; done
port=$(cat "${T}/port")
release '- 修复'
check "发送成功" send
check "发到指定的频道，用 HTML 格式，不显示链接预览" jq -e '.url == "/bot123:secret/sendMessage" and .body.chat_id == "@example" and .body.parse_mode == "HTML" and .body.link_preview_options.is_disabled' "${T}/got.json"
touch "${T}/bad"
check "Telegram 拒绝时返回失败并显示原因" bash -c "! TELEGRAM_BOT_TOKEN=123:secret EZ_TG_API=http://127.0.0.1:${port} bash ${HERE}/tools/announce.sh @example ${T}/r.json >${T}/log 2>&1 && grep -q 'chat not found' ${T}/log"
check "输出里没有令牌" bash -c "! grep -q secret ${T}/log"
check "没有设置令牌时失败" bash -c "! env -u TELEGRAM_BOT_TOKEN bash ${HERE}/tools/announce.sh @example ${T}/r.json"

printf '通过 %d，失败 %d\n' "${pass}" "${fail}"
((fail == 0))
