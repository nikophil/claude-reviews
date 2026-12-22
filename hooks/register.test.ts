import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, mock, test } from 'node:test';
import { dataHome, git, removeRepos, repo, vanish, worktree, write } from '../server/fixture.ts';
import { notification, start } from '../server/main.ts';
import { register } from './register.ts';
import { forkPrompt, guidePrompt, openPrompt, pickPrompt, prompt, reliefPrompt } from './watch.ts';

dataHome();
const ROOT = join(import.meta.dirname, '..');
let server: Server;
let port: number;
/** The notifications the server ran, instead of showing them. */
const notified: string[][] = [];
before(async () => {
    server = await start(0, argv => notified.push(argv));
    port = (server.address() as AddressInfo).port;
});
after(() => {
    server.close();
    removeRepos();
});

async function api(method: string, path: string, body?: unknown): Promise<any> {
    const auth = { authorization: `Bearer ${(server as unknown as { token: string }).token}` };
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method, headers: body === undefined ? auth : { ...auth, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return res.json();
}

/**
 * The mod under a stand-in for Claude Code: its hooks, and a `$` that answers from the real server and real git,
 * records what reaches the host (prompts, commands, log lines), and fires the poll only when the test says so.
 */
/**
 * `serverPort`, the port the harness writes into the endpoint file for the mod to find; `launcher` and `code`, the PhpStorm and VS Code launchers the mod finds, none by default;
 * `choice`, the answer to its question, none for a dismissed one; `down`, whether the server fails from the start;
 * `env`, variables the mod reads instead of this process's (SSH_* left out unless given); `uid` and `procNet`, what `id -u` and `cat /proc/net/tcp…` print, empty by default
 * (an unknown owner, trusted); `endpointText`, the endpoint file written instead of the one naming `serverPort`; `sleep`, what $.clock.sleep waits for, nothing by default;
 * `launched`, what the launch of a server does instead of starting one, nothing by default; `dated`, whether the mod can read the date of its own server code, not by default;
 * `host`, whether the host gives a typed command no consent, as the chat of Orca and the SDK, not by default.
 */
async function mod(cwd: string, { serverPort = port as number | string, launcher = '', code = '', choice = undefined as string | undefined, down = false, env = {} as Record<string, string>, uid = '', procNet = '', endpointText = undefined as string | undefined, sleep = async () => {}, launched = () => {}, dated = false, host = false } = {}) {
    let proc = procNet;
    const hooks: { event: string; matcher: Record<string, string>; hook: Function }[] = [];
    const on = (event: string, matcher: any, hook?: Function) => {
        hooks.push(hook ? { event, matcher, hook } : { event, matcher: {}, hook: matcher });
        return { catch() {} };
    };
    register(on as any, {} as any);
    const seen = {
        asked: [] as string[], fetched: [] as string[], submitted: [] as string[], appended: 0, run: [] as string[][], cwd: [] as (string | undefined)[], log: [] as string[], polls: [] as Function[], options: [] as string[][],
        status: [] as (string | undefined)[], spawned: [] as any[], tools: [] as { name: string; description: string; inputSchema: any }[],
    };
    let answer: object = {};
    let spawned: object = { model: 'opus', agentId: 'fork-1' };
    let root = cwd;
    let shell = cwd;
    let commanding = false;
    let stalled: { match: string; reached: () => void; until: Promise<void> } | undefined;
    const $ = {
        plugin: { name: 'local-reviews', root: ROOT },
        // A run of the tests over SSH must not change what the mod does.
        env: { get: async (name: string) => name in env ? env[name] : name.startsWith('SSH_') ? undefined : process.env[name] },
        fs: { read: (path: string) => readFile(path, 'utf8') },
        http: {
            fetch: async (url: string, init?: any) => {
                seen.fetched.push(`${init?.method ?? 'GET'} ${new URL(url).pathname}`);
                if (down) return { status: 500, ok: false, headers: {}, text: '{"error":"down"}' };
                const res = await fetch(url, init);
                const text = await res.text();
                const { pathname, search } = new URL(url);
                const held = stalled && `${init?.method ?? 'GET'} ${pathname}${search}`.startsWith(stalled.match) ? stalled : undefined;
                if (held) {
                    stalled = undefined;
                    held.reached();
                    await held.until;
                }
                return { status: res.status, ok: res.ok, headers: {}, text };
            },
        },
        process: {
            run: async (argv: string[], init?: { cwd?: string }) => {
                seen.run.push(argv);
                seen.cwd.push(init?.cwd);
                if (argv[0] === 'id') return { exitCode: 0, stdout: uid && `${uid}\n`, stderr: '' };
                if (argv[0] === 'cat') return { exitCode: 0, stdout: proc, stderr: '' };
                if (argv[3] === 'phpstorm-launcher') return { exitCode: 0, stdout: launcher && `${launcher}\n`, stderr: '' };
                if (argv[3] === 'vscode-launcher') return { exitCode: 0, stdout: code && `${code}\n`, stderr: '' };
                if (argv.at(-2) === `${ROOT}/server/main.ts`) launched();
                if (argv[0] !== 'git' && !(dated && argv[0] === 'node')) return { exitCode: 0, stdout: '', stderr: '' };
                const git = spawnSync(argv[0], argv.slice(1), { cwd: init?.cwd ?? cwd, encoding: 'utf8' });
                return { exitCode: git.status, stdout: git.stdout, stderr: git.stderr };
            },
        },
        clock: {
            every: (_: number, poll: Function) => (seen.polls.push(poll), { cancel() {} }),
            after: (ms: number, fn: () => void) => { const timer = setTimeout(fn, ms); return { cancel: () => clearTimeout(timer) }; },
            sleep: () => sleep(),
        },
        agent: { spawn: async (input: object) => (seen.spawned.push(input), spawned) },
        prompt: {
            // As the host: a command.run hook holds the turn, which a submit without consent would wait on.
            submit: async ({ text, consent }: { text: string; consent?: string }) => {
                if (commanding && (!consent || host)) throw new Error('it would wait on the turn this hook is holding');
                seen.submitted.push(text);
                return { text, ...await answer };
            },
        },
        session: { append: async () => { seen.appended++; }, root: async () => root, cwd: async () => shell },
        tool: { register: async (tool: { name: string; description: string; inputSchema: any }) => (seen.tools.push(tool), { tool: `mcp__local-reviews__${tool.name}` }) },
        command: { register: async ({ name }: { name: string }) => ({ command: name }) },
        ui: {
            log: (text: string) => seen.log.push(text),
            status: (text: string | undefined) => seen.status.push(text),
            ask: async (question: string, { options }: { options: string[] }) => {
                seen.asked.push(question);
                seen.options.push(options);
                if (choice === undefined) throw new Error('dismissed');
                return choice;
            },
        },
    };
    const engine: Record<string, (e: any) => unknown> = {
        'session.start': e => ({ cwd: e.cwd }),
        'prompt.context': e => ({ blocks: e.blocks }),
        'prompt.submit': e => ({ text: e.text, context: e.context }),
        'turn.start': e => ({ turnId: e.turnId }),
        'turn.complete': () => ({ text: '' }),
        'tool.call': () => ({ result: '' }),
        'classic.PermissionRequest': () => ({}),
    };
    /** Runs the matching hooks in their order of registration, each `next` the hooks beneath it, then the engine. */
    async function fire(event: string, e: any): Promise<any> {
        const found = hooks.filter(h => h.event === event && Object.entries(h.matcher).every(([key, value]) => e[key] === value));
        const run = async (i: number, input: any): Promise<any> => i < found.length ? found[i].hook($, input, (next: any) => run(i + 1, next)) : engine[event](input);
        commanding = event === 'command.run';
        try {
            return await run(0, e);
        } finally {
            commanding = false;
        }
    }
    const settle = () => new Promise(resolve => setTimeout(resolve, 20));
    // The server writes this file; here the harness stands in for it, pointing the mod at the test server (or the port under test).
    mkdirSync(DATA, { recursive: true });
    writeFileSync(join(DATA, 'endpoint'), endpointText ?? JSON.stringify({ port: serverPort, token: (server as unknown as { token: string }).token }));
    await fire('session.start', { cwd, surface: null, isInteractive: false });
    return {
        seen, fire, settle,
        /** What the engine answers beneath the hooks, by event: a test makes a tool call wait for the person. */
        engine,
        /** How the engine answers the next prompts: entered, or `{ drop }`, or once a promise settles. */
        answer: (value: object) => { answer = value; },
        /** How the engine answers the next spawns: `{ model, agentId }`, or `{ deny }`. */
        spawn: (value: object) => { spawned = value; },
        /** Whether every request to the server fails with a 500. */
        down: (value: boolean) => { down = value; },
        /** Moves the session's root, as /cd or EnterWorktree do. */
        move: (dir: string) => { root = dir; },
        /** Moves the shell's directory, as a cd the shell keeps does. */
        cd: (dir: string) => { shell = dir; },
        /** What `cat /proc/net/tcp…` prints from now on: another account may take a port. */
        hold: (text: string) => { proc = text; },
        poll: async () => { for (const poll of seen.polls) await poll(); await settle(); },
        /** Holds the answer of the next request whose `METHOD path?query` starts with `match`: `answered` once the server answered it, which reaches the mod at `release()`. */
        stall: (match: string) => {
            let release!: () => void;
            let reached!: () => void;
            const until = new Promise<void>(resolve => { release = resolve; });
            const answered = new Promise<void>(resolve => { reached = resolve; });
            stalled = { match, reached, until };
            return { answered, release };
        },
        tool: (name: string, input: object = {}) => fire('tool.call', { tool: `mcp__local-reviews__${name}`, ...input }),
    };
}

/** A worktree, a repository of its own unless given, with an open session, and a thread Waiting for Claude per message of mine in `waiting`. */
async function session(waiting: string[] = ['Why?'], dir = repo({ 'a.txt': 'one\ntwo\nthree\n' })): Promise<{ dir: string; id: string }> {
    write(dir, { 'a.txt': 'one\n2\nthree\n' });
    const { id } = await api('POST', '/api/sessions', { worktree: dir });
    const shown = await api('GET', `/api/sessions/${id}/diff`);
    for (const body of waiting) await api('POST', `/api/sessions/${id}/threads`, { author: 'me', base: shown.base, tree: shown.tree, path: 'a.txt', side: 'new', start: 2, end: 2, body });
    if (waiting.length) await api('POST', `/api/sessions/${id}/send`, { tree: shown.tree });
    return { dir, id };
}

async function send(id: string, body: string): Promise<void> {
    const shown = await api('GET', `/api/sessions/${id}/diff`);
    await api('POST', `/api/sessions/${id}/threads`, { author: 'me', base: shown.base, tree: shown.tree, path: 'a.txt', side: 'new', start: 1, end: 1, body });
    await api('POST', `/api/sessions/${id}/send`, { tree: shown.tree });
}

test('a Send seen while Claude is idle calls $.prompt.submit with the text of #12, without $.session.append', async () => {
    const { dir, id } = await session([]);
    const claude = await mod(dir);
    await claude.poll();

    await send(id, 'And this?');
    await claude.poll();

    assert.deepEqual(claude.seen.submitted, [prompt(dir, 1)]);
    assert.equal(prompt(dir, 1), `claude-reviews: 1 thread is waiting for you in the worktree ${dir}. Read them with list_open_threads, reply in each with reply_to_thread, and change the code when a thread asks for it.`);
    assert.equal(claude.seen.appended, 0);
});

test('a Send seen while Claude works on a turn of its own spawns one fork in the background, which answers instead of a prompt or a relaunch, and calls turn-complete at its end', async () => {
    const { dir, id } = await session([]);
    const claude = await mod(dir);
    const calls = () => claude.seen.fetched.filter(call => call === `POST /api/sessions/${id}/turn-complete`).length;
    await claude.poll();
    await claude.fire('turn.start', { text: 'work', turnId: 't1' });

    await send(id, 'And this?');
    await claude.poll();
    await claude.poll();

    assert.deepEqual(claude.seen.spawned, [{ subagentType: 'fork', description: 'Answer the claude-reviews threads', prompt: forkPrompt(dir, 1), cwd: dir }]);
    assert.deepEqual(claude.seen.submitted, []);
    assert.equal(claude.seen.status.at(-1), 'claude-reviews · 1 thread waiting for Claude · a fork answers in the background');
    assert.match(forkPrompt(dir, 1), /^claude-reviews: 1 thread is waiting for you in the worktree /);
    assert.match(forkPrompt(dir, 1), /main conversation keeps working in this same worktree/);

    await claude.fire('turn.complete', { reason: 'answer', answer: '', turnId: 't1' });
    await claude.settle();
    assert.deepEqual(claude.seen.submitted, [], 'the main loop is not relaunched for the threads of the fork');
    assert.equal(calls(), 0);

    await claude.fire('tool.call', { tool: 'mcp__local-reviews__reply_to_thread', id: 1, body: 'Because', agentId: 'fork-1' });
    await claude.fire('turn.complete', { reason: 'answer', answer: 'Done', turnId: 'f', agentId: 'fork-1' });
    await claude.settle();
    assert.equal(calls(), 1);
    assert.deepEqual(notified.at(-1), notification('Claude replied in 1 thread'));
});

test('after EnterWorktree in the middle of a turn, a Send in the new worktree still goes to a fork, as long as that turn runs', async () => {
    const first = await session([]);
    const second = await session([]);
    const claude = await mod(first.dir);
    await claude.poll();
    await claude.fire('turn.start', { text: 'work', turnId: 't1' });

    claude.move(second.dir);
    await claude.poll();
    await send(second.id, 'And this?');
    await claude.poll();

    assert.equal(claude.seen.spawned.length, 1);
    assert.deepEqual(claude.seen.submitted, []);
});

test('a fork the engine denies leaves the Send to a prompt, as when Claude is idle', async () => {
    const { dir, id } = await session([]);
    const claude = await mod(dir);
    claude.spawn({ deny: 'no background tasks' });
    await claude.poll();
    await claude.fire('turn.start', { text: 'work', turnId: 't1' });

    await send(id, 'And this?');
    await claude.poll();

    assert.equal(claude.seen.spawned.length, 1);
    assert.deepEqual(claude.seen.submitted, [prompt(dir, 1)]);
});

test('the poll of the mod tells the server that a Claude session runs in the worktree', async () => {
    const { dir, id } = await session([]);
    const claude = await mod(dir);

    await claude.poll();

    assert.equal((await api('GET', `/api/sessions/${id}`)).claudeSession, true);
});

/** A tool call the engine holds until `end()`, as it holds one on a dialog the person answers. */
function held(claude: Awaited<ReturnType<typeof mod>>, e: object): { end: () => Promise<unknown> } {
    let resolve!: (value: object) => void;
    claude.engine['tool.call'] = () => new Promise(r => { resolve = r; });
    const call = claude.fire('tool.call', e);
    claude.engine['tool.call'] = () => ({ result: '' });
    return { end: () => (resolve({ result: '' }), call) };
}

const blocked = async (id: string) => (await api('GET', `/api/sessions/${id}`)).claudeBlocked;

test('while a permission dialog waits for me, the poll tells the server the Claude session is Blocked, until the call that asked ends, whatever a subagent\'s calls do', async () => {
    const { dir, id } = await session();
    const claude = await mod(dir);
    const asking = held(claude, { tool: 'Bash', command: 'rm -r var' });
    await claude.fire('classic.PermissionRequest', { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'rm -r var' } });
    await claude.fire('tool.call', { tool: 'Read', file_path: 'a.txt', agentId: 'a1' });
    await claude.poll();
    const during = await blocked(id);

    await asking.end();
    await claude.poll();

    assert.equal(during, true);
    assert.equal(await blocked(id), false);
});

test('a permission request a settings hook answers opens no dialog: the Claude session is not Blocked', async () => {
    const { dir, id } = await session();
    const claude = await mod(dir);
    held(claude, { tool: 'Bash', command: 'ls' });
    claude.engine['classic.PermissionRequest'] = () => ({ decision: { behavior: 'allow' } });

    await claude.fire('classic.PermissionRequest', { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'ls' } });
    await claude.poll();

    assert.equal(await blocked(id), false);
});

test('while Claude asks me a question (AskUserQuestion), the poll tells the server the Claude session is Blocked, until I answer', async () => {
    const { dir, id } = await session();
    const claude = await mod(dir);
    const asking = held(claude, { tool: 'AskUserQuestion', questions: [] });
    await claude.poll();
    const during = await blocked(id);

    await asking.end();
    await claude.poll();

    assert.equal(during, true);
    assert.equal(await blocked(id), false);
});

test('list_open_threads gives, but for Resolved threads and threads without published message, the id, file, side, range, lines and published messages', async () => {
    const { dir, id } = await session(['Waiting', 'To resolve']);
    await api('POST', `/api/sessions/${id}/threads`, { author: 'claude', path: 'a.txt', side: 'new', start: 1, end: 1, body: 'Look here' });
    await api('POST', `/api/sessions/${id}/threads/2/resolve`, {});
    const shown = await api('GET', `/api/sessions/${id}/diff`);
    await api('POST', `/api/sessions/${id}/threads`, { author: 'me', base: shown.base, tree: shown.tree, path: 'a.txt', side: 'old', start: 2, end: 2, body: 'Still Pending' });
    await api('POST', `/api/sessions/${id}/threads/1/messages`, { author: 'me', body: 'Pending, so not given' });
    const claude = await mod(dir);

    const result = JSON.parse((await claude.tool('list_open_threads')).result);

    assert.equal(result.base, (await api('GET', `/api/sessions?worktree=${encodeURIComponent(dir)}&reanchor`)).reanchoredOn.base);
    assert.deepEqual(result.threads.map((thread: any) => [thread.id, thread.status]), [[1, 'waiting-for-claude'], [3, 'open']]);
    const { date } = result.threads[0].messages[0];
    assert.match(date, /^\d{4}-\d\d-\d\dT/);
    assert.deepEqual(result.threads[0], {
        id: 1, status: 'waiting-for-claude', readonly: false, outdated: false, file: 'a.txt', side: 'new', start: 2, end: 2, lines: ['2'],
        messages: [{ author: 'me', body: 'Waiting', date }],
    });
});

test('list_open_threads gives a thread whose line went down 5 lines in the working tree at its new range, with the current lines', async () => {
    const { dir } = await session();
    write(dir, { 'a.txt': 'a\nb\nc\nd\ne\none\n2\nthree\n' });
    const claude = await mod(dir);

    const [thread] = JSON.parse((await claude.tool('list_open_threads')).result).threads;

    assert.deepEqual([thread.outdated, thread.start, thread.end, thread.lines], [false, 7, 7, ['2']]);
});

test('list_open_threads gives a thread whose line changed in the working tree as Outdated, with its original diff excerpt', async () => {
    const { dir } = await session();
    write(dir, { 'a.txt': 'one\ndeux\nthree\n' });
    const claude = await mod(dir);

    const [thread] = JSON.parse((await claude.tool('list_open_threads')).result).threads;

    assert.deepEqual([thread.outdated, thread.start, thread.end, thread.hunk], [true, 2, 2, '@@ -1,3 +1,3 @@\n one\n-two\n+2']);
});

test('on an approved session, reply_to_thread answers "session approved", and the mod stops relaunching for the worktree', async () => {
    const { dir, id } = await session();
    const claude = await mod(dir);
    await claude.tool('list_open_threads');
    claude.answer({ drop: 'stopped' });
    await claude.fire('turn.complete', { reason: 'answer', answer: '', turnId: 't1' });
    assert.equal(claude.seen.submitted.length, 1, 'a relaunch was dropped, and waits for the next turn');
    claude.answer({});
    await api('POST', `/api/sessions/${id}/approve`, {});

    const replied = await claude.tool('reply_to_thread', { id: 1, body: 'Too late' });
    await claude.fire('turn.start', { text: 'next', turnId: 't2' });
    await claude.fire('turn.complete', { reason: 'answer', answer: '', turnId: 't2' });
    await claude.settle();

    assert.deepEqual(replied, { deny: 'session approved' });
    assert.equal(claude.seen.submitted.length, 1);
});

test('reply_to_thread publishes the reply of Claude in the thread', async () => {
    const { dir, id } = await session();
    const claude = await mod(dir);

    await claude.tool('reply_to_thread', { id: 1, body: 'Because' });

    const thread = (await api('GET', `/api/sessions/${id}`)).threads[0];
    assert.deepEqual([thread.status, thread.messages.at(-1).author, thread.messages.at(-1).body], ['open', 'claude', 'Because']);
});

test('open_thread opens the session of a worktree that has none, with a thread open', async () => {
    const dir = repo({ 'a.txt': 'one\ntwo\n' });
    const claude = await mod(dir);

    const opened = await claude.tool('open_thread', { file: 'a.txt', side: 'new', lines: [1, 2], body: 'Is this right?' });

    const session = await api('GET', `/api/sessions?worktree=${encodeURIComponent(dir)}`);
    assert.deepEqual(opened, { result: 'Opened thread 1' });
    assert.deepEqual([session.threads[0].status, session.threads[0].anchor.lines], ['open', ['one', 'two']]);
});

test('a Claude session starting in a worktree where threads wait adds "N threads are waiting for you" to its first prompt, and to no subagent\'s first message', async () => {
    const { dir } = await session(['One', 'Two']);
    const claude = await mod(dir);
    const typed = (text: string) => claude.fire('prompt.submit', { text, wait: false, origin: { kind: 'composer' } });

    const subagent = await claude.fire('prompt.context', { blocks: [{ name: 'currentDate', text: 'today' }] });
    const first = await typed('Hello');
    const second = await typed('Again');

    assert.deepEqual(subagent.blocks, [{ name: 'currentDate', text: 'today' }]);
    assert.deepEqual(first.context, [prompt(dir, 2)]);
    assert.equal(second.context, undefined);
});

test('a poll that fails does not make the mod wake Claude again for the same Send', async () => {
    const { dir, id } = await session([]);
    const claude = await mod(dir);
    await claude.poll();
    await send(id, 'And this?');
    await claude.poll();

    claude.down(true);
    await claude.poll();
    claude.down(false);
    await claude.poll();

    assert.equal(claude.seen.submitted.length, 1);
});

test('after an Approve, open_thread opens a new session of the worktree', async () => {
    const { dir, id } = await session();
    const claude = await mod(dir);
    await claude.tool('list_open_threads');
    await api('POST', `/api/sessions/${id}/approve`, {});

    const opened = await claude.tool('open_thread', { file: 'a.txt', side: 'new', lines: [1, 1], body: 'A new look' });

    const open = await api('GET', `/api/sessions?worktree=${encodeURIComponent(dir)}`);
    assert.deepEqual(opened, { result: 'Opened thread 1' });
    assert.notEqual(open.id, id);
    assert.equal(open.threads[0].messages[0].body, 'A new look');
});

test('when no server answers and none starts, the tools and /review-local say so instead of failing', async () => {
    const claude = await mod(repo({ 'a.txt': 'a\n' }), { serverPort: await nobody() });

    const replied = await claude.tool('reply_to_thread', { id: 1, body: 'Hi' });
    const opened = await claude.tool('open_thread', { file: 'a.txt', side: 'new', lines: [1], body: 'Hi' });
    const command = await claude.fire('command.run', { command: 'review-local', args: '' });

    assert.match(replied.deny, /does not answer/);
    assert.match(opened.deny, /does not answer/);
    assert.match(command.text, /does not answer/);
});

test('/review-local phpstorm asks the IDE to show the session, then runs the PhpStorm launcher on the worktree, without a question', async () => {
    const { dir, id } = await session([]);
    const claude = await mod(dir, { launcher: '/opt/bin/phpstorm' });

    const command = await claude.fire('command.run', { command: 'review-local', args: 'phpstorm' });

    assert.deepEqual(claude.seen.asked, []);
    assert.ok((await api('GET', `/api/sessions/${id}`)).showRequestedAt);
    assert.ok(claude.seen.run.some(argv => argv.includes('/opt/bin/phpstorm') && argv.includes(dir)), JSON.stringify(claude.seen.run));
    assert.match(command.text, /PhpStorm/);
});

test('/review-local asks where to open the review when PhpStorm is there, and opens the browser on Browser', async () => {
    const { dir, id } = await session([]);
    const claude = await mod(dir, { launcher: '/opt/bin/phpstorm', choice: 'Browser' });

    const command = await claude.fire('command.run', { command: 'review-local', args: '' });

    assert.deepEqual(claude.seen.asked, ['Where to open the review?']);
    assert.equal((await api('GET', `/api/sessions/${id}`)).showRequestedAt, null);
    assert.ok(claude.seen.run.some(argv => argv.some(a => a.startsWith(`http://127.0.0.1:${port}/s/${id}#`))));
    assert.match(command.text, new RegExp(`/s/${id}`));
});

test('/review-local opens the browser without a question when no PhpStorm launcher is found, and opens nothing when the question is dismissed', async () => {
    const { dir, id } = await session([]);
    const alone = await mod(dir);
    const dismissed = await mod(dir, { launcher: '/opt/bin/phpstorm' });

    await alone.fire('command.run', { command: 'review-local', args: '' });
    const nothing = await dismissed.fire('command.run', { command: 'review-local', args: '' });

    assert.deepEqual(alone.seen.asked, []);
    assert.ok(alone.seen.run.some(argv => argv.some(a => a.startsWith(`http://127.0.0.1:${port}/s/${id}#`))));
    assert.ok(!dismissed.seen.run.some(argv => argv.some(a => a.startsWith(`http://127.0.0.1:${port}/s/${id}#`)) || argv.includes('/opt/bin/phpstorm')));
    assert.match(nothing.text, new RegExp(`/s/${id}`));
});

test('/review-local vscode asks the IDE to show the session, then runs code on the worktree, without a question', async () => {
    const { dir, id } = await session([]);
    const claude = await mod(dir, { launcher: '/opt/bin/phpstorm', code: '/usr/bin/code' });

    const command = await claude.fire('command.run', { command: 'review-local', args: 'vscode' });

    assert.deepEqual(claude.seen.asked, []);
    assert.ok((await api('GET', `/api/sessions/${id}`)).showRequestedAt);
    assert.ok(claude.seen.run.some(argv => argv.includes('/usr/bin/code') && argv.includes(dir)), JSON.stringify(claude.seen.run));
    assert.ok(!claude.seen.run.some(argv => argv.includes('/opt/bin/phpstorm') && argv.includes(dir)));
    assert.match(command.text, /VS Code/);
});

test('/review-local asks between the IDEs it finds and the browser, and opens VS Code on VS Code', async () => {
    const { dir } = await session([]);
    const both = await mod(dir, { launcher: '/opt/bin/phpstorm', code: '/usr/bin/code', choice: 'VS Code' });
    const code = await mod(dir, { code: '/usr/bin/code', choice: 'Browser' });

    await both.fire('command.run', { command: 'review-local', args: '' });
    await code.fire('command.run', { command: 'review-local', args: '' });

    assert.deepEqual(both.seen.options, [['PhpStorm', 'VS Code', 'Browser']]);
    assert.ok(both.seen.run.some(argv => argv.includes('/usr/bin/code') && argv.includes(dir)));
    assert.deepEqual(code.seen.options, [['VS Code', 'Browser']]);
    assert.ok(!code.seen.run.some(argv => argv.includes('/usr/bin/code') && argv.includes(dir)));
});

test('reply_to_thread refuses a thread id that is not a positive integer', async () => {
    const { dir, id } = await session();
    const claude = await mod(dir);

    const replied = await claude.tool('reply_to_thread', { id: '1/resolve', body: 'Hi' });

    assert.match(replied.deny, /positive integer/);
    assert.equal((await api('GET', `/api/sessions/${id}`)).threads[0].resolved, false);
});

/** A port where something else answers, as `answer` says. */
async function impostor(answer: (path: string, res: any) => void): Promise<{ port: number; paths: string[] }> {
    const paths: string[] = [];
    const other = createServer((req, res) => { paths.push(`${req.method} ${req.url}`); answer(req.url!, res); });
    await new Promise<void>(resolve => other.listen(0, '127.0.0.1', resolve));
    after(() => { other.closeAllConnections(); other.close(); });
    return { port: (other.address() as AddressInfo).port, paths };
}

const DATA = join(process.env.XDG_DATA_HOME!, 'claude-reviews');
const LAUNCH = ['/bin/sh', '-c',
    `umask 077; mkdir -p "$2"; trap '' HUP; s=; command -v setsid >/dev/null 2>&1 && s=setsid; $s nohup node "$1" >> "$2/server.log" 2>&1 </dev/null &`,
    'claude-reviews', `${ROOT}/server/main.ts`, DATA];

const launches = (claude: { seen: { run: string[][] } }) => claude.seen.run.filter(argv => argv.at(-2) === `${ROOT}/server/main.ts`);

/** A line of /proc/net/tcp: a socket of `uid` listening on 127.0.0.1:`port`. */
const listening = (port: number, uid: number) =>
    `   0: 0100007F:${port.toString(16).toUpperCase().padStart(4, '0')} 00000000:0000 0A 00000000:00000000 00:00000000 00000000  ${uid}        0 84322 1 0000000000000000 100 0 0 10 0`;

/** Waits for what the mod does in the background, the start of the server, up to 3 s. */
async function until(done: () => unknown): Promise<void> {
    for (let waited = 0; !done() && waited < 3000; waited += 10) await new Promise(resolve => setTimeout(resolve, 10));
}

/** The call, or a failure if it has not returned within 5 s. */
function returns<T>(call: Promise<T>): Promise<T> {
    return Promise.race([call, new Promise<T>((_, reject) => setTimeout(() => reject(new Error('the hook never returned')), 5000).unref())]);
}

/** A port where nothing listens. */
async function nobody(): Promise<number> {
    const free = createServer();
    await new Promise<void>(resolve => free.listen(0, '127.0.0.1', resolve));
    const { port } = free.address() as AddressInfo;
    await new Promise(resolve => free.close(resolve));
    return port;
}

test('with no server on the port, the mod starts one from its own root, detached, logging under the data folder', async () => {
    const claude = await mod(repo({ 'a.txt': 'a\n' }), { serverPort: await nobody() });
    await until(() => launches(claude).length);

    assert.deepEqual(launches(claude), [LAUNCH]);
    assert.equal(claude.seen.cwd[claude.seen.run.indexOf(launches(claude)[0])], ROOT, 'the server runs from the plugin, not from the worktree');
});

test('a claude-reviews server of an older version is shut down, then started again from the mod\'s root', async () => {
    const other = await impostor((path, res) => res.end(path === '/api/health' ? JSON.stringify({ app: 'claude-reviews', version: '0.0.9' }) : '{}'));

    const claude = await mod(repo({ 'a.txt': 'a\n' }), { serverPort: other.port });
    await until(() => launches(claude).length);

    assert.deepEqual(other.paths.slice(0, 2), ['GET /api/health', 'POST /api/shutdown']);
    assert.deepEqual(launches(claude), [LAUNCH]);
    await until(() => other.paths.length > 2);
    await claude.settle();
    assert.deepEqual(claude.seen.log, [], 'the server answers after its launch');
});

test('a port answered by something other than claude-reviews is reported, and no server is started', async () => {
    const other = await impostor((_, res) => res.end('<html>another app</html>'));

    const claude = await mod(repo({ 'a.txt': 'a\n' }), { serverPort: other.port });
    await until(() => claude.seen.log.length);

    assert.deepEqual(launches(claude), []);
    assert.match(claude.seen.log.join('\n'), new RegExp(`127\\.0\\.0\\.1:${other.port}.*not claude-reviews`));
});

test('a server of the same version is used as it is', async () => {
    const claude = await mod(repo({ 'a.txt': 'a\n' }));
    await new Promise(resolve => setTimeout(resolve, 100));

    assert.deepEqual(launches(claude), []);
});

for (const [name, stale] of [['older code', { codeDate: 1 }], ['code without a date', {}]] as const) {
    test(`a server of the same version but with ${name} is shut down, then started again from the mod's root`, async () => {
        const { version } = JSON.parse(await readFile(join(ROOT, '.claude-plugin/plugin.json'), 'utf8'));
        const other = await impostor((path, res) => res.end(path === '/api/health' ? JSON.stringify({ app: 'claude-reviews', version, ...stale }) : '{}'));

        const claude = await mod(repo({ 'a.txt': 'a\n' }), { serverPort: other.port, dated: true });
        await until(() => launches(claude).length);

        assert.deepEqual(other.paths.slice(0, 2), ['GET /api/health', 'POST /api/shutdown']);
        assert.deepEqual(launches(claude), [LAUNCH]);
    });
}

test('a server of the same version with the same code, or newer code, is used as it is', async () => {
    const { version } = JSON.parse(await readFile(join(ROOT, '.claude-plugin/plugin.json'), 'utf8'));
    const { codeDate } = await api('GET', '/api/health');
    for (const date of [codeDate, codeDate + 1]) {
        const other = await impostor((_, res) => res.end(JSON.stringify({ app: 'claude-reviews', version, codeDate: date })));

        const claude = await mod(repo({ 'a.txt': 'a\n' }), { serverPort: other.port, dated: true });
        await until(() => claude.seen.run.some(argv => argv[0] === 'node'));
        await claude.settle();

        assert.ok(!other.paths.includes('POST /api/shutdown'));
        assert.deepEqual(launches(claude), []);
    }
});

test('a server of an older version with newer code is still replaced, and one of a newer version with older code kept', async () => {
    for (const [version, replaced] of [['0.0.9', true], ['99.0.0', false]] as const) {
        const other = await impostor((path, res) => res.end(path === '/api/health' ? JSON.stringify({ app: 'claude-reviews', version, codeDate: replaced ? Number.MAX_SAFE_INTEGER : 1 }) : '{}'));

        const claude = await mod(repo({ 'a.txt': 'a\n' }), { serverPort: other.port, dated: true });
        await until(() => other.paths.length);
        await (replaced ? until(() => launches(claude).length) : new Promise(resolve => setTimeout(resolve, 100)));

        assert.equal(other.paths.includes('POST /api/shutdown'), replaced);
    }
});

test('a server of a newer version is used as it is, so that two mods never shut each other\'s server down', async () => {
    const other = await impostor((_, res) => res.end(JSON.stringify({ app: 'claude-reviews', version: '99.0.0' })));

    const claude = await mod(repo({ 'a.txt': 'a\n' }), { serverPort: other.port });
    await new Promise(resolve => setTimeout(resolve, 100));

    assert.deepEqual(other.paths, ['GET /api/health']);
    assert.deepEqual(launches(claude), []);
});

test('a port that accepts without answering is reported, and the mod starts its poll without waiting for the server', async () => {
    const other = await impostor(() => {});
    const started = Date.now();

    const claude = await mod(repo({ 'a.txt': 'a\n' }), { serverPort: other.port });

    assert.ok(Date.now() - started < 1000, 'session.start does not wait for the server');
    assert.equal(claude.seen.polls.length, 1);
    await until(() => claude.seen.log.length);
    assert.match(claude.seen.log.join('\n'), /claude-reviews/);
    assert.deepEqual(launches(claude), []);
});

test('a port that accepts without answering holds neither a prompt, nor the end of a turn, nor a tool', async () => {
    const other = await impostor(() => {});
    const claude = await mod(repo({ 'a.txt': 'a\n' }), { serverPort: other.port });

    const submitted = await returns(claude.fire('prompt.submit', { text: 'Hello', wait: false, origin: { kind: 'composer' } }));
    await returns(claude.fire('turn.complete', { reason: 'answer', answer: '', turnId: 't1' }));
    const listed = await returns(claude.tool('list_open_threads'));

    assert.equal(submitted.text, 'Hello');
    assert.match(listed.deny, /does not answer/);
});

test('the server starts in a session of its own where setsid exists: what kills the process group of the Claude session that started it leaves it alive', async () => {
    const bin = mkdtempSync(join(tmpdir(), 'claude-reviews-bin-'));
    const out = join(bin, 'out');
    // A node that tells the session it runs in, instead of serving.
    write(bin, { node: `#!/bin/sh\nps -o sid= -p $$ > "${out}.tmp" && mv "${out}.tmp" "${out}"\n` });
    spawnSync('chmod', ['+x', join(bin, 'node')]);

    spawnSync(LAUNCH[0], [...LAUNCH.slice(1, -1), bin], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    await until(() => existsSync(out));

    const ours = spawnSync('ps', ['-o', 'sid=', '-p', String(process.pid)], { encoding: 'utf8' }).stdout.trim();
    assert.notEqual(readFileSync(out, 'utf8').trim(), '');
    assert.notEqual(readFileSync(out, 'utf8').trim(), ours);
});

/** A claude-reviews server of this version on a port of its own, which the test stops as a signal would. */
async function doomed(): Promise<{ port: number; kill: () => Promise<void> }> {
    const { version } = JSON.parse(await readFile(join(ROOT, '.claude-plugin/plugin.json'), 'utf8'));
    const doomed = createServer((_, res) => res.end(JSON.stringify({ app: 'claude-reviews', version })));
    await new Promise<void>(resolve => doomed.listen(0, '127.0.0.1', resolve));
    return {
        port: (doomed.address() as AddressInfo).port,
        kill: async () => { doomed.closeAllConnections(); await new Promise(resolve => doomed.close(resolve)); },
    };
}

test('a server that died since the mod adopted it is started again by the next call that finds none, which is then made once more', async () => {
    const { dir, id } = await session();
    const dead = await doomed();
    // The launch stands in for the server, which writes its endpoint once it listens.
    const claude = await mod(dir, { serverPort: dead.port, launched: () => writeFileSync(join(DATA, 'endpoint'), JSON.stringify({ port, token: (server as unknown as { token: string }).token })) });
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.deepEqual(launches(claude), []);
    await dead.kill();

    await claude.poll();
    await send(id, 'And this?');
    await claude.poll();
    const listed = await claude.tool('list_open_threads');
    const opened = await claude.fire('command.run', { command: 'review-local', args: 'browser' });

    assert.deepEqual(launches(claude), [LAUNCH]);
    assert.deepEqual(claude.seen.submitted, [prompt(dir, 2)], 'the poll sees the Send made after the start');
    assert.equal(JSON.parse(listed.result).threads.length, 2);
    assert.match(opened.text, new RegExp(`127\\.0\\.0\\.1:${port}/s/${id}#token=`));
    assert.deepEqual(claude.seen.log, []);
});

test('a start that fails is not tried again for 30 s by the calls that find no server, and its failure is logged once', async () => {
    const { dir } = await session();
    const dead = await doomed();
    const claude = await mod(dir, { serverPort: dead.port });
    await new Promise(resolve => setTimeout(resolve, 100));
    await dead.kill();

    const listed = await claude.tool('list_open_threads');
    await claude.poll();
    await claude.poll();
    const opened = await claude.fire('command.run', { command: 'review-local', args: 'browser' });

    assert.deepEqual(launches(claude), [LAUNCH]);
    assert.match(listed.deny, /does not answer/);
    assert.match(opened.text, /does not answer/);
    assert.equal(claude.seen.log.length, 1, claude.seen.log.join('\n'));
    assert.match(claude.seen.log[0], /did not start/);
});

test('a turn interrupted or ended on an error is not relaunched', async () => {
    const { dir } = await session();
    const claude = await mod(dir);

    await claude.fire('turn.complete', { reason: 'aborted', answer: '', turnId: 't1', isAborted: true });
    await claude.fire('turn.complete', { reason: 'error', answer: '', turnId: 't2' });
    await claude.settle();
    assert.equal(claude.seen.submitted.length, 0);

    await claude.fire('turn.complete', { reason: 'answer', answer: '', turnId: 't3' });
    assert.equal(claude.seen.submitted.length, 1);
});

test('the end of a turn that follows neither a Send nor its relaunch calls no turn-complete; the end of the turn that follows a Send calls it once', async () => {
    const { dir, id } = await session([]);
    const claude = await mod(dir);
    const calls = () => claude.seen.fetched.filter(call => call === `POST /api/sessions/${id}/turn-complete`).length;
    await claude.poll();
    await claude.fire('turn.complete', { reason: 'answer', answer: '', turnId: 't1' });
    await claude.settle();
    assert.equal(calls(), 0);

    await send(id, 'And this?');
    await claude.poll();
    await claude.tool('reply_to_thread', { id: 1, body: 'Because' });
    await claude.fire('turn.complete', { reason: 'answer', answer: '', turnId: 't2' });
    await claude.fire('turn.complete', { reason: 'answer', answer: '', turnId: 't3' });
    await claude.settle();

    assert.equal(calls(), 1);
    assert.deepEqual(notified.at(-1), notification('Claude replied in 1 thread'));
});

test('when a Send is relaunched, turn-complete is called at the end of the relaunch, not before', async () => {
    const { dir, id } = await session([]);
    const claude = await mod(dir);
    const calls = () => claude.seen.fetched.filter(call => call === `POST /api/sessions/${id}/turn-complete`).length;
    await claude.poll();
    await send(id, 'And this?');
    await claude.poll();

    await claude.fire('turn.complete', { reason: 'answer', answer: '', turnId: 't1' });
    await claude.settle();
    assert.equal(claude.seen.submitted.length, 2, 'the Send was relaunched');
    assert.equal(calls(), 0);
    await claude.fire('turn.complete', { reason: 'answer', answer: '', turnId: 't2' });
    await claude.settle();

    assert.equal(calls(), 1);
});

test('a server that does not answer a few seconds after its launch is reported, with the path of its log and its last lines', async () => {
    mkdirSync(DATA, { recursive: true });
    appendFileSync(join(DATA, 'server.log'), 'Error: listen EADDRINUSE\n');

    const claude = await mod(repo({ 'a.txt': 'a\n' }), { serverPort: await nobody() });
    await until(() => claude.seen.log.length);

    const log = claude.seen.log.join('\n');
    assert.match(log, /did not start/);
    assert.ok(log.includes(join(DATA, 'server.log')), log);
    assert.match(log, /EADDRINUSE/);
});

test('after /cd or EnterWorktree into another worktree, the mod polls it and its tools write there, from a fresh state', async () => {
    const first = await session(['First']);
    const second = await session(['Second']);
    const claude = await mod(first.dir);
    const tops = () => claude.seen.run.filter(argv => argv[0] === 'git' && argv[1] === 'rev-parse').length;
    const typed = (text: string) => claude.fire('prompt.submit', { text, wait: false, origin: { kind: 'composer' } });
    await claude.tool('list_open_threads');
    await typed('Hello');
    await claude.poll();
    assert.equal(tops(), 1, 'no git rev-parse while the root stays');

    claude.move(second.dir);
    await claude.poll();
    await claude.poll();
    const prompted = await typed('Again');
    const replied = await claude.tool('reply_to_thread', { id: 1, body: 'Here' });

    assert.equal(tops(), 2);
    assert.deepEqual(replied, { result: 'Replied in thread 1' });
    assert.equal((await api('GET', `/api/sessions/${second.id}`)).threads[0].messages.at(-1).body, 'Here');
    assert.equal((await api('GET', `/api/sessions/${first.id}`)).threads[0].messages.length, 1);
    assert.deepEqual(claude.seen.submitted, [], 'a Send made before the move wakes nobody, as at the start of a Claude session');
    assert.deepEqual(prompted.context, [prompt(second.dir, 1)], 'the next prompt counts the threads of the new worktree');
});

/** The last message of the first thread of the session `id`. */
const last = async (id: string) => (await api('GET', `/api/sessions/${id}`)).threads[0].messages.at(-1).body;

test('once Claude writes a file of another worktree of the repository, the poll and the tools follow it, from a fresh state, until it writes elsewhere', async () => {
    const first = await session(['First']);
    const second = await session(['Second'], worktree(first.dir));
    const claude = await mod(first.dir);
    await claude.tool('list_open_threads');

    await claude.fire('tool.call', { tool: 'Edit', file_path: join(second.dir, 'a.txt'), old_string: '2', new_string: 'two' });
    await claude.fire('tool.call', { tool: 'Bash', command: `cd ${second.dir} && make` });
    await claude.poll();
    const replied = await claude.tool('reply_to_thread', { id: 1, body: 'Here' });

    assert.deepEqual(replied, { result: 'Replied in thread 1' });
    assert.equal(await last(second.id), 'Here', 'a cd the shell did not keep leads nowhere');
    assert.equal(await last(first.id), 'First');
    assert.deepEqual(claude.seen.submitted, [], 'a Send made before the move wakes nobody, as at the start of a Claude session');

    await claude.fire('tool.call', { tool: 'Write', file_path: join(first.dir, 'b.txt'), content: '' });
    await claude.tool('reply_to_thread', { id: 1, body: 'Back' });
    assert.equal(await last(first.id), 'Back');
});

test('/review-local in a repository of several worktrees asks where to open, then has Claude open the review on the worktree of the conversation, and opens nothing itself', async () => {
    const first = await session([]);
    const second = await session([], worktree(first.dir));
    const claude = await mod(first.dir, { launcher: '/opt/bin/phpstorm', choice: 'PhpStorm' });
    const branch = (dir: string) => git(dir, 'branch', '--show-current').trim();

    const command = await claude.fire('command.run', { command: 'review-local', args: '' });

    assert.deepEqual(claude.seen.asked, ['Where to open the review?']);
    const text = openPrompt('phpstorm', [{ path: first.dir, branch: branch(first.dir) }, { path: second.dir, branch: branch(second.dir) }]);
    assert.deepEqual(claude.seen.submitted, [text]);
    assert.ok(text.includes(`\n- ${second.dir} (${branch(second.dir)})`), text);
    assert.match(text, /open_review, where "phpstorm"/);
    assert.match(text, /ask the user .*AskUserQuestion/);
    assert.match(command.text, /Claude opens the review/);
    assert.ok(!claude.seen.run.some(argv => argv.includes('/opt/bin/phpstorm')));
    assert.equal((await api('GET', `/api/sessions/${first.id}`)).showRequestedAt, null);
});

test('/review-local in a repository of several worktrees submits nothing when the question is dismissed, and says when the prompt does not enter', async () => {
    const first = await session([]);
    worktree(first.dir);
    const dismissed = await mod(first.dir, { launcher: '/opt/bin/phpstorm' });
    const nothing = await dismissed.fire('command.run', { command: 'review-local', args: '' });

    assert.deepEqual(dismissed.seen.submitted, []);
    assert.match(nothing.text, /nothing opened/);

    const dropped = await mod(first.dir);
    dropped.answer({ drop: 'Esc' });
    await dropped.fire('command.run', { command: 'review-local', args: 'browser' });
    await dropped.settle();
    assert.match(dropped.seen.log.join('\n'), /the review was not opened: Esc/);
});

test('/review-local does not count a worktree whose folder is gone', async () => {
    const { dir, id } = await session([]);
    vanish(worktree(dir));
    const claude = await mod(dir);

    const command = await claude.fire('command.run', { command: 'review-local', args: 'browser' });

    assert.deepEqual(claude.seen.submitted, []);
    assert.match(command.text, new RegExp(`/s/${id}#`));
});

test('open_review opens the review of the worktree Claude names, which the poll and the tools then follow, and shows the URL to the user alone', async () => {
    const first = await session(['First']);
    const second = await session(['Second'], worktree(first.dir));
    mkdirSync(join(second.dir, 'src'));
    const claude = await mod(first.dir, { launcher: '/opt/bin/phpstorm' });

    const opened = await claude.tool('open_review', { worktree: join(second.dir, 'src'), where: 'phpstorm' });
    await claude.poll();
    await claude.tool('reply_to_thread', { id: 1, body: 'Here' });

    assert.deepEqual(claude.seen.asked, []);
    assert.ok((await api('GET', `/api/sessions/${second.id}`)).showRequestedAt);
    assert.ok(claude.seen.run.some(argv => argv.includes('/opt/bin/phpstorm') && argv.includes(second.dir)), JSON.stringify(claude.seen.run));
    assert.equal(opened.result, `Opened the review of ${second.dir}`);
    assert.match(claude.seen.log.join('\n'), new RegExp(`opened in PhpStorm, .*/s/${second.id}#token=`));
    assert.equal(await last(second.id), 'Here');
    assert.equal(await last(first.id), 'First');
    assert.equal((await api('GET', `/api/sessions/${second.id}`)).claudeSession, true, 'its poll reads the worktree opened, whose review shows the Claude session');
});

test('open_review without where asks the user, and a dismissed question opens nothing and leaves the review where it is', async () => {
    const first = await session(['First']);
    const second = await session(['Second'], worktree(first.dir));
    const claude = await mod(first.dir, { launcher: '/opt/bin/phpstorm' });

    const dismissed = await claude.tool('open_review', { worktree: second.dir });
    await claude.tool('reply_to_thread', { id: 1, body: 'Here' });

    assert.deepEqual(claude.seen.asked, ['Where to open the review?']);
    assert.match(dismissed.deny, /nothing opened/);
    assert.equal(await last(first.id), 'Here');
    assert.ok(!claude.seen.run.some(argv => argv.includes('/opt/bin/phpstorm')));
});

test('open_review refuses a relative path, a folder out of any worktree and a subagent, and leaves the review where it is', async () => {
    const first = await session(['First']);
    const second = await session([], worktree(first.dir));
    const claude = await mod(first.dir);

    const relative = await claude.tool('open_review', { worktree: 'src', where: 'browser' });
    const outside = await claude.tool('open_review', { worktree: tmpdir(), where: 'browser' });
    const gone = await claude.tool('open_review', { worktree: join(first.dir, 'gone'), where: 'browser' });
    const subagent = await claude.tool('open_review', { worktree: second.dir, where: 'browser', agentId: 'a1' });
    await claude.tool('reply_to_thread', { id: 1, body: 'Here' });

    assert.match(relative.deny, /absolute path/);
    assert.match(outside.deny, /not in a git worktree/);
    assert.match(gone.deny, /not in a git worktree/);
    assert.match(subagent.deny, /main conversation/);
    assert.equal(await last(first.id), 'Here');
});

test('the prompt of /review-local carries no thread of the worktree the mod follows, and leaves those of the worktree opened to the next prompt', async () => {
    const first = await session(['First']);
    const second = await session(['Second'], worktree(first.dir));
    const claude = await mod(first.dir);

    await claude.fire('command.run', { command: 'review-local', args: 'browser' });
    const ours = await claude.fire('prompt.submit', { text: claude.seen.submitted[0], origin: { kind: 'plugin', name: 'local-reviews' } });
    await claude.tool('open_review', { worktree: second.dir, where: 'browser' });
    const typed = await claude.fire('prompt.submit', { text: 'Hello', origin: { kind: 'composer' } });

    assert.equal(ours.context, undefined);
    assert.deepEqual(typed.context, [prompt(second.dir, 1)]);
});

test('while a fork answers, a write of the main loop in another worktree of the repository leaves the review where the fork answers', async () => {
    const first = await session([]);
    const second = await session(['Second'], worktree(first.dir));
    const claude = await mod(first.dir);
    await claude.poll();
    await claude.fire('turn.start', { text: 'work', turnId: 't1' });
    await send(first.id, 'And this?');
    await claude.poll();
    await claude.fire('tool.call', { tool: 'mcp__local-reviews__list_open_threads', agentId: 'fork-1' });

    await claude.fire('tool.call', { tool: 'Edit', file_path: join(second.dir, 'a.txt'), old_string: '2', new_string: 'two' });
    await claude.fire('tool.call', { tool: 'mcp__local-reviews__reply_to_thread', id: 1, body: 'Because', agentId: 'fork-1' });

    assert.equal(await last(first.id), 'Because');
    assert.equal(await last(second.id), 'Second');
});

test('a cd the shell keeps into another worktree of the repository moves the review there, and the shell back in its start folder leaves it there', async () => {
    const first = await session(['First']);
    const second = await session(['Second'], worktree(first.dir));
    const claude = await mod(first.dir);

    claude.cd(second.dir);
    await claude.fire('tool.call', { tool: 'Bash', command: `cd ${second.dir}` });
    await claude.tool('reply_to_thread', { id: 1, body: 'Here' });
    claude.cd(first.dir);
    await claude.fire('tool.call', { tool: 'Bash', command: 'cd /tmp && ls' });
    await claude.tool('reply_to_thread', { id: 1, body: 'Still here' });

    assert.equal(await last(second.id), 'Still here', 'the shell back in its start folder after a cd it did not keep leaves the review where it is');
    assert.equal(await last(first.id), 'First');
});

test('a write in another repository, a subagent\'s write or cd, a refused write and a failed one leave the review in its worktree', async () => {
    const first = await session(['First']);
    const second = await session(['Second'], worktree(first.dir));
    const other = await session(['Other']);
    const claude = await mod(first.dir);

    await claude.fire('tool.call', { tool: 'Write', file_path: join(other.dir, 'b.txt'), content: '' });
    await claude.fire('tool.call', { tool: 'Edit', file_path: join(second.dir, 'a.txt'), old_string: '2', new_string: 'two', agentId: 'a1' });
    claude.cd(second.dir);
    await claude.fire('tool.call', { tool: 'Bash', command: `cd ${second.dir}`, agentId: 'a1' });
    claude.cd(first.dir);
    claude.engine['tool.call'] = () => ({ deny: 'refused' });
    await claude.fire('tool.call', { tool: 'Write', file_path: join(second.dir, 'b.txt'), content: '' });
    claude.engine['tool.call'] = () => ({ result: 'String to replace not found in file.', text: 'String to replace not found in file.', isError: true });
    await claude.fire('tool.call', { tool: 'Edit', file_path: join(second.dir, 'a.txt'), old_string: 'none', new_string: 'two' });
    claude.engine['tool.call'] = () => ({ result: '' });
    await claude.tool('reply_to_thread', { id: 1, body: 'Here' });

    assert.equal(await last(first.id), 'Here');
    assert.equal(await last(second.id), 'Second');
    assert.equal(await last(other.id), 'Other');
});

/** A repository whose notes/ is ignored and holds a note, beside shared/, not ignored, and a worktree of it where notes and shared are symlinks to these, each with its session. */
async function notes(): Promise<{ main: { dir: string; id: string }; feature: { dir: string; id: string } }> {
    const main = await session(['Main'], repo({ 'a.txt': 'one\ntwo\nthree\n', '.gitignore': 'notes/\n' }));
    write(main.dir, { 'notes/x.md': 'x\n', 'shared/x.md': 'x\n' });
    const feature = await session(['Feature'], worktree(main.dir));
    symlinkSync(join(main.dir, 'notes'), join(feature.dir, 'notes'));
    symlinkSync(join(main.dir, 'shared'), join(feature.dir, 'shared'));
    return { main, feature };
}

test('a write through a symlink of the followed worktree that leads into another worktree of the repository leaves the review where it is, even to a file not ignored there', async () => {
    const { main, feature } = await notes();
    const claude = await mod(feature.dir);

    await claude.fire('tool.call', { tool: 'Edit', file_path: join(feature.dir, 'shared', 'x.md'), old_string: 'x', new_string: 'y' });
    await claude.fire('tool.call', { tool: 'Write', file_path: 'shared/y.md', content: '' });
    await claude.tool('reply_to_thread', { id: 1, body: 'Here' });

    assert.equal(await last(feature.id), 'Here');
    assert.equal(await last(main.id), 'Main');
});

test('a write of a file ignored in another worktree of the repository leaves the review where it is; a file not ignored there moves it', async () => {
    const { main, feature } = await notes();
    const claude = await mod(feature.dir);

    await claude.fire('tool.call', { tool: 'Edit', file_path: join(main.dir, 'notes', 'x.md'), old_string: 'x', new_string: 'y' });
    await claude.tool('reply_to_thread', { id: 1, body: 'Here' });
    await claude.fire('tool.call', { tool: 'Write', file_path: join(main.dir, 'b.txt'), content: '' });
    await claude.tool('reply_to_thread', { id: 1, body: 'There' });

    assert.equal(await last(feature.id), 'Here');
    assert.equal(await last(main.id), 'There');
});

test('a write in a worktree that lies inside the followed one moves the review there', async () => {
    const main = await session(['Main'], repo({ 'a.txt': 'one\ntwo\nthree\n', '.gitignore': '.worktrees/\n' }));
    const dir = join(main.dir, '.worktrees', 'nested');
    git(main.dir, 'worktree', 'add', '-q', '-b', 'nested', dir);
    const nested = await session(['Nested'], dir);
    const claude = await mod(main.dir);

    await claude.fire('tool.call', { tool: 'Write', file_path: join(dir, 'b.txt'), content: '' });
    await claude.tool('reply_to_thread', { id: 1, body: 'Here' });

    assert.equal(await last(nested.id), 'Here');
    assert.equal(await last(main.id), 'Main');
});

test('a wake still in flight when the worktree changes settles without touching the watch of the new worktree', async () => {
    const first = await session([]);
    const second = await session([]);
    const claude = await mod(first.dir);
    let enter!: (value: object) => void;
    claude.answer(new Promise(resolve => { enter = resolve; }));
    await claude.poll();
    await send(first.id, 'And this?');
    await claude.poll();
    assert.equal(claude.seen.submitted.length, 1);

    claude.move(second.dir);
    await claude.poll();
    enter({});
    await claude.settle();
    await claude.fire('turn.complete', { reason: 'answer', answer: '', turnId: 't1' });
    await claude.settle();

    assert.equal(claude.seen.fetched.filter(call => call.endsWith('/turn-complete')).length, 0);
});

test('a server error reaches the tools as its message', async () => {
    const { dir } = await session();
    const claude = await mod(dir);
    claude.down(true);

    const listed = await claude.tool('list_open_threads');
    const replied = await claude.tool('reply_to_thread', { id: 1, body: 'Hi' });

    assert.deepEqual([listed, replied], [{ deny: 'down' }, { deny: 'down' }]);
});

test('a 200 without threads reads as no answer: neither the poll nor the end of a turn fails, and the tools say the server does not answer', async () => {
    const other = await impostor((path, res) => res.end(path === '/api/health' ? JSON.stringify({ app: 'claude-reviews', version: '99.0.0' }) : '{}'));
    const claude = await mod(repo({ 'a.txt': 'a\n' }), { serverPort: other.port });

    await claude.poll();
    await claude.fire('turn.complete', { reason: 'answer', answer: '', turnId: 't1' });
    const listed = await claude.tool('list_open_threads');

    assert.match(listed.deny, /does not answer/);
});

test('a first prompt the server does not answer leaves the count of waiting threads to the next prompt', async () => {
    const { dir } = await session(['One']);
    const claude = await mod(dir);
    const typed = (text: string) => claude.fire('prompt.submit', { text, wait: false, origin: { kind: 'composer' } });

    claude.down(true);
    const first = await typed('Hello');
    claude.down(false);
    const second = await typed('Again');
    const third = await typed('More');

    assert.deepEqual([first.context, second.context, third.context], [undefined, [prompt(dir, 1)], undefined]);
});

test('a turn opened by a wake and interrupted, or ended on an error, calls no turn-complete, nor does the next turn in its place', async () => {
    for (const reason of ['aborted', 'error']) {
        const { dir, id } = await session([]);
        const claude = await mod(dir);
        const calls = () => claude.seen.fetched.filter(call => call === `POST /api/sessions/${id}/turn-complete`).length;
        await claude.poll();
        await send(id, 'And this?');
        await claude.poll();

        await claude.fire('turn.complete', { reason, answer: '', turnId: 't1', isAborted: reason === 'aborted' });
        await claude.tool('reply_to_thread', { id: 1, body: 'Because' });
        await claude.fire('turn.complete', { reason: 'answer', answer: '', turnId: 't2' });
        await claude.settle();

        assert.equal(calls(), 0, reason);
    }
});

test('the mod reads the port and token from the endpoint file, and authenticates its calls', async () => {
    const { dir } = await session([]);
    const claude = await mod(dir);

    // The server answers 401 without the token, so a result proves the mod read it from the endpoint file and sent it.
    const listed = await claude.tool('list_open_threads');

    assert.ok('result' in listed, JSON.stringify(listed));
});

test('/review-local phpstorm without a PhpStorm launcher says so, and opens the browser', async () => {
    const { dir, id } = await session([]);
    const claude = await mod(dir);

    const command = await claude.fire('command.run', { command: 'review-local', args: 'phpstorm' });

    assert.match(command.text, /PhpStorm launcher not found/);
    assert.ok(claude.seen.run.some(argv => argv.some(a => a.startsWith(`http://127.0.0.1:${port}/s/${id}#`))));
});

test('/review-local compares an answer typed under Other without case', async () => {
    const { dir } = await session([]);
    const claude = await mod(dir, { launcher: '/opt/bin/phpstorm', choice: 'phpstorm' });

    const command = await claude.fire('command.run', { command: 'review-local', args: '' });

    assert.match(command.text, /opened in PhpStorm/);
});

test('the launcher gets the X cookie of the desktop session running now, unless its display is another one', async () => {
    const { dir } = await session([]);
    const claude = await mod(dir, { launcher: '/opt/bin/phpstorm' });
    await claude.fire('command.run', { command: 'review-local', args: 'phpstorm' });
    const script = claude.seen.run.find(argv => argv.includes('/opt/bin/phpstorm'))![2];
    const bin = mkdtempSync(join(tmpdir(), 'cr-x-'));
    writeFileSync(join(bin, 'systemctl'), '#!/bin/sh\nprintf "DISPLAY=:0\\nXAUTHORITY=/run/new\\n"\n', { mode: 0o755 });
    // `wait` for the launcher, which the script leaves in the background, its output dropped.
    const cookie = (display: string) => {
        const out = join(bin, 'out');
        const ran = spawnSync('/bin/sh', ['-c', `${script}\nwait`, 'claude-reviews', '/bin/sh', '-c', 'printf %s "$XAUTHORITY" > "$1"', 'sh', out], { env: { PATH: `${bin}:${process.env.PATH}`, DISPLAY: display, XAUTHORITY: '/run/old' } });
        assert.equal(ran.status, 0);
        return readFileSync(out, 'utf8');
    };
    assert.equal(cookie(':0'), '/run/new', 'Claude runs in a terminal older than the desktop session');
    assert.equal(cookie('localhost:10.0'), '/run/old', 'an X display forwarded by SSH');
    writeFileSync(join(bin, 'systemctl'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    assert.equal(cookie(':0'), '/run/old', 'no user manager of systemd');
});

test('/review-local looks the launcher up and runs it from the plugin\'s root, by nohup and immune to SIGHUP, so that PhpStorm outlives the Claude session', async () => {
    const { dir } = await session([]);
    const claude = await mod(dir, { launcher: '/opt/bin/phpstorm' });

    await claude.fire('command.run', { command: 'review-local', args: 'phpstorm' });

    const lookup = claude.seen.run.findIndex(argv => argv[3] === 'phpstorm-launcher');
    const detached = claude.seen.run.findIndex(argv => argv.includes('/opt/bin/phpstorm'));
    assert.deepEqual([claude.seen.cwd[lookup], claude.seen.cwd[detached]], [ROOT, ROOT]);
    assert.match(claude.seen.run[detached][2], /trap '' HUP; nohup "\$@"/);
});

test('the poll pins "claude-reviews · N threads waiting for Claude" by $.ui.status, without a request of its own, and only when the text changes', async () => {
    const { dir } = await session(['One', 'Two']);
    const claude = await mod(dir);
    const before = claude.seen.fetched.length;

    await claude.poll();
    assert.deepEqual(claude.seen.fetched.slice(before), ['GET /api/sessions']);
    await claude.poll();
    await claude.tool('reply_to_thread', { id: 1, body: 'Done' });
    await claude.poll();
    await claude.tool('reply_to_thread', { id: 2, body: 'Done' });
    await claude.poll();
    await claude.poll();

    assert.deepEqual(claude.seen.status, ['claude-reviews · 2 threads waiting for Claude', 'claude-reviews · 1 thread waiting for Claude', undefined]);
});

test('the status line says nothing without a session, and says that a dropped wake waits for the next prompt', async () => {
    const { dir, id } = await session([]);
    const claude = await mod(dir);
    await claude.poll();
    assert.deepEqual(claude.seen.status, []);

    claude.answer({ drop: 'busy' });
    await send(id, 'And this?');
    await claude.poll();
    await claude.poll();
    claude.answer({});
    await claude.fire('prompt.submit', { text: 'Hello', wait: false, origin: { kind: 'composer' } });
    await claude.poll();

    assert.deepEqual(claude.seen.status, [
        'claude-reviews · 1 thread waiting for Claude',
        'claude-reviews · 1 thread waiting for Claude · wake held until the next prompt',
        'claude-reviews · 1 thread waiting for Claude',
    ]);
});

test('list_open_threads and reply_to_thread tell Claude that a suggestion block replaces the lines of the thread on side new, to apply unless he disagrees, then reply', async () => {
    const claude = await mod(repo({ 'a.txt': 'a\n' }));

    for (const name of ['list_open_threads', 'reply_to_thread']) {
        const { description } = claude.seen.tools.find(tool => tool.name === name)!;
        assert.match(description, /```suggestion/, name);
        assert.match(description, /apply it to the working tree unless you disagree, then reply in the thread/, name);
    }
});

test('list_open_threads gives a thread on a whole file with start and end at 0 and no lines, and says so', async () => {
    const { dir, id } = await session([]);
    const shown = await api('GET', `/api/sessions/${id}/diff`);
    await api('POST', `/api/sessions/${id}/threads`, { author: 'me', base: shown.base, tree: shown.tree, path: 'a.txt', side: 'new', start: 0, end: 0, body: 'The whole file' });
    await api('POST', `/api/sessions/${id}/send`, { tree: shown.tree });
    const claude = await mod(dir);

    const [thread] = JSON.parse((await claude.tool('list_open_threads')).result).threads;

    assert.deepEqual([thread.outdated, thread.start, thread.end, thread.lines], [false, 0, 0, []]);
    assert.match(claude.seen.tools.find(tool => tool.name === 'list_open_threads')!.description, /start and end at 0 is on the whole file/);
});

test('open_thread without lines opens a thread on the whole file, start and end at 0, and says so', async () => {
    const dir = repo({ 'a.txt': 'one\ntwo\n' });
    const claude = await mod(dir);

    const opened = await claude.tool('open_thread', { file: 'a.txt', side: 'new', body: 'The whole file' });

    const { anchor } = (await api('GET', `/api/sessions?worktree=${encodeURIComponent(dir)}`)).threads[0];
    assert.deepEqual(opened, { result: 'Opened thread 1' });
    assert.deepEqual([anchor.start, anchor.end, anchor.lines], [0, 0, []]);
    const tool = claude.seen.tools.find(tool => tool.name === 'open_thread')!;
    assert.deepEqual(tool.inputSchema.required, ['file', 'side', 'body']);
    assert.match(tool.description, /whole file/);
    assert.match(tool.inputSchema.properties.lines.description, /whole file/);
});

test('the mod neither adopts nor calls the server its endpoint names once another account listens on that port, and starts one of its own', async () => {
    // A squatter of the port of a dead server: the endpoint still names it, /proc/net/tcp says another uid listens there.
    const claude = await mod(repo({ 'a.txt': 'a\n' }), { uid: '1000', procNet: listening(port, 4242) });
    await until(() => launches(claude).length);

    const listed = await claude.tool('list_open_threads');

    assert.deepEqual(launches(claude), [LAUNCH]);
    assert.deepEqual(claude.seen.fetched, [], 'no request reached the port of another account');
    assert.match(listed.deny, /does not answer/);
});

test('a server that stopped answering since the mod adopted it, as one a newer mod restarts on another port, is found again in the endpoint file', async () => {
    const { dir } = await session();
    const { version } = JSON.parse(await readFile(join(ROOT, '.claude-plugin/plugin.json'), 'utf8'));
    const first = createServer((_, res) => res.end(JSON.stringify({ app: 'claude-reviews', version })));
    await new Promise<void>(resolve => first.listen(0, '127.0.0.1', resolve));
    const claude = await mod(dir, { serverPort: (first.address() as AddressInfo).port });
    await new Promise(resolve => setTimeout(resolve, 100));
    // Another Claude session's mod stops that server, and writes the port of the one it starts.
    first.closeAllConnections();
    await new Promise(resolve => first.close(resolve));
    writeFileSync(join(DATA, 'endpoint'), JSON.stringify({ port, token: (server as unknown as { token: string }).token }));

    const listed = await claude.tool('list_open_threads');

    assert.equal(listed.deny, undefined);
    assert.equal(JSON.parse(listed.result).threads.length, 1);
});

test('a server whose port another account took since the mod adopted it is no longer called: the tools say so', async () => {
    const { dir } = await session();
    const claude = await mod(dir, { uid: '1000' });
    await new Promise(resolve => setTimeout(resolve, 100));
    claude.hold(listening(port, 4242));
    const before = claude.seen.fetched.length;

    const listed = await claude.tool('list_open_threads');

    assert.match(listed.deny, /another account/);
    assert.equal(claude.seen.fetched.length, before);
    assert.deepEqual(launches(claude), [LAUNCH], 'a server of its own, on another port');
});

test('over SSH, /review-local launches no browser, whose argv would show the token to every account, and prints the URL', async () => {
    const { dir, id } = await session([]);
    const claude = await mod(dir, { env: { SSH_CONNECTION: '10.0.0.1 51000 10.0.0.2 22' } });

    const command = await claude.fire('command.run', { command: 'review-local', args: 'browser' });

    assert.ok(!claude.seen.run.some(argv => argv.some(arg => arg.includes(`/s/${id}`))), JSON.stringify(claude.seen.run));
    assert.match(command.text, new RegExp(`/s/${id}#token=`));
});

test('a corrupt endpoint file is no server: the mod still registers its tools, and starts a server', async () => {
    const claude = await mod(repo({ 'a.txt': 'a\n' }), { endpointText: '{"port":' });
    await until(() => launches(claude).length);

    assert.deepEqual(launches(claude), [LAUNCH]);
    assert.equal(claude.seen.tools.length, 5);
});

test('a launch of an earlier registration of the module neither probes nor adopts the endpoint it reads once the module registered again', async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    // The first registration launches a server that never shows, and waits between its probes.
    const first = await mod(repo({ 'a.txt': 'a\n' }), { serverPort: await nobody(), sleep: () => held });
    await until(() => launches(first).length);
    const { version } = JSON.parse(await readFile(join(ROOT, '.claude-plugin', 'plugin.json'), 'utf8'));
    const other = await impostor((_, res) => res.end(JSON.stringify({ app: 'claude-reviews', version })));
    // The second registration writes an endpoint that names another server: the probes of the first must leave it alone.
    const second = await mod(repo({ 'a.txt': 'a\n' }), { serverPort: other.port });
    await second.settle();

    release();
    await new Promise(resolve => setTimeout(resolve, 100));

    assert.deepEqual(other.paths, ['GET /api/health'], 'only the second registration probed it');
});

test('list_open_threads gives each thread readonly when checked, or when the last Send of my messages in it was readonly', async () => {
    const { dir, id } = await session(['Checked', 'By the review', 'Neither']);
    await api('POST', `/api/sessions/${id}/threads/1/readonly`, { readonly: true });
    const shown = await api('GET', `/api/sessions/${id}/diff`);
    await api('POST', `/api/sessions/${id}/threads/2/messages`, { author: 'me', body: 'Explain' });
    await api('POST', `/api/sessions/${id}/send`, { tree: shown.tree, threads: [2], body: 'Only explain', readonly: true });
    const claude = await mod(dir);

    const result = JSON.parse((await claude.tool('list_open_threads')).result);

    assert.deepEqual(result.threads.map((thread: any) => [thread.id, thread.readonly]), [[1, true], [2, true], [3, false]]);
});

test('a Send wakes Claude with the readonly threads counted and its review message, even one that leaves no thread waiting', async () => {
    const { dir, id } = await session([]);
    const claude = await mod(dir);
    await claude.poll();
    const shown = await api('GET', `/api/sessions/${id}/diff`);
    await api('POST', `/api/sessions/${id}/threads`, { author: 'me', base: shown.base, tree: shown.tree, path: 'a.txt', side: 'new', start: 1, end: 1, body: 'Why?' });
    await api('POST', `/api/sessions/${id}/send`, { tree: shown.tree, body: 'Mind the tests', readonly: true });
    await claude.poll();
    await api('POST', `/api/sessions/${id}/threads/1/resolve`, {});
    await claude.fire('turn.complete', { reason: 'answer' });
    await api('POST', `/api/sessions/${id}/send`, { tree: shown.tree, body: 'Rename it' });
    await claude.poll();

    assert.deepEqual(claude.seen.submitted, [prompt(dir, 1, 1, { body: 'Mind the tests', readonly: true }), prompt(dir, 0, 0, { body: 'Rename it', readonly: false })]);
});

test('the tools tell Claude to answer a readonly thread without changing any file', async () => {
    const claude = await mod(repo({ 'a.txt': 'a\n' }));

    for (const name of ['list_open_threads', 'reply_to_thread']) {
        assert.match(claude.seen.tools.find(tool => tool.name === name)!.description, /readonly.*without changing any file/, name);
    }
    assert.match(claude.seen.tools.find(tool => tool.name === 'list_open_threads')!.description, /review is the review message of a Send no prompt gave you yet/);
});

test('the relaunch does not repeat the review message the wake gave', async () => {
    const { dir, id } = await session([]);
    const claude = await mod(dir);
    await claude.poll();
    const shown = await api('GET', `/api/sessions/${id}/diff`);
    await api('POST', `/api/sessions/${id}/threads`, { author: 'me', base: shown.base, tree: shown.tree, path: 'a.txt', side: 'new', start: 1, end: 1, body: 'Why?' });
    await api('POST', `/api/sessions/${id}/send`, { tree: shown.tree, body: 'Rename it' });
    await claude.poll();

    await claude.fire('turn.complete', { reason: 'answer', answer: '', turnId: 't1' });
    await claude.settle();

    assert.deepEqual(claude.seen.submitted, [prompt(dir, 1, 0, { body: 'Rename it', readonly: false }), prompt(dir, 1)]);
});

test('a review message alone sent while Claude works on a turn of its own is submitted at the end of that turn, not queued during it', async () => {
    const { dir, id } = await session([]);
    const claude = await mod(dir);
    await claude.poll();
    await claude.fire('turn.start', { text: 'work', turnId: 't1' });

    await api('POST', `/api/sessions/${id}/send`, { tree: (await api('GET', `/api/sessions/${id}/diff`)).tree, body: 'Rename it' });
    await claude.poll();
    assert.deepEqual([claude.seen.submitted, claude.seen.spawned], [[], []]);

    await claude.fire('turn.complete', { reason: 'answer', answer: '', turnId: 't1' });
    await claude.settle();
    assert.deepEqual(claude.seen.submitted, [prompt(dir, 0, 0, { body: 'Rename it', readonly: false })]);
});

test('a review message held during a turn of Claude\'s own stays out of the fork of a Send that brings a thread before the turn ends, and reaches the conversation once, by a prompt', async () => {
    const { dir, id } = await session([]);
    const claude = await mod(dir);
    await claude.poll();
    await claude.fire('turn.start', { text: 'work', turnId: 't1' });
    const review = { body: 'Rename it', readonly: false };

    await api('POST', `/api/sessions/${id}/send`, { tree: (await api('GET', `/api/sessions/${id}/diff`)).tree, body: 'Rename it' });
    await claude.poll();
    await send(id, 'And this?');
    await claude.poll();

    assert.deepEqual(claude.seen.spawned.map(spawn => spawn.prompt), [forkPrompt(dir, 1)]);
    await claude.fire('tool.call', { tool: 'mcp__local-reviews__reply_to_thread', id: 1, body: 'Because', agentId: 'fork-1' });
    await claude.fire('turn.complete', { reason: 'answer', answer: 'Done', turnId: 'f', agentId: 'fork-1' });
    await claude.fire('turn.complete', { reason: 'answer', answer: '', turnId: 't1' });
    await claude.settle();
    await claude.poll();
    assert.deepEqual(claude.seen.submitted, [prompt(dir, 0, 0, review)]);
});

const typed = (claude: Awaited<ReturnType<typeof mod>>, text: string) => claude.fire('prompt.submit', { text, wait: false, origin: { kind: 'composer' } });

test('a Send during the turn of a first prompt that carried the threads waiting is queued as a prompt, not forked', async () => {
    const { dir, id } = await session(['One']);
    const claude = await mod(dir);
    await claude.poll();
    await typed(claude, 'Hello');
    await claude.fire('turn.start', { text: 'Hello', turnId: 't1' });

    await send(id, 'And this?');
    await claude.poll();

    assert.deepEqual(claude.seen.spawned, []);
    assert.deepEqual(claude.seen.submitted, [prompt(dir, 2)]);
});

test('the end of the turn of a first prompt that carried the threads waiting calls turn-complete', async () => {
    const { dir, id } = await session(['One']);
    const claude = await mod(dir);
    await claude.poll();
    await typed(claude, 'Hello');
    await claude.fire('turn.start', { text: 'Hello', turnId: 't1' });

    await claude.tool('reply_to_thread', { id: 1, body: 'Because' });
    await claude.fire('turn.complete', { reason: 'answer', answer: '', turnId: 't1' });
    await claude.settle();

    assert.equal(claude.seen.fetched.filter(call => call === `POST /api/sessions/${id}/turn-complete`).length, 1);
});

test('the fork runs in the worktree whose threads it answers, after Claude wrote in another worktree of the repository, and list_open_threads names that worktree', async () => {
    const first = await session([]);
    const second = await session([], worktree(first.dir));
    const claude = await mod(first.dir);
    await claude.poll();
    await claude.fire('turn.start', { text: 'work', turnId: 't1' });
    await claude.fire('tool.call', { tool: 'Edit', file_path: join(second.dir, 'a.txt'), old_string: '2', new_string: 'two' });
    await claude.poll();

    await send(second.id, 'And this?');
    await claude.poll();
    const listed = JSON.parse((await claude.tool('list_open_threads', { agentId: 'fork-1' })).result);

    assert.deepEqual(claude.seen.spawned.map(spawn => [spawn.cwd, spawn.prompt]), [[second.dir, forkPrompt(second.dir, 1)]]);
    assert.equal(listed.worktree, second.dir);
});

test('EnterWorktree while a fork answers starts no second fork until it ends, and leaves its tools in the worktree it was spawned for', async () => {
    const first = await session([]);
    const second = await session([]);
    const claude = await mod(first.dir);
    await claude.poll();
    await claude.fire('turn.start', { text: 'work', turnId: 't1' });
    await send(first.id, 'And this?');
    await claude.poll();

    claude.move(second.dir);
    await claude.poll();
    await send(second.id, 'And there?');
    await claude.poll();
    assert.equal(claude.seen.spawned.length, 1, 'one fork at a time');
    const listed = JSON.parse((await claude.tool('list_open_threads', { agentId: 'fork-1' })).result);
    await claude.tool('reply_to_thread', { id: 1, body: 'Because', agentId: 'fork-1' });
    claude.spawn({ model: 'opus', agentId: 'fork-2' });
    await claude.fire('turn.complete', { reason: 'answer', answer: 'Done', turnId: 'f', agentId: 'fork-1' });
    await claude.settle();

    assert.equal(listed.worktree, first.dir);
    assert.equal(await last(first.id), 'Because');
    assert.equal(await last(second.id), 'And there?');
    assert.equal(claude.seen.fetched.filter(call => call === `POST /api/sessions/${first.id}/turn-complete`).length, 1);
    assert.deepEqual(claude.seen.spawned.map(spawn => spawn.cwd), [first.dir, second.dir]);
});

test('list_open_threads gives the review message only while no prompt gave it: not in the turn of its wake, nor to a subagent, and once to the main conversation', async () => {
    const review = { body: 'Rename it', readonly: false };
    const { dir, id } = await session([]);
    const claude = await mod(dir);
    await claude.poll();
    const shown = await api('GET', `/api/sessions/${id}/diff`);
    await api('POST', `/api/sessions/${id}/threads`, { author: 'me', base: shown.base, tree: shown.tree, path: 'a.txt', side: 'new', start: 1, end: 1, body: 'Why?' });
    await api('POST', `/api/sessions/${id}/send`, { tree: shown.tree, body: 'Rename it' });
    await claude.poll();
    const woken = JSON.parse((await claude.tool('list_open_threads')).result).review;
    await claude.tool('reply_to_thread', { id: 1, body: 'Because' });
    await claude.fire('turn.complete', { reason: 'answer', answer: '', turnId: 't1' });

    await claude.fire('turn.start', { text: 'work', turnId: 't2' });
    await api('POST', `/api/sessions/${id}/send`, { tree: shown.tree, body: 'Rename it' });
    await claude.poll();
    const forked = JSON.parse((await claude.tool('list_open_threads', { agentId: 'a1' })).result).review;
    const main = JSON.parse((await claude.tool('list_open_threads')).result).review;
    await claude.fire('turn.complete', { reason: 'answer', answer: '', turnId: 't2' });
    await claude.settle();

    assert.deepEqual([woken, forked, main], [null, null, review]);
    assert.equal(claude.seen.submitted.length, 1, 'the main conversation read it: no prompt gives it again');
});

test('a review message alone sent before the Claude session started is given by its first prompt', async () => {
    const { dir, id } = await session([]);
    await api('POST', `/api/sessions/${id}/send`, { tree: (await api('GET', `/api/sessions/${id}/diff`)).tree, body: 'Rename it' });
    const claude = await mod(dir);

    const first = await typed(claude, 'Hello');

    assert.deepEqual(first.context, [prompt(dir, 0, 0, { body: 'Rename it', readonly: false })]);
});

test('a fork that ends interrupted after a main turn that was interrupted relaunches Claude at the next prompt, not at once', async () => {
    const { dir, id } = await session([]);
    const claude = await mod(dir);
    await claude.poll();
    await typed(claude, 'work');
    await claude.fire('turn.start', { text: 'work', turnId: 't1' });
    await send(id, 'And this?');
    await claude.poll();

    await claude.fire('turn.complete', { reason: 'aborted', answer: '', turnId: 't1', isAborted: true });
    await claude.fire('turn.complete', { reason: 'aborted', answer: '', turnId: 'f', agentId: 'fork-1' });
    await claude.settle();
    await claude.poll();
    assert.deepEqual(claude.seen.submitted, []);
    assert.equal(claude.seen.status.at(-1), 'claude-reviews · 1 thread waiting for Claude · relaunch held until the next prompt');

    await typed(claude, 'Next');
    assert.deepEqual(claude.seen.submitted, [prompt(dir, 1)]);
});

test('a turn that ends while the root is out of any worktree leaves Claude idle in the worktree it enters next', async () => {
    const { dir, id } = await session([]);
    const claude = await mod(repo({ 'a.txt': 'a\n' }));
    await claude.poll();
    await claude.fire('turn.start', { text: 'work', turnId: 't1' });
    claude.move(mkdtempSync(join(tmpdir(), 'outside-')));
    await claude.poll();
    await claude.fire('turn.complete', { reason: 'answer', answer: '', turnId: 't1' });

    claude.move(dir);
    await claude.poll();
    await send(id, 'And this?');
    await claude.poll();

    assert.deepEqual(claude.seen.spawned, []);
    assert.deepEqual(claude.seen.submitted, [prompt(dir, 1)]);
});

/** A guide of one chapter per list of paths, as Claude passes it to write_guide. */
function guide(...chapters: string[][]) {
    return {
        intent: 'Change a. Add b.',
        diagram: 'flowchart LR\n  a --> b',
        chapters: chapters.map((paths, i) => ({ title: `Chapter ${i + 1}`, body: 'What and why.', files: paths.map(path => ({ path })) })),
    };
}

test('write_guide posts the guide to the session of the worktree and answers its base, its chapters, the files placed and those left out', async () => {
    const { dir, id } = await session([]);
    write(dir, { 'b.txt': 'b\n', 'c.txt': 'c\n' });
    const claude = await mod(dir);
    const { base } = await api('GET', `/api/sessions/${id}/tree`);

    const written = await claude.tool('write_guide', guide(['a.txt']));
    const whole = await claude.tool('write_guide', guide(['a.txt', 'b.txt'], ['c.txt']));

    const { guide: stored } = await api('GET', `/api/sessions/${id}`);
    assert.deepEqual(written, { result: `Written on HEAD (${base.slice(0, 7)}). 1 chapter, 1 of 3 files. Not placed: b.txt, c.txt` });
    assert.deepEqual(whole, { result: `Written on HEAD (${base.slice(0, 7)}). 2 chapters, 3 of 3 files.` });
    assert.deepEqual(stored.chapters.map((chapter: any) => chapter.files.map((file: any) => file.path)), [['a.txt', 'b.txt'], ['c.txt']]);
});

test('a guide written wakes nobody: the next poll submits no prompt and spawns no fork', async () => {
    const { dir } = await session([]);
    const claude = await mod(dir);
    await claude.poll();

    await claude.tool('write_guide', guide(['a.txt']));
    await claude.poll();
    await claude.fire('turn.start', { text: 'work', turnId: 't1' });
    await claude.tool('write_guide', guide(['a.txt']));
    await claude.poll();

    assert.deepEqual(claude.seen.submitted, []);
    assert.deepEqual(claude.seen.spawned, []);
});

test('write_guide opens the session of a worktree that has none, and a new one after an Approve', async () => {
    const dir = repo({ 'a.txt': 'a\n' });
    write(dir, { 'a.txt': 'A\n' });
    const claude = await mod(dir);

    const first = await claude.tool('write_guide', guide(['a.txt']));
    const opened = await api('GET', `/api/sessions?worktree=${encodeURIComponent(dir)}`);
    await api('POST', `/api/sessions/${opened.id}/approve`, {});
    const second = await claude.tool('write_guide', guide(['a.txt']));
    const reopened = await api('GET', `/api/sessions?worktree=${encodeURIComponent(dir)}`);

    assert.match(first.result, /^Written on HEAD/);
    assert.equal(opened.guide.chapters.length, 1);
    assert.match(second.result, /^Written on HEAD/);
    assert.notEqual(reopened.id, opened.id);
    assert.equal(reopened.guide.chapters.length, 1);
});

test('write_guide gives the 400 of the server as its deny, with the paths it names', async () => {
    const { dir } = await session([]);
    const claude = await mod(dir);

    const refused = await claude.tool('write_guide', guide(['a.txt', 'nope.txt']));

    assert.match(refused.deny, /not in the diff: nope\.txt/);
});

test('the description of write_guide asks for a reading order, every file once, one Mermaid diagram in its field, and only on request', async () => {
    const claude = await mod(repo({ 'a.txt': 'a\n' }));

    const { description, inputSchema } = claude.seen.tools.find(tool => tool.name === 'write_guide')!;

    assert.match(description, /reading order/);
    assert.match(description, /not a hunt for bugs/);
    assert.match(description, /every file of the diff once/);
    assert.match(description, /one Mermaid diagram/);
    assert.match(description, /never ASCII/);
    assert.match(description, /untracked/);
    assert.match(description, /only when the user or a prompt of claude-reviews asks/);
    assert.deepEqual(inputSchema.required, ['intent', 'diagram', 'chapters']);
});

/** The number of times PhpStorm was launched on `dir`. */
const storms = (claude: { seen: { run: string[][] } }, dir: string) => claude.seen.run.filter(argv => argv.includes('/opt/bin/phpstorm') && argv.includes(dir)).length;

test('/guided-review submits the guide prompt with the base of the session, without awaiting it, and opens PhpStorm only once write_guide is accepted', async () => {
    const { dir, id } = await session([]);
    const claude = await mod(dir, { launcher: '/opt/bin/phpstorm' });
    const { base } = await api('GET', `/api/sessions/${id}/tree`);
    // A prompt that never opens its turn: the command answers all the same.
    claude.answer(new Promise(() => {}));

    const command = await claude.fire('command.run', { command: 'guided-review', args: '' });
    await claude.fire('prompt.submit', { text: claude.seen.submitted[0], origin: { kind: 'plugin', name: 'local-reviews' } });
    const refused = await claude.tool('write_guide', guide(['nowhere.txt']));

    assert.equal(command.text, 'claude-reviews: Claude writes the guide; PhpStorm opens once it is written');
    assert.deepEqual(claude.seen.submitted, [guidePrompt(dir, base)]);
    assert.ok(refused.deny);
    assert.equal(storms(claude, dir), 0);
    assert.equal((await api('GET', `/api/sessions/${id}`)).showRequestedAt, null);

    await claude.tool('write_guide', guide(['a.txt']));
    await claude.fire('turn.complete', { reason: 'answer', answer: 'Written.', turnId: 't1' });

    assert.equal(storms(claude, dir), 1, JSON.stringify(claude.seen.run));
    assert.ok((await api('GET', `/api/sessions/${id}`)).showRequestedAt);
    assert.equal((await api('GET', `/api/sessions/${id}`)).showGuide, true, 'PhpStorm shows the guide');
    assert.equal(guidePrompt(dir, base), `claude-reviews: write the guide of the review of the worktree ${dir} with write_guide: a reading order of its diff, \`git diff ${base}\` and the untracked files, not a hunt for bugs. `
        + 'If you wrote this change in this conversation, write as its author: why, where to slow down, what you did not verify. '
        + 'Otherwise write as its reader: read the description of its PR (gh pr view) and its commits (git log), order the diff by importance, and say where to slow down.');
});

test('/guided-review opens PhpStorm at the end of the guide turn that wrote no guide, not at the end of the turn before it, and at once when its prompt is dropped', async () => {
    const { dir } = await session([]);
    const ended = await mod(dir, { launcher: '/opt/bin/phpstorm' });
    const dropped = await mod(dir, { launcher: '/opt/bin/phpstorm' });

    // Typed while Claude works: the turn under way ends before the guide prompt enters.
    await ended.fire('command.run', { command: 'guided-review', args: '' });
    await ended.fire('turn.complete', { reason: 'answer', answer: 'Done.', turnId: 't1' });
    assert.equal(storms(ended, dir), 0);
    await ended.fire('prompt.submit', { text: ended.seen.submitted[0], origin: { kind: 'plugin', name: 'local-reviews' } });
    await ended.fire('turn.complete', { reason: 'interrupted', turnId: 't2' });

    await dropped.fire('command.run', { command: 'guided-review', args: '' });
    dropped.engine['prompt.submit'] = () => ({ drop: 'Esc' });
    await dropped.fire('prompt.submit', { text: dropped.seen.submitted[0], origin: { kind: 'plugin', name: 'local-reviews' } });

    assert.equal(storms(ended, dir), 1);
    assert.equal(storms(dropped, dir), 1);
});

test('/guided-review opens PhpStorm at once when the host refuses its prompt, and a guide written later opens nothing more', async () => {
    const { dir } = await session([]);
    const claude = await mod(dir, { launcher: '/opt/bin/phpstorm' });
    const refused = Promise.reject(new Error('a closed session'));
    refused.catch(() => {});
    claude.answer(refused);

    await claude.fire('command.run', { command: 'guided-review', args: '' });
    await until(() => storms(claude, dir));
    await claude.tool('write_guide', guide(['a.txt']));

    assert.equal(storms(claude, dir), 1);
    assert.ok(claude.seen.log.includes('claude-reviews: the guide prompt was not submitted: a closed session'), JSON.stringify(claude.seen.log));
});

test('/guided-review asks which worktree to open when the mod follows another one than the session\'s, the session\'s first, follows the answer, and asks again once Claude moves the mod', async () => {
    const first = await session(['First']);
    const second = await session(['Second'], worktree(first.dir));
    const claude = await mod(first.dir, { launcher: '/opt/bin/phpstorm', choice: first.dir });
    const edit = () => claude.fire('tool.call', { tool: 'Edit', file_path: join(second.dir, 'a.txt'), old_string: '2', new_string: 'two' });
    const guided = async () => { await claude.fire('command.run', { command: 'guided-review', args: '' }); return claude.seen.submitted.at(-1)!; };

    await guided();
    assert.deepEqual(claude.seen.asked, [], 'no question while the mod follows the session\'s worktree');

    await edit();
    const asked = await guided();
    await claude.tool('reply_to_thread', { id: 1, body: 'Here' });
    const again = await guided();

    assert.deepEqual(claude.seen.asked, ['Which worktree to review?']);
    assert.deepEqual(claude.seen.options, [[first.dir, second.dir]]);
    assert.ok(asked.includes(`worktree ${first.dir} `), asked);
    assert.ok(again.includes(`worktree ${first.dir} `), again);
    assert.equal(await last(first.id), 'Here', 'the mod follows the worktree chosen: its tools write there');

    await edit();
    await guided();
    assert.equal(claude.seen.asked.length, 2, 'a move of the mod asks again');
});

test('/guided-review keeps the worktree the mod follows when I pick it, without asking again, and submits nothing when the question is dismissed or the answer names neither worktree', async () => {
    const first = await session(['First']);
    const second = await session(['Second'], worktree(first.dir));
    const moved = async (choice?: string) => {
        const claude = await mod(first.dir, { launcher: '/opt/bin/phpstorm', choice });
        await claude.fire('tool.call', { tool: 'Edit', file_path: join(second.dir, 'a.txt'), old_string: '2', new_string: 'two' });
        return claude;
    };

    const picks = await moved(second.dir);
    for (let i = 0; i < 2; i++) await picks.fire('command.run', { command: 'guided-review', args: '' });
    assert.equal(picks.seen.asked.length, 1);
    assert.equal(picks.seen.submitted.length, 2);
    for (const text of picks.seen.submitted) assert.ok(text.includes(`worktree ${second.dir} `), text);

    // Undefined dismisses the question. One after the other: the module keeps one state.
    for (const choice of [undefined, '/elsewhere']) {
        const claude = await moved(choice);
        const { text } = await claude.fire('command.run', { command: 'guided-review', args: '' });
        assert.deepEqual(claude.seen.asked, ['Which worktree to review?']);
        assert.equal(text, 'claude-reviews: no worktree chosen');
        assert.deepEqual(claude.seen.submitted, []);
    }
});

test('/guided-review does not ask about the worktree open_review opened', async () => {
    const first = await session([]);
    const second = await session([], worktree(first.dir));
    const claude = await mod(first.dir, { launcher: '/opt/bin/phpstorm' });

    await claude.tool('open_review', { worktree: second.dir, where: 'phpstorm' });
    await claude.fire('command.run', { command: 'guided-review', args: '' });

    assert.deepEqual(claude.seen.asked, []);
    assert.ok(claude.seen.submitted.at(-1)?.includes(`worktree ${second.dir} `), JSON.stringify(claude.seen.submitted));
});

test('/guided-review without a PhpStorm launcher submits nothing and says that only PhpStorm shows the guide', async () => {
    const { dir } = await session([]);
    const claude = await mod(dir);

    const command = await claude.fire('command.run', { command: 'guided-review', args: '' });

    assert.equal(command.text, 'claude-reviews: PhpStorm not found: only PhpStorm shows the guide');
    assert.deepEqual(claude.seen.submitted, []);
});

test('a guide that /guided-review did not ask for opens nothing', async () => {
    const { dir } = await session([]);
    const claude = await mod(dir, { launcher: '/opt/bin/phpstorm' });

    await claude.tool('write_guide', guide(['a.txt']));

    assert.equal(storms(claude, dir), 0);
});

test('/review-local phpstorm submits no prompt, and asks for a plain review even once a guide is written', async () => {
    const { dir, id } = await session([]);
    const claude = await mod(dir, { launcher: '/opt/bin/phpstorm' });
    await claude.tool('write_guide', guide(['a.txt']));
    await api('POST', `/api/sessions/${id}/show`, { guide: true });

    await claude.fire('command.run', { command: 'review-local', args: 'phpstorm' });

    assert.deepEqual(claude.seen.submitted, []);
    assert.equal(storms(claude, dir), 1);
    assert.equal((await api('GET', `/api/sessions/${id}`)).showGuide, false);
});

test('the guide prompt as the first prompt of a Claude session carries the threads waiting in its context', async () => {
    const { dir, id } = await session(['One', 'Two']);
    const claude = await mod(dir, { launcher: '/opt/bin/phpstorm' });
    await claude.fire('command.run', { command: 'guided-review', args: '' });

    const first = await claude.fire('prompt.submit', { text: claude.seen.submitted[0], wait: false, origin: { kind: 'plugin', name: 'local-reviews' } });

    assert.deepEqual(first.text, guidePrompt(dir, (await api('GET', `/api/sessions/${id}/tree`)).base));
    assert.deepEqual(first.context, [prompt(dir, 2)]);
});

/** A folder out of any repository, as the home of an Orca bot. */
const away = () => mkdtempSync(join(tmpdir(), 'bot-'));

test('a Claude session that starts out of any worktree, as an Orca bot, registers open_review and write_guide alone, and its poll reads no worktree until it opens one', async () => {
    const claude = await mod(away());

    await claude.poll();

    assert.deepEqual(claude.seen.tools.map(tool => tool.name), ['open_review', 'write_guide']);
    assert.deepEqual(claude.seen.fetched, []);
});

test('out of any worktree, a Send that leaves threads waiting in a review the bot opened, where no Claude session runs, wakes the bot once to start one there', async () => {
    const { dir, id } = await session([]);
    const claude = await mod(away());
    await claude.tool('open_review', { worktree: dir, where: 'browser' });
    await claude.poll();

    await send(id, 'And this?');
    await claude.poll();
    await claude.poll();

    assert.deepEqual(claude.seen.submitted, [reliefPrompt(dir, 1)]);
    assert.equal(reliefPrompt(dir, 1), `claude-reviews: 1 thread waits for Claude in the review of the worktree ${dir}, and no Claude session runs there to answer it. `
        + 'Start a Claude session in that worktree, as a worker of yours: it reads the threads at its first prompt. Do not answer them yourself.');
    assert.match(reliefPrompt(dir, 2), /^claude-reviews: 2 threads wait for Claude .* to answer them\. /);
    assert.deepEqual(claude.seen.spawned, []);
    assert.equal((await api('GET', `/api/sessions/${id}`)).claudeSession, false);
});

test('/review-local out of any worktree asks where, then has Claude open the review of the worktree of the conversation, and opens nothing itself', async () => {
    const claude = await mod(away(), { launcher: '/opt/bin/phpstorm', choice: 'PhpStorm' });

    const command = await claude.fire('command.run', { command: 'review-local', args: '' });

    assert.deepEqual(claude.seen.asked, ['Where to open the review?']);
    assert.deepEqual(claude.seen.submitted, [openPrompt('phpstorm', [])]);
    assert.match(openPrompt('phpstorm', []), /open_review, where "phpstorm"/);
    assert.match(openPrompt('phpstorm', []), /This Claude session runs in no worktree: name the worktree by its absolute path\.$/);
    assert.doesNotMatch(openPrompt('phpstorm', []), /The worktrees of the repository/);
    assert.match(command.text, /Claude opens the review/);
    assert.ok(!claude.seen.run.some(argv => argv.includes('/opt/bin/phpstorm')));

    const dismissed = await mod(away(), { launcher: '/opt/bin/phpstorm' });
    const nothing = await dismissed.fire('command.run', { command: 'review-local', args: '' });

    assert.deepEqual(dismissed.seen.submitted, []);
    assert.match(nothing.text, /nothing opened/);
});

test('out of any worktree, a Send made before the worker a relief asked for first polls wakes the bot no more, unless no Claude session polled within 2 minutes', async () => {
    const { dir, id } = await session(['Why?']);
    const claude = await mod(away());
    await claude.tool('open_review', { worktree: dir, where: 'browser' });
    await claude.poll();

    await send(id, 'And this?');
    await claude.poll();

    assert.deepEqual(claude.seen.submitted, [reliefPrompt(dir, 1)]);

    mock.timers.enable({ apis: ['Date'], now: Date.now() });
    try {
        mock.timers.tick(120_001);
        await claude.poll();
    } finally {
        mock.timers.reset();
    }

    assert.deepEqual(claude.seen.submitted, [reliefPrompt(dir, 1), reliefPrompt(dir, 2)]);
});

test('out of any worktree, once the worker a relief asked for polled, then ended, the next Send wakes the bot at once', async () => {
    const { dir, id } = await session(['Why?']);
    const claude = await mod(away());
    await claude.tool('open_review', { worktree: dir, where: 'browser' });
    await claude.poll();

    mock.timers.enable({ apis: ['Date'], now: Date.now() });
    try {
        await api('GET', `/api/sessions?worktree=${encodeURIComponent(dir)}&claude`);
        await claude.poll();
        mock.timers.tick(10_001);
        await send(id, 'And this?');
        await claude.poll();
    } finally {
        mock.timers.reset();
    }

    assert.deepEqual(claude.seen.submitted, [reliefPrompt(dir, 1), reliefPrompt(dir, 2)]);
});

test('out of any worktree, an open_review while a poll reads its worktree keeps it watched, even when that read answers that it has no open review', async () => {
    const { dir, id } = await session([]);
    const claude = await mod(away());
    await claude.tool('open_review', { worktree: dir, where: 'browser' });
    await api('POST', `/api/sessions/${id}/approve`, {});

    const read = claude.stall('GET /api/sessions?worktree=');
    const polled = claude.poll();
    await read.answered;
    await claude.tool('open_review', { worktree: dir, where: 'browser' });
    read.release();
    await polled;
    const { id: next } = await api('GET', `/api/sessions?worktree=${encodeURIComponent(dir)}`);
    await send(next, 'Why?');
    await claude.poll();

    assert.deepEqual(claude.seen.submitted, [reliefPrompt(dir, 1)]);
});

test('out of any worktree, a new review of the worktree after an Approve counts its Sends afresh: its first Send wakes the bot', async () => {
    const { dir, id } = await session(['Why?']);
    const claude = await mod(away());
    await claude.tool('open_review', { worktree: dir, where: 'browser' });
    await claude.poll();

    // Later than the worker the first relief asked for may take to start.
    mock.timers.enable({ apis: ['Date'], now: Date.now() + 120_001 });
    try {
        await api('POST', `/api/sessions/${id}/approve`, {});
        const { id: next } = await api('POST', '/api/sessions', { worktree: dir });
        await send(next, 'Again?');
        await claude.poll();
    } finally {
        mock.timers.reset();
    }

    assert.deepEqual(claude.seen.submitted, [reliefPrompt(dir, 1), reliefPrompt(dir, 1)]);
});

test('out of any worktree, the poll stops reading a worktree that has no open review any longer, until open_review opens it again', async () => {
    const { dir, id } = await session(['Why?']);
    const claude = await mod(away());
    await claude.tool('open_review', { worktree: dir, where: 'browser' });
    await claude.poll();

    await api('POST', `/api/sessions/${id}/approve`, {});
    await claude.poll();
    claude.seen.fetched.length = 0;
    await claude.poll();

    assert.deepEqual(claude.seen.fetched, []);

    await claude.tool('open_review', { worktree: dir, where: 'browser' });
    const { id: next } = await api('GET', `/api/sessions?worktree=${encodeURIComponent(dir)}`);
    await send(next, 'Again?');
    await claude.poll();

    assert.deepEqual(claude.seen.submitted, [reliefPrompt(dir, 1), reliefPrompt(dir, 1)]);
});

test('open_review out of any worktree opens the review, where write_guide then writes; a Send there wakes nobody while a Claude session runs in the worktree, and wakes the bot once it is gone', async () => {
    const { dir, id } = await session(['Why?']);
    const claude = await mod(away());
    // The worker of the worktree, a Claude session that polls it.
    const worker = () => api('GET', `/api/sessions?worktree=${encodeURIComponent(dir)}&claude`);
    await worker();

    const opened = await claude.tool('open_review', { worktree: dir, where: 'browser' });
    const written = await claude.tool('write_guide', guide(['a.txt']));
    await send(id, 'And this?');
    await worker();
    const prompted = await claude.fire('prompt.submit', { text: 'Next', wait: false, origin: { kind: 'composer' } });
    await claude.fire('turn.complete', { reason: 'answer', answer: '', turnId: 't1' });
    await claude.poll();

    assert.equal(opened.result, `Opened the review of ${dir}`);
    assert.match(written.result, /^Written on HEAD/);
    assert.equal(prompted.context, undefined);
    assert.deepEqual(claude.seen.submitted, []);
    assert.deepEqual(claude.seen.spawned, []);

    // The worker ends with the threads still waiting: its last read gets 10 s old.
    mock.timers.enable({ apis: ['Date'], now: Date.now() });
    try {
        mock.timers.tick(10_001);
        await claude.poll();
        await claude.poll();
    } finally {
        mock.timers.reset();
    }

    assert.deepEqual(claude.seen.submitted, [reliefPrompt(dir, 2)]);
});

test('/guided-review out of any worktree has Claude pick the worktree with open_review, which answers the guide prompt, and opens PhpStorm once write_guide is accepted', async () => {
    const { dir, id } = await session([]);
    const claude = await mod(away(), { launcher: '/opt/bin/phpstorm' });

    const command = await claude.fire('command.run', { command: 'guided-review', args: '' });
    const picked = await claude.tool('open_review', { worktree: dir, where: 'phpstorm' });
    const { base } = await api('GET', `/api/sessions/${id}/tree`);

    assert.equal(command.text, 'claude-reviews: Claude picks the worktree and writes its guide; PhpStorm opens once it is written');
    assert.deepEqual(claude.seen.submitted, [pickPrompt()]);
    assert.match(pickPrompt(), /open_review, where "phpstorm"/);
    assert.match(pickPrompt(), /ask the user .*AskUserQuestion/);
    assert.equal(picked.result, guidePrompt(dir, base));
    assert.equal(storms(claude, dir), 0);
    assert.equal((await api('GET', `/api/sessions/${id}`)).showRequestedAt, null);

    await claude.tool('write_guide', guide(['a.txt']));

    assert.equal(storms(claude, dir), 1, JSON.stringify(claude.seen.run));
    assert.equal((await api('GET', `/api/sessions/${id}`)).showGuide, true, 'PhpStorm shows the guide');
    await send(id, 'And this?');
    await claude.poll();

    assert.deepEqual(claude.seen.submitted, [pickPrompt(), reliefPrompt(dir, 1)], 'the bot watches the worktree it picked');
});

test('/guided-review out of any worktree without a PhpStorm launcher submits nothing and says that only PhpStorm shows the guide', async () => {
    const claude = await mod(away());

    const command = await claude.fire('command.run', { command: 'guided-review', args: '' });

    assert.deepEqual(claude.seen.submitted, []);
    assert.equal(command.text, 'claude-reviews: PhpStorm not found: only PhpStorm shows the guide');
});

test('in a host that gives a typed command no consent, as the chat of Orca, /review-local and /guided-review submit their prompt once the command returned', async () => {
    const claude = await mod(away(), { launcher: '/opt/bin/phpstorm', choice: 'PhpStorm', host: true });

    await claude.fire('command.run', { command: 'review-local', args: '' });
    await claude.fire('command.run', { command: 'guided-review', args: '' });
    await claude.settle();

    assert.deepEqual(claude.seen.submitted, [openPrompt('phpstorm', []), pickPrompt()]);
    assert.deepEqual(claude.seen.log, []);

    const { dir, id } = await session([]);
    const inside = await mod(dir, { launcher: '/opt/bin/phpstorm', host: true });

    await inside.fire('command.run', { command: 'guided-review', args: '' });
    await inside.settle();

    assert.deepEqual(inside.seen.submitted, [guidePrompt(dir, (await api('GET', `/api/sessions/${id}/tree`)).base)]);
    assert.equal(storms(inside, dir), 0, 'PhpStorm waits for the guide');
});

test('/guided-review out of any worktree asks for a guide only in the turn of its prompt: a later open_review, once that turn ended without one, opens the review where Claude says', async () => {
    const { dir, id } = await session([]);
    const claude = await mod(away(), { launcher: '/opt/bin/phpstorm' });

    await claude.fire('command.run', { command: 'guided-review', args: '' });
    // The end of a turn before the prompt entered, as the command's own in a chat of Orca, keeps the guide asked.
    await claude.fire('turn.complete', { reason: 'answer', answer: '', turnId: 't0' });
    await claude.fire('prompt.submit', { text: pickPrompt(), wait: false, origin: { kind: 'plugin', name: 'local-reviews' } });
    await claude.fire('turn.complete', { reason: 'interrupted', answer: '', turnId: 't1' });
    const opened = await claude.tool('open_review', { worktree: dir, where: 'browser' });
    await claude.fire('turn.complete', { reason: 'answer', answer: '', turnId: 't2' });

    assert.equal(opened.result, `Opened the review of ${dir}`);
    assert.equal(storms(claude, dir), 0);
    assert.equal((await api('GET', `/api/sessions/${id}`)).showRequestedAt, null);

    const asked = await mod(away(), { launcher: '/opt/bin/phpstorm' });
    await asked.fire('command.run', { command: 'guided-review', args: '' });
    await asked.fire('turn.complete', { reason: 'answer', answer: '', turnId: 't0' });

    assert.equal((await asked.tool('open_review', { worktree: dir, where: 'phpstorm' })).result, guidePrompt(dir, (await api('GET', `/api/sessions/${id}/tree`)).base));
});
