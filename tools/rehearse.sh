#!/usr/bin/env bash
# 发布前演练：用当前提交打出的发布包，在一台已经装好 easyxray 的测试服务器上走一遍真实的 ezx update，
# 再运行 ezx doctor，没有报问题才算通过。通过后记下这个提交，tools/release.sh 只为演练过的提交打包。
# 测试服务器的地址只从参数传入，不写进仓库。
# 用法：bash tools/rehearse.sh root@测试服务器 [ssh 和 scp 共用的参数，例如 -i 密钥 -o 选项]
set -euo pipefail
cd "$(dirname "$0")/.."
host=${1:?用法：bash tools/rehearse.sh root@测试服务器 [ssh 参数...]}
shift
ssh_opts=("$@")
version=$(sed -n 's/^EZ_VERSION=//p' lib/common.sh)
commit=$(git rev-parse HEAD)
[[ -z "$(git status --porcelain)" ]] || { echo "工作区有未提交的修改，请先提交" >&2; exit 1; }

tmp=$(mktemp -d)
trap 'rm -rf "${tmp}"' EXIT
bash tools/release.sh --no-check "${tmp}" >/dev/null
remote=/root/easyxray-rehearse

echo "在 ${host} 上演练更新到 ${version}（提交 ${commit:0:7}）"
# shellcheck disable=SC2029 # remote 是本脚本里的固定路径，故意在本地展开
ssh "${ssh_opts[@]}" "${host}" "rm -rf ${remote} && mkdir -p ${remote}"
scp -q "${ssh_opts[@]}" "${tmp}/easyxray.tar.gz" "${tmp}/easyxray.tar.gz.sha256" "${host}:${remote}/"
# 用 ezx update 指定版本走完整的更新流程（下载、校验、切换、apply），下载地址换成刚传上去的目录
ssh "${ssh_opts[@]}" "${host}" bash -s -- "${remote}" "${version}" <<'EOF'
set -uo pipefail
remote=$1 version=$2
echo "演练前：$(ezx version | head -1)"
if ! EZ_RELEASE_BASE="file://${remote}" ezx update "${version}"; then
    rm -rf "${remote}"
    echo "演练失败：ezx update 没有成功" >&2
    exit 1
fi
rm -rf "${remote}"
out=$(ezx doctor 2>&1)
printf '%s\n' "${out}" | tail -n 3
if printf '%s\n' "${out}" | grep -q '有问题'; then
    echo "演练失败：ezx doctor 报告了问题" >&2
    exit 1
fi
EOF
echo "${commit}" >"$(git rev-parse --git-dir)/easyxray-rehearsed"
echo "演练通过，已记录提交 ${commit:0:7}，可以运行 bash tools/release.sh"
