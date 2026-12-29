#!/usr/bin/env bash
# 冒烟测试：在临时目录里以测试模式（EZ_NO_SYSTEM=1）跑一遍安装和常用命令，检查生成的配置
# 用法：XRAY=/path/to/xray bash tests/smoke.sh
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd)
XRAY=${XRAY:?请用 XRAY=/path/to/xray 指定 xray 程序}
R=$(mktemp -d)
trap 'rm -rf "${R}"' EXIT
export EZ_ROOT="${R}" EZ_HOME="${HERE}" EZ_NO_SYSTEM=1 EZ_XRAY_BIN="${XRAY}"
C="${R}/etc/easyxray/xray/config.json"
pass=0 fail=0
# 测试模式不监听端口，机器上其他程序占用 443 等端口时不应影响结果：让端口检查总是返回空闲
mkdir -p "${R}/fakebin"
printf '#!/bin/sh\nexit 0\n' >"${R}/fakebin/ss"
chmod +x "${R}/fakebin/ss"
export PATH="${R}/fakebin:${PATH}"

x() { bash "${HERE}/easyxray" "$@"; }
check() {
    local name=$1
    shift
    if "$@" >/dev/null 2>&1; then
        pass=$((pass + 1))
        printf '  ok    %s\n' "${name}"
    else
        fail=$((fail + 1))
        printf '  FAIL  %s\n' "${name}"
    fi
}
cfg() { jq -e "$1" "${C}"; }
# 第一个通用订阅文件 / mihomo 订阅文件
# 管理页面只接受已知写法的节点（extras/worker 的 cleanNodes），这里用实际生成的节点核对。没有 node 时跳过
worker_accepts() { ! command -v node >/dev/null 2>&1 || node "${HERE}/extras/worker/test.mjs" --nodes "$@"; }
sub_plain() { find "${R}/etc/easyxray/subscribe" -type f ! -name '*.yaml' ! -name '*.json' | sort | head -1; }
sub_yaml() { find "${R}/etc/easyxray/subscribe" -type f -name '*.yaml' | sort | head -1; }
xray_ok() { XRAY_LOCATION_ASSET=$(dirname "${XRAY}") "${XRAY}" run -test -confdir "${R}/etc/easyxray/xray" </dev/null; }

mkdir -p "${R}/etc/easyxray/tls"
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 30 -subj "/CN=test.example.com" \
    -keyout "${R}/etc/easyxray/tls/test.example.com.key" -out "${R}/etc/easyxray/tls/test.example.com.crt" 2>/dev/null
cp "${R}/etc/easyxray/tls/test.example.com.crt" "${R}/cert.crt" && cp "${R}/etc/easyxray/tls/test.example.com.key" "${R}/cert.key"

echo "安装"
x install --domain test.example.com --full >/dev/null 2>&1
check "完全安装后有 5 个入站" cfg '.inbounds | length == 5'
check "Xray 配置校验通过" xray_ok
check "状态文件记录了安装的 Xray 版本" jq -e --arg v "v$("${XRAY}" version | awk 'NR==1{print $2}')" '.xray.version == $v' "${R}/etc/easyxray/state.json"
check "Reality-Vision 在 443" cfg '.inbounds[] | select(.tag == "reality-vision") | .port == 443'
check "Hysteria2 端口在 16384~16402" jq -e '.protocols.hysteria2.port | . >= 16384 and . <= 16402' "${R}/etc/easyxray/state.json"
check "其他协议端口在 8000~8100" jq -e '[.protocols | to_entries[] | select(.key != "reality-vision" and .key != "hysteria2") | .value.port] | all(. >= 8000 and . <= 8100)' "${R}/etc/easyxray/state.json"
N="${R}/etc/nginx/conf.d/easyxray.conf"
xport=$(jq -r '.protocols["xhttp-tls"].port' "${R}/etc/easyxray/state.json")
xpath=$(jq -r '.protocols["xhttp-tls"].path' "${R}/etc/easyxray/state.json")
check "XHTTP-TLS 的 Xray 只监听本机" cfg '.inbounds[] | select(.tag == "xhttp-tls") | .listen == "127.0.0.1" and .port == 31307 and .streamSettings.security == "none"'
check "XHTTP-TLS 端口由 Nginx 监听" grep -q "listen ${xport} ssl" "${N}"
check "XHTTP-TLS 路径用 grpc_pass 转给 Xray" grep -q "location ^~ ${xpath}/" "${N}"
check "XHTTP-TLS 传递真实 IP 且不可伪造" bash -c "grep -q 'grpc_set_header X-Forwarded-For \$remote_addr;' ${N} && jq -e '.inbounds[] | select(.tag == \"xhttp-tls\") | .streamSettings.sockopt.trustedXForwardedFor == [\"X-Forwarded-For\"]' ${C} >/dev/null"
check "有域名时 Reality 回落到本机站点，不限速" cfg '[.inbounds[] | .streamSettings.realitySettings? // empty | has("limitFallbackUpload")] | (length == 2 and all(. == false))'
check "伪装域名候选里没有 Cloudflare 上的 www.3m.com" bash -c "! grep -q '3m.com' ${HERE}/lib/target.sh"
check "TLS-Vision 支持 h2 并按 ALPN 回落" cfg '.inbounds[] | select(.tag == "vless-tls-vision") | .streamSettings.tlsSettings.alpn == ["h2", "http/1.1"] and .settings.fallbacks == [{alpn: "h2", dest: "127.0.0.1:31308"}, {dest: "127.0.0.1:31306"}]'
check "Nginx 有 HTTP/2 回落站点" grep -q "listen 127.0.0.1:31308" "${N}"
check "XHTTP-TLS 分享链接端口不变" bash -c "base64 -d <\$(ls ${R}/etc/easyxray/subscribe/* | grep -v yaml | head -1) 2>/dev/null | grep -q 'type=xhttp&sni' && base64 -d <\$(ls ${R}/etc/easyxray/subscribe/* | grep -v yaml | head -1) | grep -q '@test.example.com:${xport}?encryption=none&security=tls&type=xhttp'"
check "端口互不重复" cfg '[.inbounds[].port] | length == (unique | length)'
check "所有入站开启嗅探 routeOnly" cfg '[.inbounds[].sniffing.routeOnly] | all'
check "Reality shortId 不是旧脚本的固定值" cfg '[.inbounds[] | .streamSettings.realitySettings.shortIds? // empty | .[]] | all(. != "6ba85179e30d4fc2")'
check "新安装默认屏蔽 QUIC" cfg '[.routing.rules[] | select(.network == "udp" and .port == "443" and .outboundTag == "block")] | length == 1'
sub_file=$(sub_plain)
check "订阅链接不含 fp" bash -c "! base64 -d < ${sub_file} | grep -q 'fp='"
check "订阅有 5 条链接" bash -c "[[ \$(base64 -d < ${sub_file} | wc -l) -eq 5 ]]"
mihomo_file=${sub_file}.yaml
check "mihomo 配置有 5 个节点且都在三个策略组里" bash -c "[[ \$(grep -c '^  - name: \"' ${mihomo_file}) -eq 5 && \$(grep -c '^      - \"' ${mihomo_file}) -eq 15 ]]"
check "mihomo 有自动选择和故障切换，默认自动选择" bash -c "grep -A3 '^  - name: easyxray' ${mihomo_file} | tail -1 | grep -q -- '- 自动选择' && grep -A1 '^  - name: 自动选择' ${mihomo_file} | grep -q 'type: url-test' && grep -A1 '^  - name: 故障切换' ${mihomo_file} | grep -q 'type: fallback'"
check "mihomo 的 Reality 节点打开 ML-KEM" bash -c "[[ \$(grep -c 'support-x25519mlkem768: true' ${mihomo_file}) -eq 2 ]]"
json_file=${sub_file}.json
check "JSON 订阅有 5 个节点，链接和通用订阅一致" bash -c "jq -e '.format == \"easyxray-nodes\" and .version == 1 and (.nodes | length == 5)' ${json_file} >/dev/null && diff <(jq -r '.nodes[].link' ${json_file}) <(base64 -d < ${sub_file})"
check "JSON 订阅每个节点有协议、label 和 mihomo 片段" jq -e '[.nodes[] | (.protocol | length > 0) and (.label | test("^[A-Za-z0-9-]+$")) and (.mihomo | startswith("  - name: \"")) and (.label as $l | .name | endswith("_" + $l))] | all' "${json_file}"
check "JSON 订阅的 mihomo 片段和 mihomo 订阅一致" bash -c "diff <(jq -r '.nodes[].mihomo' ${json_file}) <(sed -n '/^proxies:/,/^proxy-groups:/p' ${mihomo_file} | sed '1d;\$d')"
check "管理页面接受全部协议的节点" worker_accepts "${json_file}"
check "Nginx 提供 JSON 订阅" grep -q '/json\$" {' "${N}"
check "Nginx 提供 mihomo 订阅" grep -q 'mihomo_token.yaml' "${N}"
check "第一个用户是 @xray.fake" bash -c "grep -q '@xray.fake' ${R}/etc/easyxray/state.json"

echo "用户"
x user add alice@example.com >/dev/null 2>&1
x user add >/dev/null 2>&1
check "加两个用户后每个入站 3 个用户" cfg '[.inbounds[] | (.settings.clients // .settings.users) | length] | all(. == 3)'
check "重复邮箱被拒绝" bash -c "! bash ${HERE}/easyxray user add alice@example.com"
check "错误邮箱被拒绝" bash -c "! bash ${HERE}/easyxray user add not-an-email"
check "每个用户一个订阅文件" bash -c "[[ \$(ls ${R}/etc/easyxray/subscribe | grep -Evc '\\.(yaml|json)\$') -eq 3 ]]"
check "每个用户一个 mihomo 配置" bash -c "[[ \$(ls ${R}/etc/easyxray/subscribe | grep -c '\\.yaml\$') -eq 3 ]]"
check "每个用户一个 JSON 订阅" bash -c "[[ \$(ls ${R}/etc/easyxray/subscribe | grep -c '\\.json\$') -eq 3 ]]"
x user del alice@example.com >/dev/null 2>&1
check "删除后配置里没有 alice" bash -c "! grep -q alice ${C}"
check "删除后订阅文件剩 2 个" bash -c "[[ \$(ls ${R}/etc/easyxray/subscribe | wc -l) -eq 6 ]]"

echo "分流"
x route add direct "geosite:cn,Example.COM,1.2.3.0/24,geoip:cn" >/dev/null 2>&1
check "域名规则规范为 domain:" cfg '.routing.rules[] | select(.domain) | .domain | index("domain:example.com")'
check "有 IP 规则时 IPIfNonMatch" cfg '.routing.domainStrategy == "IPIfNonMatch"'
check "未配置 WARP 时拒绝 warp-ipv4 规则" bash -c "! bash ${HERE}/easyxray route add warp-ipv4 geosite:anthropic"
check "未配置 WARP 时拒绝 warp ipv6" bash -c "! bash ${HERE}/easyxray warp ipv6 on"
check "未配置 WARP 时拒绝 warp recover" bash -c "! bash ${HERE}/easyxray warp recover on"
# 模拟老版本开启的 WARP（没有 preferIPv6 字段），不联网注册
SF="${R}/etc/easyxray/state.json"
jq '.outbounds["warp-ipv4"] = {type: "warp", privateKey: "aGVsbG9oZWxsb2hlbGxvaGVsbG9oZWxsb2hlbGxvMDA=", peerPublicKey: "bmXOC+F1FxEMF9dyiK2H5/1SUtzH0JuVo51h2wPfgyo=",
    addressV4: "172.16.0.2/32", addressV6: "2606:4700:110:8000::1/128", reserved: [1, 2, 3], endpoint: "162.159.192.1:2408"}' "${SF}" >"${SF}.tmp" && mv "${SF}.tmp" "${SF}"
x apply >/dev/null 2>&1
W='.outbounds[] | select(.tag == "warp-ipv4") | .settings'
check "老配置的 WARP 只用 IPv4、内核 TUN" cfg "${W} | .address == [\"172.16.0.2/32\"] and (has(\"noKernelTun\") | not) and (has(\"domainStrategy\") | not)"
x warp ipv6 on >/dev/null 2>&1
check "warp ipv6 on：IPv4 和 IPv6 地址都配、用户态网络栈" cfg "${W} | .address == [\"172.16.0.2/32\", \"2606:4700:110:8000::1/128\"] and .noKernelTun == true"
check "warp ipv6 on 后配置有效" xray_ok
x warp ipv6 off >/dev/null 2>&1
check "warp ipv6 off：恢复只用 IPv4、内核 TUN" cfg "${W} | .address == [\"172.16.0.2/32\"] and (has(\"noKernelTun\") | not)"
jq '.outbounds["warp-ipv4"].addressV6 = "" | .outbounds["warp-ipv4"].preferIPv6 = true' "${SF}" >"${SF}.tmp" && mv "${SF}.tmp" "${SF}"
check "WARP 没有 IPv6 地址时拒绝 warp ipv6 on" bash -c "! bash ${HERE}/easyxray warp ipv6 on"
x apply >/dev/null 2>&1
check "没有 IPv6 地址时即使 preferIPv6 也只用 IPv4" cfg "${W} | .address == [\"172.16.0.2/32\"] and (has(\"noKernelTun\") | not)"
jq '.routing.rules = []' "${SF}" >"${SF}.tmp" && cp "${SF}" "${SF}.rules" && mv "${SF}.tmp" "${SF}"
x route add warp-ipv4 geosite:cn,geoip:cn >/dev/null 2>&1
x route add direct direct.example.cn >/dev/null 2>&1
x route add block block.example.cn >/dev/null 2>&1
check "规则顺序固定为屏蔽、直连、WARP，与添加顺序无关" cfg '[.routing.rules[] | select(.domain or .ip) | .outboundTag] == ["block", "direct", "warp-ipv4", "warp-ipv4"]'
check "route list 按生效顺序显示" bash -c "bash ${HERE}/easyxray route list | grep -E '^(block|direct|warp-ipv4):' | xargs | grep -qx 'block: direct: warp-ipv4:'"
mv "${SF}.rules" "${SF}"
x apply >/dev/null 2>&1
check "自动恢复默认关闭：没有检查入口" cfg '([.inbounds[] | select(.tag == "warp-check")] | length == 0) and ([.routing.rules[] | select(.inboundTag)] | length == 0)'
EZ_TEST_WARP=down x warp check >/dev/null 2>&1
check "自动恢复关闭时不检查" bash -c "[[ ! -e ${R}/etc/easyxray/warp-status.json ]]"
printf '4\n8\n\n0\n' | x menu >/dev/null 2>&1
check "菜单打开自动恢复" jq -e '.outbounds["warp-ipv4"].autoRecover == true' "${SF}"
check "打开自动恢复后配置有效" xray_ok
check "打开后有只监听本机的检查入口，固定走 WARP" cfg '(.inbounds[] | select(.tag == "warp-check") | .listen == "127.0.0.1" and .port == 31310 and .settings.address == "www.cloudflare.com") and (.routing.rules[0] | .inboundTag == ["warp-check"] and .outboundTag == "warp-ipv4")'
WS="${R}/etc/easyxray/warp-status.json"
warp_check_with() { EZ_TEST_WARP=$1 bash "${HERE}/easyxray" warp check >/dev/null 2>&1; }
warp_is() { jq -e --argjson f "$1" --argjson n "$2" '.fails == $f and (.restarts | length) == $n' "${WS}"; }
warp_check_with ok
check "WARP 正常时不写状态" bash -c "[[ ! -e ${WS} ]]"
warp_check_with down; warp_check_with offline
check "服务器自己不能上网时不计数" warp_is 1 0
warp_check_with down; warp_check_with ok
check "恢复后重新计数" warp_is 0 0
warp_check_with down; warp_check_with down
check "连续 2 次不通时不重启" warp_is 2 0
warp_check_with down
check "连续 3 次不通时重启，并重新计数" warp_is 0 1
for _ in 1 2 3 4 5 6 7; do warp_check_with down; done
check "一直不通时，24 小时内最多重启 3 次" bash -c "jq -e '.restarts | length == 3' ${WS} && ! EZ_TEST_WARP=down bash ${HERE}/easyxray warp check 2>&1 | grep -q '重启 Xray$'"
jq '.restarts |= map(. - 90000) | .fails = 2' "${WS}" >"${WS}.tmp" && mv "${WS}.tmp" "${WS}"
warp_check_with down
check "超过 24 小时后可以再次重启，旧记录清除" warp_is 0 1
echo broken >"${WS}"
warp_check_with down
check "状态文件损坏时重新开始" warp_is 1 0
rm -f "${WS}"
x warp recover off >/dev/null 2>&1
check "关闭自动恢复后没有检查入口" cfg '[.inbounds[] | select(.tag == "warp-check")] | length == 0'
x warp recover on >/dev/null 2>&1
jq 'del(.outbounds["warp-ipv4"])' "${SF}" >"${SF}.tmp" && mv "${SF}.tmp" "${SF}"
x apply >/dev/null 2>&1
check "关闭 WARP 后没有检查入口" cfg '([.inbounds[] | select(.tag == "warp-check")] | length == 0) and ([.routing.rules[] | select(.inboundTag)] | length == 0)'
check "无法识别的规则被拒绝" bash -c "! bash ${HERE}/easyxray route add direct 'not a domain'"
x route add direct "anthropic,OpenAI" >/dev/null 2>&1
check "不带前缀的名称识别为 geosite" cfg '.routing.rules[] | select(.domain) | .domain | (index("geosite:anthropic") and index("geosite:openai"))'
check "geosite 里没有的名称被拒绝" bash -c "! bash ${HERE}/easyxray route add direct notexist123"
check "被拒绝时规则不变" bash -c "! grep -q notexist123 ${R}/etc/easyxray/state.json"
x route del direct "anthropic,openai" >/dev/null 2>&1
check "用名称删除 geosite 规则" bash -c "! grep -q 'geosite:anthropic' ${R}/etc/easyxray/state.json"
x route quic block >/dev/null 2>&1
check "QUIC 屏蔽排在分流规则之前" cfg '[.routing.rules[0:2][] | select(.network == "udp")] | length == 1'
x route quic allow >/dev/null 2>&1
x route del direct "1.2.3.0/24,geoip:cn" >/dev/null 2>&1
check "删掉 IP 规则后回到 AsIs" cfg '.routing.domainStrategy == "AsIs"'
check "QUIC 屏蔽已关闭" cfg '[.routing.rules[] | select(.network == "udp")] | length == 0'

echo "协议"
check "xray use 不认识的选项被拒绝" bash -c "! bash ${HERE}/easyxray xray use --bad"
check "xray use 加 -y 时仍检查安全版本" bash -c "! bash ${HERE}/easyxray xray use v26.10.21 -y"
check "不能换到低于安全版本的 Xray" bash -c "! bash ${HERE}/easyxray xray use v26.10.21 2>&1 | grep -q 已切换 && bash ${HERE}/easyxray xray use v26.10.21 2>&1 | grep -q 低于安全版本"
x mptcp on >/dev/null
check "mptcp on 记入状态文件" jq -e '.system.mptcpAllowed == true' "${R}/etc/easyxray/state.json"
x mptcp off >/dev/null
check "mptcp off 恢复默认关闭" jq -e '.system | has("mptcpAllowed") | not' "${R}/etc/easyxray/state.json"
port_before=$(jq -r '.inbounds[] | select(.tag == "vless-tls-vision") | .port' "${C}")
x protocol disable vless-tls-vision >/dev/null 2>&1
check "关闭后少一个入站" cfg '.inbounds | length == 4'
x protocol enable vless-tls-vision >/dev/null 2>&1
check "重新开启后沿用原端口" cfg ".inbounds[] | select(.tag == \"vless-tls-vision\") | .port == ${port_before}"

echo "Hysteria2 设置"
S="${R}/etc/easyxray/state.json"
hy() { cfg ".inbounds[] | select(.tag == \"hysteria2\") | $1"; }
links() { base64 -d <"$(sub_plain)"; }
mihomo() { cat "$(sub_yaml)"; }
export R
export -f links mihomo sub_plain sub_yaml
check "新安装默认不混淆" hy '.streamSettings | has("finalmask") | not'
check "不混淆时链接和 mihomo 配置里没有混淆参数" bash -c "! (links; mihomo) | grep -q obfs"
x protocol set hysteria2 obfs on >/dev/null 2>&1
check "管理页面接受带混淆的节点" worker_accepts "$(sub_plain).json"
check "打开混淆后入站有 Salamander" hy '.streamSettings.finalmask.udp[0].type == "salamander"'
check "打开混淆后链接和 mihomo 配置带混淆密码" bash -c "pw=\$(jq -r .protocols.hysteria2.obfsPassword ${S}); links | grep -q \"obfs=salamander&obfs-password=\${pw}\" && mihomo | grep -q \"obfs-password: \${pw}\""
check "打开混淆后配置有效" xray_ok
jq 'del(.protocols.hysteria2.obfs)' "${S}" >"${R}/s.tmp" && cat "${R}/s.tmp" >"${S}"
x apply >/dev/null 2>&1
check "旧版本状态文件（有混淆密码、没有 obfs）升级后保持混淆" hy '.streamSettings.finalmask.udp[0].type == "salamander"'
opw=$(jq -r .protocols.hysteria2.obfsPassword "${S}")
x rekey hysteria2 >/dev/null 2>&1
check "旧版本状态文件更换密钥后保持混淆，密码已更换" hy ".streamSettings.finalmask.udp[0] | .type == \"salamander\" and .settings.password != \"${opw}\""
x protocol set hysteria2 obfs off >/dev/null 2>&1
check "关闭混淆" hy '.streamSettings | has("finalmask") | not'
hport=$(jq -r .protocols.hysteria2.port "${S}")
x protocol set hysteria2 hop on >/dev/null 2>&1
check "管理页面接受带端口跳跃的节点" worker_accepts "$(sub_plain).json"
check "端口跳跃默认范围 16384-16402" jq -e '.protocols.hysteria2.hopPorts == "16384-16402"' "${S}"
check "端口跳跃链接带 mport，mihomo 配置带 ports" bash -c "links | grep -q 'mport=16384-16402' && mihomo | grep -q 'ports: 16384-16402'"
check "生成 nftables 转发规则" grep -q "udp dport 16384-16402 redirect to :${hport}" "${R}/etc/easyxray/hop.nft"
check "转发规则只处理发给本机的包" grep -q "fib daddr type local udp dport" "${R}/etc/easyxray/hop.nft"
check "范围不正确时拒绝" bash -c "! bash ${HERE}/easyxray protocol set hysteria2 hop on 100-200 && ! bash ${HERE}/easyxray protocol set hysteria2 hop on 20000-30000"
check "拒绝后范围不变" jq -e '.protocols.hysteria2.hopPorts == "16384-16402"' "${S}"
x rekey hysteria2 >/dev/null 2>&1
check "重新生成密钥后保留混淆和端口跳跃设置" jq -e '.protocols.hysteria2 | .obfs == false and .hopPorts == "16384-16402"' "${S}"
x protocol set hysteria2 hop off >/dev/null 2>&1
check "关闭端口跳跃后删除规则和 mport" bash -c "[[ ! -e ${R}/etc/easyxray/hop.nft ]] && ! links | grep -q mport"
# CloudFront 节点：多一个节点，服务端配置和原来的节点不变
cdnsub() { bash "${HERE}/easyxray" protocol set xhttp-tls cdn "$@" >/dev/null 2>&1; }
cdntok=$(jq -r '.users[0].subToken' "${R}/etc/easyxray/state.json")
cdnf="${R}/etc/easyxray/subscribe/${cdntok}"
jq -S '.nodes' "${cdnf}.json" >"${R}/cdn-before.json"
cat "${R}"/etc/easyxray/xray/*.json >"${R}/cdn-xray-before"
check "CloudFront 域名和下行地址不正确时拒绝" bash -c "! bash ${HERE}/easyxray protocol set xhttp-tls cdn https://d1.cloudfront.net && ! bash ${HERE}/easyxray protocol set xhttp-tls cdn d1.cloudfront.net 'a b' && ! bash ${HERE}/easyxray protocol set xhttp-tls cdn"
cdnsub d1.cloudfront.net 192.0.2.10
check "多一个只供手动选择的 CloudFront 节点" jq -e '[.nodes[] | select(.manual)] | length == 1 and .[0].label == "XHTTP-CloudFront" and .[0].protocol == "xhttp-tls"' "${cdnf}.json"
check "管理页面接受 CloudFront 节点" worker_accepts "${cdnf}.json"
check "原来的节点和 Xray 配置不变" bash -c "jq -S '[.nodes[] | select(.manual | not)]' ${cdnf}.json | diff - ${R}/cdn-before.json && cat ${R}/etc/easyxray/xray/*.json | diff - ${R}/cdn-xray-before"
cdnlink=$(jq -r '.nodes[] | select(.manual) | .link' "${cdnf}.json")
cdnparam() {
    local v
    v=$(sed -n "s/.*[?&]$1=\([^&#]*\).*/\1/p" <<<"${cdnlink}")
    printf '%b' "${v//%/\\x}"
}
check "链接的 extra 里有下行设置" jq -e --arg p "${xpath}" '.downloadSettings | .address == "192.0.2.10" and .port == 443 and .tlsSettings.serverName == "d1.cloudfront.net" and .xhttpSettings.host == "d1.cloudfront.net" and .xhttpSettings.path == $p' <<<"$(cdnparam extra)"
check "链接带 Shadowrocket 的下行设置" jq -e '.[""] | .downloadTargetHost == "192.0.2.10" and .downloadTargetPort == "443" and .downloadHTTPHost == "d1.cloudfront.net"' <<<"$(cdnparam obfsParam)"
check "上行仍然直连服务器" bash -c "[[ '${cdnlink}' == vless://*:${xport}\?* ]]"
check "mihomo 里只能手动选择 CloudFront 节点" bash -c "[[ \$(grep -c 'XHTTP-CloudFront' ${cdnf}.yaml) == 2 ]] && grep -A6 'download-settings:' ${cdnf}.yaml | grep -q 'server: 192.0.2.10'"
check "协议列表显示 CloudFront 节点" bash -c "bash ${HERE}/easyxray protocol list | grep -q 'CloudFront 节点已开启'"
cdnsub off
check "关闭后恢复原样" bash -c "jq -S .nodes ${cdnf}.json | diff - ${R}/cdn-before.json"
check "Hysteria2 只有自己有可调整的设置" bash -c "! bash ${HERE}/easyxray protocol set xhttp-tls obfs on"
check "HTTP/3 探测返回伪装站" hy '.streamSettings.hysteriaSettings.masquerade | .type == "file" and (.dir | endswith("/www/site"))'
check "默认不设置带宽" jq -e '.protocols.hysteria2 | has("bandwidth") | not' "${S}"
x protocol set hysteria2 bandwidth 300 500 >/dev/null 2>&1
check "设置带宽后写入 brutalUp 和 brutalDown" hy '.streamSettings.finalmask.quicParams == {brutalUp: "300 mbps", brutalDown: "500 mbps"}'
check "设置带宽后配置有效" xray_ok
x protocol set hysteria2 obfs on >/dev/null 2>&1
check "带宽和混淆可以同时开启" hy '.streamSettings.finalmask | has("udp") and has("quicParams")'
check "带宽和混淆同时开启时配置有效" xray_ok
x protocol set hysteria2 obfs off >/dev/null 2>&1
check "带宽不正确时拒绝" bash -c "! bash ${HERE}/easyxray protocol set hysteria2 bandwidth 0 500 && ! bash ${HERE}/easyxray protocol set hysteria2 bandwidth abc 500 && ! bash ${HERE}/easyxray protocol set hysteria2 bandwidth 300"
check "测速失败时不改变带宽" bash -c "! bash ${HERE}/easyxray protocol set hysteria2 bandwidth test && jq -e '.protocols.hysteria2.bandwidth == {up: 300, down: 500}' ${S}"
x protocol set hysteria2 bandwidth off >/dev/null 2>&1
cat >"${R}/apply-test.sh" <<EOF
source "${HERE}/lib/common.sh"
for f in "${HERE}"/lib/*.sh "${HERE}"/protocols/*.sh; do source "\${f}"; done
EOF
cp "${S}" "${R}/state.before"
check "应用时出错：状态恢复且不留备份文件" bash -c "source ${R}/apply-test.sh; xray_config_json() { return 1; }; apply_change state_update '.applyTest = 1' 2>/dev/null; cmp -s ${S} ${R}/state.before && ! ls ${S}.bak.* 2>/dev/null"
check "应用时 SSH 断开不中断" bash -c "source ${R}/apply-test.sh; ez_apply() { kill -HUP \$\$; return 0; }; apply_change state_update '.applyTest = 1' && jq -e '.applyTest == 1' ${S} >/dev/null && ! ls ${S}.bak.* 2>/dev/null"
cp "${R}/state.before" "${S}"
check "清除带宽后状态里没有带宽" jq -e '.protocols.hysteria2 | has("bandwidth") | not' "${S}"
for v in "26.12.22 0" "27.1.5 0" "26.11.9 1"; do
    check "Xray ${v% *} 的带宽提示" bash -c "source ${R}/apply-test.sh; xray_installed_version() { echo v${v% *}; }; hysteria2_bandwidth_optional; [[ \$? == ${v#* } ]]"
done
check "清除带宽后没有 finalmask" hy '.streamSettings | has("finalmask") | not'
x protocol set hysteria2 port 16400 >/dev/null 2>&1
check "修改 Hysteria2 端口" hy '.port == 16400'
check "端口已分配给其他协议时拒绝" bash -c "! bash ${HERE}/easyxray protocol set hysteria2 port 443"
check "端口不正确时拒绝" bash -c "! bash ${HERE}/easyxray protocol set hysteria2 port 70000"
check "改端口后其他设置不变" jq -e '.protocols.hysteria2 | .port == 16400 and .obfs == false and (has("hopPorts") | not)' "${S}"

echo "apply 与回滚"
before=$(jq -S . "${C}")
x apply >/dev/null 2>&1
check "连续 apply 配置不变" bash -c "[[ \"\$(jq -S . ${C})\" == '${before//\'/}' ]]"
cp "${R}/etc/easyxray/state.json" "${R}/state.ok"
jq '.protocols["hysteria2"].port = 443' "${R}/state.ok" >"${R}/etc/easyxray/state.json"
x apply >/dev/null 2>&1
check "端口冲突时 apply 失败且旧配置保留" cfg '.inbounds | length == 5'
cp "${R}/state.ok" "${R}/etc/easyxray/state.json"
x protocol disable hysteria2 >/dev/null 2>&1
# 让某个命令在参数符合 $2 时失败，模拟生成出错或磁盘写满
broken() {
    mkdir -p "${R}/broken"
    printf '#!/bin/bash\ncase "$*" in %s) exit 5 ;; esac\nexec %s "$@"\n' "$2" "$(command -v "$1")" >"${R}/broken/$1"
    chmod +x "${R}/broken/$1"
}
live_files() { (cd "${R}/etc" && find easyxray/state.json easyxray/xray easyxray/subscribe easyxray/snapshots nginx -type f -exec cksum {} + | sort); }
# 出错时命令要失败、说明原因，正在使用的文件一个都不变，也不留下临时目录
check_broken() {
    local name=$1 want=$2 before out rc
    shift 2
    before=$(live_files)
    out=$(PATH="${R}/broken:${PATH}" x "$@" 2>&1 </dev/null)
    rc=$?
    check "${name}：返回失败并说明原因" test "${rc}:$(grep -c "${want}" <<<"${out}")" == "1:1"
    check "${name}：原来的文件不变" test "$(live_files)" == "${before}"
    check "${name}：不留下临时目录" test -z "$(find "${R}/etc/easyxray" -maxdepth 1 -name '.apply.*')"
    rm -rf "${R}/broken"
}
broken jq '*easyxray-nodes*'
check_broken "JSON 订阅生成失败" "生成订阅失败" apply
broken jq '*easyxray-nodes*'
check_broken "添加用户时订阅生成失败" "生成订阅失败" user add broken@xray.fake
broken jq '*protocol:\ \$p*'
check_broken "订阅节点生成失败" "生成订阅失败" apply
broken base64 '*'
check_broken "通用订阅写入失败" "生成订阅失败" apply
broken cp '*snapshots*'
check_broken "快照保存失败" "保存快照失败" apply
broken mv '*/subscribe'*
check_broken "替换文件失败" "写入新配置失败" apply
x rollback >/dev/null 2>&1
check "rollback 恢复到关闭 Hysteria2 之前" cfg '[.inbounds[].tag] | index("hysteria2")'
check "rollback 后状态文件和配置一致" jq -e '.protocols.hysteria2.enabled == true' "${R}/etc/easyxray/state.json"

echo "关闭 Reality-Vision"
rv_key=$(jq -r '.protocols["reality-vision"].privateKey' "${R}/etc/easyxray/state.json")
check "Nginx 平时不监听 443" bash -c "! grep -q 'listen 443 ' ${N}"
x protocol disable reality-vision >/dev/null 2>&1
check "有域名时可以关闭 Reality-Vision" cfg '[.inbounds[].tag] | index("reality-vision") | not'
check "关闭后 Nginx 在 443 提供伪装站和订阅" bash -c "grep -q 'listen 443 ssl' ${N} && [[ \$(grep -c '(?<token>' ${N}) -eq 2 ]]"
check "关闭后 Reality-XHTTP 仍回落到本机站点" cfg '.inbounds[] | select(.tag == "reality-xhttp") | .streamSettings.realitySettings.target == "127.0.0.1:31305"'
check "关闭后配置有效" xray_ok
check "订阅里没有 Reality-Vision 节点" bash -c "! links | grep -q 'flow=xtls-rprx-vision&' || ! links | grep -q 'security=reality&type=tcp'"
x protocol enable reality-vision >/dev/null 2>&1
check "重新开启后回到 443，密钥不变，Nginx 不再监听 443" bash -c "jq -e --arg k '${rv_key}' '.protocols[\"reality-vision\"] | .enabled == true and .port == 443 and .privateKey == \$k' ${R}/etc/easyxray/state.json >/dev/null && ! grep -q 'listen 443 ' ${N}"
check "重新开启后配置有效" xray_ok

echo "更新"
# 在程序目录的副本上测试，用本地目录代替 Release 下载地址；发布包里的版本号改成 9.9.9 以便确认已替换
P="${R}/prog" REL="${R}/rel"
mkdir -p "${P}" "${REL}/src"
(cd "${HERE}" && tar --exclude .git --exclude tests --exclude tools -cf - .) | tar -xf - -C "${REL}/src"
(cd "${HERE}" && tar --exclude .git -cf - .) | tar -xf - -C "${P}"
mkdir -p "${P}/bin" "${P}/.git" && touch "${P}/bin/marker"
perl -pi -e 's/^EZ_VERSION=.*/EZ_VERSION=9.9.9/' "${REL}/src/lib/common.sh"
(cd "${REL}/src" && tar -czf ../easyxray.tar.gz .) && (cd "${REL}" && shasum -a 256 easyxray.tar.gz >easyxray.tar.gz.sha256)
up() { EZ_HOME="${P}" EZ_RELEASE_BASE="file://${REL}" bash "${P}/easyxray" update "$@"; }
cp "${REL}/easyxray.tar.gz.sha256" "${REL}/good.sha256"
echo "0000000000000000000000000000000000000000000000000000000000000000  easyxray.tar.gz" >"${REL}/easyxray.tar.gz.sha256"
check "SHA256 不符时拒绝更新" bash -c "! EZ_HOME=${P} EZ_RELEASE_BASE=file://${REL} bash ${P}/easyxray update 9.9.9"
check "拒绝更新后程序没有变化" cmp -s "${HERE}/lib/common.sh" "${P}/lib/common.sh"
cp "${REL}/good.sha256" "${REL}/easyxray.tar.gz.sha256"
(umask 077 && up 9.9.9 >/dev/null 2>&1)
check "umask 较严时，更新后的程序目录普通用户也能进入" bash -c "[[ \$(stat -c %a ${P} 2>/dev/null || stat -f %Lp ${P}) == 755 ]]"
check "更新后是新版本" grep -q '^EZ_VERSION=9.9.9' "${P}/lib/common.sh"
check "更新保留 bin/ 里的 Xray" test -f "${P}/bin/marker"
check "更新删除 git clone 留下的 .git" test ! -e "${P}/.git"
check "更新后配置仍然有效" xray_ok
check "上一版整体保留在 .prev（不含 bin/），没有留下临时目录" bash -c "cmp -s ${HERE}/lib/common.sh ${R}/prog.prev/lib/common.sh && test ! -e ${R}/prog.prev/bin && test ! -e ${R}/prog.new && test ! -e ${R}/prog.failed"
# 新版本生成的配置通不过校验时换回原来的程序
mkdir -p "${REL}/bad" && (cd "${REL}/src" && tar -cf - .) | tar -xf - -C "${REL}/bad"
perl -pi -e 's/^EZ_VERSION=.*/EZ_VERSION=9.9.10/' "${REL}/bad/lib/common.sh"
printf '\noutbounds_json() { printf "[{\\"protocol\\": \\"no-such-protocol\\"}]"; }\n' >>"${REL}/bad/lib/render.sh"
(cd "${REL}/bad" && tar -czf ../easyxray.tar.gz .) && (cd "${REL}" && shasum -a 256 easyxray.tar.gz >easyxray.tar.gz.sha256)
check "新版本配置校验失败时更新失败" bash -c "! EZ_HOME=${P} EZ_RELEASE_BASE=file://${REL} bash ${P}/easyxray update 9.9.10"
check "失败后换回原来的程序，bin/ 还在，不留临时目录" bash -c "grep -q '^EZ_VERSION=9.9.9' ${P}/lib/common.sh && test -f ${P}/bin/marker && test ! -e ${R}/prog.failed && test ! -e ${R}/prog.new"
check "换回后配置仍然有效" xray_ok

echo "写锁"
if command -v flock >/dev/null 2>&1; then
    mkdir -p "${R}/run/lock"
    flock "${R}/run/lock/easyxray.lock" sleep 5 &
    sleep 1
    check "另一个操作持有锁时等待，超时后不修改" bash -c "! EZ_LOCK_WAIT=1 bash ${HERE}/easyxray route add direct locked.example.net 2>/dev/null && ! grep -q locked.example.net ${R}/etc/easyxray/state.json"
    wait
    check "锁释放后可以修改" bash -c "bash ${HERE}/easyxray route add direct locked.example.net >/dev/null 2>&1 && grep -q locked.example.net ${R}/etc/easyxray/state.json"
    x route del direct locked.example.net >/dev/null 2>&1
    check "持锁的操作里再调用 apply 不会卡住" bash -c "timeout 60 bash ${HERE}/easyxray route add direct nested.example.net >/dev/null 2>&1"
    x route del direct nested.example.net >/dev/null 2>&1
else
    echo "  跳过：没有 flock 命令"
fi

echo "BT 屏蔽"
check "默认开启 BT 屏蔽，规则在最前面" cfg '.routing.rules[0] == {type: "field", protocol: ["bittorrent"], outboundTag: "block"}'
x route bt allow >/dev/null 2>&1
check "关闭后没有 BT 规则" cfg '[.routing.rules[] | select(.protocol)] | length == 0'
jq 'del(.routing.blockBT)' "${R}/etc/easyxray/state.json" >"${R}/s.tmp" && cat "${R}/s.tmp" >"${R}/etc/easyxray/state.json"
x apply >/dev/null 2>&1
check "旧版本状态文件没有这一项时默认开启" cfg '.routing.rules[0].protocol == ["bittorrent"]'

echo "重新生成密钥"
S="${R}/etc/easyxray/state.json"
jq -S '{users, ports: [.protocols[] | .port], vision: .protocols["reality-vision"], rx: .protocols["reality-xhttp"], hy: .protocols.hysteria2.obfsPassword, xp: .protocols["xhttp-tls"].path}' "${S}" >"${R}/rk.before"
x rekey >/dev/null 2>&1
rk() { jq -e --slurpfile b "${R}/rk.before" "$1" "${S}"; }
check "Reality-Vision 密钥和 shortId 已更换" rk '.protocols["reality-vision"] as $n | $b[0].vision as $o | $n.privateKey != $o.privateKey and $n.publicKey != $o.publicKey and $n.shortId != $o.shortId and ($n.privateKey | length) > 0'
check "Reality-XHTTP 密钥和路径已更换" rk '.protocols["reality-xhttp"] as $n | $b[0].rx as $o | $n.privateKey != $o.privateKey and $n.path != $o.path'
check "Hysteria2 混淆密码和 XHTTP-TLS 路径已更换" rk '(.protocols.hysteria2.obfsPassword != $b[0].hy) and (.protocols["xhttp-tls"].path != $b[0].xp)'
check "端口和用户不变" rk '([.protocols[] | .port] == $b[0].ports) and (.users == $b[0].users)'
check "重新生成后配置有效" xray_ok
links_of() { jq -r '.nodes[] | [.title, .link] | @tsv' "$(find "${R}/etc/easyxray/subscribe" -name '*.json' | sort | head -1)"; }
# 提示里说失效的链接确实变了，说仍然可用的确实没变
rekey_truth() {
    local log title old new
    links_of >"${R}/links.a"
    x rekey >"${R}/rekey.log" 2>&1 || return 1
    links_of >"${R}/links.b"
    while IFS=$'\t' read -r title old; do
        new=$(awk -F'\t' -v t="${title}" '$1 == t {print $2}' "${R}/links.b")
        if [[ "${old}" == "${new}" ]]; then log='旧链接仍然可用'; else log='旧链接已经失效'; fi
        grep "${log}" "${R}/rekey.log" | grep -qE "(：|、)${title}(、|（|\$)" || return 1
    done <"${R}/links.a"
}
x protocol set hysteria2 obfs off >/dev/null 2>&1
check "没有混淆时，每个协议的提示和实际一致" rekey_truth
check "没有混淆时 Hysteria2 和 VLESS-TLS-Vision 的旧链接仍可用" grep -q '旧链接仍然可用：Hysteria2、VLESS-TLS-Vision（' "${R}/rekey.log"
x protocol set hysteria2 obfs on >/dev/null 2>&1
check "开启混淆时，每个协议的提示和实际一致" rekey_truth
check "开启混淆时 Hysteria2 的旧链接失效" bash -c "grep '旧链接已经失效' ${R}/rekey.log | grep -q Hysteria2"
check "没有密钥的协议不能单独重新生成，并说明原因" bash -c "! bash ${HERE}/easyxray rekey vless-tls-vision >${R}/rekey.log 2>&1 && grep -q '更换凭据' ${R}/rekey.log"
x protocol set hysteria2 obfs off >/dev/null 2>&1

echo "与 Worker 同步用户"
if command -v node >/dev/null 2>&1 && node -e 'require("node:sqlite")' 2>/dev/null; then
    cp "${S}" "${R}/worker.before"
    share=$(jq -r '.users[0].subToken' "${S}")
    CONFIG="{\"servers\":[{\"id\":\"s1\",\"name\":\"测试\",\"url\":\"https://test.example.com/s/${share}/json\"}],\"subs\":[{\"id\":\"c1\",\"name\":\"共用\",\"token\":\"$(printf '%032d' 1)\",\"protocols\":null,\"servers\":null}]}" \
        ADMIN_PASSWORD=pw node "${HERE}/extras/worker/dev.mjs" 0 >"${R}/worker.log" 2>/dev/null &
    worker_pid=$!
    for _ in $(seq 50); do [[ -s "${R}/worker.log" ]] && break; sleep 0.2; done
    W=$(sed -n 's#/admin$##p' "${R}/worker.log")
    adm() { curl -s -u "admin:pw" -H 'X-Requested-With: easyxray' -H 'Content-Type: application/json' -d "$2" "${W}/admin/api/$1"; }
    wstate() { curl -s -u "admin:pw" "${W}/admin/api/state" | jq -e "$@"; }
    managed() { jq -c '[.users[] | select(.managed) | .email] | sort' "${S}"; }
    sid=$(wstate -r '.servers[0].id')
    wkey=$(adm agent-key "{\"id\":\"${sid}\"}" | jq -r .key)
    check "没有接入时配置里没有本机接口和唤醒地址" bash -c "! grep -q '\"api\"' ${C} && ! grep -q easyxray_wake ${R}/etc/nginx/conf.d/easyxray.conf"
    check "密钥不对时拒绝接入，不改状态" bash -c "! bash ${HERE}/easyxray worker join ${W} $(printf '%064d' 0) && jq -e '.worker == null' ${S}"
    x worker join "${W}" "${wkey}" >/dev/null 2>&1
    check "接入后 Worker 显示已同步" wstate ".agents[\"${sid}\"] | .joined and (.pending | not)"
    check "管理页面显示这台服务器的 Xray 版本" wstate ".agents[\"${sid}\"].xray == \"v$("${XRAY}" version | awk 'NR==1{print $2}')\""
    check "接入后配置有效，接口只监听本机" bash -c "jq -e '.api.listen == \"127.0.0.1:31309\"' ${C} && grep -q easyxray_wake ${R}/etc/nginx/conf.d/easyxray.conf"
    check "接入后 Xray 配置校验通过" xray_ok
    before=$(jq -c '.users' "${S}")
    adm user-add "{\"name\":\"wang\",\"servers\":[\"${sid}\"]}" >/dev/null
    adm user-add "{\"name\":\"li\",\"servers\":[\"${sid}\"]}" >/dev/null
    cp "${C}" "${R}/old.json"
    x worker sync >/dev/null 2>&1
    check "同步后建好 Worker 上的用户，原有用户不变" bash -c "[[ '$(managed)' == '[\"li@xray.fake\",\"wang@xray.fake\"]' ]] && jq -e --argjson b '${before}' '[.users[] | select(.managed | not)] == \$b' ${S}"
    check "用户加进每个入站，配置有效" bash -c "jq -e 'all(.inbounds[]; [.settings | (.clients // .users)[].email] | index(\"wang@xray.fake\"))' ${C}"
    tok=$(wstate -r '.users[] | select(.name == "wang") | .token')
    check "用户的合并订阅里有 5 个节点，凭据和服务器一致" bash -c "curl -s ${W}/s/${tok} | base64 -d >${R}/wang && [[ \$(wc -l <${R}/wang) -eq 5 ]] && grep -q $(jq -r '.users[] | select(.email == "wang@xray.fake") | .uuid' "${S}") ${R}/wang"
    added() { (source "${HERE}/lib/apply.sh" && added_users_json "$1" "$2"); }
    check "只新增用户时可以在线添加" bash -c "$(declare -f added); HERE=${HERE}; added ${R}/old.json ${C} | jq -e '(.inbounds | length) == 5 and all(.inbounds[]; .settings | (.clients // .users) | length == 2)'"
    check "删除用户或其他修改时不走在线添加" bash -c "$(declare -f added); HERE=${HERE}; ! added ${C} ${R}/old.json && jq '.log.loglevel = \"debug\"' ${C} >${R}/other.json && ! added ${R}/old.json ${R}/other.json"
    # 用量：模拟 Xray 的计数，包括重启后从 0 开始
    export EZ_TEST_STATS="${R}/stats.json"
    stats() { printf '{"run":"%s","users":{"wang@xray.fake":{"up":%s,"down":%s},"li@xray.fake":{"up":7},"%s":{"up":%s},"%s":{"up":999}}}' "$1" "$2" "$3" "$(jq -r '.users[0].email' "${S}")" "$2" other@xray.fake >"${EZ_TEST_STATS}"; }
    usage() { jq -ce ".total[\"wang@xray.fake\"] | [.up, .down] == $1" "${R}/etc/easyxray/usage.json"; }
    used() { wstate ".users[] | select(.name == \"$1\") | .usage.total == $2"; }
    stats r1 100 200
    x worker sync >/dev/null 2>&1
    x worker sync >/dev/null 2>&1
    check "用量累计并上报，重复同步不重复计算" bash -c "$(declare -f usage); R=${R}; usage '[100,200]'"
    check "Worker 显示用量，其他用户不统计" bash -c "$(declare -f wstate used); W=${W}; used wang 300 && used li 7 && jq -e '.total | length == 3 and (has(\"other@xray.fake\") | not)' ${R}/etc/easyxray/usage.json"
    check "共用账户的用量单独统计" wstate ".sharedUsage.total == 100"
    stats r1 150 200
    x apply >/dev/null 2>&1
    stats r2 10 20
    x worker sync >/dev/null 2>&1
    check "重启前先保存用量，重启后继续累加" bash -c "$(declare -f usage wstate used); R=${R}; W=${W}; usage '[160,220]' && used wang 380 && wstate '.sharedUsage.total == 160'"
    cp "${R}/etc/easyxray/usage.json" "${R}/usage.ok"
    printf '{"run":' >"${R}/etc/easyxray/usage.json"
    x worker save-usage >/dev/null 2>&1
    check "用量文件损坏后能重新开始" bash -c "$(declare -f usage); R=${R}; usage '[10,20]'"
    cp "${R}/usage.ok" "${R}/etc/easyxray/usage.json"
    # 从管理页面升级：用程序的副本，不碰源码目录
    UP="${R}/webup" UREL="${R}/webrel"
    mkdir -p "${UP}/bin" "${UREL}/src"
    (cd "${HERE}" && tar --exclude .git --exclude tests --exclude tools -cf - .) | tee >(tar -xf - -C "${UREL}/src") | tar -xf - -C "${UP}"
    perl -pi -e 's/^EZ_VERSION=.*/EZ_VERSION=0.0.1/' "${UP}/lib/common.sh"
    perl -pi -e 's/^EZ_VERSION=.*/EZ_VERSION=0.0.2/' "${UREL}/src/lib/common.sh"
    (cd "${UREL}/src" && tar -czf ../easyxray.tar.gz .)
    echo "$(printf '%064d' 0)  easyxray.tar.gz" >"${UREL}/easyxray.tar.gz.sha256"
    ux() { EZ_HOME="${UP}" EZ_RELEASE_BASE="file://${UREL}" EZ_TEST_LATEST=${test_latest:-0.0.2} EZ_TEST_UPGRADE=1 bash "${UP}/easyxray" "$@"; }
    upgrade() { wstate ".agents[\"${sid}\"] | $1"; }
    ux worker sync >/dev/null 2>&1
    adm server-refresh '{}' >/dev/null
    if upgrade .outdated >/dev/null 2>&1; then
        ux worker upgrade off >/dev/null 2>&1
        check "关闭后管理页面不能升级" bash -c "$(declare -f wstate upgrade adm); W=${W} sid=${sid}; upgrade '.canUpgrade | not' && adm agent-upgrade '{}' | grep -q error"
        ux worker upgrade on >/dev/null 2>&1
        adm agent-upgrade '{}' >/dev/null
        ux worker sync >/dev/null 2>&1
        check "从管理页面升级：校验失败时不更新，上报原因" bash -c "$(declare -f wstate upgrade); W=${W} sid=${sid}; upgrade '.upgrade == \"failed\" and (.upgradeError | contains(\"SHA256\")) and .version == \"0.0.1\"' && grep -q '^EZ_VERSION=0.0.1' ${UP}/lib/common.sh"
        (cd "${UREL}" && shasum -a 256 easyxray.tar.gz >easyxray.tar.gz.sha256)
        ux worker sync >/dev/null 2>&1
        check "失败后不会自己重试" grep -q '^EZ_VERSION=0.0.1' "${UP}/lib/common.sh"
        adm agent-upgrade '{}' >/dev/null
        ux worker sync >/dev/null 2>&1
        check "从管理页面升级：完成后上报新版本" bash -c "$(declare -f wstate upgrade); W=${W} sid=${sid}; upgrade '.upgrade == \"\" and .version == \"0.0.2\"' && grep -q '^EZ_VERSION=0.0.2' ${UP}/lib/common.sh"
        # Xray 的下载在测试模式下不能执行，这里检查类型能传到服务器、失败原因能传回来；真实升级在测试服务器上做
        if upgrade .xrayOutdated >/dev/null 2>&1; then
            adm agent-upgrade "{\"id\":\"${sid}\",\"kind\":\"xray\"}" >/dev/null
            test_latest=99.0.0 ux worker sync >/dev/null 2>&1
            check "从管理页面升级 Xray：失败时上报原因，版本不变" bash -c "$(declare -f wstate upgrade); W=${W} sid=${sid}; upgrade '.upgrade == \"failed\" and .upgradeKind == \"xray\" and (.upgradeError | contains(\"测试模式\")) and .xrayOutdated and .version == \"0.0.2\"'"
        else
            check "Xray 已是最新时管理页面不能升级" bash -c "$(declare -f adm); W=${W}; adm agent-upgrade '{\"id\":\"${sid}\",\"kind\":\"xray\"}' | grep -q error"
        fi
        check "升级后用户不变，配置有效" bash -c "[[ '$(managed)' == '[\"li@xray.fake\",\"wang@xray.fake\"]' ]] && jq -e . ${C}"
    else
        echo "  跳过：Worker 查不到最新版本（没有网络）"
    fi
    x worker sync >/dev/null 2>&1
    check "由 Worker 管理的用户不能在本机删除" bash -c "! bash ${HERE}/easyxray user del wang@xray.fake"
    uid=$(wstate -r '.users[] | select(.name == "li") | .id')
    adm user-del "{\"id\":\"${uid}\"}" >/dev/null
    x worker sync >/dev/null 2>&1
    check "删除的用户上报后清理用量" jq -e '.total | has("li@xray.fake") | not' "${R}/etc/easyxray/usage.json"
    adm sub-del '{"id":"c1"}' >/dev/null
    x worker sync >/dev/null 2>&1
    x worker sync >/dev/null 2>&1
    check "没有共用订阅后不再统计共用账户" bash -c "jq -e '.worker.shared == null' ${S} && jq -e '.total | keys == [\"wang@xray.fake\"]' ${R}/etc/easyxray/usage.json"
    check "Worker 上删除后本机也删除" test "$(managed)" == '["wang@xray.fake"]'
    x user add local@xray.fake >/dev/null 2>&1
    adm user-add "{\"name\":\"local\",\"servers\":[\"${sid}\"]}" >/dev/null
    x worker sync >/dev/null 2>&1
    check "与本机用户重名时保留本机用户，并报告冲突" bash -c "jq -e '.users[] | select(.email == \"local@xray.fake\") | .managed | not' ${S}"
    check "Worker 显示重名" wstate ".agents[\"${sid}\"].conflicts == [\"local\"]"
    adm agent-key "{\"id\":\"${sid}\"}" >/dev/null
    check "密钥失效后同步失败，用户保留" bash -c "! bash ${HERE}/easyxray worker sync && [[ '$(managed)' == '[\"wang@xray.fake\"]' ]] && bash ${HERE}/easyxray worker status | grep -q 失败"
    wang=$(jq -c '.users[] | select(.email == "wang@xray.fake") | [.uuid, .subToken]' "${S}")
    x worker leave >"${R}/leave.log" 2>&1
    check "密钥失效时也能退出，提示没有通知到" grep -q '没有通知到管理页面' "${R}/leave.log"
    check "退出后用户变成本机用户，配置恢复原样" bash -c "jq -e '.worker == null and all(.users[]; .managed | not) and any(.users[]; .email == \"wang@xray.fake\")' ${S} && ! grep -q easyxray_wake ${R}/etc/nginx/conf.d/easyxray.conf && ! grep -q '\"api\"' ${C}"
    x worker join "${W}" "$(adm agent-key "{\"id\":\"${sid}\"}" | jq -r .key)" >/dev/null 2>&1
    check "重新接入同一个 Worker 时认回原来的用户，凭据不变" test "$(jq -c '.users[] | select(.email == "wang@xray.fake" and .managed and (has("formerWorker") | not)) | [.uuid, .subToken]' "${S}")" == "${wang}"
    x worker leave >"${R}/leave.log" 2>&1
    check "退出时通知 Worker" bash -c "$(declare -f wstate); W=${W}; grep -q '已通知管理页面' ${R}/leave.log && wstate '.agents[\"${sid}\"] | .left > 0 and (.joined | not)'"
    unset EZ_TEST_STATS
    # 本机没有自己的用户时，用临时用户占位
    wipe() {
        x uninstall --purge >/dev/null 2>&1 <<<"y"
        mkdir -p "${R}/etc/easyxray/tls"
        cp "${R}/cert.crt" "${R}/etc/easyxray/tls/test.example.com.crt"
        cp "${R}/cert.key" "${R}/etc/easyxray/tls/test.example.com.key"
    }
    cat "${R}/worker.before" >"${S}"
    for n in $(wstate -r '.users[].id'); do adm user-del "{\"id\":\"${n}\"}" >/dev/null; done
    x worker join "${W}" "$(adm agent-key "{\"id\":\"${sid}\"}" | jq -r .key)" >/dev/null 2>&1
    adm user-add '{"name":"alice","all":true}' >/dev/null
    x worker sync >/dev/null 2>&1
    # 共用订阅的账户和 Worker 的用户都不算本机用户
    locals() { bash -c "source '${HERE}/lib/common.sh'; source '${HERE}/lib/worker.sh'; worker_local_users"; }
    check "能列出本机用户" test "$(locals)" == "$(jq -r '[.users[] | select(.managed | not) | .email] | join("\n")' "${S}")"
    x worker leave >/dev/null 2>&1
    wipe
    nkey() { adm agent-key "{\"id\":\"${sid}\"}" | jq -r .key; }
    check "安装时密钥不对则停止，不留下已安装的状态" bash -c "! bash ${HERE}/easyxray install --domain test.example.com --worker ${W} $(printf '%064d' 0) && ! jq -e '.system.installed == true' ${S}"
    check "--worker 缺少密钥时拒绝" bash -c "! bash ${HERE}/easyxray install --domain test.example.com --worker ${W} && ! bash ${HERE}/easyxray install --domain test.example.com --worker"
    check "安装并接入：只有 Worker 的用户" bash -c "bash ${HERE}/easyxray install --domain test.example.com --worker ${W} $(nkey) >${R}/inst.log 2>&1 && jq -e '[.users[].email] == [\"alice@xray.fake\"] and .users[0].managed and .system.installed' ${S}"
    check "安装并接入后 Worker 显示已同步，配置有效" bash -c "$(declare -f wstate); W=${W}; wstate '.agents[\"${sid}\"] | .joined and (.pending | not)' && jq -e 'all(.inbounds[]; .settings | (.clients // .users) | length == 1)' ${C}"
    aid=$(wstate -r '.users[0].id')
    adm user-del "{\"id\":\"${aid}\"}" >/dev/null
    x worker sync >/dev/null 2>&1
    check "Worker 的用户全部删除后用临时用户占位" jq -e '(.users | length) == 1 and .users[0].placeholder' "${S}"
    check "用临时用户占位时配置有效" xray_ok
    adm user-add '{"name":"bob","all":true}' >/dev/null
    x worker sync >/dev/null 2>&1
    check "有用户后删除临时用户" jq -e '[.users[].email] == ["bob@xray.fake"]' "${S}"
    wipe
    check "完全卸载时通知 Worker" wstate ".agents[\"${sid}\"].left > 0"
    check "名单为空时安装并接入，也用临时用户占位" bash -c "$(declare -f adm wstate); W=${W}; adm user-del \"{\\\"id\\\":\\\"\$(wstate -r '.users[0].id')\\\"}\" >/dev/null; bash ${HERE}/easyxray install --domain test.example.com --worker ${W} $(nkey) >/dev/null 2>&1 && jq -e '(.users | length) == 1 and .users[0].placeholder' ${S}"
    x worker leave >/dev/null 2>&1
    check "退出后临时用户变成普通的本机用户" jq -e '.users[0].placeholder == null' "${S}"
    wipe
    adm user-add '{"name":"nina","all":true}' >/dev/null
    check "无域名安装并接入：只有 Worker 的用户" bash -c "bash ${HERE}/easyxray install --no-domain --target www.example.com --address 192.0.2.10 --worker ${W} $(nkey) >${R}/inst.log 2>&1 && jq -e '.noDomain and [.users[].email] == [\"nina@xray.fake\"] and .users[0].managed and .system.installed' ${S}"
    check "无域名接入时提示同步间隔，不生成 Nginx 配置和唤醒目录" bash -c "grep -q '每 10 分钟同步一次' ${R}/inst.log && [[ ! -e ${R}/etc/nginx/conf.d/easyxray.conf && ! -e ${R}/etc/easyxray/wake ]]"
    check "Worker 识别为无域名服务器，显示 IP" wstate ".agents[\"${sid}\"] | .joined and .noDomain and .host == \"192.0.2.10\" and (.pending | not)"
    check "Worker 的订阅里节点直接连 IP" bash -c "curl -s ${W}/s/$(wstate -r '.users[] | select(.name == "nina").token') | base64 -d | grep -q '@192.0.2.10:443?.*sni=www.example.com'"
    check "无域名接入后配置有效" xray_ok
    adm user-add '{"name":"omar","all":true}' >/dev/null
    x worker sync >/dev/null 2>&1
    check "无域名服务器同步新用户" test "$(managed)" == '["nina@xray.fake","omar@xray.fake"]'
    x worker leave >"${R}/leave.log" 2>&1
    check "无域名服务器可以退出并通知 Worker" bash -c "$(declare -f wstate); W=${W}; grep -q '已通知管理页面' ${R}/leave.log && wstate '.agents[\"${sid}\"].left > 0'"
    x worker join "${W}" "$(nkey)" >/dev/null 2>&1
    check "已安装的无域名服务器可以接入" bash -c "$(declare -f wstate); W=${W}; wstate '.agents[\"${sid}\"] | .joined and .noDomain'"
    wipe
    x install --domain test.example.com --full >/dev/null 2>&1
    kill "${worker_pid}"
    wait "${worker_pid}" 2>/dev/null
    cat "${R}/worker.before" >"${S}"
    x apply >/dev/null 2>&1
else
    echo "  跳过：没有 Node 22.13 或更新版本"
fi

echo "geo 数据"
G="${R}/geo-src" B="${R}/xbin"
mkdir -p "${G}/geoip" "${G}/geosite" "${B}"
cp "${XRAY}" "${B}/xray"
cp "$(dirname "${XRAY}")/geoip.dat" "$(dirname "${XRAY}")/geosite.dat" "${B}/"
cp "$(dirname "${XRAY}")/geoip.dat" "${G}/geoip/geoip-lite.dat"
cp "$(dirname "${XRAY}")/geosite.dat" "${G}/geosite/geosite.dat"
printf 'padding' >>"${G}/geosite/geosite.dat"
for f in geoip/geoip-lite.dat geosite/geosite.dat; do (cd "${G}/$(dirname "${f}")" && shasum -a 256 "$(basename "${f}")" >"$(basename "${f}").sha256sum"); done
geo() { EZ_XRAY_BIN="${B}/xray" EZ_GEO_BASE="file://${G}" bash "${HERE}/easyxray" geo update; }
cp "${G}/geosite/geosite.dat.sha256sum" "${R}/good.sum"
echo "0000  geosite.dat" >"${G}/geosite/geosite.dat.sha256sum"
check "校验不通过时拒绝更新" bash -c "! EZ_XRAY_BIN=${B}/xray EZ_GEO_BASE=file://${G} bash ${HERE}/easyxray geo update"
check "拒绝更新后数据不变" cmp -s "${B}/geosite.dat" "$(dirname "${XRAY}")/geosite.dat"
cp "${R}/good.sum" "${G}/geosite/geosite.dat.sha256sum"
geo >/dev/null 2>&1
check "校验通过后替换为新数据" cmp -s "${B}/geosite.dat" "${G}/geosite/geosite.dat"
check "数据相同时提示已经是最新" bash -c "EZ_XRAY_BIN=${B}/xray EZ_GEO_BASE=file://${G} bash ${HERE}/easyxray geo update 2>&1 | grep -q 已经是最新"

echo "卸载"
S="${R}/etc/easyxray/state.json"
jq -S '{users, protocols}' "${S}" >"${R}/keys.before"
echo n | x uninstall --keep-config >/dev/null 2>&1
check "回答 n 时不卸载" jq -e '.system.installed == true' "${S}"
echo y | x uninstall --keep-config >/dev/null 2>&1
check "保留配置卸载后状态文件还在" jq -e '.system.installed == false' "${S}"
x install >/dev/null 2>&1
check "重新安装不用填域名，标记为已安装" jq -e '.system.installed == true' "${S}"
jq -S '{users, protocols}' "${S}" >"${R}/keys.after"
check "重新安装沿用用户、端口和密钥" cmp -s "${R}/keys.before" "${R}/keys.after"
check "重新安装后配置有效" xray_ok
echo y | x uninstall --purge >/dev/null 2>&1
check "完全卸载删除 /etc/easyxray" test ! -e "${R}/etc/easyxray"
check "测试模式下完全卸载不删除源码目录" test -f "${HERE}/easyxray"

echo "备份与恢复"
mkdir -p "${R}/etc/easyxray/tls"
cp "${R}/cert.crt" "${R}/etc/easyxray/tls/test.example.com.crt" && cp "${R}/cert.key" "${R}/etc/easyxray/tls/test.example.com.key"
x install --domain test.example.com --full >/dev/null 2>&1
x user add bob@example.com >/dev/null 2>&1
jq -S '{users, protocols, routing}' "${S}" >"${R}/bk.before"
x backup "${R}/bk.tar.gz" >/dev/null 2>&1
check "备份文件权限是 600" bash -c "[[ \$(stat -c %a ${R}/bk.tar.gz 2>/dev/null || stat -f %Lp ${R}/bk.tar.gz) == 600 ]]"
check "已安装时拒绝恢复" bash -c "! bash ${HERE}/easyxray install --restore ${R}/bk.tar.gz"
echo y | x uninstall --purge >/dev/null 2>&1
mkdir -p "${R}/etc/easyxray/tls"
cp "${R}/cert.crt" "${R}/etc/easyxray/tls/test.example.com.crt" && cp "${R}/cert.key" "${R}/etc/easyxray/tls/test.example.com.key"
x install --restore "${R}/bk.tar.gz" >/dev/null 2>&1
jq -S '{users, protocols, routing}' "${S}" >"${R}/bk.after"
check "恢复后用户、密钥、端口和规则与备份时一致" cmp -s "${R}/bk.before" "${R}/bk.after"
check "恢复后标记为已安装、配置有效" bash -c "jq -e '.system.installed == true' ${S} >/dev/null && XRAY_LOCATION_ASSET=$(dirname "${XRAY}") ${XRAY} run -test -confdir ${R}/etc/easyxray/xray >/dev/null"

echo "安装时设置 Hysteria2"
echo y | x uninstall --purge >/dev/null 2>&1
mkdir -p "${R}/etc/easyxray/tls"
cp "${R}/cert.crt" "${R}/etc/easyxray/tls/test.example.com.crt" && cp "${R}/cert.key" "${R}/etc/easyxray/tls/test.example.com.key"
check "没装 Hysteria2 时不能用 --hy2-port" bash -c "! bash ${HERE}/easyxray install --domain test.example.com --protocols reality-vision --hy2-port 20000"
check "安装时带宽格式不正确时拒绝" bash -c "! bash ${HERE}/easyxray install --domain test.example.com --hy2-bandwidth abc"
x install --domain test.example.com --hy2-port 20000 --hy2-hop 20000-20050 --hy2-bandwidth 100,200 >/dev/null 2>&1
check "安装时设置带宽" jq -e '.protocols.hysteria2.bandwidth == {up: 100, down: 200}' "${S}"
check "安装时指定 Hysteria2 端口和跳跃范围" bash -c "jq -e '.protocols.hysteria2 | .port == 20000 and .hopPorts == \"20000-20050\"' ${S} >/dev/null && grep -q 'udp dport 20000-20050 redirect to :20000' ${R}/etc/easyxray/hop.nft"
check "安装时指定后配置有效" xray_ok

echo "上次安装没有完成"
echo y | x uninstall --purge >/dev/null 2>&1
mkdir -p "${R}/etc/easyxray/tls"
for d in test.example.com right.example.com; do cp "${R}/cert.crt" "${R}/etc/easyxray/tls/${d}.crt" && cp "${R}/cert.key" "${R}/etc/easyxray/tls/${d}.key"; done
# 模拟第一次安装填错域名、申请证书失败：状态文件留下，但没有标记 installed
EZ_HOME="${HERE}" bash -c "source ${HERE}/lib/common.sh; state_init wrong.example.com"
check "没装完时能换成正确的域名" bash -c "bash ${HERE}/easyxray install --domain right.example.com >/dev/null 2>&1 && jq -e '.domain == \"right.example.com\" and .system.installed == true' ${S} >/dev/null"
check "换域名后配置有效" xray_ok
echo y | x uninstall --keep-config >/dev/null 2>&1
check "保留配置卸载后仍不能换域名" bash -c "! bash ${HERE}/easyxray install --domain test.example.com"
echo y | x uninstall --purge >/dev/null 2>&1
mkdir -p "${R}/etc/easyxray/tls"
EZ_HOME="${HERE}" bash -c "source ${HERE}/lib/common.sh; state_init wrong.example.com"
x install --no-domain --target www.example.com --address 192.0.2.10 >/dev/null 2>&1
check "没装完时能改成无域名安装" jq -e '.noDomain == true and .domain == "" and .system.installed == true' "${S}"
echo y | x uninstall --purge >/dev/null 2>&1

echo "无域名模式"
echo y | x uninstall --purge >/dev/null 2>&1
check "--domain 和 --no-domain 不能同时使用" bash -c "! bash ${HERE}/easyxray install --no-domain --domain test.example.com --target www.example.com --address 192.0.2.10"
x install --no-domain --target www.example.com --address 192.0.2.10 >/dev/null 2>&1
check "无域名安装只有 Reality-Vision" cfg '[.inbounds[].tag] == ["reality-vision"]'
check "无域名模式不能关闭 Reality-Vision" bash -c "! bash ${HERE}/easyxray protocol disable reality-vision"
check "Reality 回落到伪装域名" cfg '.inbounds[0].streamSettings.realitySettings | .target == "www.example.com:443" and .serverNames == ["www.example.com"]'
check "无域名时回落限速，参数在随机范围内且上下行相同" cfg '.inbounds[0].streamSettings.realitySettings | .limitFallbackUpload == .limitFallbackDownload and (.limitFallbackUpload | .afterBytes >= 8388608 and .afterBytes <= 25165824 and .bytesPerSec >= 524288 and .bytesPerSec <= 2097152 and (.burstBytesPerSec / .bytesPerSec) as $k | $k >= 2 and $k <= 4)'
lim1=$(jq -c '.inbounds[0].streamSettings.realitySettings.limitFallbackUpload' "${C}")
x apply >/dev/null 2>&1
check "回落限速参数每次 apply 不变" bash -c "[[ \$(jq -c '.inbounds[0].streamSettings.realitySettings.limitFallbackUpload' ${C}) == '${lim1}' ]]"
x rekey >/dev/null 2>&1
check "重新生成密钥后回落限速参数随之更换" bash -c "[[ \$(jq -c '.inbounds[0].streamSettings.realitySettings.limitFallbackUpload' ${C}) != '${lim1}' ]]"
check "无域名安装配置有效" xray_ok
check "不生成 Nginx 配置" test ! -e "${R}/etc/nginx/conf.d/easyxray.conf"
check "链接用 IP 连接、SNI 是伪装域名" bash -c "links | grep -q '@192.0.2.10:443?encryption=none&security=reality&type=tcp&sni=www.example.com&'"
check "mihomo 配置用 IP 和伪装域名" bash -c "mihomo | grep -q 'server: 192.0.2.10' && mihomo | grep -q 'servername: www.example.com'"
check "无域名模式不能开启需要证书的协议" bash -c "! bash ${HERE}/easyxray protocol enable hysteria2 && ! bash ${HERE}/easyxray protocol enable xhttp-tls"
x protocol enable reality-xhttp >/dev/null 2>&1
check "可以开启 Reality-XHTTP，Host 是伪装域名" cfg '.inbounds[] | select(.tag == "reality-xhttp") | .streamSettings.xhttpSettings.host == "www.example.com" and .streamSettings.realitySettings.target == "www.example.com:443"'
x target set www.example.org >/dev/null 2>&1
check "更换伪装域名后两个入站都更新" cfg '[.inbounds[].streamSettings.realitySettings.serverNames[0]] | all(. == "www.example.org")'
check "伪装域名格式不正确时拒绝" bash -c "! bash ${HERE}/easyxray target set 'not a domain'"
x backup "${R}/nd.tar.gz" >/dev/null 2>&1
jq -S '{users, protocols, realityTarget}' "${S}" >"${R}/nd.before"
echo y | x uninstall --keep-config >/dev/null 2>&1
x install >/dev/null 2>&1
jq -S '{users, protocols, realityTarget}' "${S}" >"${R}/nd.after"
check "保留配置后重新安装仍是无域名模式，用户和密钥不变" bash -c "jq -e '.noDomain == true and .system.installed == true' ${S} >/dev/null && cmp -s ${R}/nd.before ${R}/nd.after"
echo y | x uninstall --purge >/dev/null 2>&1
x install --restore "${R}/nd.tar.gz" --address 192.0.2.20 >/dev/null 2>&1
check "从备份恢复无域名配置，使用新服务器的 IP" bash -c "jq -e '.noDomain == true and .address == \"192.0.2.20\" and .realityTarget == \"www.example.org\"' ${S} >/dev/null && links | grep -q '@192.0.2.20:443'"
check "恢复后配置有效" xray_ok

# 菜单：从标准输入给出选择
x uninstall --purge >/dev/null 2>&1 <<<"y"
mkdir -p "${R}/etc/easyxray"
x install --no-domain --target www.example.org --address 192.0.2.10 --full --email alice@example.com >/dev/null 2>&1
check "管理页面接受无域名安装的节点" worker_accepts "$(sub_plain).json"
x user add bob@example.com >/dev/null 2>&1
pick() { printf '%b' "$1" | x menu 2>&1; }
check "主菜单分组显示" bash -c "grep -q 日常 <<<'$(pick '0\n')' && grep -q '诊断与日志' <<<'$(pick '0\n')'"
check "多个用户时先选用户" bash -c "grep -q 'bob@example.com' <<<'$(pick '1\n0\n0\n')'"
pick '3\n4\n\n0\n' >/dev/null
check "菜单关闭协议前要确认" jq -e '.protocols["reality-xhttp"].enabled == true' "${S}"
pick '3\n4\n1\n\n0\n' >/dev/null
check "菜单确认后关闭协议" jq -e '.protocols["reality-xhttp"].enabled == false' "${S}"
check "WARP 未开启时不能添加 WARP 规则" bash -c "grep -q '请先开启 WARP' <<<'$(pick '4\n3\n\n0\n')'"
pick '4\n6\n\n0\n' >/dev/null
check "菜单切换 QUIC 屏蔽" jq -e '.routing.blockQUIC == false' "${S}"
pick '5\n2\n10\n\n0\n' >/dev/null
check "菜单打开调试日志" jq -e '.system.logLevel == "debug"' "${S}"
pick '5\n2\n\n0\n' >/dev/null
check "菜单关闭调试日志" jq -e '.system.logLevel == "warning"' "${S}"

# BBR 持久化：用假的 sysctl 和 systemd-analyze，不碰本机设置。$1=正在用的算法，$2=开机会读到的算法
bbr_conf() {
    rm -f "${R}/bbr.conf"
    EZ_HOME=${EZ_HOME} FAKE_NOW=$1 FAKE_BOOT=$2 EZ_CONF=${R}/bbr.conf bash -c '
        for f in common protocol system; do source "${EZ_HOME}/lib/${f}.sh"; done
        EZ_SYSCTL_CONF=${EZ_CONF}
        sysctl() { echo "${FAKE_NOW}"; }
        systemd-analyze() { printf "net.ipv4.tcp_congestion_control = cubic\n# 注释\nnet.ipv4.tcp_congestion_control = %s\n" "${FAKE_BOOT}"; }
        keep_bbr' >/dev/null 2>&1
    cat "${R}/bbr.conf" 2>/dev/null
}
check "BBR 重启后会丢时写进自己的配置" bash -c "[[ '$(bbr_conf bbr cubic | xargs)' == 'net.core.default_qdisc=fq net.ipv4.tcp_congestion_control=bbr' ]]"
check "BBR 重启后仍有效时不写配置" bash -c "[[ -z '$(bbr_conf bbr bbr)' ]]"
check "没有开过 BBR 时不改动" bash -c "[[ -z '$(bbr_conf cubic cubic)' ]]"

printf '\n通过 %d，失败 %d\n' "${pass}" "${fail}"
((fail == 0))
