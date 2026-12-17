# shellcheck shell=bash
# 接入合并订阅的 Worker：在 Worker 的管理页面统一增删用户，这台服务器照着同步（extras/worker）
#   唤醒：Worker 有变化时访问 https://域名/s/<唤醒令牌>/wake，Nginx 记一行日志，systemd 发现日志变化后运行一次同步。
#         唤醒请求里没有任何内容，用户名单由这台服务器用自己的密钥去 Worker 取
#   同步：上报由 Worker 管理的用户和他们的节点，取回应有的名单，不一致时增删，再上报一次
#   用量：每次同步和停止 Xray 之前（包括服务器重启、证书续期）读取统计，累加到 usage.json，上报累计值，由 Worker 算出每天的用量
#   只增删带 managed 标记的用户，本机自己建的用户不动。状态在 .worker（url、key、wakeToken）

# 唤醒日志由 Nginx 主进程（root）打开，放在只有 root 能写的目录，不放在 Xray 服务用户的日志目录
EZ_WAKE=${EZ_ETC}/wake
EZ_WORKER_STATUS=${EZ_ETC}/worker-status.json
EZ_USAGE=${EZ_ETC}/usage.json
EZ_WORKER_UNIT=/etc/systemd/system/easyxray-worker
EZ_WORKER_DROPIN=/etc/systemd/system/easyxray.service.d
# 本机的 Xray 接口，只在接入 Worker 后开启，用来在线添加用户、读取用量
EZ_API_PORT=31309

worker_joined() { [[ -n "$(state_get '.worker.key')" ]]; }
worker_wake_url() { printf 'https://%s/s/%s/wake' "$(state_get .domain)" "$(state_get .worker.wakeToken)"; }

# ---------- 配置片段 ----------

# Xray 的接口和用量统计配置，没有接入时输出空对象
worker_api_json() {
    worker_joined || { printf '{}'; return 0; }
    jq -nc --arg listen "127.0.0.1:${EZ_API_PORT}" '{api: {tag: "api", listen: $listen, services: ["HandlerService", "StatsService"]},
        stats: {}, policy: {levels: {"0": {statsUserUplink: true, statsUserDownlink: true}}}}'
}

# http 级别的配置：限制唤醒频率，只有放行的请求写日志，日志里只有时间
worker_nginx_http() {
    worker_joined || return 0
    cat <<'EOF'

limit_req_zone $server_name zone=easyxray_wake:32k rate=30r/m;
log_format easyxray_wake '$msec';
map $status $easyxray_woken {
    200 1;
    default 0;
}
EOF
}

# 用静态文件而不是 return 响应：return 在限流之前执行，会绕过 limit_req
worker_nginx_location() {
    worker_joined || return 0
    cat <<EOF
    location = /s/$(state_get .worker.wakeToken)/wake {
        limit_req zone=easyxray_wake burst=10 nodelay;
        limit_req_status 429;
        access_log ${EZ_WAKE}/wake.log easyxray_wake if=\$easyxray_woken;
        default_type 'text/plain; charset=utf-8';
        add_header Cache-Control "no-store" always;
        alias ${EZ_WAKE}/ok;
    }
EOF
}

# Nginx 校验配置前要有日志目录
worker_prepare() {
    worker_joined || return 0
    mkdir -p "${EZ_WAKE}"
    chmod 755 "${EZ_WAKE}"
    printf 'ok\n' >"${EZ_WAKE}/ok"
    chmod 644 "${EZ_WAKE}/ok"
}

# 唤醒触发、每 10 分钟自查并上报用量。接入时创建，退出或卸载时删除（off）
worker_units() {
    no_system && return 0
    if [[ "${1:-}" == off ]] || ! worker_joined; then
        [[ -f "${EZ_WORKER_UNIT}.service" ]] || return 0
        systemctl disable --now easyxray-worker.path easyxray-worker.timer >/dev/null 2>&1
        rm -f "${EZ_WORKER_UNIT}".{service,path,timer} "${EZ_WORKER_DROPIN}/worker.conf"
        rmdir "${EZ_WORKER_DROPIN}" 2>/dev/null
        systemctl daemon-reload
        return 0
    fi
    # StartLimitIntervalSec=0：连续唤醒时不因为启动太频繁而停用 path
    cat >"${EZ_WORKER_UNIT}.service" <<EOF
[Unit]
Description=easyxray 与 Worker 同步用户
After=network-online.target nginx.service
Wants=network-online.target
StartLimitIntervalSec=0

[Service]
Type=oneshot
ExecStart=${EZ_HOME}/easyxray worker sync
EOF
    cat >"${EZ_WORKER_UNIT}.path" <<EOF
[Unit]
Description=收到 Worker 的唤醒后同步用户

[Path]
PathModified=${EZ_WAKE}/wake.log

[Install]
WantedBy=multi-user.target
EOF
    cat >"${EZ_WORKER_UNIT}.timer" <<EOF
[Unit]
Description=每 10 分钟与 Worker 同步用户和用量

[Timer]
OnBootSec=1min
OnCalendar=*:0/10
RandomizedDelaySec=1min

[Install]
WantedBy=timers.target
EOF
    # 不管由谁停止 Xray，都先保存用量。+ 表示用 root 运行，- 表示失败也不影响停止
    mkdir -p "${EZ_WORKER_DROPIN}"
    cat >"${EZ_WORKER_DROPIN}/worker.conf" <<EOF
[Service]
ExecStop=-+${EZ_HOME}/easyxray worker save-usage
EOF
    systemctl daemon-reload
    systemctl enable --now easyxray-worker.path easyxray-worker.timer >/dev/null 2>&1
}

# 配置变化后在后台重新上报节点；同步过程中自己触发的 apply 不用
worker_notify_change() {
    no_system && return 0
    [[ -z "${EZ_WORKER_SYNCING:-}" ]] && worker_joined && [[ -f "${EZ_WORKER_UNIT}.service" ]] &&
        systemctl start --no-block easyxray-worker.service
    return 0
}

# ---------- 用量 ----------

# 当前运行的 Xray 的编号和各用户的原始计数：{run, users: {邮箱: {up, down}}}。Xray 重启后编号改变、计数从 0 开始。
# 测试时从 EZ_TEST_STATS 指定的文件读取
worker_xray_stats() {
    if no_system; then
        [[ -f "${EZ_TEST_STATS:-}" ]] && cat "${EZ_TEST_STATS}"
        return
    fi
    local run
    run=$(systemctl show -p InvocationID --value easyxray)
    "${EZ_XRAY_BIN}" api statsquery --server="127.0.0.1:${EZ_API_PORT}" -pattern 'user>>>' 2>/dev/null |
        jq -c --arg run "${run}" '{run: $run, users: (reduce (.stat[]? | (.name | split(">>>")) as $n | select($n[2] == "traffic") |
            {e: $n[1], k: (if $n[3] == "uplink" then "up" else "down" end), v: ((.value // 0) | tonumber)}) as $x ({}; .[$x.e][$x.k] = $x.v))}'
}

# 把新增的用量加到累计值里。只统计由 Worker 管理的用户；刚删除的用户留着，等上报后再清理。
# epoch 标记一段连续的累计：文件丢失或用户重建后会变，Worker 据此知道计数是从 0 重新开始的。
# 停止 Xray 时也会调用，这时其他操作可能拿着 easyxray 的写锁在等它停止，所以用单独的锁
worker_usage_collect() (
    local now tmp
    if command -v flock >/dev/null 2>&1; then
        exec 8>>"${EZ_USAGE}.lock" && flock -w 10 8 || return 0
    fi
    now=$(worker_xray_stats) && [[ -n "${now}" ]] || return 0
    # 没有文件，或断电后文件损坏时重新开始
    jq -e '.users and .total' "${EZ_USAGE}" >/dev/null 2>&1 || (umask 077 && printf '{"run":"","users":{},"total":{}}\n' >"${EZ_USAGE}")
    tmp=$(mktemp "${EZ_USAGE}.XXXXXX")
    if jq -c --argjson now "${now}" --arg epoch "$(rand_hex 16)" \
        --argjson managed "$(jq -c '[.users[] | select(.managed) | .email]' "${EZ_STATE}")" '
        (if .run == $now.run then .users else {} end) as $base |
        reduce ($now.users | to_entries[]) as $u (.;
            if (.total[$u.key] or ($managed | index($u.key))) then
                .total[$u.key] |= ((. // {epoch: $epoch, up: 0, down: 0})
                    | .up += ([($u.value.up // 0) - ($base[$u.key].up // 0), 0] | max)
                    | .down += ([($u.value.down // 0) - ($base[$u.key].down // 0), 0] | max))
            else . end)
        | .run = $now.run | .users = $now.users' "${EZ_USAGE}" >"${tmp}" && [[ -s "${tmp}" ]]; then
        mv -f "${tmp}" "${EZ_USAGE}"
    else
        rm -f "${tmp}"
    fi
)

# 上报成功后，清理已经不由 Worker 管理的用户
worker_usage_prune() {
    local tmp
    [[ -s "${EZ_USAGE}" ]] || return 0
    tmp=$(mktemp "${EZ_USAGE}.XXXXXX")
    jq -c --argjson managed "$(jq -c '[.users[] | select(.managed) | .email]' "${EZ_STATE}")" \
        '.total |= with_entries(select(.key as $e | $managed | index($e)))' "${EZ_USAGE}" >"${tmp}" && mv -f "${tmp}" "${EZ_USAGE}"
    rm -f "${tmp}"
}

# ---------- 同步 ----------

# 请求 Worker：worker_request 路径 [请求内容文件] [地址 密钥]，地址和密钥默认用已接入的，响应写到标准输出。密钥经配置文件传给 curl，不出现在进程参数里
worker_request() {
    local path=$1 body=${2:-} url=${3:-} key=${4:-} out code args=()
    [[ -n "${url}" ]] || { url=$(state_get .worker.url); key=$(state_get .worker.key); }
    out=$(mktemp)
    [[ -n "${body}" ]] && args=(-X POST -H 'Content-Type: application/json' --data-binary "@${body}")
    code=$(curl -sS -m 20 -o "${out}" -w '%{http_code}' "${args[@]}" \
        -K <(printf 'header = "Authorization: Bearer %s"\n' "${key}") \
        "${url}${path}" 2>/dev/null)
    if [[ "${code}" == 200 ]] && jq -e '.ok == true' "${out}" >/dev/null 2>&1; then
        cat "${out}"
        rm -f "${out}"
        return 0
    fi
    case "${code}" in
    401) err "Worker 不接受这台服务器的密钥（密钥已更换，或服务器已从管理页面删除）" ;;
    000 | '') err "连不上 Worker：${url}" ;;
    *) err "Worker 返回错误（HTTP ${code}）：$(jq -r '.error // empty' "${out}" 2>/dev/null)" ;;
    esac
    rm -f "${out}"
    return 1
}

# 上报内容：由 Worker 管理的用户和节点、累计用量，以及与本机用户重名、无法添加的用户
worker_report() {
    local conflicts=$1 email token
    {
        while IFS=$'\t' read -r email token; do
            [[ -f "${EZ_SUB}/${token}.json" ]] || continue
            jq -c --arg e "${email}" '{email: $e, nodes: .nodes}' "${EZ_SUB}/${token}.json"
        done < <(jq -r '.users[] | select(.managed) | [.email, .subToken] | @tsv' "${EZ_STATE}")
    } | jq -sc --arg v "${EZ_VERSION}" --arg wake "$(worker_wake_url)" --argjson c "${conflicts}" \
        --argjson usage "$(jq -c .total "${EZ_USAGE}" 2>/dev/null || printf '{}')" \
        '{version: $v, wake: $wake, users: ., conflicts: $c, usage: $usage}'
}

# 按名单增删由 Worker 管理的用户。$1 是邮箱数组（JSON）
worker_users_state() {
    local want=$1 email
    state_update '.users |= map(select((.managed | not) or (.email as $e | $want | index($e))))' --argjson want "${want}"
    while read -r email; do
        [[ -z "${email}" ]] && continue
        user_exists "${email}" && continue
        user_add_state "${email}" >/dev/null
        state_update '(.users[] | select(.email == $e)).managed = true' --arg e "${email}"
    done < <(jq -r '.[]' <<<"${want}")
    [[ "$(jq '.users | length' "${EZ_STATE}")" -gt 0 ]] || die "至少要保留一个用户，请先在这台服务器上添加一个自己的用户"
}

worker_status_save() {
    (umask 077 && jq -n --arg e "$1" --argjson t "$(date +%s)" '{at: $t, error: $e}' >"${EZ_WORKER_STATUS}")
}

# 和 Worker 对一次名单，增删后再上报，直到两边一致
worker_sync_once() {
    local body resp want have conflicts='[]' round
    body=$(mktemp)
    # 在管理页面连续改动时，每一轮都可能拿到新的名单；上限只是防止一直不一致时无休止地重试
    for ((round = 0; round < 20; round++)); do
        worker_usage_collect
        worker_report "${conflicts}" >"${body}"
        resp=$(worker_request /agent/sync "${body}") || { rm -f "${body}"; return 1; }
        worker_usage_prune
        # 名单只接受「用户名@xray.fake」，防止异常数据写进配置
        if ! want=$(jq -ce '.users | if type == "array" and length <= 500 and
            all(.[]; type == "string" and test("^[a-z0-9][a-z0-9._-]{0,31}@xray\\.fake$")) then unique else error end' <<<"${resp}" 2>/dev/null); then
            rm -f "${body}"
            err "Worker 返回的用户名单格式不正确，没有做任何修改"
            return 1
        fi
        conflicts=$(jq -c --argjson w "${want}" '[.users[] | select(.managed | not) | .email | select(. as $e | $w | index($e))] | sort' "${EZ_STATE}")
        have=$(jq -c '[.users[] | select(.managed) | .email] | sort' "${EZ_STATE}")
        want=$(jq -c --argjson c "${conflicts}" '. - $c' <<<"${want}")
        if [[ "${want}" == "${have}" ]]; then
            # 重名的用户有变化时再上报一次，让管理页面能显示
            [[ "${conflicts}" == "$(jq -c .conflicts "${body}")" ]] && { rm -f "${body}"; return 0; }
            continue
        fi
        EZ_WORKER_SYNCING=1 apply_change worker_users_state "${want}" || { rm -f "${body}"; return 1; }
        info "用户已更新：$(jq -r --argjson h "${have}" '. as $w | [($w - $h)[] | "添加 " + .] + [($h - $w)[] | "删除 " + .] | join("，")' <<<"${want}")"
    done
    rm -f "${body}"
    err "名单一直在变化，稍后再同步"
    return 1
}

# 同步时又收到新的唤醒（日志变长了）就再来一轮
worker_sync() {
    local log="${EZ_WAKE}/wake.log" before error
    ez_lock
    worker_joined || die "还没有接入 Worker"
    [[ -f "${log}" ]] && (($(wc -c <"${log}") > 65536)) && : >"${log}"
    error=$(mktemp)
    while :; do
        before=$(wc -c 2>/dev/null <"${log}")
        if ! worker_sync_once 2>"${error}"; then
            cat "${error}" >&2
            worker_status_save "$(sed $'s/\e\\[[0-9;]*m//g' "${error}" | head -1)"
            rm -f "${error}"
            return 1
        fi
        [[ "$(wc -c 2>/dev/null <"${log}")" == "${before}" ]] && break
    done
    rm -f "${error}"
    worker_status_save ''
}

# ---------- 接入与退出 ----------

worker_join_state() {
    state_update '.worker = {url: $url, key: $key, wakeToken: $wake}' --arg url "$1" --arg key "$2" --arg wake "$(rand_hex 32)"
}

# 退出后，Worker 添加的用户变成本机用户，不会失效
worker_leave_state() {
    state_update 'del(.worker) | .users |= map(del(.managed))'
}

worker_join() {
    local url=${1%/} key=${2:-}
    no_domain && die "无域名模式不能接入 Worker"
    # 测试时允许本机的 http 地址
    [[ "${url}" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?$ ]] || { no_system && [[ "${url}" =~ ^http://127\.0\.0\.1:[0-9]+$ ]]; } ||
        die "Worker 地址格式应为 https://域名"
    [[ "${key}" =~ ^[0-9a-f]{64}$ ]] || die "密钥格式不正确，请从 Worker 管理页面复制完整的命令"
    # 先确认地址和密钥可用，再修改配置
    worker_request /agent/ping '' "${url}" "${key}" >/dev/null || return 1
    # 已经接入过时（例如更换了密钥）直接换成新的地址和密钥
    EZ_WORKER_SYNCING=1 apply_change worker_join_state "${url}" "${key}" || return 1
    worker_units
    worker_sync || { warn "已接入，但第一次同步没有成功，会自动重试"; return 1; }
    ok "已接入 ${url}，之后在 Worker 的管理页面添加和删除用户"
}

worker_leave() {
    local n
    worker_joined || die "还没有接入 Worker"
    n=$(jq '[.users[] | select(.managed)] | length' "${EZ_STATE}")
    worker_units off
    apply_change worker_leave_state || { worker_units; return 1; }
    rm -rf "${EZ_WORKER_STATUS}" "${EZ_USAGE}" "${EZ_USAGE}.lock" "${EZ_WAKE}"
    ok "已退出 Worker"
    ((n == 0)) || warn "Worker 添加的 ${n} 个用户保留在这台服务器上，不需要时用 ezx user del 删除"
}

worker_status() {
    worker_joined || { echo "没有接入 Worker"; return 0; }
    printf '地址：%s\n由 Worker 管理的用户：%s 个\n' "$(state_get .worker.url)" "$(jq '[.users[] | select(.managed)] | length' "${EZ_STATE}")"
    printf '最近同步：%s\n' "$(worker_last_sync)"
}

worker_last_sync() {
    [[ -f "${EZ_WORKER_STATUS}" ]] || { printf '还没有同步'; return 0; }
    local at error
    at=$(jq -r .at "${EZ_WORKER_STATUS}")
    error=$(jq -r .error "${EZ_WORKER_STATUS}")
    printf '%s %s' "$(date -d "@${at}" '+%F %T' 2>/dev/null || date -r "${at}" '+%F %T')" "${error:+失败：}${error:-成功}"
}
