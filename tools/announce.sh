#!/usr/bin/env bash
# 把一个已发布的版本发到 Telegram 频道，由 .github/workflows/telegram.yml 调用
# 用法：TELEGRAM_BOT_TOKEN=... bash tools/announce.sh 频道 版本信息.json
#       bash tools/announce.sh --print 版本信息.json     只显示内容，不发送
# 版本信息是 GitHub 接口返回的 Release（用到 tag_name、html_url、body）
set -euo pipefail

# 更新说明里的 Markdown 转成 Telegram 支持的 HTML。太长时只保留前面的部分（Telegram 一条最多 4096 个字符）
message() {
    jq -er '
        def inline:
            gsub("&"; "&amp;") | gsub("<"; "&lt;") | gsub(">"; "&gt;") | gsub("\""; "&quot;")
            | gsub("`(?<c>[^`]+)`"; "<code>\(.c)</code>")
            | gsub("\\*\\*(?<b>[^*]+)\\*\\*"; "<b>\(.b)</b>")
            | gsub("\\[(?<t>[^\\]]+)\\]\\((?<u>https?://[^)\\s]+)\\)"; "<a href=\"\(.u)\">\(.t)</a>");
        def line:
            if test("^#+ ") then "<b>" + (sub("^#+ "; "") | gsub("\\*\\*"; "") | inline) + "</b>"
            elif test("^[-*] ") then "• " + (.[2:] | inline)
            else inline end;
        select((.tag_name | test("^v[0-9]+\\.[0-9]+\\.[0-9]+$")) and .draft != true and .prerelease != true)
        | (.body // "" | gsub("\r"; "") | gsub("^\\s+|\\s+$"; "") | split("\n")) as $lines
        | (reduce $lines[] as $l ({out: [], n: 0, cut: false};
            if .cut or .n + ($l | length) > 2500 then .cut = true else .out += [$l] | .n += ($l | length) + 1 end)) as $r
        | "<b>easyxray \(.tag_name[1:]) 已发布</b>\n\n"
            + ($r.out | map(line) | join("\n")) + (if $r.cut then "\n…" else "" end)
            + "\n\n升级：在服务器上运行 <code>ezx update</code>，或在管理页面点「升级」\n<a href=\"\(.html_url)\">查看完整说明</a>"
    ' "$1"
}

if [[ "${1:-}" == "--print" ]]; then
    message "${2:?请指定版本信息文件}"
    exit
fi

chat=${1:?请指定频道，例如 @example}
text=$(message "${2:?请指定版本信息文件}") || { echo "不是正式发布的版本，没有发送" >&2; exit 1; }
: "${TELEGRAM_BOT_TOKEN:?没有设置 TELEGRAM_BOT_TOKEN}"

# 地址里有令牌：从标准输入传给 curl，不出现在命令行里；出错时只显示 Telegram 返回的说明
body=$(mktemp)
trap 'rm -f "${body}"' EXIT
jq -n --arg c "${chat}" --arg t "${text}" '{chat_id: $c, text: $t, parse_mode: "HTML", link_preview_options: {is_disabled: true}}' >"${body}"
resp=$(printf 'url = "%s/bot%s/sendMessage"\n' "${EZ_TG_API:-https://api.telegram.org}" "${TELEGRAM_BOT_TOKEN}" |
    curl -sS --max-time 30 -K - -H 'Content-Type: application/json' --data-binary @"${body}" 2>/dev/null) || { echo "连接 Telegram 失败" >&2; exit 1; }
if [[ "$(jq -r '.ok' <<<"${resp}" 2>/dev/null)" != "true" ]]; then
    echo "Telegram 返回错误：$(jq -r '.description // "未知错误"' <<<"${resp}" 2>/dev/null)" >&2
    exit 1
fi
echo "已发送到 ${chat}"
