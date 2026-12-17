# shellcheck shell=bash
# 更新 easyxray 自身：从 GitHub Release 下载固定文件名的压缩包，校验 SHA256 后切换到新程序。
# 新程序先完整放到同级的 EZ_HOME.new，再用改名一次性换上，不会出现新旧文件混在一起的情况；
# 上一版保留在 EZ_HOME.prev（不含 bin/，Xray 和 geo 数据一直留在 EZ_HOME/bin）
#
# 测试时可以设置 EZ_RELEASE_BASE 为本地目录（file:///path），代替 Release 下载地址

# 最新发布的版本号（不带 v）：读 releases/latest 的跳转地址，不调用 GitHub API，避免频率限制
# releases/latest 不包括预发布版本。参数为仓库，例如 "${EZ_REPO}"
# 测试时可以用 EZ_TEST_LATEST 指定版本
latest_release() {
    [[ -z "${EZ_TEST_LATEST:-}" ]] || { printf '%s\n' "${EZ_TEST_LATEST}"; return 0; }
    curl -fsSI -o /dev/null -w '%{redirect_url}' --max-time 15 "https://github.com/$1/releases/latest" |
        sed -n 's#.*/tag/v\{0,1\}##p'
}

# a 比 b 新时返回 0
version_newer() {
    [[ "$1" != "$2" && "$(printf '%s\n%s\n' "$1" "$2" | sort -V | tail -n 1)" == "$1" ]]
}

sha256_check() {
    if command -v sha256sum >/dev/null 2>&1; then sha256sum -c --status "$1"; else shasum -a 256 -c --status "$1"; fi
}

# 把准备好的目录换成 EZ_HOME：bin/ 移进新目录，EZ_HOME 改名为 old，新目录改名为 EZ_HOME。
# 都是同一文件系统内的改名，正在运行的 Xray 不受影响。用法：program_swap 新目录 旧程序改名为
program_swap() {
    local new=$1 old=$2
    rm -rf "${old}"
    if [[ -d "${EZ_HOME}/bin" ]]; then
        mv "${EZ_HOME}/bin" "${new}/bin" || return 1
    fi
    if ! mv "${EZ_HOME}" "${old}"; then
        [[ -d "${new}/bin" ]] && mv "${new}/bin" "${EZ_HOME}/bin"
        return 1
    fi
    if ! mv "${new}" "${EZ_HOME}"; then
        mv "${old}" "${EZ_HOME}"
        [[ -d "${new}/bin" ]] && mv "${new}/bin" "${EZ_HOME}/bin"
        return 1
    fi
}

# 更新到最新版本，或指定版本：ez_update [版本]
ez_update() {
    local version=${1:-} tmp base
    require_cmd curl tar
    version=${version#v}
    if [[ -z "${version}" ]]; then
        version=$(latest_release "${EZ_REPO}")
        [[ -n "${version}" ]] || die "无法获取最新版本，请检查服务器能否访问 github.com"
        if [[ "${version}" == "${EZ_VERSION}" ]]; then
            ok "已经是最新版本 ${EZ_VERSION}"
            return 0
        fi
        if version_newer "${EZ_VERSION}" "${version}"; then
            ok "当前版本 ${EZ_VERSION} 比最新发布的 ${version} 还新，不需要更新"
            return 0
        fi
    fi
    # EZ_HOME 判断错时会把别的目录改名，先确认它确实是 easyxray 程序目录
    [[ "${EZ_HOME}" != "/" && -f "${EZ_HOME}/easyxray" && -f "${EZ_HOME}/lib/common.sh" ]] ||
        die "程序目录不正确：${EZ_HOME}"

    info "更新 easyxray：${EZ_VERSION} → ${version}"
    tmp=$(mktemp -d)
    base=${EZ_RELEASE_BASE:-https://github.com/${EZ_REPO}/releases/download/v${version}}
    if ! curl -fsSL --retry 2 --connect-timeout 20 --max-time 300 -o "${tmp}/easyxray.tar.gz" "${base}/easyxray.tar.gz" ||
        ! curl -fsSL --retry 2 --connect-timeout 20 --max-time 300 -o "${tmp}/easyxray.tar.gz.sha256" "${base}/easyxray.tar.gz.sha256"; then
        rm -rf "${tmp}"
        die "下载失败：${base}/easyxray.tar.gz"
    fi
    if ! (cd "${tmp}" && sha256_check easyxray.tar.gz.sha256); then
        rm -rf "${tmp}"
        die "SHA256 校验失败，没有做任何修改"
    fi
    mkdir "${tmp}/new"
    if ! tar -xzf "${tmp}/easyxray.tar.gz" -C "${tmp}/new" --no-same-owner ||
        ! bash "${tmp}/new/easyxray" help >/dev/null 2>&1; then
        rm -rf "${tmp}"
        die "压缩包内容不正确，没有做任何修改"
    fi

    # Xray 用普通用户运行，要能进入程序目录；umask 较严时（例如 077）新建的目录只有 root 能进
    chmod 755 "${tmp}/new"

    # 新程序先复制到 EZ_HOME 旁边（同一文件系统），再改名换上；新程序生成的配置无法通过校验时换回旧程序
    ez_lock
    rm -rf "${EZ_HOME}.new"
    if ! cp -a "${tmp}/new" "${EZ_HOME}.new" || ! program_swap "${EZ_HOME}.new" "${EZ_HOME}.prev"; then
        rm -rf "${tmp}" "${EZ_HOME}.new"
        die "替换程序文件失败，没有做任何修改"
    fi
    rm -rf "${tmp}"
    if state_exists && ! "${EZ_HOME}/easyxray" apply; then
        program_swap "${EZ_HOME}.prev" "${EZ_HOME}.failed" && rm -rf "${EZ_HOME}.failed"
        "${EZ_HOME}/easyxray" apply >/dev/null 2>&1
        die "新版本的配置没有通过校验，或者没有正常启动，已换回 ${EZ_VERSION}"
    fi
    ok "已更新到 easyxray ${version}（上一版保留在 ${EZ_HOME}.prev）"
}
