# shellcheck shell=bash
# WARP 出口：直接调用 Cloudflare 的设备注册接口（与 1.1.1.1 App 相同），不需要 Cloudflare 账号，也不依赖第三方程序
# 两种模式（.outbounds["warp-ipv4"].preferIPv6）：
#   优先 IPv6（新开启 WARP 的默认）：同时配 IPv4 和 IPv6 地址，Xray 先连 IPv6，不通再用 IPv4；
#     用 Xray 的用户态网络栈（noKernelTun），不改系统路由。内核 TUN 配了 IPv6 地址会加 IPv6 策略路由，Xray 被强制结束后会残留
#   仅 IPv4（老配置没有这个字段时）：只配 IPv4 地址，内核 TUN

EZ_WARP_API=https://api.cloudflareclient.com/v0a2158/reg
EZ_WARP_ENDPOINT=162.159.192.1:2408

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
        --argjson reserved "${reserved}" --arg endpoint "${EZ_WARP_ENDPOINT}" \
        --arg now "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}

# 开启 WARP 时默认分流的规则
EZ_WARP_DEFAULT_RULES="geosite:cn,geoip:cn"

# 注册 WARP，并在还没有 WARP 规则时加上默认规则
warp_enable_state() {
    warp_setup_state warp-ipv4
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

# ---------- 自动恢复 ----------
#
# WARP 有时会在运行中卡住，经过它的网站全部超时，日志里没有错误，重启 Xray 后恢复。
# 默认关闭（ezx warp recover on 打开）。打开后每 10 分钟经 WARP 访问一次 Cloudflare 的测试页：连续几次不通、而服务器直接访问正常时，重启 Xray。
# 计数和重启时间保存在 EZ_WARP_STATUS：{fails, restarts: [时间]}

EZ_WARP_STATUS=${EZ_ETC}/warp-status.json
EZ_WARP_UNIT=/etc/systemd/system/easyxray-warp
# 检查用的本机入口：只通向 EZ_WARP_TEST_HOST，固定走 WARP
EZ_WARP_CHECK_PORT=31310
EZ_WARP_TEST_HOST=www.cloudflare.com
EZ_WARP_MAX_FAILS=3
# 24 小时内最多重启几次，WARP 一直不通时不会反复断开连接
EZ_WARP_MAX_RESTARTS=3

warp_recover_on() { [[ "$(state_get '.outbounds["warp-ipv4"].autoRecover')" == "true" ]]; }

warp_recover_state() {
    if [[ "$1" == on ]]; then
        state_update '.outbounds["warp-ipv4"].autoRecover = true'
    else
        state_update 'del(.outbounds["warp-ipv4"].autoRecover)'
    fi
}

# 检查用的入站，没有打开自动恢复时输出空数组
warp_check_inbound() {
    warp_recover_on || { printf '[]'; return 0; }
    jq -nc --argjson port "${EZ_WARP_CHECK_PORT}" --arg host "${EZ_WARP_TEST_HOST}" \
        '[{tag: "warp-check", listen: "127.0.0.1", port: $port, protocol: "dokodemo-door", settings: {address: $host, port: 443, network: "tcp"}}]'
}

# 经 WARP 能不能访问测试页，失败时再试一次。测试时用 EZ_TEST_WARP 指定结果：ok、down（WARP 不通）、offline（服务器也不能上网）
warp_alive() {
    no_system && { [[ "${EZ_TEST_WARP:-ok}" == ok ]]; return; }
    local _
    for _ in 1 2; do
        curl -s -m 10 --noproxy '*' --connect-to "::127.0.0.1:${EZ_WARP_CHECK_PORT}" "https://${EZ_WARP_TEST_HOST}/cdn-cgi/trace" 2>/dev/null |
            grep -qE '^warp=(on|plus)$' && return 0
    done
    return 1
}

# 服务器不经过 WARP 能不能访问同一个网站
warp_direct_ok() {
    no_system && { [[ "${EZ_TEST_WARP:-ok}" != offline ]]; return; }
    curl -s -o /dev/null -f -m 10 --noproxy '*' "https://${EZ_WARP_TEST_HOST}/cdn-cgi/trace"
}

# 读取状态，没有文件或文件损坏时从头开始
warp_status() {
    jq -ce 'select((.fails | type) == "number" and (.restarts | type) == "array")' "${EZ_WARP_STATUS}" 2>/dev/null || printf '{"fails":0,"restarts":[]}'
}

warp_status_save() {
    (umask 077 && printf '%s\n' "$1" >"${EZ_WARP_STATUS}.new") && mv -f "${EZ_WARP_STATUS}.new" "${EZ_WARP_STATUS}"
}

# 24 小时内自动重启过几次
warp_restarts() { jq --argjson now "$(date +%s)" '[.restarts[] | select(. > $now - 86400)] | length' <<<"$(warp_status)"; }

# 定时任务运行：检查一次，需要时重启 Xray。输出在 journalctl -u easyxray-warp 里
warp_check() {
    local status fails
    warp_recover_on || return 0
    # Xray 没有运行时不处理，可能是用户自己停止的
    no_system || systemctl is-active --quiet easyxray || return 0
    status=$(warp_status)
    if warp_alive; then
        [[ "$(jq .fails <<<"${status}")" == 0 ]] || warp_status_save "$(jq -c '.fails = 0' <<<"${status}")"
        return 0
    fi
    warp_direct_ok || { info "WARP 不通，服务器也不能直接访问 ${EZ_WARP_TEST_HOST}，不处理"; return 0; }
    fails=$(($(jq .fails <<<"${status}") + 1))
    warp_status_save "$(jq -c --argjson n "${fails}" '.fails = $n' <<<"${status}")"
    info "WARP 不通，连续 ${fails} 次"
    ((fails >= EZ_WARP_MAX_FAILS)) || return 0
    if (($(warp_restarts) >= EZ_WARP_MAX_RESTARTS)); then
        info "24 小时内已经重启过 ${EZ_WARP_MAX_RESTARTS} 次，暂不重启"
        return 0
    fi
    # 等其他操作完成（例如正在更新）；它们可能已经重启过 Xray，所以再检查一次
    ez_lock
    if ! no_system && warp_alive; then
        warp_status_save "$(jq -c '.fails = 0' <<<"${status}")"
        return 0
    fi
    info "重启 Xray"
    warp_status_save "$(jq -c --argjson now "$(date +%s)" '.fails = 0 | .restarts = ([.restarts[] | select(. > $now - 86400)] + [$now])' <<<"${status}")"
    xray_restart || return 1
    no_system && return 0
    sleep 3
    if warp_alive; then ok "WARP 已恢复"; else warn "重启后 WARP 仍然不通"; fi
}

# 定时任务：打开自动恢复后创建，关闭自动恢复、关闭 WARP 或卸载时删除（off）
warp_units() {
    no_system && return 0
    if [[ "${1:-}" == off ]] || ! warp_recover_on; then
        rm -f "${EZ_WARP_STATUS}"
        [[ -f "${EZ_WARP_UNIT}.timer" ]] || return 0
        systemctl disable --now easyxray-warp.timer >/dev/null 2>&1
        rm -f "${EZ_WARP_UNIT}".{service,timer}
        systemctl daemon-reload
        return 0
    fi
    [[ -f "${EZ_WARP_UNIT}.service" ]] && systemctl is-active --quiet easyxray-warp.timer && return 0
    cat >"${EZ_WARP_UNIT}.service" <<EOF
[Unit]
Description=easyxray 检查 WARP
After=network-online.target

[Service]
Type=oneshot
ExecStart=${EZ_HOME}/easyxray warp check
EOF
    # 和用户同步（*:0/10）错开
    cat >"${EZ_WARP_UNIT}.timer" <<EOF
[Unit]
Description=每 10 分钟检查 WARP

[Timer]
OnCalendar=*:5/10
RandomizedDelaySec=1min

[Install]
WantedBy=timers.target
EOF
    systemctl daemon-reload
    systemctl enable --now easyxray-warp.timer >/dev/null 2>&1
}
