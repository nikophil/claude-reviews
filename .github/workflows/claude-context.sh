#!/usr/bin/env bash
# Writes $RUNNER_TEMP/context.json, the only messages Claude reads: the issue or the pull request #$NUMBER, with my messages and the bot's, never another account's.
set -euo pipefail
repo="repos/$GITHUB_REPOSITORY"
mine='def mine: .user.login == "nikophil" or .user.login == $bot;'
messages() {
    gh api --paginate "$repo/issues/$1/comments" \
        | jq -s --arg bot "$BOT" "$mine"'[.[][] | select(mine) | {author: .user.login, date: .created_at, body}]'
}
issue() {
    jq -n --argjson issue "$(gh api "$repo/issues/$1" --jq '{number, title, body, author: .user.login}')" \
        --argjson messages "$(messages "$1")" '$issue + {messages: $messages}'
}
if [ "$(gh api "$repo/issues/$NUMBER" --jq 'has("pull_request")')" = true ]; then
    pr=$(gh api "$repo/pulls/$NUMBER" --jq '{number, title, body, author: .user.login, branch: .head.ref, base: .base.ref, head_sha: .head.sha}')
    reviews=$(gh api --paginate "$repo/pulls/$NUMBER/reviews" \
        | jq -s --arg bot "$BOT" "$mine"'[.[][] | select(mine and .body != "") | {author: .user.login, date: .submitted_at, commit_id, state, body}]')
    comments=$(gh api --paginate "$repo/pulls/$NUMBER/comments" \
        | jq -s --arg bot "$BOT" "$mine"'[.[][] | select(mine) | {id, in_reply_to_id, author: .user.login, date: .created_at, path, line, side, diff_hunk, body}]')
    linked=null
    if [[ "$(jq -r .branch <<< "$pr")" =~ ^claude/issue-([0-9]+)$ ]]; then
        linked=$(issue "${BASH_REMATCH[1]}")
    fi
    jq -n --arg mode "$MODE" --argjson pr "$pr" --argjson messages "$(messages "$NUMBER")" --argjson reviews "$reviews" \
        --argjson comments "$comments" --argjson issue "$linked" \
        '{mode: $mode, kind: "pull_request", pull_request: ($pr + {messages: $messages, reviews: $reviews, review_comments: $comments}), issue: $issue}' \
        > "$RUNNER_TEMP/context.json"
else
    jq -n --arg mode "$MODE" --argjson issue "$(issue "$NUMBER")" '{mode: $mode, kind: "issue", issue: $issue}' > "$RUNNER_TEMP/context.json"
fi
