#!/usr/bin/env bash
# Writes to $GITHUB_OUTPUT `items`, what the job answer runs, from the event of the workflow: [{number, mode, run}].
# issue: an issue of mine; pull_request: my messages on a pull request of the bot; review: a pull request of mine or of the bot, its CI green;
# ci-fix: a pull request of the bot, its CI red, at most twice; ci-explain: the same, once the two attempts are spent.
# Never a pull request from a fork, whose code would run with the secrets.
set -euo pipefail
repo="repos/$GITHUB_REPOSITORY"
event=$GITHUB_EVENT_PATH
items='[]'
trap 'echo "items=$items" >> "$GITHUB_OUTPUT"' EXIT
add() {
    items=$(jq -c --argjson number "$1" --arg mode "$2" --arg run "${3:-}" '. + [{number: $number, mode: $mode, run: $run}]' <<< "$items")
}
# The comments of the bot on #$1 that carry the marker $2.
marked() {
    gh api --paginate "$repo/issues/$1/comments" --jq "[.[] | select(.user.login == \"$BOT\" and (.body | contains(\"$2\")))] | length" | jq -s add
}
# The conclusion of the last run of CI on the commit $1.
ci() {
    gh api "$repo/actions/runs?head_sha=$1" --jq '[.workflow_runs[] | select(.name == "CI")][0].conclusion // "pending"'
}
reviewed() {
    gh api --paginate "$repo/pulls/$1/reviews" --jq "[.[] | select(.user.login == \"$BOT\" and .commit_id == \"$2\")] | length" | jq -s add
}

case "$GITHUB_EVENT_NAME" in
workflow_dispatch)
    for n in $(gh issue list --repo "$GITHUB_REPOSITORY" --state open --author nikophil --limit 100 --json number --jq '.[].number'); do
        last=$(gh api --paginate "$repo/issues/$n/comments" --jq ".[] | select(.user.login == \"nikophil\" or .user.login == \"$BOT\") | .user.login" | tail -n 1)
        if [ "${last:-nikophil}" = nikophil ]; then
            add "$n" issue
        fi
    done
    ;;
issues)
    if [ "$(jq -r .issue.user.login "$event")" = nikophil ]; then
        add "$(jq .issue.number "$event")" issue
    fi
    ;;
issue_comment | pull_request_review)
    number=$(jq '.issue.number // .pull_request.number' "$event")
    if [ "$(jq '.issue.pull_request == null and .pull_request == null' "$event")" = true ]; then
        if [ "$(jq -r .issue.user.login "$event")" = nikophil ]; then
            add "$number" issue
        fi
    else
        pr=$(gh api "$repo/pulls/$number")
        author=$(jq -r .user.login <<< "$pr")
        if [ "$(jq -r .head.repo.full_name <<< "$pr")" = "$GITHUB_REPOSITORY" ] && { [ "$author" = nikophil ] || [ "$author" = "$BOT" ]; }; then
            if [ "$(jq '(.comment.body // .review.body // "") | test("^\\s*(@\\S+\\s+)?review\\s*$"; "i")' "$event")" = true ]; then
                sha=$(jq -r .head.sha <<< "$pr")
                if [ "$(ci "$sha")" = success ]; then
                    add "$number" review
                else
                    GH_TOKEN=$APP_TOKEN gh pr comment "$number" --repo "$GITHUB_REPOSITORY" --body "The CI of ${sha:0:7} is not green: I will review this pull request once it is."
                fi
            elif [ "$author" = "$BOT" ]; then
                add "$number" pull_request
            fi
        fi
    fi
    ;;
workflow_run)
    run=$(jq -r .workflow_run.id "$event")
    sha=$(jq -r .workflow_run.head_sha "$event")
    if [ "$(jq -r '"\(.workflow_run.event) \(.workflow_run.head_repository.full_name)"' "$event")" != "pull_request $GITHUB_REPOSITORY" ]; then
        exit 0
    fi
    branch=$(jq -r .workflow_run.head_branch "$event")
    pr=$(gh api "$repo/pulls?state=open&head=${GITHUB_REPOSITORY%%/*}:$branch" --jq '.[0] // empty')
    # A run on an older commit of the pull request says nothing of its code now.
    if [ -z "$pr" ] || [ "$(jq -r .head.sha <<< "$pr")" != "$sha" ]; then
        exit 0
    fi
    number=$(jq .number <<< "$pr")
    author=$(jq -r .user.login <<< "$pr")
    case "$(jq -r .workflow_run.conclusion "$event")" in
    success)
        if { [ "$author" = nikophil ] || [ "$author" = "$BOT" ]; } && [ "$(reviewed "$number" "$sha")" = 0 ]; then
            add "$number" review
        fi
        ;;
    failure)
        if [ "$author" = "$BOT" ]; then
            if [ "$(marked "$number" '<!-- ci-fix -->')" -lt 2 ]; then
                add "$number" ci-fix "$run"
            elif [ "$(marked "$number" '<!-- ci-gave-up -->')" = 0 ]; then
                add "$number" ci-explain "$run"
            fi
        fi
        ;;
    esac
    ;;
esac
