# shellcheck shell=bash
# 根据状态文件生成 Xray 配置和订阅文件。只读状态，不修改任何东西；输出到指定目录

# 出口：direct（默认，优先 IPv4）、block，以及状态文件里的 WARP 出口
outbounds_json() {
    jq -c '
        [
            {tag: "direct", protocol: "freedom", streamSettings: {sockopt: {domainStrategy: "UseIPv4v6"}}},
            {tag: "block", protocol: "blackhole"}
        ] +
        [(.outbounds // {}) | to_entries[] | select(.value.type == "warp") | .key as $tag | .value |
            (.preferIPv6 == true and (.addressV6 // "") != "") as $v6 | {
            tag: $tag, protocol: "wireguard",
            settings: ({
                secretKey: .privateKey,
                # 优先 IPv6：两个地址都配，Xray 先连 IPv6 再回落 IPv4；用用户态网络栈，避免内核 TUN 残留 IPv6 策略路由
                address: (if $v6 then [.addressV4, .addressV6] else [.addressV4] end),
                peers: [{publicKey: .peerPublicKey, allowedIPs: ["0.0.0.0/0", "::/0"], endpoint: .endpoint}],
                reserved: .reserved,
                mtu: 1280
            } + (if $v6 then {noKernelTun: true} else {} end))
        }]
    ' "${EZ_STATE}"
}

# 分流：BT、QUIC 屏蔽（开启时排在最前）→ 用户规则（按 EZ_RULE_ORDER 的顺序）；指向不存在出口的规则不生成
routing_json() {
    jq -c '
        (["direct", "block"] + ((.outbounds // {}) | keys)) as $outs |
        ([.routing.rules[]? | select(.outbound as $o | $outs | index($o))] | '"${EZ_RULE_ORDER}"') as $rules |
        {
            domainStrategy: (if any($rules[]; (.ips // []) | length > 0) then "IPIfNonMatch" else "AsIs" end),
            rules: (
                # 检查 WARP 的本机入口固定走 WARP，不受其他规则影响
                (if .outbounds["warp-ipv4"].autoRecover == true then [{type: "field", inboundTag: ["warp-check"], outboundTag: "warp-ipv4"}] else [] end) +
                # BT 屏蔽默认开启，只有设置为 false 时关闭。只能识别未加密的 BT
                (if .routing.blockBT != false then [{type: "field", protocol: ["bittorrent"], outboundTag: "block"}] else [] end) +
                (if .routing.blockQUIC then [{type: "field", network: "udp", port: "443", outboundTag: "block"}] else [] end) +
                [$rules[] | (
                    (if (.domains // []) | length > 0 then {type: "field", domain: .domains, outboundTag: .outbound} else empty end),
                    (if (.ips // []) | length > 0 then {type: "field", ip: .ips, outboundTag: .outbound} else empty end)
                )]
            )
        }
    ' "${EZ_STATE}"
}

log_json() {
    local level access
    level=$(state_get '.system.logLevel')
    access=none
    [[ "${level}" == "debug" ]] && access="${EZ_LOG}/access.log"
    jq -nc --arg level "${level:-warning}" --arg error "${EZ_LOG}/error.log" --arg access "${access}" \
        '{loglevel: $level, error: $error, access: $access, dnsLog: false}'
}

# 输出完整的 Xray 配置
xray_config_json() {
    local p inbounds='[]' inbound
    while read -r p; do
        [[ -z "${p}" ]] && continue
        inbound=$(proto_call "${p}" inbound) || die "生成 ${p} 的入站配置失败"
        inbounds=$(jq -c --argjson i "${inbound}" '. + [$i]' <<<"${inbounds}")
    done < <(enabled_protocols)
    inbounds=$(jq -c --argjson i "$(warp_check_inbound)" '. + $i' <<<"${inbounds}")
    jq -n --argjson log "$(log_json)" --argjson inbounds "${inbounds}" \
        --argjson outbounds "$(outbounds_json)" --argjson routing "$(routing_json)" \
        --argjson api "$(worker_api_json)" \
        '{log: $log, inbounds: $inbounds, outbounds: $outbounds, routing: $routing} + $api'
}

# mihomo 策略组测试节点用的地址
EZ_TEST_URL=https://www.gstatic.com/generate_204

# 一个用户的全部分享链接
user_links() {
    local uuid=$1 email=$2 p link
    while read -r p link _; do
        proto_call "${p}" "${link}" "${uuid}" "${email}"
    done < <(node_list)
}

# 一个用户的 mihomo 配置：默认自动选择延迟最低的节点，也可以改成故障切换（按顺序用第一个能连上的）或手动选节点。
# 其余流量规则由客户端决定
user_mihomo() {
    local uuid=$1 email=$2 p mihomo proxies group auto
    proxies=$(while read -r p _ mihomo; do
        proto_call "${p}" "${mihomo}" "${uuid}" "${email}" || exit 1
    done < <(node_list)) || return 1
    group=$(sed -n 's/^  - name: \(".*"\)$/      - \1/p' <<<"${proxies}")
    # 经过 CloudFront 的节点有流量额度，不参与自动选择和故障切换
    auto=$(grep -vF "$(link_name "${email}" XHTTPCDN)\"" <<<"${group}")
    cat <<EOF
proxies:
${proxies}
proxy-groups:
  - name: easyxray
    type: select
    proxies:
      - 自动选择
      - 故障切换
${group}
  - name: 自动选择
    type: url-test
    url: ${EZ_TEST_URL}
    interval: 300
    tolerance: 50
    proxies:
${auto}
  - name: 故障切换
    type: fallback
    url: ${EZ_TEST_URL}
    interval: 300
    proxies:
${auto}
rules:
  - MATCH,easyxray
EOF
}

# 一个用户的 JSON 订阅，给合并订阅等程序读取：每个节点带协议、显示名、分享链接和 mihomo 配置片段。
# label 是节点名里协议的部分（节点名 = 用户名_label），合并时可以换成「服务器名_label」。
# manual 为 true 的节点只供手动选择，不参与自动选择和故障切换
user_json() {
    local uuid=$1 email=$2 p link mihomo name manual nodes='[]'
    while read -r p link mihomo; do
        manual=false
        [[ "${link}" == cdn_link ]] && manual=true
        link=$(proto_call "${p}" "${link}" "${uuid}" "${email}") || return 1
        mihomo=$(proto_call "${p}" "${mihomo}" "${uuid}" "${email}") || return 1
        name=$(urldecode_name "${link}")
        nodes=$(jq -c --arg p "${p}" --arg t "$(proto_call "${p}" title)" --arg n "${name}" \
            --arg l "${name#"${email%@*}_"}" --arg link "${link}" --arg m "${mihomo}" --argjson manual "${manual}" \
            '. + [{protocol: $p, title: $t, name: $n, label: $l, link: $link, mihomo: $m} + (if $manual then {manual: true} else {} end)]' <<<"${nodes}") || return 1
    done < <(node_list)
    jq -n --arg v "${EZ_VERSION}" --argjson nodes "${nodes}" '{format: "easyxray-nodes", version: 1, generator: ("easyxray " + $v), nodes: $nodes}'
}

# 生成订阅文件：每个用户一个，文件名是该用户的随机令牌，内容为 base64 编码的链接列表。
# 各用户的订阅只有 UUID 和用户名不同：先用占位的 UUID 和用户名生成一份，再逐个替换，用户多时也很快。
# 内容不完整或者写入失败时返回失败
render_subscriptions() {
    local outdir=$1 uuid email token name encoded links yaml json count users
    local id=EZXUUIDPLACEHOLDER user=EZXNAMEPLACEHOLDER
    mkdir -p "${outdir}" || return 1
    json=$(user_json "${id}" "${user}@x.fake") || return 1
    links=$(jq -r '.nodes[].link' <<<"${json}") || return 1
    yaml=$(user_mihomo "${id}" "${user}@x.fake") || return 1
    # 应有的节点一个都不能少，并且有地址和端口
    count=$(node_list | grep -c .)
    jq -e --argjson n "${count}" '(.nodes | length) == $n and $n > 0 and all(.nodes[]; .link | test("^[a-z0-9]+://[^@]+@[^?]+:[0-9]+[?]"))' <<<"${json}" >/dev/null || return 1
    [[ "$(grep -c '^  - name: "' <<<"${yaml}")" == "${count}" ]] || return 1
    users=$(jq -r '.users[] | [.uuid, .email, .subToken] | @tsv' "${EZ_STATE}") || return 1
    while IFS=$'\t' read -r uuid email token; do
        [[ -z "${token}" ]] && continue
        name=${email%@*}
        # 链接里的名字经过 URL 编码，用户名允许的字符里只有 % 和 + 需要编码
        encoded=${name//%/%25}
        encoded=${encoded//+/%2B}
        subscription_fill "${links}" | base64 | tr -d '\n' >"${outdir}/${token}" || return 1
        subscription_fill "${yaml}" >"${outdir}/${token}.yaml" || return 1
        subscription_fill "${json}" >"${outdir}/${token}.json" || return 1
    done <<<"${users}"
}

# 把占位的 UUID 和用户名换成真实的，用的是 render_subscriptions 里的变量
subscription_fill() {
    local text=${1//"${id}"/"${uuid}"}
    text=${text//"#${user}"/"#${encoded}"}
    printf '%s\n' "${text//"${user}"/"${name}"}"
}
