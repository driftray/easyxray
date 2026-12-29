# shellcheck shell=bash
# doctor：一次检查运行状态，每项给出 正常 / 注意 / 有问题

doc_ok() { printf '  %s正常%s   %s\n' "${C_GREEN}" "${C_RESET}" "$*"; }
doc_warn() { printf '  %s注意%s   %s\n' "${C_YELLOW}" "${C_RESET}" "$*"; }
doc_bad() { printf '  %s有问题%s %s\n' "${C_RED}" "${C_RESET}" "$*"; }

ez_doctor() {
    local v latest p port proto listener days curve level size need missing current fresh root result
    info "服务"
    if systemctl is-active easyxray >/dev/null 2>&1; then doc_ok "Xray 运行中"; else doc_bad "Xray 没有运行（journalctl -u easyxray 查看原因）"; fi
    v=$(xray_installed_version)
    latest=$(xray_latest_version)
    if [[ -z "${v}" ]]; then
        doc_bad "Xray 没有安装"
    elif xray_too_old; then
        doc_bad "Xray ${v} 低于安全版本 ${EZ_XRAY_MIN}（运行 ezx xray use 更新）"
    elif [[ -n "${latest}" ]] && version_newer "${latest#v}" "${v#v}"; then
        doc_warn "Xray ${v}，有新版本 ${latest}（菜单「6 版本更新」或 ezx xray use）"
    else
        doc_ok "Xray ${v}"
    fi
    if no_domain; then
        doc_ok "无域名模式，不使用 Nginx"
    elif systemctl is-active nginx >/dev/null 2>&1; then
        doc_ok "Nginx 运行中：$(nginx -v 2>&1 | sed -n 's#.*nginx/\([0-9.]*\).*#\1#p')，$(openssl version | awk '{print $1, $2}')"
    else
        doc_bad "Nginx 没有运行"
    fi

    info "协议端口"
    while read -r p; do
        [[ -z "${p}" ]] && continue
        port=$(proto_get "${p}" .port)
        proto=$(proto_call "${p}" transport)
        listener=$(proto_listener "${p}")
        if port_in_use "${port}" "${proto}" && [[ "$(port_owner "${port}" "${proto}")" == "${listener}" ]]; then
            doc_ok "$(proto_call "${p}" title)  ${proto^^} ${port}$([[ "${listener}" == nginx ]] && printf '（Nginx 转发）')"
        else
            doc_bad "$(proto_call "${p}" title)  ${proto^^} ${port} 没有被 ${listener^} 监听"
        fi
        if [[ "${listener}" == nginx ]] && ! port_in_use "${EZ_XHTTP_BACKEND_PORT}" tcp; then
            doc_bad "$(proto_call "${p}" title)  Xray 没有在本机 ${EZ_XHTTP_BACKEND_PORT} 端口监听"
        fi
    done < <(enabled_protocols)
    if protocol_enabled hysteria2; then
        if hysteria2_obfs_on; then doc_ok "Hysteria2 混淆：开启"; else doc_ok "Hysteria2 混淆：关闭"; fi
        if [[ -n "$(hysteria2_bandwidth)" ]]; then doc_ok "Hysteria2 带宽：$(hysteria2_bandwidth | sed 's/ /\//') Mbps（上行/下行）"; else doc_ok "Hysteria2 带宽：未设置"; fi
        if [[ -z "$(hop_range)" ]]; then
            doc_ok "Hysteria2 端口跳跃：关闭"
        elif hop_active; then
            doc_ok "Hysteria2 端口跳跃：UDP $(hop_range) 转发到 $(proto_get hysteria2 .port)"
        else
            doc_bad "Hysteria2 端口跳跃已开启，但转发规则没有加载（运行 easyxray apply 修复）"
        fi
    fi
    if protocol_enabled xhttp-tls && [[ -n "$(xhttp_tls_cdn_host)" ]]; then
        if [[ "$(xhttp_tls_cdn_code "$(xhttp_tls_cdn_host)")" == 200 ]]; then
            doc_ok "CloudFront 节点：$(xhttp_tls_cdn_note)，回源正常"
        else
            doc_warn "CloudFront 节点：通过 $(xhttp_tls_cdn_host) 访问不到这台服务器，请检查 AWS 上的分配"
        fi
    fi
    doc_warn "云服务商的安全组需要放行：$(cloud_ports | sort -u | tr '\n' ' ')（从服务器内部无法检测）"

    info "系统"
    if [[ ! -e /proc/sys/net/mptcp/enabled || "$(sysctl -n net.mptcp.enabled)" == "0" ]]; then
        doc_ok "MPTCP 已关闭"
    elif mptcp_allowed; then
        doc_warn "MPTCP 已按设置开启（ezx mptcp off 关闭）"
    elif [[ -n "$(mptcp_user_conf)" ]]; then
        doc_warn "MPTCP 开启：$(mptcp_user_conf) 里设置了 net.mptcp.enabled，easyxray 没有修改"
    else
        doc_bad "MPTCP 没有关闭（运行 ezx mptcp off 关闭）"
    fi
    if [[ "$(sysctl -n net.ipv4.tcp_congestion_control 2>/dev/null)" != "bbr" ]]; then
        doc_bad "BBR 没有开启（跨境线路上会很慢）"
    elif ! bbr_persistent; then
        doc_warn "BBR 已开启，但重启后会失效（运行 ezx apply 修复）"
    elif qdisc_is_fq; then
        doc_ok "BBR 已开启，网卡队列 fq"
    else
        root=$(tc qdisc show dev "$(default_dev)" root 2>/dev/null | awk '{print $2; exit}')
        case "${root}" in
        mq | fq_codel | pfifo_fast) doc_warn "BBR 已开启，但网卡队列不是 fq：${root}（运行 ezx apply 更换）" ;;
        *) doc_ok "BBR 已开启，网卡使用自己配置的队列 ${root}，easyxray 不修改" ;;
        esac
    fi
    need=$(required_ports | sort -u)
    missing=''
    if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q 'Status: active'; then
        while read -r p; do ufw status | grep -q "^${p} " || missing+="${p} "; done <<<"${need}"
    elif command -v iptables >/dev/null 2>&1; then
        while IFS=/ read -r port proto; do
            iptables -S INPUT 2>/dev/null | grep -- '--comment easyxray' | grep -q -- "-p ${proto} .*--dport ${port} " || missing+="${port}/${proto} "
        done <<<"${need}"
    fi
    if [[ -z "${missing}" ]]; then doc_ok "系统防火墙已放行所需端口"; else doc_bad "系统防火墙没有放行：${missing}（运行 easyxray apply 修复）"; fi
    if no_domain; then
        result=$(target_probe_one "$(state_get .realityTarget)")
        case "$(cut -f3 <<<"${result}")" in
        ok) doc_ok "伪装域名 $(state_get .realityTarget) 可用，延迟 $(cut -f2 <<<"${result}") ms" ;;
        ok:*) doc_warn "伪装域名 $(state_get .realityTarget)：$(cut -f3 <<<"${result}" | sed 's/^ok://')" ;;
        *) doc_bad "伪装域名 $(state_get .realityTarget) 不可用：$(cut -f3 <<<"${result}")（ezx target probe 找一个新的）" ;;
        esac
    elif [[ -s "$(cert_file)" ]]; then
        days=$((($(date -d "$(openssl x509 -enddate -noout -in "$(cert_file)" | cut -d= -f2)" +%s) - $(date +%s)) / 86400))
        if ((days > 20)); then doc_ok "证书还有 ${days} 天到期（certbot 会自动续期）"; else doc_warn "证书还有 ${days} 天到期，请检查 certbot 自动续期（systemctl list-timers | grep certbot）"; fi
        curve=$(cert_curve)
        if [[ "${curve}" == P-256 ]]; then
            doc_ok "证书密钥 P-256，下次自动续期时换成 P-384"
        elif [[ -n "${curve}" ]]; then
            doc_ok "证书密钥 ${curve}"
        fi
    else
        doc_bad "没有找到证书 $(cert_file)"
    fi
    level=$(state_get '.system.logLevel')
    if [[ "${level:-warning}" == "debug" ]]; then doc_warn "调试日志开着（easyxray log normal 关闭）"; else doc_ok "日志级别 ${level:-warning}"; fi
    size=$(du -sh "${EZ_LOG}" 2>/dev/null | cut -f1)
    doc_ok "日志目录占用 ${size:-0}"

    info "分流"
    if [[ -n "$(state_get '.outbounds["warp-ipv4"].privateKey')" ]]; then
        doc_ok "WARP 出口已配置（$(warp_prefers_ipv6 && echo "优先 IPv6，用户态网络栈" || echo "只用 IPv4，内核 TUN")）；规则：$(jq -r '[.routing.rules[]? | select(.outbound == "warp-ipv4") | (.domains + .ips)[]] | join(", ")' "${EZ_STATE}")"
        if ! warp_recover_on; then
            doc_ok "WARP 自动恢复：关闭"
        elif ! systemctl is-active --quiet easyxray-warp.timer; then
            doc_bad "WARP 自动恢复已打开，但定时检查没有运行（运行 easyxray apply 修复）"
        else
            doc_ok "WARP 自动恢复：打开"
            if warp_alive; then doc_ok "WARP 连接正常"; else doc_bad "WARP 不通，经过它的网站打不开（连续 ${EZ_WARP_MAX_FAILS} 次检查不通时自动重启 Xray，也可以现在运行 systemctl restart easyxray）"; fi
            if (($(warp_restarts) > 0)); then
                doc_warn "24 小时内因 WARP 不通自动重启过 $(warp_restarts) 次，最近一次 $(date -d "@$(jq '.restarts[-1]' <<<"$(warp_status)")" '+%F %T')"
            fi
        fi
    else
        doc_ok "没有配置 WARP"
    fi
    if [[ "$(state_get '.routing.blockQUIC')" == "true" ]]; then doc_ok "QUIC 屏蔽：开启"; else doc_ok "QUIC 屏蔽：关闭"; fi
    if bt_blocked; then doc_ok "BT 屏蔽：开启"; else doc_warn "BT 屏蔽：关闭（VPS 被用来下载 BT 容易收到版权投诉）"; fi
    if geo_auto_enabled || no_system; then doc_ok "geo 数据 $(geo_date)，每周自动更新"; else doc_warn "geo 数据 $(geo_date)，没有开启自动更新（ezx geo auto on）"; fi

    if worker_joined; then
        info "Worker"
        result=$(worker_last_sync)
        if [[ "${result}" == *失败* ]]; then doc_warn "用户同步：${result}"; else doc_ok "用户同步：${result}"; fi
        if no_domain; then
            if systemctl is-active --quiet easyxray-worker.timer; then
                doc_ok "定时同步已开启，每 10 分钟一次（无域名模式不能唤醒）"
            else
                doc_bad "定时同步没有运行（运行 easyxray apply 修复）"
            fi
        elif systemctl is-active --quiet easyxray-worker.path && systemctl is-active --quiet easyxray-worker.timer; then
            doc_ok "唤醒和定时同步已开启"
        else
            doc_bad "唤醒或定时同步没有运行（运行 easyxray apply 修复）"
        fi
    fi

    info "配置一致性"
    current="${EZ_XRAY_CONF}/config.json"
    fresh=$(xray_config_json 2>/dev/null)
    if [[ -f "${current}" ]] && [[ "$(jq -S . "${current}")" == "$(jq -S . <<<"${fresh}")" ]]; then
        doc_ok "Xray 配置与状态文件一致"
    else
        doc_warn "Xray 配置和状态文件不一致（可能被手动修改过），运行 easyxray apply 重新生成"
    fi
}
