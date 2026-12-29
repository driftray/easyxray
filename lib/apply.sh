# shellcheck shell=bash
# apply：根据状态文件整体生成配置 → 校验 → 保存快照 → 替换 → 重启 → 健康检查，任何一步失败都恢复上一份配置

EZ_SNAPSHOT_KEEP=5

xray_test_dir() {
    XRAY_LOCATION_ASSET="$(dirname "${EZ_XRAY_BIN}")" "${EZ_XRAY_BIN}" run -test -confdir "$1" 2>&1
}

# 保存当前生效的状态和配置，返回快照目录。
# apply_change 在调用 ez_apply 之前已经改了状态文件，这时用 EZ_PREV_STATE 指向修改前的状态，
# 保证快照里的状态和配置是同一时刻的，回滚后两者一致。可以指定保存的目录。没有保存完整时删掉并返回失败
snapshot_save() {
    local dir=${1:-} state=${EZ_PREV_STATE:-${EZ_STATE}}
    [[ -n "${dir}" ]] || dir="${EZ_SNAPSHOTS}/$(date +%Y%m%d-%H%M%S)-$$"
    mkdir -p "${dir}" && chmod 700 "${dir}" &&
        { [[ ! -f "${state}" ]] || cp -p "${state}" "${dir}/state.json"; } &&
        { [[ ! -d "${EZ_XRAY_CONF}" ]] || cp -rp "${EZ_XRAY_CONF}" "${dir}/xray"; } &&
        { [[ ! -d "${EZ_SUB}" ]] || cp -rp "${EZ_SUB}" "${dir}/subscribe"; } &&
        { [[ ! -f "${EZ_NGINX_CONF}" ]] || cp -p "${EZ_NGINX_CONF}" "${dir}/nginx.conf"; } || {
        rm -rf "${dir}"
        return 1
    }
    printf '%s' "${dir}"
}

snapshot_prune() {
    local old
    # 只保留最近几份
    while read -r old; do
        rm -rf "${old}"
    done < <(find "${EZ_SNAPSHOTS}" -mindepth 1 -maxdepth 1 -type d 2>/dev/null | sort -r | tail -n +$((EZ_SNAPSHOT_KEEP + 1)))
}

# 把快照里的配置放回去（不重启）
snapshot_restore_files() {
    local dir=$1
    [[ -f "${dir}/state.json" ]] && cp -p "${dir}/state.json" "${EZ_STATE}"
    rm -rf "${EZ_XRAY_CONF}" "${EZ_SUB}"
    [[ -d "${dir}/xray" ]] && cp -rp "${dir}/xray" "${EZ_XRAY_CONF}"
    [[ -d "${dir}/subscribe" ]] && cp -rp "${dir}/subscribe" "${EZ_SUB}"
    if [[ -f "${dir}/nginx.conf" ]]; then
        cp -p "${dir}/nginx.conf" "${EZ_NGINX_CONF}"
    else
        rm -f "${EZ_NGINX_CONF}"
    fi
}

# 新旧配置只差新增用户时，输出只含新增用户的配置（给 xray api adu 用）；有其他差别时返回失败
added_users_json() {
    jq -nce --slurpfile old "$1" --slurpfile new "$2" '
        def strip: del(.inbounds[].settings.clients, .inbounds[].settings.users);
        def users: .settings | (.clients // .users // []);
        $old[0] as $o | $new[0] as $n |
        if $o.api and ($o | strip) == ($n | strip)
            and all(range($n.inbounds | length); . as $i | ($o.inbounds[$i] | users) - ($n.inbounds[$i] | users) == [])
        then {inbounds: [range($n.inbounds | length) as $i | (($n.inbounds[$i] | users) - ($o.inbounds[$i] | users)) as $add
                | select($add != []) | $n.inbounds[$i]
                | if .settings.clients then .settings.clients = $add else .settings.users = $add end]}
            | select(.inbounds != [])
        else empty end'
}

# 只新增用户时通过本机接口在线添加，不重启 Xray，已有连接不断。$1 是旧配置。做不到时返回失败，由调用方重启
xray_hot_add() {
    no_system && return 1
    local file want out rc=1
    systemctl is-active --quiet easyxray || return 1
    file=$(mktemp --suffix=.json)
    if added_users_json "$1" "${EZ_XRAY_CONF}/config.json" >"${file}"; then
        want=$(jq '[.inbounds[].settings | (.clients // .users) | length] | add' "${file}")
        out=$("${EZ_XRAY_BIN}" api adu --server="127.0.0.1:${EZ_API_PORT}" "${file}" 2>&1)
        # 个别用户添加失败时命令也可能返回成功，按数量判断
        [[ "${out}" == *"Added ${want} user(s) in total."* ]] && rc=0
    fi
    rm -f "${file}"
    return "${rc}"
}

# 重启 Xray 并重载 Nginx。某个端口从 Nginx 换回 Xray 监听时（例如回滚），Xray 第一次启动会因为
# 端口还被 Nginx 占着而失败，所以在 Nginx 重载后再检查一次。Nginx 重载失败时返回失败
services_reload() {
    local rc=0
    xray_restart
    nginx_reload || {
        err "Nginx 重载失败"
        rc=1
    }
    no_system && return "${rc}"
    sleep 1
    systemctl is-active --quiet easyxray || xray_restart
    return "${rc}"
}

# 每个已启用协议的端口都在监听（TCP/UDP 分开），Xray 在运行
health_check() {
    no_system && return 0
    local p port proto tries
    for ((tries = 0; tries < 10; tries++)); do
        systemctl is-active easyxray >/dev/null 2>&1 && break
        sleep 1
    done
    systemctl is-active easyxray >/dev/null 2>&1 || {
        err "Xray 没有正常启动："
        journalctl -u easyxray -n 5 --no-pager 2>/dev/null | sed 's/^/  /' >&2
        return 1
    }
    sleep 1
    while read -r p; do
        [[ -z "${p}" ]] && continue
        port=$(proto_get "${p}" .port)
        proto=$(proto_call "${p}" transport)
        port_in_use "${port}" "${proto}" || {
            err "$(proto_call "${p}" title) 没有在监听 ${proto^^} ${port}"
            return 1
        }
    done < <(enabled_protocols)
    if ! no_domain && ! protocol_enabled reality-vision && ! port_in_use 443 tcp; then
        err "Nginx 没有在监听 TCP 443（订阅和伪装站）"
        return 1
    fi
    return 0
}

# 把生成的文件放到正式位置。临时目录在同一个文件系统里，mv 只是改名
apply_install_files() {
    local tmp=$1
    rm -rf "${EZ_XRAY_CONF}" "${EZ_SUB}" &&
        mv "${tmp}/xray" "${EZ_XRAY_CONF}" &&
        mv "${tmp}/subscribe" "${EZ_SUB}" || return 1
    if no_domain; then
        rm -f "${EZ_NGINX_CONF}"
    else
        mkdir -p "$(dirname "${EZ_NGINX_CONF}")" && cp "${tmp}/nginx.conf" "${EZ_NGINX_CONF}"
    fi
}

ez_apply() {
    local tmp out snapshot nginx
    ez_lock
    rm -rf "${EZ_ETC}"/.apply.* # 上次中途断电留下的
    tmp=$(mktemp -d "${EZ_ETC}/.apply.XXXXXX") && mkdir -p "${tmp}/xray" "${EZ_LOG}" "${EZ_SNAPSHOTS}" || die "无法创建临时目录，没有做任何修改"

    # 全部生成成功才替换
    xray_config_json >"${tmp}/xray/config.json" || { rm -rf "${tmp}"; die "生成 Xray 配置失败，没有做任何修改"; }
    render_subscriptions "${tmp}/subscribe" || { rm -rf "${tmp}"; die "生成订阅失败，没有做任何修改"; }
    # 无域名模式不用 Nginx
    if ! no_domain; then
        nginx=$(render_nginx_conf) && printf '%s\n' "${nginx}" >"${tmp}/nginx.conf" || { rm -rf "${tmp}"; die "生成 Nginx 配置失败，没有做任何修改"; }
    fi

    if ! out=$(xray_test_dir "${tmp}/xray"); then
        err "Xray 配置校验失败，没有做任何修改："
        grep -vE '^\s*$' <<<"${out}" | tail -3 | sed 's/^/  /' >&2
        rm -rf "${tmp}"
        return 1
    fi

    snapshot=$(snapshot_save) || { rm -rf "${tmp}"; die "保存快照失败，没有做任何修改，请检查磁盘空间"; }
    if ! apply_install_files "${tmp}"; then
        err "写入新配置失败，已恢复上一份配置，请检查磁盘空间"
        rm -rf "${tmp}"
        snapshot_restore_files "${snapshot}"
        fix_permissions
        # 已经完整恢复时，这份快照和当前配置相同，留着会让下一次 rollback 没有效果
        diff -r "${snapshot}/xray" "${EZ_XRAY_CONF}" >/dev/null 2>&1 && diff -r "${snapshot}/subscribe" "${EZ_SUB}" >/dev/null 2>&1 && rm -rf "${snapshot}"
        return 1
    fi
    rm -rf "${tmp}"
    worker_prepare
    fix_permissions

    if ! nginx_test; then
        err "Nginx 配置校验失败，已恢复上一份配置"
        snapshot_restore_files "${snapshot}"
        return 1
    fi

    local reloaded=0
    if ! cmp -s "${snapshot}/nginx.conf" "${EZ_NGINX_CONF}" || ! xray_hot_add "${snapshot}/xray/config.json"; then
        services_reload || reloaded=1
        sync_firewall
    fi
    if ((reloaded != 0)) || ! health_check; then
        err "新配置启动失败，正在恢复上一份配置..."
        snapshot_restore_files "${snapshot}"
        fix_permissions
        services_reload
        sync_firewall
        return 1
    fi
    snapshot_prune
    warp_units
    worker_notify_change
    return 0
}

# 修改状态并 apply；失败时状态文件也恢复。用法：apply_change 函数名 [参数...]
apply_change() {
    local backup
    ez_lock
    backup=$(mktemp "${EZ_STATE}.bak.XXXXXX")
    cp -p "${EZ_STATE}" "${backup}"
    # 通过本机代理连 SSH 时，Xray 重启可能断开连接：断线或按 Ctrl-C 都不中断，做完校验和回滚
    trap '' HUP INT
    # 放在子进程里：其中 die 只结束子进程，备份文件和状态都能在下面处理
    if ("$@") && (EZ_PREV_STATE=${backup} ez_apply); then
        rm -f "${backup}"
        trap - HUP INT
        return 0
    fi
    mv -f "${backup}" "${EZ_STATE}"
    trap - HUP INT
    err "修改没有生效，已保持原来的设置"
    return 1
}

# 回到上一份快照。先把当前配置另存一份：恢复后启动失败时换回当前配置，快照也保留着，可以再试
ez_rollback() {
    local last current rc=0
    ez_lock
    last=$(find "${EZ_SNAPSHOTS}" -mindepth 1 -maxdepth 1 -type d 2>/dev/null | sort -r | head -1)
    [[ -n "${last}" ]] || die "没有可以恢复的快照"
    # 不放在快照目录里，免得被当成最新的快照
    current=$(snapshot_save "$(dirname "${EZ_SNAPSHOTS}")/rollback-current-$$") || die "保存当前配置失败，没有做任何修改，请检查磁盘空间"
    info "恢复到快照：$(basename "${last}")"
    snapshot_restore_files "${last}"
    worker_prepare
    fix_permissions
    services_reload || rc=1
    sync_firewall
    if ((rc == 0)) && health_check; then
        rm -rf "${last}" "${current}"
        worker_units
        warp_units
        worker_notify_change
        ok "已恢复"
        return 0
    fi
    err "恢复后启动失败，正在换回恢复前的配置，快照 $(basename "${last}") 保留"
    snapshot_restore_files "${current}"
    rm -rf "${current}"
    fix_permissions
    services_reload
    sync_firewall
    health_check
    return 1
}
