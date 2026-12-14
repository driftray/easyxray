#!/usr/bin/env bash
# 打包发布文件：从当前提交生成 dist/easyxray.tar.gz 和 dist/easyxray.tar.gz.sha256
# 安装入口 install.sh 不进 Release，用户直接从仓库 main 分支下载
# tests、tools 等开发文件不打包（见 .gitattributes）。文件名固定，安装地址可以一直用 releases/latest/download/
# 发布前必须先用 tools/rehearse.sh 在测试服务器上演练过当前提交，否则拒绝打包
# 用法：bash tools/release.sh [输出目录]
#       bash tools/release.sh --no-check [输出目录]   只打包、不检查演练（tools/rehearse.sh 内部使用）
set -euo pipefail
cd "$(dirname "$0")/.."
check=1
if [[ "${1:-}" == "--no-check" ]]; then
    check=''
    shift
fi
out=${1:-dist}
version=$(sed -n 's/^EZ_VERSION=//p' lib/common.sh)
commit=$(git rev-parse HEAD)
[[ -z "$(git status --porcelain)" ]] || { echo "工作区有未提交的修改，请先提交" >&2; exit 1; }
if [[ -n "${check}" ]]; then
    rehearsed=$(cat "$(git rev-parse --git-dir)/easyxray-rehearsed" 2>/dev/null || true)
    if [[ "${rehearsed}" != "${commit}" ]]; then
        echo "当前提交 ${commit:0:7} 还没有演练过，请先运行：bash tools/rehearse.sh root@测试服务器" >&2
        exit 1
    fi
fi
mkdir -p "${out}"
git archive --format=tar HEAD | gzip -n -9 >"${out}/easyxray.tar.gz"
(cd "${out}" && shasum -a 256 easyxray.tar.gz >easyxray.tar.gz.sha256)
echo "easyxray ${version}（提交 ${commit:0:7}）"
cat "${out}/easyxray.tar.gz.sha256"
echo "发布时 tag 用 v${version}，上传 ${out}/ 下的两个文件"
