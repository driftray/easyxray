#!/usr/bin/env bash
# 把 easyxray 的 XHTTP-TLS 分享链接转换为「上行直连、下行走 CloudFront」的链接，只处理文本，不修改服务器
# 用法：bash link.sh CloudFront域名 [下行地址]    然后粘贴原链接
set -euo pipefail

die() { printf '错误：%s\n' "$1" >&2; exit 1; }

cdn=${1:-}
addr=${2:-${cdn}}
[[ "${cdn}" =~ ^[A-Za-z0-9.-]+\.[A-Za-z]+$ ]] || die "用法：bash link.sh dxxxxxxxx.cloudfront.net [下行地址]"
[[ "${addr}" =~ ^[A-Za-z0-9.-]+$ ]] || die "下行地址只能填域名或 IPv4"
command -v jq >/dev/null || die "需要先安装 jq"

[[ -t 0 ]] && printf '粘贴 XHTTP-TLS 分享链接，按回车：' >&2
IFS= read -r link || [[ -n "${link}" ]] || die "没有输入链接"
link=${link%$'\r'}
[[ "${link}" =~ ^vless://([^@/?#]+)@([^:/?#]+):([0-9]+)/?\?([^#]+)(#(.*))?$ ]] || die "不是 VLESS 分享链接"
uuid=${BASH_REMATCH[1]} host=${BASH_REMATCH[2]} port=${BASH_REMATCH[3]} query=${BASH_REMATCH[4]} name=${BASH_REMATCH[6]:-XHTTP-TLS}

decode() { local s=${1//\\/\\\\}; printf '%b' "${s//%/\\x}"; }
encode() { jq -rn --arg s "$1" '$s | @uri'; }

type='' security='' path='' http_host=''
IFS='&' read -ra pairs <<<"${query}"
for kv in "${pairs[@]}"; do
    value=$(decode "${kv#*=}")
    case "${kv%%=*}" in
    type) type=${value} ;;
    security) security=${value} ;;
    path) path=${value} ;;
    host) http_host=${value} ;;
    extra) die "这条链接已经带有 extra，请使用原始链接" ;;
    esac
done
[[ "${type}" == xhttp && "${security}" == tls && -n "${path}" ]] || die "只支持 XHTTP-TLS 的链接（Reality 不能经过 CloudFront）"
http_host=${http_host:-${host}}
name="$(decode "${name}")-下行CloudFront"

extra=$(jq -cn --arg a "${addr}" --arg h "${cdn}" --arg p "${path}" '{downloadSettings: {
    address: $a, port: 443, network: "xhttp", security: "tls",
    tlsSettings: {serverName: $h, alpn: ["h2"], fingerprint: "chrome"},
    xhttpSettings: {host: $h, path: $p, mode: "auto"}}}')
# obfs 和 obfsParam 是 Shadowrocket 的写法，其他客户端会忽略
param=$(jq -cn --arg a "${addr}" --arg h "${cdn}" --arg o "${http_host}" '{
    "": {downloadServerName: $h, downloadHTTPHost: $h, downloadTargetHost: $a, downloadTargetPort: "443"}, Host: $o}')

printf 'vless://%s@%s:%s?%s&extra=%s&obfs=xhttp&obfsParam=%s#%s\n' "${uuid}" "${host}" "${port}" "${query}" \
    "$(encode "${extra}")" "$(encode "${param}")" "$(encode "${name}")"
