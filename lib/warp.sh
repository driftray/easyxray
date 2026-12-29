# shellcheck shell=bash
# WARP 出口：直接调用 Cloudflare 的设备注册接口（与 1.1.1.1 App 相同），不需要 Cloudflare 账号，也不依赖第三方程序
# 两种模式（.outbounds["warp-ipv4"].preferIPv6）：
#   优先 IPv6（新开启 WARP 的默认）：同时配 IPv4 和 IPv6 地址，Xray 先连 IPv6，不通再用 IPv4；
#     用 Xray 的用户态网络栈（noKernelTun），不改系统路由。内核 TUN 配了 IPv6 地址会加 IPv6 策略路由，Xray 被强制结束后会残留
#   仅 IPv4（老配置没有这个字段时）：只配 IPv4 地址，内核 TUN

EZ_WARP_API=https://api.cloudflareclient.com/v0a2158/reg
# WARP 的入口地址，按顺序测试，第一个是默认地址
EZ_WARP_ENDPOINTS=(162.159.192.1:2408 188.114.96.1:2408 162.159.195.1:2408 188.114.97.1:2408)
# 每个地址用多少个本地端口测试
EZ_WARP_TEST_COUNT=20
# 测试时临时使用的本机端口
EZ_WARP_TEST_PORT=31311

# 注册一个 WARP 设备并写进 .outbounds["warp-ipv4"]
warp_setup_state() {
    local tag=${1:-warp-ipv4} keys priv pub resp peer v4 v6 client_id reserved
    keys=$("${EZ_XRAY_BIN}" wg) || die "生成 WireGuard 密钥失败"
    priv=$(awk -F': *' 'tolower($1) ~ /private/ {print $2; exit}' <<<"${keys}")
    pub=$(awk -F': *' 'tolower($1) ~ /public|password/ {print $2; exit}' <<<"${keys}")
    [[ -n "${priv}" && -n "${pub}" ]] || die "无法解析 xray wg 的输出"

    info "向 Cloudflare 注册 WARP 设备..."
    resp=$(curl -fsS -m 20 -X POST "${EZ_WARP_API}" \
        -H 'Content-Type: application/json' -H 'CF-Client-Version: a-6.30-3596' \
        -d "$(jq -nc --arg key "${pub}" --arg tos "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" \
            '{key: $key, install_id: "", fcm_token: "", tos: $tos, type: "Android", model: "PC", locale: "en_US"}')") ||
        die "WARP 注册失败：无法访问 ${EZ_WARP_API}"

    peer=$(jq -r '.config.peers[0].public_key // empty' <<<"${resp}")
    v4=$(jq -r '.config.interface.addresses.v4 // empty' <<<"${resp}")
    v6=$(jq -r '.config.interface.addresses.v6 // empty' <<<"${resp}")
    client_id=$(jq -r '.config.client_id // empty' <<<"${resp}")
    [[ -n "${peer}" && -n "${v4}" && -n "${client_id}" ]] || die "WARP 注册返回的数据不完整"
    # client_id 是 base64 编码的 3 个字节，作为 WireGuard 的 reserved 字段
    reserved=$(printf '%s' "${client_id}" | base64 -d 2>/dev/null | od -An -tu1 | xargs | jq -Rc 'split(" ") | map(tonumber)')

    state_update '.outbounds[$tag] = {type: "warp", privateKey: $priv, peerPublicKey: $peer,
            addressV4: ($v4 + "/32"), addressV6: (if $v6 == "" then "" else $v6 + "/128" end),
            reserved: $reserved, endpoint: $endpoint, preferIPv6: ($v6 != ""), registeredAt: $now}' \
        --arg tag "${tag}" --arg priv "${priv}" --arg peer "${peer}" --arg v4 "${v4}" --arg v6 "${v6}" \
        --argjson reserved "${reserved}" --arg endpoint "${EZ_WARP_ENDPOINTS[0]}" \
        --arg now "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}

# ---------- 选择入口地址 ----------
#
# 有的服务器到某个入口地址的一部分连接不通：同一个地址，用有的本地端口能连，有的一直没有回应。
# Xray 启动时随机选一个本地端口并一直使用，选到不通的端口时，经过 WARP 的网站全部打不开。
# 所以每个地址都用多个本地端口测试，选第一个全部能通的

# 测试一个入口地址，输出连续能通的端口数，遇到不通的就停止。
# 临时启动一个 Xray，每个 WARP 出口各用一个随机的本地端口，按 socks 用户名选择出口。
# 测试时用 EZ_TEST_WARP_OK 指定能通的地址，其他地址只通 3 个；EZ_TEST_WARP_OK=none 时全部不通
warp_probe() {
    if no_system; then
        case " ${EZ_TEST_WARP_OK:-${EZ_WARP_ENDPOINTS[0]}} " in
        *" $1 "*) echo "${EZ_WARP_TEST_COUNT}" ;;
        " none ") echo 0 ;;
        *) echo 3 ;;
        esac
        return 0
    fi
    local dir pid i passed=0
    dir=$(mktemp -d) || return 1
    outbounds_json | jq --arg endpoint "$1" --argjson n "${EZ_WARP_TEST_COUNT}" --argjson port "${EZ_WARP_TEST_PORT}" '
        (.[] | select(.tag == "warp-ipv4") | .settings.peers[0].endpoint = $endpoint | .settings.noKernelTun = true) as $warp |
        [range($n) | "p\(.)"] as $names | {
            log: {loglevel: "none"},
            inbounds: [{listen: "127.0.0.1", port: $port, protocol: "socks",
                settings: {auth: "password", accounts: [$names[] | {user: ., pass: "test"}]}}],
            outbounds: ([{tag: "block", protocol: "blackhole"}] + [$names[] as $name | $warp + {tag: $name}]),
            routing: {rules: [$names[] | {type: "field", user: [.], outboundTag: .}]}
        }' >"${dir}/config.json" || { rm -rf "${dir}"; return 1; }
    "${EZ_XRAY_BIN}" run -c "${dir}/config.json" >/dev/null 2>&1 &
    pid=$!
    for ((i = 0; i < 20; i++)); do
        port_in_use "${EZ_WARP_TEST_PORT}" tcp && break
        sleep 0.2
    done
    # 握手没有回应时 5 秒后会重发，7 秒内能容忍一次丢包
    for ((i = 0; i < EZ_WARP_TEST_COUNT; i++)); do
        curl -s -m 7 -x "socks5h://p${i}:test@127.0.0.1:${EZ_WARP_TEST_PORT}" https://www.cloudflare.com/cdn-cgi/trace 2>/dev/null |
            grep -qE '^warp=(on|plus)$' || break
        passed=$((passed + 1))
    done
    kill "${pid}" 2>/dev/null
    wait "${pid}" 2>/dev/null
    rm -rf "${dir}"
    echo "${passed}"
}

# 依次测试入口地址并写进状态：选第一个全部能通的；没有时选其中最好的；全部不通时不修改并返回失败
warp_endpoint_state() {
    local endpoint passed best='' most=0
    for endpoint in "${EZ_WARP_ENDPOINTS[@]}"; do
        passed=$(warp_probe "${endpoint}") || passed=0
        if ((passed > most)); then
            best=${endpoint}
            most=${passed}
        fi
        if ((passed >= EZ_WARP_TEST_COUNT)); then
            info "测试 WARP 地址 ${endpoint}：${passed} 次全部能通"
            break
        fi
        info "测试 WARP 地址 ${endpoint}：第 $((passed + 1)) 次不通"
    done
    if [[ -z "${best}" ]]; then
        err "所有 WARP 地址都不通，可能是服务器商限制了 WARP"
        return 1
    fi
    ((most >= EZ_WARP_TEST_COUNT)) || warn "没有全部能通的地址，使用其中较好的 ${best}，WARP 可能时通时断"
    state_update '.outbounds["warp-ipv4"].endpoint = $endpoint' --arg endpoint "${best}"
}

# 1.2.2 的自动恢复（定时检查，不通时重启 Xray）已由选择地址代替，删除留下的定时任务、记录和设置
warp_recover_cleanup() {
    rm -f "${EZ_ETC}/warp-status.json" "${EZ_ETC}/warp.log"
    [[ -z "$(state_get '.outbounds["warp-ipv4"].autoRecover')" ]] || state_update 'del(.outbounds["warp-ipv4"].autoRecover)'
    no_system && return 0
    [[ -f /etc/systemd/system/easyxray-warp.timer ]] || return 0
    systemctl disable --now easyxray-warp.timer >/dev/null 2>&1
    rm -f /etc/systemd/system/easyxray-warp.{service,timer}
    systemctl daemon-reload
}

# 开启 WARP 时默认分流的规则
EZ_WARP_DEFAULT_RULES="geosite:cn,geoip:cn"

# 注册 WARP，并在还没有 WARP 规则时加上默认规则
warp_enable_state() {
    warp_setup_state warp-ipv4
    warp_endpoint_state || warn "已使用默认地址，可以稍后运行 easyxray warp endpoint 重新选择"
    if [[ "$(jq '[.routing.rules[]? | select(.outbound == "warp-ipv4")] | length' "${EZ_STATE}")" -eq 0 ]]; then
        route_add_state warp-ipv4 "${EZ_WARP_DEFAULT_RULES}"
    fi
}

# 删除 WARP 出口和指向它的分流规则
warp_remove_state() {
    local tag=${1:-warp-ipv4}
    state_update 'del(.outbounds[$tag]) | .routing.rules |= map(select(.outbound != $tag))' --arg tag "${tag}"
}

# WARP 优先 IPv6：on 同时用 IPv4 和 IPv6 地址（用户态网络栈），off 只用 IPv4（内核 TUN）
warp_ipv6_state() {
    if [[ "$1" == on ]]; then
        [[ -n "$(state_get '.outbounds["warp-ipv4"].addressV6')" ]] || die "这个 WARP 设备没有 IPv6 地址，请关闭后重新开启 WARP"
        state_update '.outbounds["warp-ipv4"].preferIPv6 = true'
    else
        state_update '.outbounds["warp-ipv4"].preferIPv6 = false'
    fi
}

warp_prefers_ipv6() {
    [[ "$(state_get '.outbounds["warp-ipv4"].preferIPv6')" == "true" && -n "$(state_get '.outbounds["warp-ipv4"].addressV6')" ]]
}
