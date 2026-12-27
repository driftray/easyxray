# shellcheck shell=bash
# VLESS + XHTTP + TLS（自有域名证书）：不走 Reality，不受 Shadowrocket 指纹问题和 Reality 探测影响
# 对外由 Nginx 监听并处理 TLS，XHTTP 路径用 grpc_pass 转给只监听本机的 Xray，其他路径返回伪装站点，
# 避免 Xray 直接暴露在公网上的实现特征（例如路径不对时返回空的 404）

xhttp_tls_title() { printf 'XHTTP-TLS'; }
xhttp_tls_transport() { printf 'tcp'; }
xhttp_tls_listener() { printf 'nginx'; }
xhttp_tls_secrets() { printf '%s\n' path; }

xhttp_tls_init() {
    local port path
    port=$(proto_get xhttp-tls .port)
    if [[ -z "${port}" ]]; then
        port=$(pick_random_port tcp)
    else
        check_port_free "${port}" tcp xhttp-tls
    fi
    path=$(proto_get xhttp-tls .path)
    proto_set xhttp-tls '{port: ($port|tonumber), path: $path}' --arg port "${port}" --arg path "${path:-$(new_path)}"
}

xhttp_tls_inbound() {
    jq -n --argjson port "${EZ_XHTTP_BACKEND_PORT}" \
        --arg domain "$(state_get .domain)" \
        --arg path "$(proto_get xhttp-tls .path)" \
        --argjson clients "$(vless_clients_json '')" \
        --argjson sniffing "$(sniffing_json)" '{
        tag: "xhttp-tls", listen: "127.0.0.1", port: $port, protocol: "vless",
        settings: {clients: $clients, decryption: "none"},
        streamSettings: {
            network: "xhttp", security: "none",
            xhttpSettings: {host: $domain, path: $path, mode: "auto"},
            # 只有 Nginx 能连到这个本机端口，它会用客户端的真实 IP 覆盖 X-Forwarded-For
            sockopt: {trustedXForwardedFor: ["X-Forwarded-For"]}
        },
        sniffing: $sniffing
    }'
}

xhttp_tls_link() {
    local uuid=$1 name=$2 domain
    domain=$(state_get .domain)
    # path 必须带前导 /（部分客户端不会自动补全）
    printf 'vless://%s@%s:%s?encryption=none&security=tls&type=xhttp&sni=%s&host=%s&alpn=h2&path=%s&mode=auto#%s\n' \
        "${uuid}" "${domain}" "$(proto_get xhttp-tls .port)" "${domain}" "${domain}" \
        "$(urlencode "$(proto_get xhttp-tls .path)")" "$(urlencode "$(link_name "${name}" XHTTP)")"
}

# Nginx 对外监听的 server 块：TLS 由 Nginx 处理，XHTTP 路径转给 Xray，其他路径返回伪装站点
# 超时与 Xray 官方示例（Xray-examples/VLESS-XHTTP3-Nginx）一致；X-Forwarded-For 用 $remote_addr 覆盖，客户端无法伪造
xhttp_tls_nginx() {
    nginx_tls_server "$(proto_get xhttp-tls .port)" <<EOF
    client_header_timeout 5m;
    keepalive_timeout 5m;
    location ^~ $(proto_get xhttp-tls .path)/ {
        client_max_body_size 0;
        client_body_timeout 5m;
        grpc_read_timeout 315;
        grpc_send_timeout 5m;
        grpc_set_header Host \$host;
        grpc_set_header X-Forwarded-For \$remote_addr;
        grpc_pass grpc://127.0.0.1:${EZ_XHTTP_BACKEND_PORT};
    }
EOF
}

xhttp_tls_mihomo() {
    local uuid=$1 name=$2 domain
    domain=$(state_get .domain)
    cat <<EOF
  - name: "$(link_name "${name}" XHTTP)"
    type: vless
    server: ${domain}
    port: $(proto_get xhttp-tls .port)
    uuid: ${uuid}
    network: xhttp
    udp: true
    tls: true
    servername: ${domain}
    alpn: [h2]
    client-fingerprint: chrome
    xhttp-opts:
      path: $(proto_get xhttp-tls .path)
      host: ${domain}
      mode: auto
EOF
}

# 下行经过 CloudFront（可选）：上行仍然直连，多一个单独的节点，原来的节点和服务端配置都不变。
# cdn.host 是 CloudFront 的域名，cdn.address 是客户端连接的地址（默认和 host 相同，也可以指定节点 IP）
xhttp_tls_cdn_host() { proto_get xhttp-tls .cdn.host; }
xhttp_tls_cdn_note() {
    local host address
    host=$(xhttp_tls_cdn_host)
    address=$(proto_get xhttp-tls .cdn.address)
    if [[ "${address}" == "${host}" ]]; then printf '%s' "${host}"; else printf '%s（%s）' "${host}" "${address}"; fi
}

xhttp_tls_set_cdn() {
    if [[ "$1" == off ]]; then
        state_update 'del(.protocols["xhttp-tls"].cdn)'
    else
        proto_set xhttp-tls '{cdn: {host: $host, address: $address}}' --arg host "$1" --arg address "${2:-$1}"
    fi
}

# 经过 CloudFront 能不能访问到这台服务器的网站
xhttp_tls_cdn_code() { curl -s -o /dev/null -m 15 -w '%{http_code}' "https://$1/" 2>/dev/null; }

# 标准链接加上 extra；obfs 和 obfsParam 是 Shadowrocket 的写法，其他客户端会忽略
xhttp_tls_cdn_link() {
    local uuid=$1 name=$2 link extra param
    link=$(xhttp_tls_link "${uuid}" "${name}")
    extra=$(jq -cn --argjson c "$(proto_get xhttp-tls .cdn)" --arg p "$(proto_get xhttp-tls .path)" '{downloadSettings: {
        address: $c.address, port: 443, network: "xhttp", security: "tls",
        tlsSettings: {serverName: $c.host, alpn: ["h2"], fingerprint: "chrome"},
        xhttpSettings: {host: $c.host, path: $p, mode: "auto"}}}')
    param=$(jq -cn --argjson c "$(proto_get xhttp-tls .cdn)" --arg d "$(state_get .domain)" '{
        "": {downloadServerName: $c.host, downloadHTTPHost: $c.host, downloadTargetHost: $c.address, downloadTargetPort: "443"}, Host: $d}')
    printf '%s&extra=%s&obfs=xhttp&obfsParam=%s#%s\n' "${link%%#*}" "$(urlencode "${extra}")" "$(urlencode "${param}")" \
        "$(urlencode "$(link_name "${name}" XHTTPCDN)")"
}

xhttp_tls_cdn_mihomo() {
    local uuid=$1 name=$2 host
    host=$(xhttp_tls_cdn_host)
    xhttp_tls_mihomo "${uuid}" "${name}" | sed "1s/.*/  - name: \"$(link_name "${name}" XHTTPCDN)\"/"
    cat <<EOF
      download-settings:
        path: $(proto_get xhttp-tls .path)
        host: ${host}
        server: $(proto_get xhttp-tls .cdn.address)
        port: 443
        tls: true
        alpn: [h2]
        servername: ${host}
        client-fingerprint: chrome
EOF
}
