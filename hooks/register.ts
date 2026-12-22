import type { EngineInterface, Register } from 'claude-code';
import { delivered, due, forked, forkEnded, forking, forkPrompt, forks, greet, guidePrompt, idle, inside, listeners, look, notified, openPrompt, pickPrompt, prompt, reliefPrompt, resumed, sending, start, status, submitted, touched, turnEnded, turnStarted, type Seen, type Watch } from './watch.ts';

type Thread = { id: number; status: string | null; readonly?: boolean; anchor: any; at?: { start: number; end: number } | null; messages: { author: string; body: string; date: string | null; review?: number }[] };
type Session = { id: string; sends: number; reanchoredOn?: { base: string; tree: string }; reviews?: { review: number; body: string; readonly: boolean }[]; threads: Thread[] };

const SUGGESTION = 'A message of the user may hold a ```suggestion code block, the code the user proposes in place of the lines start to end of the thread, on side new: '
    + 'apply it to the working tree unless you disagree, then reply in the thread.';

const READONLY = 'A thread with readonly true is to answer without changing any file, even if it seems to ask for a change or holds a suggestion: reply only.';

const TOOLS = [
    {
        name: 'list_open_threads',
        description: 'Lists the claude-reviews threads of this worktree that are not resolved: those waiting for your reply (status waiting-for-claude) and those you answered last (status open), with their anchor and published messages. '
            + 'The old side of a thread is the base of the session, the branch or snapshot the user reviews, whose commit is base: read a file there with git show <base>:<file>; the new side is the working tree. '
            + 'start and end are the range reanchored on that base for side old, on the working tree for side new, and lines the lines the thread was opened on. '
            + 'outdated is true when those lines are no longer found: start and end are then the original range, and hunk the original diff excerpt, as unified diff (null if the lines were out of the diff). '
            + 'A thread with start and end at 0 is on the whole file, without lines, and outdated only once the file is gone. '
            + 'Their file is relative to worktree, the root of the worktree under review. '
            + 'review is the review message of a Send no prompt gave you yet, for the whole review, null without one: answer it in the conversation, and with readonly true without changing any file. '
            + `${READONLY} ${SUGGESTION}`,
        inputSchema: { type: 'object', properties: {} },
    },
    {
        name: 'reply_to_thread',
        description: `Replies in a claude-reviews thread, published at once. Reply in every thread waiting for you; change the code when a thread asks for it. ${READONLY} ${SUGGESTION}`,
        inputSchema: {
            type: 'object',
            properties: { id: { type: 'integer', description: 'The thread id, from list_open_threads' }, body: { type: 'string', description: 'Markdown' } },
            required: ['id', 'body'],
        },
    },
    {
        name: 'open_thread',
        description: 'Opens a claude-reviews thread on lines of a file of this worktree, or on the whole file without lines, only when the user asks you to review your diff or to open threads.',
        inputSchema: {
            type: 'object',
            properties: {
                file: { type: 'string', description: 'The path from the top of the worktree' },
                side: { enum: ['old', 'new'], description: 'new for the working tree, old for the base of the session, the one list_open_threads gives' },
                lines: { type: 'array', items: { type: 'integer' }, minItems: 1, maxItems: 2, description: '[start, end], 1-based and inclusive; left out for the whole file' },
                body: { type: 'string', description: 'Markdown' },
            },
            required: ['file', 'side', 'body'],
        },
    },
    {
        name: 'open_review',
        description: 'Opens the claude-reviews review of a worktree for the user, only when the user or a prompt of claude-reviews asks to open it. '
            + 'Name the worktree of the change the conversation is about; if several could be meant, ask the user first. The other claude-reviews tools then read and write the threads of that worktree.',
        inputSchema: {
            type: 'object',
            properties: {
                worktree: { type: 'string', description: 'The absolute path of the worktree' },
                where: { type: 'string', enum: ['phpstorm', 'vscode', 'browser'], description: 'Where to open it; leave it out unless the user or the prompt says where: the user is then asked' },
            },
            required: ['worktree'],
        },
    },
    {
        name: 'write_guide',
        description: 'Writes the guide of the claude-reviews session of this worktree, which the user reads in PhpStorm: a reading order of its diff, not a hunt for bugs. '
            + 'Write it only when the user or a prompt of claude-reviews asks for it; it replaces the previous guide. '
            + 'The diff is the one of the session: git diff <base>, with base from list_open_threads, and the untracked files. '
            + 'Place every file of the diff once, whole, in the chapter of its main intent, and order the chapters by importance, the heart of the change first, the glue last. '
            + 'intent: two sentences. Each chapter: a title, a body of 2 to 6 sentences (what, why, where to slow down, what is not verified), and its files, each with an optional sentence. '
            + 'diagram: one Mermaid diagram of the change, its source without ``` fence; never ASCII, and no other diagram in intent or in a chapter. '
            + 'The answer names the files of the diff left out.',
        inputSchema: {
            type: 'object',
            properties: {
                intent: { type: 'string', description: 'Markdown, two sentences' },
                diagram: { type: 'string', description: 'The source of one Mermaid diagram, without ``` fence' },
                chapters: {
                    type: 'array',
                    minItems: 1,
                    items: {
                        type: 'object',
                        properties: {
                            title: { type: 'string' },
                            body: { type: 'string', description: 'Markdown, 2 to 6 sentences' },
                            files: {
                                type: 'array',
                                minItems: 1,
                                items: {
                                    type: 'object',
                                    properties: { path: { type: 'string', description: 'The path from the top of the worktree' }, summary: { type: 'string', description: 'One sentence, optional' } },
                                    required: ['path'],
                                },
                            },
                        },
                        required: ['title', 'body', 'files'],
                    },
                },
            },
            required: ['intent', 'diagram', 'chapters'],
        },
    },
];

/** The tools of a Claude session out of any worktree: it opens reviews and writes guides, and answers no thread. */
const AWAY = ['open_review', 'write_guide'];

let base = '';
/** The token of this account's server, read from the endpoint file: every API call carries it, another account's server rejects it. */
let token = '';
/** The session's root at the last look, undefined while the mod is off: the Claude session did not start in a worktree. */
let root: string | undefined;
/** A worktree, and the session Claude's tools write to there: the last one listed or opened. An approved one refuses them. */
type Place = { worktree: string | undefined; session: string | undefined };
/**
 * The worktree the mod follows: the root's, or the one Claude last wrote in or kept a cd to; undefined once the root left every worktree.
 * Replaced, never changed, on a move: a fork keeps the place it was spawned for.
 */
let main: Place = { worktree: undefined, session: undefined };
/** The place of each fork, by agentId: its tools answer there, wherever the main loop goes meanwhile; kept after its end, as a fork resumed by SendMessage answers there still. */
let pins = new Map<string, Place>();
/** The repository of the worktree (its common dir): Claude writing in another repository leaves the review where it is. */
let common: string | undefined;
/** The shell's directory at the last call of the main loop: a Bash call that changes it is a cd the shell kept. */
let shell = '';
let watch = start;
/** Whether the first prompt of the Claude session entered, with the threads waiting for Claude. */
let greeted = false;
/** The last prompt of /review-local: a prompt of the mod, but no wake. */
let opening: string | undefined;
/** The last guide prompt the mod submitted: a prompt of the mod, but no wake, which leaves the threads waiting to the first prompt. */
let guiding = '';
/** PhpStorm to open on the session once its guide is written, as /guided-review asked; `entered` once the guide prompt opened its turn. */
let guided: { session: string; worktree: string; launcher: string; entered: boolean } | undefined;
/** Whether /guided-review asked which worktree to open since the mod last moved: the answer holds until Claude moves it again. */
let picked = false;
/** The PhpStorm launcher of a /guided-review typed out of any worktree, until open_review names the worktree or the turn of its prompt ends; `entered` once that prompt opened its turn. */
let picking: { launcher: string; entered: boolean } | undefined;
/** The status line on screen, undefined for none. */
let shown: string | undefined;
/** This account's uid, from `id -u`; '' when unknown, undefined before the first look. */
let uid: string | undefined;
/** How many times the module registered: a launch from an earlier registration stops its probes. */
let registered = 0;
/** The loops of the Claude session, '' the main one, else a subagent's id, that wait for my answer: a permission dialog, or a question. */
let blocked = new Set<string>();
/** The start of a server under way, which every call that finds none joins. */
let starting: Promise<boolean> | undefined;
/** When the last start failed: none again for 30 s, or the 2 s poll would launch a node every 2 s. */
let failedAt = -Infinity;
/** The last failure logged, which a start failing the same way does not log again. */
let reported: string | undefined;
/**
 * Out of any worktree, the worktrees this Claude session opened, each with the last Send it woke Claude for, and its session: another session counts its Sends afresh;
 * `starting`, until when the worker it asked for may still be starting, before its first poll.
 */
let relieving = new Map<string, { session?: string; sends: number; starting?: number }>();

const silent = () => `claude-reviews does not answer${base ? ` on ${base}` : ''}`;

/**
 * A call to the server; one that does not answer within 2 s, or not in JSON, comes back as status 0 and an error.
 * None reaches a port another account took since the mod adopted it: a squatter of a dead server's port must not feed Claude its threads.
 * Without an answer, it adopts the server the endpoint file names now, or starts one, then makes the call once more.
 */
async function api($: EngineInterface, method: string, path: string, body?: object): Promise<{ status: number; body: any }> {
    const res = await call($, method, path, body);
    if (res.status !== 0) return res;
    const ep = await endpoint($);
    // A newer mod of another Claude session restarts the server on another port, and writes it to the endpoint file.
    if (ep && `http://127.0.0.1:${ep.port}` !== base) adopt(ep);
    // A server killed since, with the Claude session that started it: this call starts the next one.
    else if (!await revive($, ep)) return res;
    return call($, method, path, body);
}

/** Starts a server, or joins the start under way, unless one failed less than 30 s ago; whether a server now answers. Its failure goes to the transcript, once. */
function revive($: EngineInterface, ep: { port: number; token: string } | null): Promise<boolean> {
    if (starting || Date.now() - failedAt < 30_000) return starting ?? Promise.resolve(false);
    const mine = registered;
    const started = starting = serve($, ep).then(() => {
        reported = undefined;
        return true;
    }, (error: Error) => {
        // A module registered again meanwhile keeps its own state.
        if (registered !== mine) return false;
        failedAt = Date.now();
        if (error.message !== reported) $.ui.log(`claude-reviews: ${reported = error.message}`);
        return false;
    }).finally(() => { if (starting === started) starting = undefined; });
    return started;
}

async function call($: EngineInterface, method: string, path: string, body?: object): Promise<{ status: number; body: any }> {
    if (!base) return { status: 0, body: { error: silent() } };
    if (await foreign($, Number(new URL(base).port))) return { status: 0, body: { error: `${base} is held by another account; no server of your own answers yet` } };
    const auth = token ? { authorization: `Bearer ${token}` } : {};
    const init = body === undefined
        ? { method, headers: auth }
        : { method, headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(body) };
    try {
        const res = await within($, 2000, $.http.fetch(`${base}${path}`, init));
        return { status: res.status, body: JSON.parse(res.text) };
    } catch {
        return { status: 0, body: { error: silent() } };
    }
}

// These run from the plugin's root, not the worktree under review: a relative entry of the PATH must not run one of its scripts.

/** The PhpStorm launcher: `phpstorm` on the PATH, else the script of JetBrains Toolbox, on Linux or macOS; '' without one. */
async function phpstorm($: EngineInterface): Promise<string> {
    const found = await $.process.run(['/bin/sh', '-c', 'for l in "$(command -v phpstorm)" "$HOME/.local/share/JetBrains/Toolbox/scripts/phpstorm" "$HOME/Library/Application Support/JetBrains/Toolbox/scripts/phpstorm"; do [ -x "$l" ] && echo "$l" && break; done', 'phpstorm-launcher'], { cwd: $.plugin.root });
    return found.stdout.trim();
}

/** The VS Code launcher: `code` on the PATH; '' without one. */
async function vscode($: EngineInterface): Promise<string> {
    const found = await $.process.run(['/bin/sh', '-c', 'command -v code', 'vscode-launcher'], { cwd: $.plugin.root });
    return found.stdout.trim();
}

/** Asks PhpStorm to show the session with its guide, then runs the launcher on the worktree; the error of the server, if any. */
async function show($: EngineInterface, session: string, launcher: string, worktree: string): Promise<string | undefined> {
    // The request first: the IDE shows the review at its first poll, even in a project the launcher is opening.
    const shown = await api($, 'POST', `/api/sessions/${session}/show`, { guide: true });
    if (shown.status !== 200) return shown.body.error;
    await detach($, [launcher, worktree]);
}

/** Opens PhpStorm on the session of /guided-review, once. */
async function storm($: EngineInterface): Promise<void> {
    const at = guided;
    guided = undefined;
    const error = at && await show($, at.session, at.launcher, at.worktree);
    if (error) $.ui.log(`claude-reviews: ${error}`);
}

/**
 * Runs `argv` detached, its output dropped; it outlives this Claude session, as the server does.
 * A terminal that outlives the desktop session (tmux, Orca) keeps its old X cookie, with which the browser built into PhpStorm dies:
 * XAUTHORITY comes from the user manager of systemd, when it is on the same DISPLAY, which an X display forwarded by SSH is not.
 */
async function detach($: EngineInterface, argv: string[]): Promise<void> {
    const cookie = `now=$(systemctl --user show-environment 2>/dev/null); if printf '%s\\n' "$now" | grep -qxF "DISPLAY=$DISPLAY"; then x=$(printf '%s\\n' "$now" | sed -n 's/^XAUTHORITY=//p'); [ -z "$x" ] || export XAUTHORITY="$x"; fi`;
    await $.process.run(['/bin/sh', '-c', `${cookie}; trap '' HUP; nohup "$@" >/dev/null 2>&1 </dev/null &`, 'claude-reviews', ...argv], { cwd: $.plugin.root });
}

/** Whether another account listens on `port`, as /proc/net/tcp tells every account; false without /proc (macOS) or uid, a machine of one account. */
async function foreign($: EngineInterface, port: number): Promise<boolean> {
    uid ??= (await $.process.run(['id', '-u'], { cwd: $.plugin.root })).stdout.trim();
    if (!uid) return false;
    // cat rather than $.fs.read: a file of /proc has no size to read up to. tcp6 may be missing, tcp still prints.
    const { stdout } = await $.process.run(['cat', '/proc/net/tcp', '/proc/net/tcp6'], { cwd: $.plugin.root });
    return listeners(stdout, port).some(owner => String(owner) !== uid);
}

/** The top of the worktree `dir` lies in and its repository, undefined outside one, or for a directory gone. */
async function top($: EngineInterface, dir: string): Promise<{ top: string; common: string } | undefined> {
    const found = await $.process.run(['git', 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'], { cwd: dir }).catch(() => null);
    if (found?.exitCode !== 0) return undefined;
    const [top, common] = found.stdout.trim().split('\n');
    return { top, common };
}

/** The place of a tool call: its fork's, or the one the mod follows. */
const here = (e: { agentId?: string }) => pins.get(e.agentId ?? '') ?? main;

/** Moves to the worktree `next`: another worktree starts afresh, as a Claude session starting there. */
function enter(next: { top: string; common: string } | undefined): void {
    if (next?.top === main.worktree) return;
    [main, common, greeted, picked] = [{ worktree: next?.top, session: undefined }, next?.common, false, false];
    // The turn running goes on in the other worktree: a Send there still goes to a fork, after the one running, one at a time.
    watch = { ...start, busy: watch.busy, forking: watch.forking };
}

/** Follows the worktree of the repository a call of the main loop wrote in, or kept a cd to, as when the root moves. */
async function moved($: EngineInterface, e: { tool: string; [argument: string]: unknown }, failed: boolean): Promise<void> {
    const cwd = await $.session.cwd();
    // The root, where the shell returns after a cd it does not keep.
    const to = touched(e, { shell, cwd, home: root!, failed });
    shell = cwd;
    if (!to) return;
    const found = await top($, to.dir);
    if (!found || found.common !== common || found.top === main.worktree) return;
    // Under the followed worktree as Claude wrote the path, through a symlink into another worktree: git answers that worktree, where Claude does not work.
    // A worktree nested in the followed one is still another worktree.
    if (inside(to.dir, main.worktree) && !inside(found.top, main.worktree)) return;
    // A file ignored there belongs to no diff: notes, a build. A cd, though, says where Claude now works.
    if (to.file && (await $.process.run(['git', 'check-ignore', '-q', '--', to.file.slice(to.file.lastIndexOf('/') + 1)], { cwd: to.dir }).catch(() => null))?.exitCode !== 1) return;
    enter(found);
}

/** Follows the session's root, which /cd and EnterWorktree move. */
async function follow($: EngineInterface): Promise<void> {
    if (root === undefined) return;
    const now = await $.session.root();
    if (now === root) return;
    root = now;
    enter(await top($, now));
}

/** The worktrees of the repository whose folder exists, none out of a worktree. */
async function worktrees($: EngineInterface): Promise<{ path: string; branch?: string }[]> {
    if (!main.worktree) return [];
    const { stdout } = await $.process.run(['git', 'worktree', 'list', '--porcelain'], { cwd: main.worktree });
    return stdout.trim().split('\n\n').map(entry => entry.split('\n')).filter(lines => !lines.some(line => /^(bare|prunable)\b/.test(line)))
        .map(lines => ({ path: lines[0].slice('worktree '.length), branch: lines.find(line => line.startsWith('branch '))?.slice('branch refs/heads/'.length) }));
}

/** The open session of the worktree, null when the server says it has none or out of a worktree, or why the server did not say. */
async function find($: EngineInterface, worktree: string | undefined, query = ''): Promise<{ open: Session | null } | { error: string }> {
    if (!worktree) return { open: null };
    // ponytail: each look makes the server run git rev-parse, every 2 s per Claude session; cache the top of a worktree if it shows.
    // `claude` tells the server a Claude session runs in the worktree, which the clients show instead of waiting for it; `blocked`, that it waits for my answer.
    const res = await api($, 'GET', `/api/sessions?worktree=${encodeURIComponent(worktree)}&claude${blocked.size ? '&blocked' : ''}${query}`);
    if (res.status === 404) return { open: null };
    if (res.status === 200 && Array.isArray(res.body?.threads)) return { open: res.body };
    // A 200 without threads is not claude-reviews answering: it reads as no answer.
    return { error: res.status === 200 ? silent() : res.body?.error ?? silent() };
}

/** Whether Claude answers the thread without changing the code: checked on it, or the last Send of my messages in it was readonly. */
function readonly(open: Session, thread: Thread): boolean {
    const sent = thread.messages.findLast(message => message.author === 'me' && message.review)?.review;
    return !!thread.readonly || !!open.reviews?.some(review => review.review === sent && review.readonly);
}

/** The review message of the last Send, null without one. */
function review(open: Session | null): { body: string; readonly: boolean } | null {
    const last = open?.reviews?.find(review => review.review === open.sends && review.body);
    return last ? { body: last.body, readonly: last.readonly } : null;
}

function seen(open: Session | null): Seen {
    if (!open) return null;
    const waiting = open.threads.filter(thread => thread.status === 'waiting-for-claude');
    return { id: open.id, sends: open.sends, waiting: waiting.length, readonly: waiting.filter(thread => readonly(open, thread)).length, review: review(open) };
}

// ponytail: two Claude sessions in one worktree both wake and both reply; the brief accepts it, as Orca rarely does it.
function apply($: EngineInterface, next: Watch): void {
    watch = next;
    if (!due(watch)) return;
    if (forks(watch)) fork($);
    else submit($);
}

function submit($: EngineInterface): void {
    watch = sending(watch);
    const sent = watch.submitting;
    // A watch started afresh for another worktree meanwhile is not this prompt's.
    const settled = (dropped: boolean) => { if (watch.submitting === sent) apply($, submitted(watch, dropped)); };
    // Never awaited: it resolves only once the session is idle and the prompt opened its turn.
    // The review message rides along until a prompt gave it; a prompt owed for it alone counts no thread.
    const [waiting, readonly] = sent!.owed ? [watch.waiting, watch.readonly] : [0, 0];
    $.prompt.submit({ text: prompt(main.worktree!, waiting, readonly, sent!.review) }).then(result => settled(result.drop !== undefined), () => settled(true));
}

/** Answers in a fork of the Claude session, in the background: a prompt would wait for the end of the turn Claude works on. */
function fork($: EngineInterface): void {
    watch = forking(watch);
    const started = watch.forking!;
    const pin = { worktree: main.worktree, session: started.session };
    const spawned = (result: { agentId?: string; deny?: string }) => {
        // A module registered again meanwhile is not this fork's.
        if (watch.forking !== started) return;
        if (result.agentId) pins.set(result.agentId, pin);
        // A Send of a worktree left meanwhile wakes nobody, as one made before the move.
        watch = result.agentId || pin.worktree === main.worktree ? forked(watch, result.agentId) : { ...watch, forking: null };
        if (result.agentId) return;
        $.ui.log(`claude-reviews: no fork to answer the threads (${result.deny}), they wait for the end of the turn`);
        if (due(watch)) submit($);
    };
    // Run in the worktree it answers for, which the main loop may have left by a write in another one.
    $.agent.spawn({ subagentType: 'fork', description: 'Answer the claude-reviews threads', prompt: forkPrompt(pin.worktree!, watch.waiting, watch.readonly), cwd: pin.worktree })
        .then(spawned, (error: Error) => spawned({ deny: error.message }));
}

/** The call, or a rejection once `ms` passed without an answer: a port may accept and never answer. */
function within<T>($: EngineInterface, ms: number, call: Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => {
        const timer = $.clock.after(ms, () => reject(new Error(`${base} accepts, but does not answer within ${ms} ms`)));
        call.then(value => (timer.cancel(), resolve(value)), error => (timer.cancel(), reject(error)));
    });
}

/** Whether version `a` comes before `b`, both major.minor.patch. */
function older(a: unknown, b: string): boolean {
    const [x, y] = [String(a), b].map(version => version.split('.').map(Number));
    const i = y.findIndex((n, i) => n !== x[i]);
    return i !== -1 && !(x[i] > y[i]);
}

/** The date of the server code beside the mod, read as the server reads its own at its start; 0 when it cannot be read, which no server is older than. */
async function codeDate($: EngineInterface): Promise<number> {
    const newest = `Math.max(...fs.readdirSync('server').map(name => fs.statSync('server/' + name).mtimeMs))`;
    return Number((await $.process.run(['node', '-p', newest], { cwd: $.plugin.root })).stdout) || 0;
}

/** The data directory of this account, where the server writes the endpoint file. */
async function dataDir($: EngineInterface): Promise<string> {
    return `${await $.env.get('XDG_DATA_HOME') || `${await $.env.get('HOME')}/.local/share`}/claude-reviews`;
}

/**
 * The port and token of this account's server, from its endpoint file; null when no server wrote it, when it is corrupt,
 * or when another account listens on its port: a squatter of a dead server's port gets neither a call nor the trust of a prompt.
 */
async function endpoint($: EngineInterface): Promise<{ port: number; token: string } | null> {
    const ep = await $.fs.read(`${await dataDir($)}/endpoint`).then(text => JSON.parse(text)).catch(() => null);
    if (!Number.isInteger(ep?.port) || typeof ep?.token !== 'string') return null;
    return await foreign($, ep.port) ? null : ep;
}

/** Adopts the server the endpoint `ep` names, for every later call. */
function adopt(ep: { port: number; token: string }): void {
    [base, token] = [`http://127.0.0.1:${ep.port}`, ep.token];
}

/**
 * Starts this account's server when its endpoint names no server, an older one, or one of the same version with older code, as in development;
 * a newer one is used as it is, or two Claude sessions would stop each other's server. The server picks its own port and token.
 * ponytail: the date is that of the files, so a fresh checkout of an old commit counts as newer code; compare commits if it bites.
 */
async function serve($: EngineInterface, ep: { port: number; token: string } | null): Promise<void> {
    if (ep) {
        // base and token are already adopted at session.start; snapshot them (a module registered again changes them), and probe health first,
        // synchronously recorded, so a poll running meanwhile does not see this health as its own request.
        const server = base;
        const bearer = token;
        const health = await within($, 2000, $.http.fetch(`${server}/api/health`).catch(() => null));
        if (health) {
            let app;
            try { app = JSON.parse(health.text); } catch {}
            if (app?.app !== 'claude-reviews') throw new Error(`${server} answers, but is not claude-reviews; no server started`);
            const { version } = JSON.parse(await $.fs.read(`${$.plugin.root}/.claude-plugin/plugin.json`));
            // A server from before 0.14.0 gives no date: its code is older.
            if (!older(app.version, version) && !(app.version === version && (app.codeDate ?? 0) < await codeDate($))) return;
            const stopped = await within($, 2000, $.http.fetch(`${server}/api/shutdown`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` }, body: '{}' }));
            if (stopped.status !== 200) throw new Error(`${server} did not stop its version ${app.version}: ${stopped.status}`);
        }
    }
    const data = await dataDir($);
    // umask 077 keeps the data directory and server.log private; nohup and the redirections let the server outlive this Claude session,
    // and setsid takes it out of the session and process group of this Claude session, which a launcher may kill whole once it ends; macOS has no setsid.
    // ponytail: server.log grows without bound; rotate it if it ever gets big.
    await $.process.run(['/bin/sh', '-c', `umask 077; mkdir -p "$2"; trap '' HUP; s=; command -v setsid >/dev/null 2>&1 && s=setsid; $s nohup node "$1" >> "$2/server.log" 2>&1 </dev/null &`,
        'claude-reviews', `${$.plugin.root}/server/main.ts`, data], { cwd: $.plugin.root });
    // A server that fails at once, on an old node or a port taken, would leave every call unanswered without a word.
    const mine = registered;
    for (let probe = 0; probe < 10; probe++) {
        await $.clock.sleep(500);
        const started = await endpoint($);
        // The module registered again since, and starts its own server: this launch must neither probe nor adopt the endpoint it now reads.
        if (registered !== mine) return;
        if (started && await within($, 2000, $.http.fetch(`http://127.0.0.1:${started.port}/api/health`)).then(res => res.status === 200, () => false)) {
            return adopt(started);
        }
    }
    // ponytail: $.fs.read rejects a log over 4 MiB, which then comes without its last lines.
    const tail = await $.fs.read(`${data}/server.log`).then(text => `:\n${text.trimEnd().split('\n').slice(-10).join('\n')}`, () => '');
    throw new Error(`the server did not start within 5 s; see ${data}/server.log${tail}`);
}

/** Calls `write` on the session Claude writes to, or on the open one, opened when there is none; an approved session gives way to a new one, as #5 says. */
async function inSession($: EngineInterface, at: Place, write: (session: string) => Promise<{ status: number; body: any }>): Promise<{ status: number; body: any }> {
    const once = async () => {
        if (!at.session) {
            const opened = await api($, 'POST', '/api/sessions', { worktree: at.worktree });
            if (opened.status !== 200) return opened;
            at.session = opened.body.id as string;
        }
        return write(at.session);
    };
    const res = await once();
    if (res.body.error !== 'session approved') return res;
    at.session = undefined;
    return once();
}

async function openThread($: EngineInterface, at: Place, input: { file: string; side: string; lines?: number[]; body: string }): Promise<{ result: string } | { deny: string }> {
    const res = await inSession($, at, session => api($, 'POST', `/api/sessions/${session}/threads`, {
        author: 'claude', path: input.file, side: input.side, start: input.lines?.[0] ?? 0, end: input.lines?.at(-1) ?? 0, body: input.body,
    }));
    return res.status === 200 ? { result: `Opened thread ${res.body.threads.at(-1).id}` } : { deny: res.body.error };
}

/** Where to open the review, phpstorm, vscode or browser: `arg`, else the user's answer, '' when dismissed or none of them; the browser without a question when no IDE is found. */
async function place($: EngineInterface, arg: string): Promise<string> {
    if (arg) return arg === 'phpstorm' || arg === 'vscode' ? arg : 'browser';
    const ides = [await phpstorm($) && 'PhpStorm', await vscode($) && 'VS Code'].filter(name => name);
    if (!ides.length) return 'browser';
    // A label, or the text typed under Other, in any case.
    const answer = (await $.ui.ask('Where to open the review?', { options: [...ides, 'Browser'], header: 'Review' }).catch(() => '')).toLowerCase().replace(/\s/g, '');
    return ['phpstorm', 'vscode', 'browser'].includes(answer) ? answer : '';
}

/** Opens the session of the worktree of `at` in `where`, nowhere when empty: the text that gives its URL, or the error of the server. */
async function open($: EngineInterface, at: Place, where: string): Promise<{ text: string; error?: undefined } | { error: string; text?: undefined }> {
    const opened = await api($, 'POST', '/api/sessions', { worktree: at.worktree });
    if (opened.status !== 200) return { error: opened.body.error };
    const session = at.session = opened.body.id as string;
    // The token lets the browser authenticate; it rides in the fragment, which no request carries, and the UI drops it from the address bar.
    const url = `${base}/s/${session}#token=${token}`;
    const ide = where === 'phpstorm' ? { name: 'PhpStorm', launcher: await phpstorm($) } : where === 'vscode' ? { name: 'VS Code', launcher: await vscode($) } : undefined;
    if (ide?.launcher) {
        // The request first: the IDE shows the review at its first poll, even in a project the launcher is opening.
        const shown = await api($, 'POST', `/api/sessions/${session}/show`, {});
        if (shown.status !== 200) return { error: shown.body.error };
        await detach($, [ide.launcher, at.worktree!]);
        return { text: `claude-reviews: opened in ${ide.name}, ${url}` };
    }
    // Over SSH no browser runs on this machine, and a launcher's argv would show the token to every account (/proc/<pid>/cmdline, ps): the URL is only printed.
    const ssh = !!(await $.env.get('SSH_CONNECTION') || await $.env.get('SSH_CLIENT') || await $.env.get('SSH_TTY'));
    // The browser, also for an IDE without its launcher.
    if (!ssh && where) await detach($, ['/bin/sh', '-c', 'if command -v xdg-open >/dev/null 2>&1; then xdg-open "$1"; else open "$1"; fi', 'claude-reviews', url]);
    return { text: ide ? `claude-reviews: ${ide.name} launcher not found, opened in the browser, ${url}` : `claude-reviews: ${url}` };
}

/** A diff hunk as unified diff text, as the model reads diffs; null for an Anchor out of the diff. */
function excerpt(hunk: { header: string; lines: { type: 'context' | 'add' | 'del' | 'note'; text: string }[] } | null): string | null {
    return hunk && [hunk.header, ...hunk.lines.map(line => ({ context: ' ', add: '+', del: '-', note: '\\ ' })[line.type] + line.text)].join('\n');
}

/** The session of the worktree /guided-review opens, once the worktree is picked, or the text that says why there is none. */
async function reviewed($: EngineInterface): Promise<{ text: string } | { at: Place; session: string }> {
    await follow($);
    // Claude may have moved the mod to another worktree of the repository than the session's, without being asked to.
    const own = main.worktree && (await top($, root!))?.top;
    if (own && own !== main.worktree && !picked) {
        const options = [own, main.worktree!];
        const chosen = (await $.ui.ask('Which worktree to review?', { options, header: 'Review' }).catch(() => '')).trim();
        const next = options.find(option => option === chosen);
        if (!next) return { text: 'claude-reviews: no worktree chosen' };
        // The poll, the tools and the wake follow the worktree opened, or its review would say no Claude session runs there.
        enter(await top($, next));
        picked = true;
    }
    const at = main;
    const opened = await api($, 'POST', '/api/sessions', { worktree: at.worktree });
    if (opened.status !== 200) return { text: `claude-reviews: ${opened.body.error}` };
    const session = at.session = opened.body.id as string;
    return { at, session };
}

/**
 * Submits the prompt of a command the user typed, with its consent: a turn of theirs. A host that gives the command no consent, the chat of Orca or the SDK,
 * which sends it from another program, refuses a submit while the command's hook holds the turn: it then goes once the hook returned, as a prompt of the mod.
 */
function typed($: EngineInterface, text: string, consent: string): ReturnType<EngineInterface['prompt']['submit']> {
    return $.prompt.submit({ text, consent }).catch(() => new Promise((resolve, reject) => {
        $.clock.after(0, () => { $.prompt.submit({ text }).then(resolve, reject); });
    }));
}

/** /guided-review out of any worktree: Claude names the worktree with open_review, which then answers the guide prompt. */
async function pick($: EngineInterface): Promise<{ text: string }> {
    const launcher = await phpstorm($);
    if (!launcher) return { text: 'claude-reviews: PhpStorm not found: only PhpStorm shows the guide' };
    picking = { launcher, entered: false };
    const failed = (why: string) => {
        picking = undefined;
        $.ui.log(`claude-reviews: no guide asked: ${why}`);
    };
    // Never awaited, with the consent of the typed command, as the prompt of /review-local.
    typed($, pickPrompt(), 'Typed /guided-review').then(result => { if (result.drop !== undefined) failed(result.drop); }, error => failed(error.message));
    return { text: 'claude-reviews: Claude picks the worktree and writes its guide; PhpStorm opens once it is written' };
}

/**
 * The poll of a Claude session out of any worktree: a Send that leaves threads waiting where no Claude session runs wakes it once, to start one there.
 * It reads without `&claude`: it is no Claude session of the worktree. A Send seen while one runs there waits for its end.
 */
async function relieve($: EngineInterface): Promise<void> {
    for (const worktree of relieving.keys()) {
        const before = relieving.get(worktree);
        const res = await api($, 'GET', `/api/sessions?worktree=${encodeURIComponent(worktree)}`);
        // No open review any longer, approved or its worktree gone: a later open_review watches it again; one during this read replaced the entry, and keeps it.
        if (res.status === 404 && relieving.get(worktree) === before) relieving.delete(worktree);
        if (res.status !== 200 || !Array.isArray(res.body?.threads)) continue;
        const open: Session & { claudeSession: boolean } = res.body;
        const waiting = open.threads.filter(thread => thread.status === 'waiting-for-claude').length;
        // Read after the call: a poll that overlaps this one may have handled the Send, or dropped the worktree, meanwhile.
        const handled = relieving.get(worktree);
        if (!handled) continue;
        // The worker polled: a Send after its end wakes Claude at once.
        if (open.claudeSession) delete handled.starting;
        // The worker asked for reads every thread waiting at its first prompt, a Send made meanwhile included.
        // ponytail: 2 min for the bot's turn, Orca and the worker's start; a worker slower than that gets a second one beside it.
        if (!waiting || open.claudeSession || Date.now() < (handled.starting ?? 0) || (handled.session === open.id && open.sends <= handled.sends)) continue;
        relieving.set(worktree, { session: open.id, sends: open.sends, starting: Date.now() + 120_000 });
        // ponytail: a prompt dropped or refused is not submitted again; the next Send wakes Claude again.
        void $.prompt.submit({ text: reliefPrompt(worktree, waiting) }).catch(() => {});
    }
}

/**
 * Out of any worktree, watches the worktree opened, from no Send handled: threads already waiting there wake Claude at the next poll.
 * A copy replaces an entry already there, so that a poll that read it before this open_review and got a 404 leaves it.
 */
function relief(worktree: string): void {
    if (root === undefined) relieving.set(worktree, { ...relieving.get(worktree) ?? { sends: 0 } });
}

/** open_review after pick(): the session of the worktree, where write_guide then writes, PhpStorm to open once the guide is written, and the guide prompt as the answer. */
async function guide($: EngineInterface, found: { top: string; common: string }): Promise<{ result: string } | { deny: string }> {
    const { launcher } = picking!;
    picking = undefined;
    enter(found);
    relief(found.top);
    const opened = await api($, 'POST', '/api/sessions', { worktree: found.top });
    if (opened.status !== 200) return { deny: opened.body.error };
    const session = main.session = opened.body.id as string;
    const tree = await api($, 'GET', `/api/sessions/${session}/tree`);
    if (tree.status !== 200) return { deny: tree.body.error };
    // Entered: the end of this turn opens PhpStorm, guide or not.
    guided = { session, worktree: found.top, launcher, entered: true };
    return { result: guidePrompt(found.top, tree.body.base) };
}

// ponytail: the matchers spell the plugin's name, local-reviews; renaming the plugin means renaming them.
export const register: Register = on => {
    // Each register starts afresh, as a reloaded module does: the node tests register it several times.
    [base, token, root, main, pins, common, shell, watch, greeted, guiding, guided, shown, uid, blocked, opening, picked, picking] = ['', '', undefined, { worktree: undefined, session: undefined }, new Map(), undefined, '', start, false, '', undefined, undefined, undefined, new Set(), undefined, false, undefined];
    [starting, failedAt, reported, relieving] = [undefined, -Infinity, undefined, new Map()];
    registered++;

    // Registered first, so that it holds every tool call, this mod's own included: a call that waited for my answer ends with it, run or refused.
    // ponytail: any call ending in a loop ends that loop's wait, even one that ran beside the call still asking; key the wait by call if parallel asks show.
    // It also follows the worktree Claude works in, once the call ran: a subagent's leads nowhere, one with a worktree of its own (isolation: worktree) writes where no review looks.
    on('tool.call', async ($, e, next) => {
        const loop = e.agentId ?? '';
        if (e.tool === 'AskUserQuestion') blocked.add(loop);
        let result;
        try {
            result = await next(e);
        } finally {
            blocked.delete(loop);
        }
        if (root !== undefined && e.agentId === undefined && result.deny === undefined) await moved($, e, !!result.isError);
        return result;
    });

    // Fires as the dialog opens; its next resolves once the settings hooks beneath answered, not the person.
    on('classic.PermissionRequest', async ($, e, next) => {
        const loop = e.agent_id ?? '';
        blocked.add(loop);
        const result = await next(e);
        // A settings hook that answers opens no dialog.
        if (result.decision) blocked.delete(loop);
        return result;
    });

    // Out of any worktree, as an Orca bot in its folder, the mod opens reviews and writes guides, and answers no thread: the Claude session of the worktree does,
    // which the mod asks Claude to start when a Send finds none there.
    // ponytail: a Claude session that starts out of a worktree stays so, even once /cd takes it into one.
    on('session.start', async ($, e, next) => {
        enter(await top($, e.cwd));
        const away = !main.worktree;
        for (const tool of TOOLS) if (!away || AWAY.includes(tool.name)) await $.tool.register({ ...tool, isDeferred: false });
        await $.command.register({ name: 'review-local', description: 'Opens the claude-reviews session of this worktree in PhpStorm, VS Code or the browser: phpstorm, vscode, browser, or a question', immediate: true });
        await $.command.register({ name: 'guided-review', description: 'Has Claude write the guide of the claude-reviews session of this worktree, then opens it in PhpStorm', immediate: true });
        if (away) {
            $.clock.every(2000, () => relieve($));
            return next(e);
        }
        [root, shell] = [e.cwd, e.cwd];
        // The endpoint file, if a server already wrote it, so the poll and the first prompt have a server to call before serve() returns.
        const ep = await endpoint($);
        if (ep) adopt(ep);
        // Not awaited: a poll before the server is ready fails, and leaves the watch as it is.
        void revive($, ep);
        // ponytail: an interval the engine ends (a refused period) is not armed again; re-arm at turn.complete if wakes go missing.
        $.clock.every(2000, async () => {
            await follow($);
            const found = await find($, main.worktree);
            if ('open' in found) apply($, look(watch, seen(found.open)));
            if (status(watch) !== shown) $.ui.status(shown = status(watch));
        });
        return next(e);
    });

    // The first prompt carries the threads waiting, as context: prompt.context would reach subagents too,
    // and cc-plugin-sec-default passes it by on Team and Enterprise accounts.
    on('prompt.submit', async ($, e, next) => {
        await follow($);
        const asked = picking;
        if (asked && e.text === pickPrompt()) {
            const result = await next(e);
            if (result.drop === undefined) asked.entered = true;
            return result;
        }
        // The prompt of /review-local carries no thread: those of the worktree it opens wait for the next prompt.
        if (root === undefined || !main.worktree || e.text === opening) return next(e);
        // The guide prompt carries no thread: as a typed prompt, the first prompt it may be still adds those waiting.
        const ours = e.origin.kind === 'plugin' && e.origin.name === $.plugin.name && e.text !== guiding;
        if (ours) greeted = true;
        else apply($, resumed(watch));
        const counted = !greeted && !e.isMeta && !e.command;
        // ponytail: a /clear starts a conversation that gets no count; reset greeted at session.end if it matters.
        // ponytail: while the server does not answer, each prompt waits for it, up to 2 s, and up to 5 s more for the start of a server, once per 30 s; stop asking after a few if it shows.
        // ponytail: the review message of the last Send comes again in a Claude session that already answered it; keep its delivery on the server if it shows.
        const at = main;
        const found = counted ? await find($, at.worktree) : undefined;
        const first = found && 'open' in found && seen(found.open);
        const context = first && (first.waiting || first.review);
        const result = await next(context ? { ...e, context: [...(e.context ?? []), prompt(at.worktree!, first.waiting, first.readonly, first.review)] } : e);
        // A count the server could not give waits for the next prompt.
        if (result.drop === undefined && found && 'open' in found) greeted = true;
        if (result.drop === undefined && context && main === at) watch = greet(watch, first);
        // The guide turn opens PhpStorm at its end, guide or not; a guide prompt dropped, at once.
        // ponytail: the guide prompt is known by its text; a typed prompt of the same text counts as it.
        if (guided && e.text === guiding) {
            if (result.drop !== undefined) await storm($);
            else guided.entered = true;
        }
        return result;
    });

    on('turn.start', ($, e, next) => {
        // Outside a worktree too: the turn goes on in the worktree the main loop enters.
        if (e.agentId === undefined) apply($, turnStarted(watch));
        return next(e);
    });

    on('turn.complete', async ($, e, next) => {
        // A fork's end, even once the main loop left every worktree: it holds the next fork until then.
        if (e.agentId !== undefined) {
            if (e.agentId === watch.forking?.agent) {
                const done = forkEnded(watch, e.reason === 'answer');
                // A Send held while the fork ran goes to a fork again, or to a prompt once Claude is idle.
                apply($, done.watch);
                if (done.session) void api($, 'POST', `/api/sessions/${done.session}/turn-complete`, {});
            }
            return next(e);
        }
        watch = idle(watch, e.reason === 'answer');
        if (guided?.entered) await storm($);
        // A turn of the pick prompt that ended without open_review, Esc or a question asked in plain text, asks for no guide any longer.
        if (picking?.entered) picking = undefined;
        if (root === undefined || !main.worktree) return next(e);
        // A turn interrupted (Esc) or ended on an error is not relaunched.
        if (e.reason === 'answer') {
            const found = await find($, main.worktree);
            if ('open' in found) apply($, turnEnded(watch, seen(found.open)));
        }
        // Spent even by a turn interrupted or ended on an error, which notifies nothing: Claude may not have replied.
        const done = notified(watch);
        watch = done.watch;
        // Not awaited: the server notifies on its own time.
        if (done.session && e.reason === 'answer') void api($, 'POST', `/api/sessions/${done.session}/turn-complete`, {});
        return next(e);
    });

    on('tool.call', { tool: 'mcp__local-reviews__list_open_threads' }, async ($, e) => {
        await follow($);
        const at = here(e);
        // Placed on the base of the session and the working tree: an Outdated thread comes with its original diff excerpt instead.
        const found = await find($, at.worktree, '&reanchor');
        if ('error' in found) return { deny: found.error };
        const { open } = found;
        at.session = open?.id;
        const threads = (open?.threads ?? []).filter(thread => thread.status === 'waiting-for-claude' || thread.status === 'open');
        // The review message goes to the main conversation once: neither a fork nor another subagent answers it.
        const given = at === main && e.agentId === undefined && open && watch.session === open.id ? watch.review : null;
        if (given) watch = delivered(watch);
        // A tool of a mod answers text: the model reads the threads as JSON.
        return {
            result: JSON.stringify({
                worktree: at.worktree ?? null,
                base: open?.reanchoredOn?.base ?? null,
                review: given,
                threads: threads.map(thread => {
                    const { id, status, anchor, at, messages } = thread;
                    return {
                        id, status, readonly: readonly(open!, thread), outdated: !at, file: anchor.path, side: anchor.side, start: (at ?? anchor).start, end: (at ?? anchor).end, lines: anchor.lines,
                        ...(!at && { hunk: excerpt(anchor.hunk) }),
                        messages: messages.filter(message => message.date).map(({ author, body, date }) => ({ author, body, date })),
                    };
                }),
            }, null, 2),
        };
    });

    on('tool.call', { tool: 'mcp__local-reviews__reply_to_thread' }, async ($, e: any) => {
        if (!Number.isInteger(e.id) || e.id < 1) return { deny: 'id must be a positive integer, the id of a thread from list_open_threads' };
        await follow($);
        const at = here(e);
        if (!at.session) {
            const found = await find($, at.worktree);
            if ('error' in found) return { deny: found.error };
            at.session = found.open?.id;
        }
        if (!at.session) return { deny: 'No open claude-reviews session for this worktree' };
        const replied = at.session;
        const res = await api($, 'POST', `/api/sessions/${replied}/threads/${e.id}/messages`, { author: 'claude', body: e.body });
        // An approved session will never wait for Claude again; another session the mod watches is left alone.
        if (res.body.error === 'session approved' && watch.session === replied) apply($, look(watch, null));
        return res.status === 200 ? { result: `Replied in thread ${e.id}` } : { deny: res.body.error };
    });

    on('tool.call', { tool: 'mcp__local-reviews__open_thread' }, async ($, e: any) => {
        await follow($);
        return openThread($, here(e), e);
    });

    on('tool.call', { tool: 'mcp__local-reviews__write_guide' }, async ($, e: any) => {
        await follow($);
        const res = await inSession($, here(e), session => api($, 'POST', `/api/sessions/${session}/guide`, { intent: e.intent, diagram: e.diagram, chapters: e.chapters }));
        if (res.status !== 200) return { deny: res.body.error };
        const { on: stamp, chapters } = res.body.guide;
        const placed = new Set(chapters.flatMap((chapter: any) => chapter.files.map((file: any) => file.path)));
        // The diff the server checked the guide on, cached there.
        const shown = await api($, 'GET', `/api/sessions/${res.body.id}/diff?base=${stamp.base}&tree=${stamp.tree}`);
        const left: string[] | null = shown.status === 200 ? shown.body.files.map((file: any) => file.path).filter((path: string) => !placed.has(path)) : null;
        const files = left ? `, ${placed.size} of ${placed.size + left.length} files.${left.length ? ` Not placed: ${left.join(', ')}` : ''}` : '.';
        await storm($);
        return { result: `Written on ${stamp.ref} (${stamp.base.slice(0, 7)}). ${chapters.length} chapter${chapters.length === 1 ? '' : 's'}${files}` };
    });

    on('command.run', { command: 'guided-review' }, async $ => {
        if (root === undefined) return pick($);
        const review = await reviewed($);
        if ('text' in review) return review;
        const launcher = await phpstorm($);
        if (!launcher) return { text: 'claude-reviews: PhpStorm not found: only PhpStorm shows the guide' };
        // The base the diff of the guide starts from, named in the prompt so Claude needs no tool to read it.
        const tree = await api($, 'GET', `/api/sessions/${review.session}/tree`);
        if (tree.status !== 200) return { text: `claude-reviews: ${tree.body.error}` };
        guided = { session: review.session, worktree: review.at.worktree!, launcher, entered: false };
        // Never awaited: the prompt opens its turn once Claude is idle; dropped by an Esc, /guided-review is typed again.
        // The consent of the typed command: without it, the host refuses a submit from a command.run hook, which holds the turn.
        void typed($, guiding = guidePrompt(review.at.worktree!, tree.body.base), 'Typed /guided-review')
            .catch(async error => { $.ui.log(`claude-reviews: the guide prompt was not submitted: ${error.message}`); await storm($); });
        return { text: 'claude-reviews: Claude writes the guide; PhpStorm opens once it is written' };
    });

    on('tool.call', { tool: 'mcp__local-reviews__open_review' }, async ($, e: any) => {
        if (e.agentId !== undefined) return { deny: 'Only the main conversation opens a review' };
        if (typeof e.worktree !== 'string' || !e.worktree.startsWith('/')) return { deny: 'worktree must be the absolute path of a worktree' };
        await follow($);
        const found = await top($, e.worktree);
        if (!found) return { deny: `${e.worktree} is not in a git worktree` };
        if (picking) return guide($, found);
        const where = await place($, e.where ?? '');
        if (!where) return { deny: 'The user dismissed the question: nothing opened' };
        // The poll, the tools and the wake follow the worktree opened, or its review would say no Claude session runs there.
        enter(found);
        relief(found.top);
        // Opened on purpose: /guided-review does not ask about it again.
        picked = true;
        const { error, text } = await open($, main, where);
        if (error) return { deny: error };
        // The URL carries the token: for the user, not for the model.
        $.ui.log(text!);
        return { result: `Opened the review of ${found.top}` };
    });

    on('command.run', { command: 'review-local' }, async ($, e) => {
        await follow($);
        const where = await place($, e.args.trim().toLowerCase());
        const all = await worktrees($);
        if (root !== undefined && all.length < 2) {
            const { error, text } = await open($, main, where);
            return { text: text ?? `claude-reviews: ${error}` };
        }
        if (!where) return { text: 'claude-reviews: nothing opened' };
        // Never awaited: the prompt opens its turn once Claude is idle. The consent of the typed command: without it, the host refuses a submit from a command.run hook.
        // ponytail: no review opens while Claude cannot answer (offline, usage limit); take a path as an argument if it shows.
        const failed = (why: string) => $.ui.log(`claude-reviews: the review was not opened: ${why}`);
        typed($, opening = openPrompt(where, all), 'Typed /review-local').then(result => { if (result.drop !== undefined) failed(result.drop); }, error => failed(error.message));
        return { text: 'claude-reviews: Claude opens the review of the worktree this conversation is about' };
    });
};
