# claude-reviews

Read `BRIEF.md`, `GLOSSARY.md` and `docs/adr/` before changing the code, and name things with the words of the glossary.

## Prerequisites

- Node 25 or later.
- git 2.41 or later: without a PR, the base branch is the closest local branch by `%(ahead-behind:HEAD)` of `git for-each-ref`.

## Commands

- `npm ci`: installs `@playwright/test` and `@types/vscode`, the only dependencies, both development ones.
- `npm start` (`node server/main.ts`): starts the server on an ephemeral port of `127.0.0.1`, and writes its port and its token to `<data>/endpoint`.
  Then open `http://127.0.0.1:<port>/?worktree=<absolute path>#token=<token>`, which opens the session of the worktree and redirects to `/s/<id>` without the token in the URL.
- `CLAUDE_REVIEWS_PORT=<port>` sets the port instead of picking an ephemeral one.
  Over SSH, each user picks their own in their shell profile and forwards the same number on both sides (`ssh -L <port>:127.0.0.1:<port>`):
  the `Host` guard expects this number, and an ephemeral port changes on every restart of the server.
- `node --test`: tests of the server, of the pure functions and of the mod, the latter under a fake `$`.
- `npm run test:mod`: `claude plugin test` on a copy of the mod in `var/mod/`, because it would also run the `*.test.ts` of `node --test`; its tests are `*.test.tsx`, which `node --test` ignores.
- `claude --plugin-dir .`: a Claude session with the mod of this folder.
- `/plugin install local-reviews --marketplace nikophil/claude-reviews`: installs the mod; it starts the server with the `node` of the `PATH`, version 25 or later.
- `npx playwright install chromium` once, then `npx playwright test`: tests of the UI, on a server started on port 7779, with a temporary `XDG_DATA_HOME`.
- `npm run readme`: remakes the images of `README.md` (`docs/images/`) with Playwright, on example repositories (`e2e/readme.ts`), the VS Code one in openvscode-server like `npm run test:vscode`, except `phpstorm.png`, taken by hand in the IDE;
  the animation is an animated PNG, assembled without any tool to install.
- `npm run build:phpstorm`: builds `var/phpstorm/local-reviews.zip` with the `javac` and the jars of the installed PhpStorm (`PHPSTORM_HOME`, otherwise the Toolbox one) and `zip`, with the version of `.claude-plugin/plugin.json` followed by the epoch of the build, and writes `var/phpstorm/updatePlugins.xml`;
  this plugin repository, added once through Settings › Plugins › ⚙ › Manage Plugin Repositories (`file://…/updatePlugins.xml`), then offers each build as an update.
- `npm run test:phpstorm`: in the container of `docker-compose.yml`, builds the plugin against PhpStorm 2026.2.5, runs it through the Plugin Verifier, then runs its UI tests;
  PhpStorm, the Gradle dependencies and the Plugin Verifier are downloaded once into the `phpstorm-cache` volume, or into the folder that `PHPSTORM_CACHE` names.
- `npm run build:vscode`: builds `var/vscode/local-reviews.vsix` with `zip`, at the version of `.claude-plugin/plugin.json` (the one of `vscode/package.json` is not used), to install with `code --install-extension var/vscode/local-reviews.vsix --force`.
- A release: merge a PR that bumps `.claude-plugin/plugin.json`.
  On each push to main, `.github/workflows/release.yml` publishes the version of `plugin.json` that has no tag `v<version>` yet: it builds the PhpStorm zip (Plugin Verifier and UI tests included) and the `.vsix` at this version,
  then creates the tag on the merged commit and its GitHub release, with the zip, the `.vsix` and the `updatePlugins.xml` that points to this zip;
  PhpStorm reads the one of the latest release (`releases/latest/download/updatePlugins.xml`) to offer the update.
  A release that fails leaves no tag: a re-run of the job, or the next push to main, tries again.
- `.github/workflows/claude-issues.yml`: an issue I open, a comment of mine on it, or a comment or a review of mine on a PR of the bot, runs `claude -p` on my Claude subscription (`CLAUDE_CODE_OAUTH_TOKEN`, from `claude setup-token`) with the prompt `claude-issues.prompt.md`, as the GitHub App of `CLAUDE_BOT_APP_ID` and `CLAUDE_BOT_PRIVATE_KEY`;
  on an issue, it asks its questions, only about the behaviour, or opens the PR of the issue;
  that PR bumps the version in `plugin.json`, and its description shows screenshots of the application (web UI, VS Code, PhpStorm), never of code, logs, test output or a mock-up;
  it is merged by squash, the only merge method of main, which GitHub signs: the commits of the bot are not.
  On its PR, it does what I ask there: a change, a rebase, a new PR from this one.
  It puts 👀 on my comment or my issue as soon as it starts, and answers each of my messages with what it did.
  Once the CI of a PR of mine or of the bot is green, it reviews the PR, also when I comment `review` on it, and fixes the findings on its own PRs, for three reviews at most;
  when the CI of one of its PRs is red, it reruns a flaky job or fixes the code, twice at most, then explains the failure.
  `claude-pick.sh` turns the event into the work to do, and `claude-context.sh` writes the messages Claude reads.
  Run workflow runs it on each open issue of mine whose last message is mine; any other account gets a skipped job, a PR from a fork gets nothing, and Claude only receives my messages and its own.
  The App has no Workflows permission: GitHub refuses any commit of it under `.github/workflows/`.
- `npm run test:vscode`: tests of the VS Code extension, `e2e/vscode.spec.ts`, in openvscode-server 1.109.5 (`~/.cache/claude-reviews/openvscode-server-v1.109.5-linux-x64`, otherwise `OPENVSCODE_SERVER`), on a server started on port 7781;
  openvscode-server is downloaded once from the releases of `gitpod-io/openvscode-server`, as the CI does.

## Structure

- `server/`: `node:http` server in TypeScript, run by Node 25 without a build (type stripping); the imports carry the `.ts` extension.
- `server/diff.ts`: writes the tree of the working tree with a temporary index, then computes and parses `git diff <base> <tree>`.
- `server/sessions.ts`: sessions, threads, messages, Send and Approve, stored as JSON under the data folder.
- `server/reanchor.ts`: `reanchor(anchor, lines)`, the pure function that finds the range of an Anchor in a file, or returns `null` when the thread is Outdated.
- `ui/`: page served as is, in Preact + htm without a build or JSX.
- `ui/vendor/`: front-end libraries copied as is, not to be modified or reviewed.
- `ui/logo.svg`: the logo, favicon of the page, image at the top of `README.md`, and icon of the PhpStorm plugin, which `phpstorm/build.sh` copies to `META-INF/pluginIcon.svg`.
- `e2e/`: Playwright tests.
- `.claude-plugin/`: the `local-reviews` plugin (the `claude-` prefix is reserved for Anthropic) and the marketplace of this repository; the version of the plugin is the one of the server, of the PhpStorm plugin and of the VS Code extension.
  Any change to `server/` or `ui/` bumps it, and its merge releases it: the mod keeps an already running server of the same version, unless its code is older, which only happens in development.
- `hooks/register.ts`: the mod, which registers the tools and `/review-local`, starts the server, polls the session every 2 s and wakes Claude; `$` is only passed there to functions declared at the top of the file.
- `hooks/watch.ts`: the decisions of the mod (wake, relaunch, stay silent, resume after a `{ drop }`), and the sockets listening on a port read from `/proc/net/tcp`, as pure functions.
- `phpstorm/`: the PhpStorm plugin, in Java and Swing: the "Claude Reviews" tool window (base, Send, Approve, changed files and their threads), the threads in the editor and in the diff of the IDE;
  its Editor view opens a file in the editor, its Diff view in the diff of the IDE, with the Viewed checkbox of each file in the tree and in the bar of the diff;
  this diff has a place of its own (`localreviews.Review`), which starts from the settings of the default place and folds the unchanged code, once, then keeps the settings of the IDE, and unfolds the lines of a thread;
  a click on a line number of the diff, or a drag over line numbers, opens a thread there, but not in the editor, where the IDE puts a breakpoint;
  marking a file Viewed selects the next file of the tree not Viewed, which the bar of the diff shows in the diff, stopping at the last one;
  it edits and deletes my Pending messages, moves from one thread not Resolved to the next, file by file in the order of its tree, by line, around after the last one (Next Thread and Previous Thread, Alt+Shift+Page Down and Page Up, also in the bar of the diff and at the top right of the editor),
  marks "Replied" those, not Resolved, where Claude wrote after my last sent message in the thread,
  keeps the text typed in a thread or a draft across a change of base, a rediff and the Show threads and Show resolved toggles,
  replaces the tab of the previous diff by a diff of other files or against another base, and once the session is approved, its threads, Viewed and drafts take no write;
  resolves or reopens a thread from its context menu in the tree, opens an Outdated thread, or a Resolved one, in a window of its own, scrolled when long,
  groups its files under their directories, or lists them flat each followed by its directory (Group By › None or Directory, as in the Commit tool window),
  or under the chapters of the Guide (Group By › Guide), in its order, then "Not in the guide", where a file out of the diff that only its threads show goes too, and a chapter without a file of the diff is left out: a chapter counts "2/3 viewed" in the Diff view, and Mark Chapter Viewed, in its context menu, marks its files Viewed;
  a request to show the review from `/guided-review` switches Group By to Guide and "Open files in" to Diff, which alone has the banner of the chapters, and opens the Guide tab, one from `/review-local` gives back the Group By chosen before that switch, "Open files in" left as it is, and a guide written meanwhile leaves Group By as it is;
  a session without a guide shows the Group By chosen before the switch, which the menu checks;
  in Group By › Guide, the tree starts with "0. Résumé", which opens the Guide tab, and in the Diff view a click on a chapter opens its first file;
  the diff of a file shows above it, whatever Group By, the banner of its chapter (`ChapterBanner`): its narration, its files as links, marked when Viewed, then links to the previous and the next chapter and to the Guide tab;
  the banner is unfolded on the first file of the chapter and one line on the others, with the sentence of the file, until a click on its title chooses for the whole chapter;
  in the Editor view, which has no banner, a pane under the tree shows the narration of the chapter of the selection, else the intent of the guide;
  a rewritten guide replaces the tab of the diff at the next opening of a file;
  under the counters, a line says on which base and when the guide was written, or that there is none, and warns when the displayed tree differs from the one of the guide;
  a click on that line opens the whole guide in a read-only editor tab, `Guide.md`, on the Markdown preview alone, whose text a new guide replaces and which an Approve, a closed review or a session without a guide closes;
  and offers Suggest Change, Comment on File and Copy Threads as Markdown, in the same format as the web UI;
  each thread not Resolved has its "Answer without changing code" checkbox, and the Send of the whole session asks for a review message and its own checkbox in a dialog; it only talks to the API, like any client ([ADR 0004](docs/adr/0004-clients-and-mod-separated-by-the-api.md)).
- `phpstorm/ui-test/`: the UI tests of the plugin, in Kotlin, with JetBrains' Starter and Driver, under Gradle in Docker ([ADR 0005](docs/adr/0005-phpstorm-ui-tests-with-gradle-in-docker.md));
  there, `run.sh` runs in sequence `build.sh`, the Plugin Verifier, which fails on any verdict other than "Compatible", and `gradle test`.
- `vscode/`: the VS Code extension, in CommonJS JS checked by `// @ts-check`, without a build: the "Claude Reviews" view (base, Send, Approve, changed files with their Viewed checkbox and their threads), the threads through the Comments API in the editor and in the diff of VS Code;
  a click on a file opens its diff, the Viewed checkbox is also in the bar of the diff, marking a file Viewed opens the diff of the next file of the tree not Viewed, Next Thread and Previous Thread in the bar of the editor and of the diff, and an Outdated thread opens on its diff excerpt; `vscode/review.js` holds the pure functions, tested by `node --test`.
  "Answer Without Changing Code" and "Allow Code Changes" are actions of the thread, and the Send of the whole session asks for a review message in an input box, whose lock button is its "Answer without changing code".
  Send is enabled whenever a session is shown: a Send without a Pending message nor a review message says there is nothing to send.
  The label of a thread not Resolved says "Replied" when Claude wrote after my last sent message in that thread, and "Answer without changing code, set by the Send", without its toggle, when a readonly Send published it.
  Next Thread and Previous Thread go file by file in the order of the tree, by line within a file, Resolved threads skipped, around at the ends.
- No npm dependency at runtime: what is missing gets written, or vendored as a single file in `ui/vendor/`.

## HTTP contract

The server serves the UI and a JSON API, for the UI and the mod.

- `GET /` serves the Reviews screen: the open sessions of `GET /api/sessions`, each a link to `/s/<id>`.
- `GET /s/<id>` serves the page of the session `<id>`, open or approved; the page of an approved session whose worktree is gone, or closed by `closedBecause`, shows all its threads on their Anchor, without diff or Outdated, and "Closed" and its banner only if `closedBecause` says so.
- `GET /?worktree=<path>` serves the same page, which opens the session of the worktree through `POST /api/sessions`, then replaces its URL with `/s/<id>`.
- The page reads the session and `/tree` every 2 s, and only reloads the diff when it opens, on Refresh, on a change of base and on Hide whitespace.
- The banner "The code changed since it was loaded" appears when `/tree` differs from the displayed diff: by its `tree`, or by its `base` outside Since my last review, which a Send moves without changing the code.

- The server listens on an ephemeral port of `127.0.0.1`, and writes `{ port, token }` to `<data>/endpoint` (0600): each account has its own server, and the clients read there where to reach it and its token.
- A client only trusts the port of the `endpoint` if the socket that listens on it belongs to its account, read from `/proc/net/tcp` and `/proc/net/tcp6`, which any account can read:
  another account that takes the port of a dead server and answers like claude-reviews gets neither calls nor trust. Without `/proc` (macOS), the client trusts.
- Every `/api/` route except `GET /api/health` requires the token in `Authorization: Bearer <token>`, otherwise 401 `{ "error": "unauthorized" }`: another account reaches the port on the loopback, but gets nothing without the token, and can neither read a repository, nor write a message, nor stop the server.
- The token is compared in constant time; it guards `/api/me`, so the github.com login of the account does not leak.
- The UI receives the token through the fragment `#token=<token>` on opening, keeps it in `localStorage`, which only its own scripts read, removes it from the URL, then sends it on each call;
  on a 401, it asks to reopen the review through `/review-local`. The mod, PhpStorm and VS Code read it from the `endpoint` file.
- Any request whose `Host` is neither `127.0.0.1:<port>` nor `localhost:<port>` gets 403.
- `/?worktree=` gets 403 when its `Sec-Fetch-Site` is neither absent, nor `same-origin`, nor `none`: the page would open the session and run git on a path chosen by another site.
- The HTML carries `Content-Security-Policy: script-src 'self'; object-src 'none'; frame-ancestors 'none'`.
- An `/api/` request whose `Sec-Fetch-Site` is neither `same-origin` nor `none` gets 403.
- A write (any method except `GET` and `HEAD`) requires `Content-Type: application/json` (otherwise 415) and an `Origin` that is absent or equal to `http://<Host>` (otherwise 403): the UI sends its own, the mod none; these guards and the CSP protect the browser, the token protects against local processes.
- No response carries a CORS header.
- An error answers `{ "error": "<message>" }`: 400 for an invalid input, 404 for an unknown session, thread or route, 409 for a refused write, 413 for a body over 1 MB.

| Route | Role |
| --- | --- |
| `GET /api/health` | `{ app: "claude-reviews", version, codeDate }`, the version of `.claude-plugin/plugin.json`, and the last change of a file of `server/` (`mtimeMs`) when the server started; the only route without a token, for the liveness check. |
| `GET /api/me` | `{ login, name }`, for the avatars of my messages: my login on github.com (`gh api --hostname github.com user --jq .login`) and `git config --global --includes user.name`, each `null` on failure or beyond 2 s. |
| `POST /api/shutdown` `{}` | Stops the server: it stops listening before answering. |
| `GET /api/sessions` | The open sessions, for Reviews: `[{ id, worktree, repo, branch, waitingForClaude, updatedAt }]`, Waiting for Claude first, then the rest, the most recently active first on a tie. |
| `GET /api/sessions?worktree=<path>[&claude[&blocked]]` | The open session of the worktree, without creating one: 404 without an open session; `&claude` comes from the mod, and says that a Claude session runs in this worktree, even without an open session; `&blocked`, that this Claude session is Blocked. |
| `GET /api/sessions?closed` | The closed sessions, for the Closed tab of Reviews: `[{ id, worktree, repo, approvedAt, closedBecause }]`, the most recently closed first. |
| `GET /api/inbox` | One entry per open session, for the local sources of gh-notif: `[{ repo, branch, title, url, openThreads, awaitingMe, lastActor, updatedAt }]`, where `awaitingMe` counts the threads where Claude spoke last; gh-notif calls it with the port and the token of the `endpoint` file, like any client. |
| `POST /api/sessions` `{ worktree }` | Returns the open session of the worktree, or creates one. |
| `GET /api/sessions/<id>` | The session, open or approved. |
| `GET /api/sessions/<id>/diff[?base=&tree=][&w=1]` | The diff of the working tree of the session against its base: `{ ref, base, tree, files }`, where `ref` is the chosen base, or `HEAD` when it no longer points to anything, and `base` and `tree` the ids of the displayed base and tree; with `?base=&tree=`, `{ base, tree, files }`, the diff of these ids; with `w=1` (Hide whitespace), `git diff -w`. |
| `GET /api/sessions/<id>/tree` | `{ ref, base, tree }` like `/diff`, without computing the diff: the poll of the UI compares it with the displayed diff. |
| `GET /api/sessions/<id>/lines?path=<path>&tree=<id>&from=<n>&to=<m>` | `{ lines }`, the lines `from` to `to` of the file in the displayed tree, which the diff hides and "Expand" shows. |
| `GET /api/sessions/<id>/file?object=<id>&path=<path>` | `{ text }`, the text of `path` in the commit or the tree `object` of the repository of the session: 404 without this file, 400 for an object that the repository does not have. |
| `GET /api/sessions/<id>/bases` | The bases of the selector, in its order: `[{ ref, name, disabled? }]`. |
| `POST /api/sessions/<id>/base` `{ base }` | Chooses the base of the session among the `ref`s of `/bases` that are not grayed out. |
| `POST /api/sessions/<id>/threads` `{ author, path, side, start, end, body, base?, tree? }` | Opens a thread with its first message (`open_thread` for Claude). |
| `POST /api/sessions/<id>/threads/<n>/messages` `{ author, body }` | Adds a message (`reply_to_thread` for Claude). |
| `POST /api/sessions/<id>/threads/<n>/messages/<i>` `{ body }` | Edits my Pending message at index `i`, counted from 0, in the thread. |
| `POST /api/sessions/<id>/threads/<n>/messages/<i>/delete` `{}` | Deletes my Pending message at index `i`; a thread that has no message left goes with it. |
| `POST /api/sessions/<id>/threads/<n>/resolve` `{}` | Resolves the thread. |
| `POST /api/sessions/<id>/threads/<n>/readonly` `{ readonly }` | Checks or unchecks "Answer without changing code" on the thread. |
| `POST /api/sessions/<id>/viewed` `{ path, tree, viewed }` | Marks the file Viewed on the displayed tree, or unmarks it. |
| `POST /api/sessions/<id>/threads/<n>/unresolve` `{}` | Reopens the Resolved thread. |
| `POST /api/sessions/<id>/send` `{ tree, threads?, body?, readonly? }` | Send: Snapshot of the displayed tree, then publication of the Pending messages, only those of the threads in `threads` when it is given; `body`, the review message, and `readonly` are kept in `reviews` under the number of the Send when it carries one of them. |
| `POST /api/sessions/<id>/approve` `{}` | Approve: archives the session, then deletes its refs. |
| `POST /api/sessions/<id>/guide` `{ intent, diagram, chapters }` | Writes the Guide (`write_guide` for Claude), in place of the previous one: `chapters` is `[{ title, body, files: [{ path, summary? }] }]`; the server adds `on: { ref, base, tree }`, the base of the session and the working tree at that time, as `/tree` gives them, and `writtenAt`. |
| `POST /api/sessions/<id>/show` `{ guide? }` | Asks the IDE clients to show the session, with its guide when `guide` is true: it then carries `showRequestedAt`, the date of the request, and `showGuide`, kept in memory. |
| `POST /api/sessions/<id>/turn-complete` `{}` | Notifies "Claude replied in N threads", followed by ", M still waiting" if some remain, through `notify-send` (Linux) or `osascript` (macOS). |

- Reading the sessions (`GET /api/sessions`, with or without `worktree`) first closes, like an Approve, each open session whose worktree no longer exists, even with Pending messages; reading a session (`GET /api/sessions/<id>`) closes that one the same way, and an approved session whose placement fails answers without `at`.
- A worktree no longer exists when its `stat` answers ENOENT, its parent folder still exists, and its `commonDir`, if it is outside the worktree, still exists; any other error, or a parent or a `commonDir` gone as well (unmounted disk), leaves the session open.
- Reading or opening the session of a worktree also closes the session at its path that carries another `commonDir`: another repository does not take over the session.
- A read only waits for the write queue to close a session; an unreadable session file is ignored, with a line in the server log, without being deleted or rewritten.
- Each returned session carries `claudeSession`, true when the mod read its worktree with `&claude` in the last 10 seconds, kept in memory; without it, every client still sends, and shows, instead of waiting for Claude, the command that starts a Claude session, which reads the Send once it starts.
- It also carries `claudeBlocked`, true when that last read also carried `&blocked` and a thread is Waiting for Claude;
  the page, the PhpStorm tool window and the bar of its diff, the VS Code view and the bar of its diff then warn that Claude is waiting for my answer in its session.
- The notification counts the threads where Claude wrote since the last Send, and the Waiting for Claude threads; `start(port, notify)` receives the command to run, which the tests record without running it.
- Except for `/diff`, `/tree`, `/lines`, `/bases` and the list of sessions, each route of a session returns the whole session, in the file format, and each thread there also carries its `status`: `resolved`, `waiting-for-claude` when my message is the last published one, `open` when it is Claude's, or `null` as long as no message is published; the clients do not display `open`.
- Each thread there also carries `sentReadonly`, true when the Send that published my last message in it was readonly, false otherwise;
  the clients then show its "Answer without changing code" checked and not editable, set by the Send.
- A route that returns the session and receives `?base=<id>&tree=<id>` (the code displayed by the UI), or `?reanchor` (the base of the session and the working tree, for the mod), re-anchors each thread on this code: each thread then also carries `at`, `null` if it is Outdated, otherwise `{ start, end, context }`.
- With `?reanchor`, `at` is `{ start, end }`, without `context` or diff computation, a Resolved thread has no `at`, and the session carries `reanchoredOn: { base, tree }`, the ids of this code.
- A malformed `base` or `tree` in the query, or a `w` other than `1`, gets 400 before any write; a recorded write answers 200, with its threads without `at` if their re-anchoring fails.
- With `?w=1` on top of `?base=&tree=`, `context` is computed on the diff that hides whitespace: a thread on a line that only changes by its whitespace leaves the diff, and receives its context lines.
- `context` lists, when no hunk of the diff of this code shows the last line of the range, the lines from 3 above to 3 below the range, except those of the hunks, unchanged and numbered on both sides; the UI displays them as one more hunk.
- Placed by `?base=&tree=`, the session keeps in `viewed` only the files whose content in `tree` still has the recorded id: a file that changes is no longer viewed, a change of base that does not touch it leaves it viewed.
- The server keeps `login` and `name` of `/api/me` in memory as soon as they answer; it keeps a failure for 60 s, then the next call reruns its command; the mod does not call `/api/me`.
- `author` is `me` or `claude`: a message from `me` starts Pending, a message from `claude` is published immediately.
- A Resolved thread refuses a message from `me` with 409 until its Unresolve; it accepts a message from `claude`, which does not reopen it.
- A Send does not publish the Pending messages of a Resolved thread: they wait for its Unresolve.
- The bases are `HEAD` (Uncommitted changes), `last-review` (Since my last review, the Snapshot of the last Send, grayed out before the first one), `origin/HEAD` ("main (default branch)"), the base branch ("<name> (base branch)"), and the remote branch ("origin/<name> (remote branch)"): no other branch can be chosen.
  A branch chosen before, which these no longer name (a session of 0.9, a base branch that changed since), follows them under its name, as long as it exists and stays the session's base.
- The base branch is the base of the PR of the branch of the worktree, on origin if it has it, otherwise the closest local branch other than one that holds HEAD and commits of its own (the next branch of a stack), none on the default branch; when it bears the name of the default branch, the two are one entry ("main (default and base branch)").
- The remote branch is the branch of the same name on the remote git pushes the branch of the worktree to (`%(push:remotename)`: `branch.<name>.pushRemote`, `remote.pushDefault`, otherwise its upstream's remote),
  otherwise the branch of the remote of the fork of its PR, otherwise its upstream, when it is a remote branch of the same name, otherwise `refs/remotes/origin/<branch>`, the first that exists;
  none when it is the default or the base branch, already offered.
- A PR from a fork is the branch's when a remote whose URL names the fork's owner (`/<login>/` or `:<login>/`) carries a branch of that name: another fork's PR, from a branch of the same name, does not count.
- The PRs come from `gh pr list` in the worktree, kept 60 s; a `gh` that fails or takes more than 2 s gives none, and the base branch is then the closest local branch.
- The base branch, the remote branch and `origin/HEAD` compare from their merge-base with HEAD.
- The diff is kept in memory per pair (`base`, `tree`) and per `?w=1`: asking for it again without a change does not rerun `git diff`.
- `side` is `old` or `new`, and `start` and `end` are the numbers of the first and of the last line of the range, on that side;
  0 and 0 for a thread on the whole file, whose Anchor has no lines, placed (`at` set to `{ start: 0, end: 0 }`) as long as the file exists on that side.
- Only a Pending message from `me` can be edited or deleted: any other gets 409.
- The Anchor is captured on the code the author sees: for `me`, the displayed `base` and `tree`, required; for `claude`, the base of the session and the working tree at the time of the call.
- `path` is the path of the file from the root of the worktree, in its canonical form: no leading `./` or `/`, no empty or `.` segment.
- `base` and `tree` are ids of 40 or 64 hexadecimal characters, of a commit or a tree for `base`, of a tree for `tree`.
- `/lines` refuses with 400 a non-canonical path, a `tree` that is not a tree of the repository of the session, and a range outside `1 ≤ from ≤ to` or of more than 1000 lines.
- In `/diff`, each modified file carries `lineCount`, its number of lines in the tree, to know where the hidden lines after its last hunk end; 0 for the other files, and for all of them when `git grep` fails, without failing the diff.
- The diff keeps 3 lines of context around the changes, whatever the `diff.context` and `diff.interHunkContext` configs.
- An approved session refuses any write with 409 and `{ "error": "session approved" }`.
- A guide refuses with 400, naming each of them in one message, a path that is not a file of the diff of `on` and a path placed twice; a file of the diff that no chapter places is no error.
  It also refuses an empty `intent` or `diagram`, a `diagram` in a ```` ``` ```` fence, a ```` ```mermaid ```` block in `intent` or in a chapter `body`, and a chapter without `title`, `body` or `files`.
- The web page and VS Code show nothing of the guide, and neither `/api/inbox` nor `list_open_threads` carries it ([ADR 0008](docs/adr/0008-the-server-stores-the-guide-phpstorm-alone-shows-it.md)).
- The Approve refuses with 409 as long as a thread not Resolved carries a Pending message; those of a Resolved thread stay Pending in the archive, as a Send leaves them there.
- A message from `claude` in a thread without a published message gets 409: published immediately, it would come before my Pending message at the Send.
- The mod opens a thread without a known session through `POST /api/sessions`, then `POST /api/sessions/<id>/threads`; if it keeps the id of an approved session, it gets "session approved".
- After an Approve, `POST /api/sessions` on the same worktree opens a new session: only a call that carries the old id gets "session approved".

## Mod

- On `session.start`, the mod links the Claude session to the worktree through `git rev-parse --show-toplevel` on the `cwd`, registers its tools, then starts the server.
- A Claude session out of any worktree, as an Orca bot in its folder, registers only `open_review` and `write_guide`, with `/review-local` and `/guided-review`,
  and answers no thread: the Claude session of the worktree, a worker of the bot, does; a `/cd` into a worktree leaves it so.
  It polls every 2 s, without `&claude`, the worktrees it opened with `open_review`, each until it has no open session any longer:
  a Send that leaves threads waiting there while no Claude session runs in the worktree (`claudeSession` false) makes it submit, once per Send, the prompt that asks Claude to start one there, which reads them at its first prompt;
  a Send seen while one runs waits for its end, a new session of the worktree counts its Sends afresh, and nothing relaunches, forks, notifies or shows a status line.
  After that prompt, a Send waits for the first poll of the Claude session it asks for, which reads every thread waiting, for 2 min at most.
  There `/review-local` submits the prompt that asks Claude to call `open_review` on the worktree of the conversation, by its absolute path, without a list of worktrees,
  and `/guided-review`, with a PhpStorm launcher, one that asks for `open_review` where `phpstorm`: `open_review` then opens the session without PhpStorm and answers the guide prompt,
  and PhpStorm opens at the first `write_guide` accepted, otherwise at the end of that turn; a turn of that prompt that ends without `open_review` asks for no guide any longer.
- It then follows `$.session.root()`, which `/cd` and EnterWorktree move: another worktree starts again from a fresh state, like a Claude session that starts there.
  A fork still answering keeps the worktree and the session it was spawned for, by its `agentId`, and its tools write there.
- It follows the same way the last worktree of the repository (same `--git-common-dir`) that the main loop touched:
  the folder of the file of an Edit, a Write or a NotebookEdit neither refused nor failed, or the directory of the shell after a Bash call that changed it, a `cd` the shell kept;
  `cd <dir> && …`, which the shell does not keep outside the working directories, or after which it goes back to the root, a subagent's call and a file of another repository leave the review where it is.
  So do a write whose path, as Claude wrote it, lies under the followed worktree, even through a symlink into another worktree, unless in a worktree nested in the followed one,
  and a write of a file that `git check-ignore` reports ignored in the other worktree: it belongs to no diff; a `cd` there still moves the review.
- It finds the server through `<data>/endpoint`, from which it reads the port and the token; without a file, with a corrupt file, if another account listens on its port, or if the server it names does not answer, it starts one.
- A call that gets no answer reads the `endpoint` again: when it names another server, which a newer mod of another Claude session started, the mod adopts it and makes the call once more;
  otherwise it starts a server, or joins the start under way, then makes the call once more: the poll, the tools and `/review-local` bring back a server killed since.
  A start that failed is not tried again for 30 s, and the same failure goes to `$.ui.log` once.
- It runs `node <plugin root>/server/main.ts` detached by `nohup`, and by `setsid` where it exists (not on macOS), out of the process group of the Claude session, under `umask 077`, from the root of the plugin, its output in `<data>/server.log`;
  then it waits for the server to rewrite `endpoint` and answer, for 5 s, and on failure writes through `$.ui.log` the path of `server.log` and its last lines.
- Each call to the server carries the token in `Authorization: Bearer <token>`; a server of another account, which has another token, rejects it.
  It no longer calls a port that another account has taken since: the tools say so, and the mod starts a server of its own.
- It stops an older version of claude-reviews through `POST /api/shutdown` then starts it again; it uses a newer version as is, so that two Claude sessions of different versions do not stop each other's server.
  It stops the same way a server of its own version whose `codeDate` is older than the files of its own `server/`, or absent: two branches in development carry the same version.
  It compares them when a Claude session starts, or when it starts a server again: a change of `server/` meanwhile waits for the next Claude session.
- When the port of the `endpoint`, held by its account, answers something other than claude-reviews, or does not answer within 2 s, nothing starts: the mod reports it through `$.ui.log`, a line of the transcript that the model does not read, and polls anyway.
- `list_open_threads()` returns `worktree`, the root its files are relative to, `base`, the commit of the base of the session, and, except for Resolved threads and threads without a published message, the id, the status, `outdated`, the file, the side, the range re-anchored on this base on the `old` side and on the working tree on the `new` side (the one of the Anchor if it is Outdated), the lines of the Anchor and the published messages.
- It also returns `review`, `{ body, readonly }` of a review message that no prompt gave the main conversation yet, `null` without one or in a subagent, which it then gives once, and per thread `readonly`:
  true when the thread is checked "Answer without changing code", or when the Send that published my last message in it was readonly.
  The descriptions of the tools ask Claude to answer such a thread, and a readonly review message, without changing any file.
- An Outdated thread also carries `hunk` there, the original diff excerpt as a unified diff, `null` if the Anchor was outside the diff.
- A thread on the whole file has `start` and `end` at 0 there and no lines; `open_thread` without `lines` opens one.
- A ```` ```suggestion ```` block in one of my messages is the code I propose in place of the lines of the thread, on the `new` side: the descriptions of the tools ask Claude to apply it to the working tree unless it disagrees, then to reply.
- The poll keeps a status line through `$.ui.status`: "claude-reviews · N threads waiting for Claude", followed by "· a fork answers in the background" while a fork runs, or by "· wake held until the next prompt" or "· relaunch held until the next prompt" when one waits after a `{ drop }`.
  Without a thread waiting for Claude, it shows "claude-reviews · review message held until the next prompt" when a review message alone waits after a `{ drop }`, and nothing otherwise.
- It polls `GET /api/sessions?worktree=<path>&claude` every 2 s; a Send that leaves Waiting for Claude threads, or that carries a review message, makes it wake Claude through `$.prompt.submit`, never awaited in a hook.
- While Claude works on a turn of its own, one that no wake, relaunch or first prompt carrying the threads opened, the mod spawns instead a fork of the Claude session in the background (`$.agent.spawn` with `subagentType: 'fork'`), which answers the threads with the same tools, in the worktree of the Send (`cwd`), which its prompt names:
  its prompt warns it that the main conversation keeps working there, to leave its task and the files it edits alone, and to say so in the thread instead.
  Following another worktree keeps the turn running: a Send there still goes to a fork, after the one running. One fork runs at a time, across worktrees: a Send seen meanwhile waits for its end, then goes to a fork again, or to a prompt once Claude is idle; a fork the engine denies leaves the Send to the prompt.
- The prompt, and the one of a fork, names the worktree and counts the threads waiting and the readonly ones among them.
  The prompt adds a review message until a prompt gave it to the main conversation, exactly once; a fork's never does, and a review message relaunches nothing.
  Seen while Claude works on a turn of its own, a review message waits for the end of that turn and of any fork, then goes to a prompt; the threads of its Send, or of a Send meanwhile, still go to a fork.
- Each of its reads adds `&blocked` while a loop of its Claude session, the main one or a subagent's, is Blocked:
  from a `classic.PermissionRequest` that no settings hook answers, or a `tool.call` of `AskUserQuestion`, until a tool call of that loop ends.
  The `next` of `classic.PermissionRequest` resolves once the settings hooks answered, not the person, hence the end of the tool call, run or refused, as the end of the wait.
- Only a 404 means "no open session"; a failed poll leaves the state as is, and the mod keeps per session the last Send seen and the relaunch made.
- It relaunches Claude once per Send, at the end of a turn that ended on an answer, neither interrupted nor in error, that leaves threads waiting; a `{ drop }` waits for the next prompt or turn start, and does not count; a fork that ends on an answer counts as the relaunch of its Send, which neither the main loop nor the fork then gets; one interrupted or on an error leaves it to the end of Claude's turn, or relaunches Claude at once if it is idle after a turn that answered, otherwise at the next prompt.
- At the end of the turn opened by a wake, a relaunch or a first prompt that carried threads or a review message, if it must not relaunch, it calls `POST /api/sessions/<id>/turn-complete` once, without awaiting it, only if this turn ended on an answer: after an Esc or an error, nothing.
  The end of a fork, its own `turn.complete` (`agentId`), calls it the same way, unless a prompt of its worktree is owed after it.
- The first prompt of a Claude session, or the first one in a worktree it moves to, carries, in the `context` of `prompt.submit`, the number of threads waiting for it and the review message of the last Send: `prompt.context` would also reach the subagents, and `cc-plugin-sec-default` short-circuits it on Team or Enterprise accounts.
  Its turn answers them as a wake's does: a Send during it goes to a prompt, not to a fork.
- After an Approve, `open_thread` calls `POST /api/sessions` again and opens a new session; `reply_to_thread` answers "session approved".
- `write_guide({ intent, diagram, chapters })` writes the guide of the session the tools write to, opened as `open_thread` opens one, and answers its base, its number of chapters, the files placed among those of the diff, and the paths of the others;
  its description asks for a reading order, never a hunt for bugs, every file once, one Mermaid diagram, and a guide only when the user or a prompt of claude-reviews asks for it. Writing a guide wakes nobody.
- `/review-local phpstorm`, `/review-local vscode` or `/review-local browser` opens the session in PhpStorm, VS Code or the browser;
  `/guided-review` submits, never awaited, the prompt that asks Claude for the guide, which names the commit of the base, then opens the session in PhpStorm once the guide is written:
  at the first `write_guide` accepted, otherwise at the end of the turn of that prompt, whatever its end, or at once when the prompt is dropped or refused;
  without a PhpStorm launcher, it says that only PhpStorm shows the guide and submits nothing; `/review-local phpstorm` leaves the guide as it is.
  A guide prompt that an Esc drops is not submitted again, and as a first prompt it still carries the threads waiting, as a typed one does.
  Without an argument, `/review-local` asks where through `$.ui.ask` among the IDEs whose launcher it finds (`phpstorm` from the `PATH`, otherwise the JetBrains Toolbox script; `code` from the `PATH`) and the browser, the browser without a question if it finds none;
  an IDE without a launcher opens the browser and says so. The launchers and the browser start from the root of the plugin, detached by `nohup`.
  They get the `XAUTHORITY` of `systemctl --user show-environment` when its `DISPLAY` is theirs: a terminal older than the desktop session (tmux, Orca) keeps a dead X cookie, with which the JCEF of PhpStorm, hence the preview of `Guide.md`, does not start.
- In a repository of several worktrees (`git worktree list`, without the bare and prunable ones), Claude chooses the one to review, whatever worktree the mod follows, which a resumed Claude session starts again from its root:
  once it knows where to open, `/review-local` submits, never awaited, a prompt that lists the worktrees and asks Claude to call `open_review` on the one of the change the conversation is about, or to ask me first through `AskUserQuestion` when it cannot tell.
  That prompt carries no thread waiting, and waits for the end of the turn under way; a prompt dropped or refused is said through `$.ui.log`. With a single worktree, `/review-local` opens it at once, without a turn.
- A host that sends a typed command from another program, the chat of Orca or the SDK, gives it no consent, and refuses a submit while the command's hook holds the turn:
  the prompt of `/review-local` or `/guided-review` then goes once the hook returned, as a prompt of the mod.
- `open_review({ worktree, where })` opens the session of the worktree that holds this absolute path, and the mod then follows it, so that the poll, the tools and the wake go there;
  without `where`, it asks me as `/review-local` does, and a dismissed question opens nothing. A subagent is refused. The URL, which carries the token, goes to `$.ui.log`, which the model does not read.
- When the worktree the mod follows, moved only by the writes and the `cd` above, is not the one of `$.session.root()`, `/guided-review` first asks through `$.ui.ask` which one to open, the latter first:
  the mod then follows the worktree chosen, so that the poll, the tools and the wake go there, and the answer holds until Claude moves the mod again; a dismissed question, or an answer under Other that names neither worktree, opens nothing.
- In an SSH session (`SSH_CONNECTION`, `SSH_CLIENT` or `SSH_TTY`), it does not start a browser and only displays the URL:
  no browser runs on this machine, and the argv of the launcher would show the token to any account (`/proc/<pid>/cmdline`, `ps`).
- For an IDE, it calls `POST /show`, with `guide` for `/guided-review` alone, then runs its launcher on the worktree; the VS Code extension activates its view when `showRequestedAt` changes and is less than 30 s old.
  The PhpStorm plugin activates its tool window when `showRequestedAt` changes and was made at most 2 min before its project began to open, however long the opening then takes:
  the launcher may first start PhpStorm, which asks This Window, New Window or Attach, then whether to trust the project.
- Any call to the server gives up after 2 s: without an answer, or on a 200 without `threads`, the tools answer `{ deny }` "does not answer", `/review-local` says so, and a poll leaves the state as is;
  an error of the server reaches the tools with its message.

## Data

The data folder is `$XDG_DATA_HOME/claude-reviews`, otherwise `~/.local/share/claude-reviews`; the tests place it in a temporary folder with `dataHome()` from `server/fixture.ts`.

- The data folder is `0700`, the `endpoint` file and the session files `0600`: another account reads neither the threads, nor the token, nor the log.
- `endpoint` carries `{ port, token }` of the server, rewritten at each start; the server draws a 32-byte token, listens on an ephemeral port (or `CLAUDE_REVIEWS_PORT`), then writes it.
- At startup, the server gives up if the `endpoint` names a live server of its account: an account has only one server, even with two Claude sessions; a corrupt `endpoint` names no server.
- It then stops a server from before the token (0.6 and earlier) left on `CLAUDE_REVIEWS_PORT`, otherwise 7778, if it belongs to its account:
  that server serves the data folder to any account, and is recognized by its 404, instead of a 401, for an unknown session without a token.
- An open session lives in `sessions/<id>.json`, an approved session in `archive/<id>.json`.
- Only the server writes these files, by writing `<id>.json.tmp` in the same folder, then renaming it.
- A Send commits the displayed tree under `refs/claude-reviews/<id>/<n>`, where `n` is the number of the Send.
- The Approve writes the approved session, moves it under `archive/`, then deletes its refs in `commonDir`; a failed deletion leaves the refs, not the open session.
- A vanished worktree closes its session the same way: `approvedAt` dated, `closedBecause` set to `worktree-gone`, archive, refs deleted in `commonDir`.

```json
{
  "id": "9f2c4e1a7b3d5e60",
  "worktree": "/home/me/src/app",
  "commonDir": "/home/me/src/app/.git",
  "createdAt": "2026-11-14T10:00:00.000Z",
  "approvedAt": null,
  "base": "HEAD",
  "sends": 1,
  "sentAt": "2026-11-14T10:05:00.000Z",
  "viewed": { "src/b.ts": "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391" },
  "reviews": [{ "review": 1, "body": "Explain, change nothing yet", "readonly": true }],
  "threads": [{
    "id": 1,
    "anchor": {
      "path": "src/a.ts", "side": "new", "start": 2, "end": 3,
      "lines": ["…", "…"], "before": ["…"], "after": ["…", "…", "…"],
      "hunk": { "header": "@@ -1,6 +1,6 @@", "lines": [{ "type": "add", "oldNo": null, "newNo": 2, "text": "…" }] }
    },
    "resolved": false,
    "readonly": false,
    "messages": [
      { "author": "me", "body": "Why?", "date": "2026-11-14T10:05:00.000Z", "review": 1 },
      { "author": "claude", "body": "Because…", "date": "2026-11-14T10:06:00.000Z" },
      { "author": "me", "body": "OK", "date": null }
    ]
  }]
}
```

- `id`: 16 hexadecimal characters, distinct from the path of the worktree; a thread has as its id the largest id of the session plus 1, starting from 1.
- `worktree`: the root of the worktree (`git rev-parse --show-toplevel`).
- `commonDir`: the repository shared by the worktrees (`git rev-parse --git-common-dir`), where the refs remain when the worktree disappears; absent from older sessions.
- `base`: the last chosen base, a `ref` of `/bases`, `HEAD` at creation.
- `sends`: the number of Sends, hence the number of the last ref.
- `sentAt`: the date of the last Send, absent before the first one.
- `viewed`: each file marked Viewed, with the id of its content in the displayed tree when I checked it, `deleted` for a file absent from this tree; absent from older sessions.
- `reviews`: the review message (`body`, empty without one) and `readonly` of each Send that carries one of them, under its number in `review`; absent before the first.
- `readonly`: on a thread, "Answer without changing code", false at its opening; absent from older threads.
- `guide`: the last guide Claude wrote, `{ intent, diagram, chapters, on, writtenAt }`, kept after an Approve or a close; absent before the first.
- `closedBecause`: `worktree-gone` for a session closed because its worktree disappeared, absent otherwise, even after an Approve.
- `anchor`: up to 3 neighboring lines in `before` and `after`, and `hunk`, the excerpt of the diff up to the end of the range, `null` outside the diff; no SHA.
- A message without `date` is Pending; a Send dates it, gives it its number in `review`, and places it after the messages already published.

## Vendored files

| File                      | Source                                                       |
| ------------------------- | ------------------------------------------------------------ |
| `ui/vendor/primer.css`    | `@primer/css@21.5.1/dist/primer.css`                         |
| `ui/vendor/preact-htm.js` | `htm@3.1.1/preact/standalone.module.js` (Preact 10 included) |
| `ui/vendor/highlight.js`  | `@highlightjs/cdn-assets@11.12.0/es/highlight.min.js`        |
| `ui/vendor/marked.js`     | `marked@18.1.2/lib/marked.esm.js`                            |

Primer 21.5.1 names its diff variables `--diffBlob-addition-bgColor-line` and not `--diffBlob-additionLine-bgColor` as in 22.
The markdown of the messages goes through marked, with line breaks kept as on GitHub, raw HTML escaped, images replaced by their text, and only `http`, `https` and `mailto` links clickable (`ui/app.js`).
My messages show `https://github.com/<login>.png`, and without a login, or once the image has failed on the page, my initials taken from `name`; Claude's show its star in inline SVG, square like the avatar of a GitHub app.
The page rereads `/api/me` at each poll as long as it gives no `login`.
Syntax highlighting goes through the `--color-prettylights-syntax-*` variables of Primer (`ui/app.css`), not through a highlight.js theme.

## Language

- Everything in the repository is in English: code, comments, commit messages, PR titles and bodies, issues and docs.
- Claude answers the user in the user's language.
- A PR title starts with its scope, for example `[Server] Compute the diff against HEAD`.
- In a `.md`, one sentence per line.

## Code

- The minimum that solves the issue: no single-use abstraction, no unrequested configuration.
- Rare comments, for a why that cannot be read in the code.
- A deliberate shortcut carries a `ponytail:` comment that names its limit.

## Tests

- Each acceptance criterion of an issue has its test, written before the code (red, then green).
- `node --test` covers the server and the pure functions, in `*.test.ts` files next to the code; under Node 25, `node --test <folder>` fails ("Cannot find module"): run `node --test` alone, or name the files.
- The tests of the mod register the same module several times: its state (the targeted server, a `serve()` loop still running) carries over from one test to the next, which a slower CI reveals; everything a loop reads is frozen when it starts.
- A test server is stopped by its PID: `pkill -f server/main.ts` also stops the real server of the machine.
- The test repositories are created with `repo()` and `write()` from `server/fixture.ts`, in a temporary folder, sheltered from the global git config; `removeRepos()` deletes them at the end of the test file.
- Playwright (Chromium) covers the UI, in `e2e/*.spec.ts`, on the same fixtures; each test opens `/?worktree=<fixture>`.
- `e2e/vscode.spec.ts` covers the VS Code extension in openvscode-server, through `playwright.vscode.config.ts`; `playwright.config.ts` ignores it.
- The Playwright server, like the one of `server/sessions.test.ts`, has a failing `gh` at the head of the `PATH`, so that my real login does not reach the tests; a test that needs it answers `/api/me` itself, or puts its own `gh` in front.
- Starter and Driver cover the PhpStorm plugin, in `phpstorm/ui-test/`, on the same fixtures (`fixture.ts`): a single PhpStorm for the steps of a review, in order, against a server on port 7780, with a temporary `XDG_DATA_HOME`, the same fake `gh`, and a `&claude` poll that stands in for a Claude session.
- The CI (`.github/workflows/ci.yml`) runs both suites on each PR, under Node 25, the VS Code extension one in the `vscode` job, with openvscode-server cached and the screenshot and the trace of a failed test as an artifact, and the tests of the PhpStorm plugin in the `phpstorm` job, with the `PHPSTORM_CACHE` folder kept by `actions/cache` and the IDE logs as an artifact on a failure.
- A PR adds at most 1000 lines, excluding the lockfile and vendored files.
