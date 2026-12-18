import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, watch, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { Server } from 'node:http';
import { dataHome, git, removeRepos, repo, vanish, write } from './fixture.ts';
import { notification, start } from './main.ts';

const data = join(dataHome(), 'claude-reviews');
let server: Server;
let base: string;
/** The notification commands the server ran, instead of showing them. */
const notified: string[][] = [];
before(async () => {
    // A gh that fails, ahead of the real one: the fixtures have no GitHub repository, and my login must not reach them.
    write(join(data, '..', 'bin'), { gh: '#!/bin/sh\nexit 1\n' });
    chmodSync(join(data, '..', 'bin', 'gh'), 0o755);
    process.env.PATH = `${join(data, '..', 'bin')}:${process.env.PATH}`;
    // Nor my global git config, which the server reads, as the CI has none: my remote.pushDefault must not decide the remote branch.
    process.env.HOME = join(data, '..');
    delete process.env.XDG_CONFIG_HOME;
    server = await start(0, argv => notified.push(argv));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
    server.close();
    removeRepos();
});

/** A git on the PATH that logs its arguments, runs `prelude`, then runs the real one; `restore` puts the PATH back. */
function shim(dir: string, prelude = ''): { log: string; restore: () => void } {
    const bin = join(dir, '.git', 'shim');
    const log = join(bin, 'log');
    write(bin, { git: `#!/bin/sh\necho "$*" >> '${log}'\n${prelude}\nexec '${execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()}' "$@"\n` });
    chmodSync(join(bin, 'git'), 0o755);
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    return { log, restore: () => { process.env.PATH = path; } };
}

async function api(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
    const auth = { authorization: `Bearer ${(server as unknown as { token: string }).token}` };
    const res = await fetch(`${base}${path}`, {
        method,
        headers: body === undefined ? auth : { ...auth, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
}

test('opening the session of a worktree twice creates one file under sessions/, with an id distinct from the path', async () => {
    const dir = repo({ 'a.txt': 'a\n' });

    const first = await api('POST', '/api/sessions', { worktree: dir });
    const second = await api('POST', '/api/sessions', { worktree: dir });

    assert.equal(first.status, 200);
    assert.match(first.body.id, /^[0-9a-f]{16}$/);
    assert.equal(second.body.id, first.body.id);
    assert.deepEqual(readdirSync(join(data, 'sessions')), [`${first.body.id}.json`]);
});

test('saving a session replaces its file by renaming a temporary file of the same directory, and leaves no temporary file', async () => {
    const dir = repo({ 'a.txt': 'a\n' });
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;
    const file = join(data, 'sessions', `${id}.json`);
    const inode = statSync(file).ino;
    const seen = new Set<string>();
    const watcher = watch(join(data, 'sessions'), (_, name) => seen.add(String(name)));

    await api('POST', `/api/sessions/${id}/threads`, { author: 'claude', path: 'a.txt', side: 'new', start: 1, end: 1, body: 'Hi' });
    await new Promise(resolve => setTimeout(resolve, 100));
    watcher.close();

    assert.notEqual(statSync(file).ino, inode, 'a new file took the place of the old one');
    assert.ok([...seen].some(name => name !== `${id}.json`), 'a temporary file was written next to it');
    assert.deepEqual(readdirSync(join(data, 'sessions')).filter(name => !name.endsWith('.json')), []);
});

test('a thread on a range of the new side anchors on its file, side, range, lines, up to 3 neighbors each way and diff excerpt, without any SHA', async () => {
    const dir = repo({ 'a.txt': 'one\ntwo\nthree\nfour\nfive\nsix\nseven\n' });
    write(dir, { 'a.txt': 'one\n2\n3\nfour\nfive\nsix\nseven\n' });
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;
    const shown = (await api('GET', `/api/sessions/${id}/diff`)).body;

    const opened = await api('POST', `/api/sessions/${id}/threads`, { author: 'me', base: shown.base, tree: shown.tree, path: 'a.txt', side: 'new', start: 2, end: 3, body: 'Why?' });

    assert.equal(opened.status, 200);
    const file = readFileSync(join(data, 'sessions', `${id}.json`), 'utf8');
    assert.deepEqual(JSON.parse(file).threads[0].anchor, {
        path: 'a.txt',
        side: 'new',
        start: 2,
        end: 3,
        lines: ['2', '3'],
        before: ['one'],
        after: ['four', 'five', 'six'],
        hunk: {
            header: '@@ -1,6 +1,6 @@',
            lines: [
                { type: 'context', oldNo: 1, newNo: 1, text: 'one' },
                { type: 'del', oldNo: 2, newNo: null, text: 'two' },
                { type: 'del', oldNo: 3, newNo: null, text: 'three' },
                { type: 'add', oldNo: null, newNo: 2, text: '2' },
                { type: 'add', oldNo: null, newNo: 3, text: '3' },
            ],
        },
    });
    assert.doesNotMatch(file, /[0-9a-f]{40}/);
});

test('a thread of mine anchors on the displayed base, even after HEAD moved', async () => {
    const dir = repo({ 'a.txt': 'one\ntwo\nthree\n' });
    write(dir, { 'a.txt': 'one\nTWO\nthree\n' });
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;
    const shown = (await api('GET', `/api/sessions/${id}/diff`)).body;
    git(dir, 'commit', '-qam', 'Claude commits');

    const opened = await api('POST', `/api/sessions/${id}/threads`, { author: 'me', base: shown.base, tree: shown.tree, path: 'a.txt', side: 'old', start: 2, end: 2, body: 'Why?' });

    assert.equal(opened.status, 200);
    const { anchor } = opened.body.threads[0];
    assert.deepEqual(anchor.lines, ['two']);
    assert.deepEqual(anchor.hunk.lines.map((line: any) => line.text), ['one', 'two']);
});

test('the diff of a session whose worktree is gone is a 400 naming its path', async () => {
    const dir = repo({ 'a.txt': 'a\n' });
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;
    renameSync(dir, `${dir}-gone`);

    const res = await api('GET', `/api/sessions/${id}/diff`).finally(() => renameSync(`${dir}-gone`, dir));

    assert.equal(res.status, 400);
    assert.equal(res.body.error, `No worktree at ${dir}`);
});

test('a thread path must be canonical, relative to the top of the worktree', async () => {
    const dir = repo({ 'd/a.txt': 'a\n' });
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;

    for (const path of ['./d/a.txt', 'd//a.txt', 'd/./a.txt', '/d/a.txt', '..', '.', 'd/../d/a.txt', 'd/']) {
        const refused = await api('POST', `/api/sessions/${id}/threads`, { author: 'claude', path, side: 'new', start: 1, end: 1, body: 'Hi' });
        assert.equal(refused.status, 400, path);
    }
});

test('a path marked Viewed must be canonical, relative to the top of the worktree', async () => {
    const dir = repo({ 'd/a.txt': 'a\n' });
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;
    const tree = await displayedTree(id);

    for (const path of ['..', '.', 'd/../d/a.txt', 'd/', './d/a.txt', '/d/a.txt']) {
        const refused = await api('POST', `/api/sessions/${id}/viewed`, { path, tree, viewed: true });
        assert.equal(refused.status, 400, path);
    }
});

/** A session on a fresh worktree, with a thread Claude opened on line 1 of a.txt. */
async function sessionWithThread(): Promise<{ dir: string; id: string; path: string }> {
    const dir = repo({ 'a.txt': 'a\n' });
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;
    await api('POST', `/api/sessions/${id}/threads`, { author: 'claude', path: 'a.txt', side: 'new', start: 1, end: 1, body: 'Look here' });
    return { dir, id, path: `/api/sessions/${id}/threads/1` };
}

async function displayedTree(id: string): Promise<string> {
    return (await api('GET', `/api/sessions/${id}/diff`)).body.tree;
}

test('a Pending message sent after a reply of Claude takes its date at the Send and its place after the reply', async () => {
    const { id, path } = await sessionWithThread();
    await api('POST', `${path}/messages`, { author: 'me', body: 'Mine' });
    await api('POST', `${path}/messages`, { author: 'claude', body: 'Meanwhile' });
    const pending = (await api('GET', `/api/sessions/${id}`)).body.threads[0];
    assert.deepEqual(pending.messages.map((m: any) => [m.body, m.date === null]), [['Look here', false], ['Mine', true], ['Meanwhile', false]]);
    const sentAfter = new Date().toISOString();

    const sent = await api('POST', `/api/sessions/${id}/send`, { tree: await displayedTree(id) });

    assert.equal(sent.status, 200);
    const [thread] = sent.body.threads;
    assert.deepEqual(thread.messages.map((m: any) => [m.author, m.body]), [['claude', 'Look here'], ['claude', 'Meanwhile'], ['me', 'Mine']]);
    assert.ok(thread.messages[2].date >= sentAfter);
    assert.equal(thread.messages[2].review, 1);
    assert.equal(thread.status, 'waiting-for-claude');
});

test('a Send commits the displayed tree under refs/claude-reviews/<session>/1, not the working tree changed since', async () => {
    const dir = repo({ 'a.txt': 'a\n' });
    write(dir, { 'a.txt': 'displayed\n' });
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;
    const tree = await displayedTree(id);
    write(dir, { 'a.txt': 'changed after\n' });

    await api('POST', `/api/sessions/${id}/send`, { tree });

    assert.equal(git(dir, 'rev-parse', `refs/claude-reviews/${id}/1^{tree}`).trim(), tree);
    assert.equal(git(dir, 'show', `refs/claude-reviews/${id}/1:a.txt`), 'displayed\n');
});

test('a Send takes its Snapshot without any user identity', async () => {
    const dir = repo({ 'a.txt': 'a\n' });
    git(dir, 'config', 'user.name', '');
    git(dir, 'config', 'user.email', '');
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;

    const sent = await api('POST', `/api/sessions/${id}/send`, { tree: await displayedTree(id) });

    assert.equal(sent.status, 200);
    assert.equal(sent.body.sends, 1);
});

test('a Send refuses a tree id of the wrong length, or an id that is not a tree, with a clear message', async () => {
    const dir = repo({ 'a.txt': 'a\n' });
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;
    const blob = git(dir, 'rev-parse', 'HEAD:a.txt').trim();

    const short = await api('POST', `/api/sessions/${id}/send`, { tree: `${blob}0` });
    const notTree = await api('POST', `/api/sessions/${id}/send`, { tree: blob });

    assert.equal(short.status, 400);
    assert.match(short.body.error, /40 or 64 hexadecimal/);
    assert.equal(notTree.status, 400);
    assert.match(notTree.body.error, new RegExp(`${blob} is not a tree`));
});

test('a Send without Pending message creates the next ref and publishes no message', async () => {
    const { dir, id } = await sessionWithThread();
    const before = (await api('GET', `/api/sessions/${id}`)).body.threads;
    await api('POST', `/api/sessions/${id}/send`, { tree: await displayedTree(id) });

    const sent = await api('POST', `/api/sessions/${id}/send`, { tree: await displayedTree(id) });

    assert.equal(sent.status, 200);
    assert.equal(sent.body.sends, 2);
    assert.deepEqual(sent.body.threads, before);
    assert.equal(git(dir, 'for-each-ref', '--format=%(refname)', `refs/claude-reviews/${id}/`), `refs/claude-reviews/${id}/1\nrefs/claude-reviews/${id}/2\n`);
});

test('a session says whether a Claude session read it, with ?claude, in the last 10 s, even before it existed', async t => {
    const dir = repo({ 'a.txt': 'a\n' });
    const before = await api('GET', `/api/sessions?worktree=${encodeURIComponent(dir)}&claude`);
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;
    const read = (await api('GET', `/api/sessions/${id}`)).body;
    await api('GET', `/api/sessions?worktree=${encodeURIComponent(dir)}`);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 10_001 });

    const later = (await api('GET', `/api/sessions/${id}`)).body;

    assert.equal(before.status, 404);
    assert.equal(read.claudeSession, true);
    assert.equal(later.claudeSession, false);
});

test('a session says the Claude session is Blocked, with ?claude&blocked, only while a thread waits for Claude, and for 10 s', async t => {
    const { dir, id, path } = await sessionWithThread();
    const read = async (query: string) => (await api('GET', `/api/sessions?worktree=${encodeURIComponent(dir)}${query}`)).body.claudeBlocked;
    const claudeSpokeLast = await read('&claude&blocked');
    await api('POST', `${path}/messages`, { author: 'me', body: 'Why?' });
    await api('POST', `/api/sessions/${id}/send`, { tree: await displayedTree(id) });
    const waiting = await read('&claude&blocked');
    const answered = await read('&claude');
    await read('&claude&blocked');
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 10_001 });

    const later = (await api('GET', `/api/sessions/${id}`)).body.claudeBlocked;

    assert.deepEqual([claudeSpokeLast, waiting, answered, later], [false, true, false, false]);
});

test('/show asks the IDE clients to show the session: the session carries the date of the request, null before', async () => {
    const { id } = await sessionWithThread();
    const before = (await api('GET', `/api/sessions/${id}`)).body;
    const asked = new Date().toISOString();

    const shown = await api('POST', `/api/sessions/${id}/show`, {});

    assert.equal(before.showRequestedAt, null);
    assert.equal(shown.status, 200);
    assert.ok(shown.body.showRequestedAt >= asked);
    assert.equal((await api('GET', `/api/sessions/${id}`)).body.showRequestedAt, shown.body.showRequestedAt);
    assert.equal((await api('POST', '/api/sessions/0000000000000000/show', {})).status, 404);
});

test('/show carries whether the request is for the guide, as /guided-review asks, until a plain one, as /review-local asks', async () => {
    const { id } = await sessionWithThread();
    const show = async (body: object) => api('POST', `/api/sessions/${id}/show`, body);
    const before = (await api('GET', `/api/sessions/${id}`)).body.showGuide;

    const guided = await show({ guide: true });
    const read = (await api('GET', `/api/sessions/${id}`)).body.showGuide;
    const plain = await show({});

    assert.deepEqual([before, guided.body.showGuide, read, plain.body.showGuide], [false, true, true, false]);
    assert.equal((await show({ guide: 'yes' })).status, 400);
});

test('a Send of some threads publishes only their Pending messages, and still takes its Snapshot', async () => {
    const { dir, id, path } = await sessionWithThread();
    await api('POST', `/api/sessions/${id}/threads`, { author: 'claude', path: 'a.txt', side: 'new', start: 1, end: 1, body: 'And here' });
    await api('POST', `${path}/messages`, { author: 'me', body: 'Kept' });
    await api('POST', `/api/sessions/${id}/threads/2/messages`, { author: 'me', body: 'Sent' });

    const sent = await api('POST', `/api/sessions/${id}/send`, { tree: await displayedTree(id), threads: [2] });

    assert.equal(sent.status, 200);
    assert.deepEqual(sent.body.threads.map((t: any) => t.messages.map((m: any) => [m.body, m.review ?? null])), [[['Look here', null], ['Kept', null]], [['And here', null], ['Sent', 1]]]);
    assert.equal(sent.body.threads[0].messages[1].date, null);
    assert.equal(sent.body.sends, 1);
    assert.equal(git(dir, 'for-each-ref', '--format=%(refname)', `refs/claude-reviews/${id}/`), `refs/claude-reviews/${id}/1\n`);
});

test('a Send refuses threads that are not a list of thread ids of the session, before taking its Snapshot', async () => {
    const { dir, id } = await sessionWithThread();
    const tree = await displayedTree(id);

    for (const threads of ['1', [1.5], ['1'], null]) {
        assert.equal((await api('POST', `/api/sessions/${id}/send`, { tree, threads })).status, 400, JSON.stringify(threads));
    }
    assert.equal((await api('POST', `/api/sessions/${id}/send`, { tree, threads: [9] })).status, 404);
    assert.equal(git(dir, 'for-each-ref', `refs/claude-reviews/${id}/`), '');
});

test('a thread is not readonly until I check it, and a readonly that is not a boolean is refused', async () => {
    const { id, path } = await sessionWithThread();
    assert.equal((await api('GET', `/api/sessions/${id}`)).body.threads[0].readonly, false);

    const checked = await api('POST', `${path}/readonly`, { readonly: true });
    assert.equal(checked.status, 200);
    assert.equal(checked.body.threads[0].readonly, true);
    assert.equal((await api('POST', `${path}/readonly`, { readonly: false })).body.threads[0].readonly, false);
    assert.equal((await api('POST', `${path}/readonly`, { readonly: 'yes' })).status, 400);
    assert.equal((await api('POST', `/api/sessions/${id}/threads/9/readonly`, { readonly: true })).status, 404);
});

test('a Send records its review message and its readonly under its number, and a Send with neither records nothing', async () => {
    const { id, path } = await sessionWithThread();
    await api('POST', `${path}/messages`, { author: 'me', body: 'Why?' });

    const sent = await api('POST', `/api/sessions/${id}/send`, { tree: await displayedTree(id), body: 'Explain, do not change anything', readonly: true });
    assert.equal(sent.status, 200);
    assert.deepEqual(sent.body.reviews, [{ review: 1, body: 'Explain, do not change anything', readonly: true }]);
    assert.equal(sent.body.threads[0].messages[1].review, 1);

    const again = await api('POST', `/api/sessions/${id}/send`, { tree: await displayedTree(id), body: '  ', readonly: false });
    assert.deepEqual(again.body.reviews, [{ review: 1, body: 'Explain, do not change anything', readonly: true }]);
    const readonlyOnly = await api('POST', `/api/sessions/${id}/send`, { tree: await displayedTree(id), readonly: true });
    assert.deepEqual(readonlyOnly.body.reviews.at(-1), { review: 3, body: '', readonly: true });
});

test('a thread is sentReadonly while the Send that published my last message in it was readonly', async () => {
    const { id, path } = await sessionWithThread();
    await api('POST', `/api/sessions/${id}/threads`, { author: 'claude', path: 'a.txt', side: 'new', start: 1, end: 1, body: 'And here' });
    assert.deepEqual((await api('GET', `/api/sessions/${id}`)).body.threads.map((t: any) => t.sentReadonly), [false, false]);
    await api('POST', `${path}/messages`, { author: 'me', body: 'Why?' });

    const sent = await api('POST', `/api/sessions/${id}/send`, { tree: await displayedTree(id), readonly: true });
    assert.deepEqual(sent.body.threads.map((t: any) => [t.readonly, t.sentReadonly]), [[false, true], [false, false]]);
    assert.equal((await api('GET', `/api/sessions/${id}`)).body.threads[0].sentReadonly, true);

    await api('POST', `/api/sessions/${id}/threads/2/messages`, { author: 'me', body: 'And?' });
    const other = await api('POST', `/api/sessions/${id}/send`, { tree: await displayedTree(id) });
    assert.deepEqual(other.body.threads.map((t: any) => t.sentReadonly), [true, false]);

    await api('POST', `${path}/messages`, { author: 'me', body: 'Now change it' });
    const again = await api('POST', `/api/sessions/${id}/send`, { tree: await displayedTree(id), body: 'Go' });
    assert.equal(again.body.threads[0].sentReadonly, false);
});

test('a Send refuses a review message that is not a string, or a readonly that is not a boolean, before taking its Snapshot', async () => {
    const { dir, id } = await sessionWithThread();
    const tree = await displayedTree(id);

    assert.equal((await api('POST', `/api/sessions/${id}/send`, { tree, body: 1 })).status, 400);
    assert.equal((await api('POST', `/api/sessions/${id}/send`, { tree, readonly: 'yes' })).status, 400);
    assert.equal(git(dir, 'for-each-ref', `refs/claude-reviews/${id}/`), '');
});

test('a Resolved thread no longer waits for Claude, a reply of Claude does not reopen it, a message of mine is refused until its Unresolve', async () => {
    const { id, path } = await sessionWithThread();
    await api('POST', `${path}/messages`, { author: 'me', body: 'Thanks' });
    await api('POST', `/api/sessions/${id}/send`, { tree: await displayedTree(id) });

    const resolved = await api('POST', `${path}/resolve`, {});
    assert.equal(resolved.status, 200);
    assert.equal(resolved.body.threads[0].status, 'resolved');

    const replied = await api('POST', `${path}/messages`, { author: 'claude', body: 'You are welcome' });
    assert.equal(replied.body.threads[0].status, 'resolved');

    const refused = await api('POST', `${path}/messages`, { author: 'me', body: 'One more thing' });
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, /Resolved/);

    const unresolved = await api('POST', `${path}/unresolve`, {});
    assert.equal(unresolved.status, 200);
    assert.equal(unresolved.body.threads[0].resolved, false);
    assert.equal(unresolved.body.threads[0].status, 'open');
    assert.equal((await api('POST', `${path}/messages`, { author: 'me', body: 'One more thing' })).status, 200);
});

test('a Pending message of a Resolved thread waits for its Unresolve: the Send leaves it Pending, and the thread Resolved', async () => {
    const { id, path } = await sessionWithThread();
    await api('POST', `${path}/messages`, { author: 'me', body: 'Written, then resolved' });
    await api('POST', `${path}/resolve`, {});

    const sent = await api('POST', `/api/sessions/${id}/send`, { tree: await displayedTree(id) });
    assert.equal(sent.body.threads[0].resolved, true);
    assert.equal(sent.body.threads[0].messages[1].date, null);

    await api('POST', `${path}/unresolve`, {});
    const resent = await api('POST', `/api/sessions/${id}/send`, { tree: await displayedTree(id) });
    assert.equal(resent.body.threads[0].messages[1].review, 2);
    assert.equal(resent.body.threads[0].status, 'waiting-for-claude');
});

test('an Approve with a Pending message is refused', async () => {
    const { id, path } = await sessionWithThread();
    await api('POST', `${path}/messages`, { author: 'me', body: 'Not sent yet' });

    const approved = await api('POST', `/api/sessions/${id}/approve`, {});

    assert.equal(approved.status, 409);
    assert.match(approved.body.error, /Pending/);
    assert.equal((await api('GET', `/api/sessions/${id}`)).body.approvedAt, null);
});

test('an Approve archives the session under archive/<id>, deletes its refs, keeps its URL readable, and the worktree opens a new session', async () => {
    const { dir, id } = await sessionWithThread();
    await api('POST', `/api/sessions/${id}/send`, { tree: await displayedTree(id) });

    const approved = await api('POST', `/api/sessions/${id}/approve`, {});

    assert.equal(approved.status, 200);
    assert.ok(approved.body.approvedAt);
    assert.equal(approved.body.closedBecause, undefined);
    assert.equal(existsSync(join(data, 'sessions', `${id}.json`)), false);
    assert.ok(JSON.parse(readFileSync(join(data, 'archive', `${id}.json`), 'utf8')).approvedAt);
    assert.equal(git(dir, 'for-each-ref', `refs/claude-reviews/${id}/`), '');
    const read = await api('GET', `/api/sessions/${id}`);
    assert.equal(read.status, 200);
    assert.equal(read.body.threads[0].messages[0].body, 'Look here');
    assert.notEqual((await api('POST', '/api/sessions', { worktree: dir })).body.id, id);
});

test('an Approve whose refs cannot be deleted still archives the session', async () => {
    const { dir, id } = await sessionWithThread();
    rmSync(dir, { recursive: true, force: true });

    const approved = await api('POST', `/api/sessions/${id}/approve`, {});

    assert.equal(approved.status, 200);
    assert.equal(existsSync(join(data, 'sessions', `${id}.json`)), false);
    assert.ok(existsSync(join(data, 'archive', `${id}.json`)));
});

test('a session file that cannot be read is a server error, not a missing session', async () => {
    const id = '0123456789abcdef';
    mkdirSync(join(data, 'archive', `${id}.json`), { recursive: true });

    const read = await api('GET', `/api/sessions/${id}`);

    assert.equal(read.status, 500);
    assert.match(read.body.error, /EISDIR/);
});

test('a body over 1 MB is refused with 413', async () => {
    const res = await fetch(`${base}/api/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${(server as unknown as { token: string }).token}` },
        body: JSON.stringify({ worktree: `/${'x'.repeat(1024 * 1024)}` }),
    });

    assert.equal(res.status, 413);
});

test('an approved session refuses the reply_to_thread and open_thread of Claude with "session approved", and writes nothing', async () => {
    const { id, path } = await sessionWithThread();
    await api('POST', `/api/sessions/${id}/approve`, {});
    const archived = readFileSync(join(data, 'archive', `${id}.json`), 'utf8');

    const replied = await api('POST', `${path}/messages`, { author: 'claude', body: 'Late reply' });
    const opened = await api('POST', `/api/sessions/${id}/threads`, { author: 'claude', path: 'a.txt', side: 'new', start: 1, end: 1, body: 'Late thread' });

    for (const refused of [replied, opened]) {
        assert.equal(refused.status, 409);
        assert.equal(refused.body.error, 'session approved');
    }
    assert.equal(readFileSync(join(data, 'archive', `${id}.json`), 'utf8'), archived);
    assert.equal(existsSync(join(data, 'sessions', `${id}.json`)), false);
});

test('on a worktree without open session, the open_thread of Claude opens one, with a thread open without Send', async () => {
    const dir = repo({ 'a.txt': 'a\n' });
    write(dir, { 'b.txt': 'not displayed anywhere yet\n' });

    // The mod's open_thread: the open session of the worktree, created if needed, then the thread.
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;
    const opened = await api('POST', `/api/sessions/${id}/threads`, { author: 'claude', path: 'b.txt', side: 'new', start: 1, end: 1, body: 'New file' });

    assert.equal(opened.status, 200);
    assert.equal(opened.body.sends, 0);
    assert.equal(opened.body.threads[0].status, 'open');
    assert.deepEqual(opened.body.threads[0].anchor.lines, ['not displayed anywhere yet']);
    assert.ok(existsSync(join(data, 'sessions', `${id}.json`)));
});

test('a reply of Claude in a thread whose only message is a Pending one of mine is refused, so it cannot pass before mine at the Send', async () => {
    const dir = repo({ 'a.txt': 'a\n' });
    write(dir, { 'a.txt': 'b\n' });
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;
    const shown = (await api('GET', `/api/sessions/${id}/diff`)).body;
    await api('POST', `/api/sessions/${id}/threads`, { author: 'me', base: shown.base, tree: shown.tree, path: 'a.txt', side: 'new', start: 1, end: 1, body: 'Why?' });

    const refused = await api('POST', `/api/sessions/${id}/threads/1/messages`, { author: 'claude', body: 'Too early' });

    assert.equal(refused.status, 409);
    assert.deepEqual((await api('GET', `/api/sessions/${id}`)).body.threads[0].messages.map((m: any) => m.body), ['Why?']);
});

test('GET /api/sessions?worktree= finds the open session of a worktree without creating one', async () => {
    const dir = repo({ 'a.txt': 'a\n', 'sub/b.txt': 'b\n' });
    const files = () => readdirSync(join(data, 'sessions')).length;
    const before = files();

    assert.equal((await api('GET', `/api/sessions?worktree=${encodeURIComponent(dir)}`)).status, 404);
    assert.equal(files(), before);

    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;
    const found = await api('GET', `/api/sessions?worktree=${encodeURIComponent(join(dir, 'sub'))}`);
    assert.equal(found.status, 200);
    assert.equal(found.body.id, id);

    await api('POST', `/api/sessions/${id}/approve`, {});
    assert.equal((await api('GET', `/api/sessions?worktree=${encodeURIComponent(dir)}`)).status, 404);
});

test('a session file gone between the listing and its reading, approved meanwhile, does not hide the session of another worktree', async () => {
    const dir = repo({ 'a.txt': 'a\n' });
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;
    // A link to nothing is listed, then cannot be read: what an Approve does between the two.
    const gone = join(data, 'sessions', '0000000000000000.json');
    symlinkSync(join(data, 'nowhere.json'), gone);
    try {
        const found = await api('GET', `/api/sessions?worktree=${encodeURIComponent(dir)}`);

        assert.equal(found.status, 200);
        assert.equal(found.body.id, id);
    } finally {
        unlinkSync(gone);
    }
});

function commit(dir: string, files: Record<string, string>): void {
    write(dir, files);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', Object.keys(files).join(' '));
}

/** A worktree on branch mine, started from origin/HEAD (branch upstream), which then got a commit of its own; without any remote. */
function forkedFromOrigin(): string {
    const dir = repo({ 'a.txt': 'a\n' });
    git(dir, 'checkout', '-qb', 'upstream');
    git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    git(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
    git(dir, 'checkout', '-qb', 'mine');
    commit(dir, { 'mine.txt': 'mine\n' });
    git(dir, 'checkout', '-q', 'upstream');
    commit(dir, { 'theirs.txt': 'theirs\n' });
    git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    git(dir, 'checkout', '-q', 'mine');
    return dir;
}

test('the diff against origin/HEAD starts from the merge-base: a commit added on origin/HEAD since does not show', async () => {
    const dir = forkedFromOrigin();
    write(dir, { 'uncommitted.txt': 'u\n' });
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;

    const chosen = await api('POST', `/api/sessions/${id}/base`, { base: 'origin/HEAD' });
    const shown = await api('GET', `/api/sessions/${id}/diff`);

    assert.equal(chosen.status, 200);
    assert.equal(chosen.body.base, 'origin/HEAD');
    assert.equal(shown.body.ref, 'origin/HEAD');
    assert.deepEqual(shown.body.files.map((file: any) => file.path), ['mine.txt', 'uncommitted.txt']);
});

/** A gh on the PATH that answers `pr list` with `pulls`, and fails at anything else; `restore` puts the PATH back. */
function fakeGh(dir: string, pulls: object[]): { restore: () => void } {
    const bin = join(dir, '.git', 'gh-bin');
    write(bin, { gh: `#!/bin/sh\n[ "$1 $2" = "pr list" ] || exit 1\ncat <<'JSON'\n${JSON.stringify(pulls)}\nJSON\n` });
    chmodSync(join(bin, 'gh'), 0o755);
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    return { restore: () => { process.env.PATH = path; } };
}

/**
 * Branch mine, with commits of its own, among branches far, mid and near, from the farthest merge-base to the nearest;
 * origin/HEAD points at origin/main, the first commit, and origin has mid, feature and other too.
 */
function branches(): string {
    const dir = repo({ 'a.txt': 'a\n' });
    git(dir, 'branch', '-m', 'far');
    git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    git(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
    git(dir, 'checkout', '-qb', 'mine');
    commit(dir, { 'b.txt': 'b\n' });
    git(dir, 'branch', 'mid');
    git(dir, 'update-ref', 'refs/remotes/origin/mid', 'HEAD');
    commit(dir, { 'c.txt': 'c\n' });
    git(dir, 'branch', 'near');
    git(dir, 'update-ref', 'refs/remotes/origin/feature', 'HEAD');
    git(dir, 'update-ref', 'refs/remotes/origin/other', 'HEAD');
    commit(dir, { 'd.txt': 'd\n' });
    for (const branch of ['far', 'mid']) {
        git(dir, 'checkout', '-q', branch);
        commit(dir, { [`${branch}.txt`]: `${branch}\n` });
    }
    git(dir, 'checkout', '-q', 'mine');
    return dir;
}

test('the bases are Uncommitted changes, Since my last review, the default branch and the base branch of the pull request of the branch, and no other branch can be chosen', async () => {
    const dir = branches();
    const { restore } = fakeGh(dir, [
        { number: 5, title: 'Mine', headRefName: 'mine', baseRefName: 'mid', isCrossRepository: false },
        { number: 7, title: 'Add the feature', headRefName: 'feature', baseRefName: 'main', isCrossRepository: false },
        { number: 8, title: 'From a fork', headRefName: 'other', baseRefName: 'main', isCrossRepository: true },
        { number: 9, title: 'Not fetched', headRefName: 'gone', baseRefName: 'main', isCrossRepository: false },
    ]);
    try {
        const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;

        const listed = await api('GET', `/api/sessions/${id}/bases`);
        const chosen = await api('POST', `/api/sessions/${id}/base`, { base: 'refs/remotes/origin/feature' });

        assert.equal(listed.status, 200);
        assert.deepEqual(listed.body, [
            { ref: 'HEAD', name: 'Uncommitted changes' },
            { ref: 'last-review', name: 'Since my last review', disabled: true },
            { ref: 'origin/HEAD', name: 'main (default branch)' },
            { ref: 'refs/remotes/origin/mid', name: 'mid (base branch)' },
        ]);
        assert.equal(chosen.status, 400);
    } finally {
        restore();
    }
});

test('the pull request of a branch pushed to a fork gives the base branch and the remote branch, not the pull request of another fork from a branch of the same name', async () => {
    const dir = branches();
    git(dir, 'remote', 'add', 'fork', 'git@github.com:Me/app.git');
    git(dir, 'update-ref', 'refs/remotes/fork/mine', 'HEAD');
    const { restore } = fakeGh(dir, [
        { number: 6, title: 'Another fork', headRefName: 'mine', baseRefName: 'far', isCrossRepository: true, headRepositoryOwner: { login: 'e' } },
        { number: 5, title: 'Mine', headRefName: 'mine', baseRefName: 'mid', isCrossRepository: true, headRepositoryOwner: { login: 'me' } },
    ]);
    try {
        const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;

        const listed = (await api('GET', `/api/sessions/${id}/bases`)).body;

        assert.deepEqual(listed.slice(2), [
            { ref: 'origin/HEAD', name: 'main (default branch)' },
            { ref: 'refs/remotes/origin/mid', name: 'mid (base branch)' },
            { ref: 'refs/remotes/fork/mine', name: 'fork/mine (remote branch)' },
        ]);
    } finally {
        restore();
    }
});

test('without gh, the base branch is the nearest local branch, is the default branch when it bears its name, and none on the default branch', async () => {
    const dir = branches();
    const other = branches();
    git(other, 'branch', '-m', 'near', 'main');
    const onDefault = branches();
    git(onDefault, 'branch', '-m', 'mine', 'main');
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;
    const { id: same } = (await api('POST', '/api/sessions', { worktree: other })).body;
    const { id: main } = (await api('POST', '/api/sessions', { worktree: onDefault })).body;

    const listed = (await api('GET', `/api/sessions/${id}/bases`)).body;
    const merged = (await api('GET', `/api/sessions/${same}/bases`)).body;
    const none = (await api('GET', `/api/sessions/${main}/bases`)).body;

    assert.deepEqual(listed.slice(2), [
        { ref: 'origin/HEAD', name: 'main (default branch)' },
        { ref: 'refs/heads/near', name: 'near (base branch)' },
    ]);
    assert.deepEqual(merged.slice(2), [{ ref: 'origin/HEAD', name: 'main (default and base branch)' }]);
    assert.deepEqual(none.slice(2), [{ ref: 'origin/HEAD', name: 'main (default branch)' }]);
});

test('the branch pushed to origin is a base, which shows only the commits made locally since the push', async () => {
    const dir = branches();
    git(dir, 'update-ref', 'refs/remotes/origin/mine', 'HEAD~1');
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;

    const listed = (await api('GET', `/api/sessions/${id}/bases`)).body;
    const chosen = await api('POST', `/api/sessions/${id}/base`, { base: 'refs/remotes/origin/mine' });
    const shown = (await api('GET', `/api/sessions/${id}/diff`)).body;

    assert.deepEqual(listed.slice(2), [
        { ref: 'origin/HEAD', name: 'main (default branch)' },
        { ref: 'refs/heads/near', name: 'near (base branch)' },
        { ref: 'refs/remotes/origin/mine', name: 'origin/mine (remote branch)' },
    ]);
    assert.equal(chosen.status, 200);
    assert.deepEqual(shown.files.map((file: any) => file.path), ['d.txt']);
});

test('the remote branch is the upstream of the branch, on any remote, and the default branch is not offered twice', async () => {
    const dir = branches();
    git(dir, 'update-ref', 'refs/remotes/origin/mine', 'HEAD');
    git(dir, 'remote', 'add', 'fork', 'git@github.com:me/app.git');
    git(dir, 'update-ref', 'refs/remotes/fork/mine', 'HEAD~1');
    git(dir, 'branch', '-q', '--set-upstream-to', 'fork/mine');
    const onDefault = branches();
    git(onDefault, 'branch', '-m', 'mine', 'main');
    git(onDefault, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    git(onDefault, 'remote', 'add', 'origin', 'git@github.com:me/app.git');
    git(onDefault, 'branch', '-q', '--set-upstream-to', 'origin/main');
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;
    const { id: main } = (await api('POST', '/api/sessions', { worktree: onDefault })).body;

    const listed = (await api('GET', `/api/sessions/${id}/bases`)).body;
    const none = (await api('GET', `/api/sessions/${main}/bases`)).body;

    assert.deepEqual(listed.slice(4), [{ ref: 'refs/remotes/fork/mine', name: 'fork/mine (remote branch)' }]);
    assert.deepEqual(none.slice(2), [{ ref: 'origin/HEAD', name: 'main (default branch)' }]);
});

test('an upstream of another name is not the remote branch: origin/<branch> is, and the base branch is not offered twice', async () => {
    const dir = branches();
    git(dir, 'remote', 'add', 'origin', 'git@github.com:me/app.git');
    git(dir, 'update-ref', 'refs/remotes/origin/mine', 'HEAD~1');
    git(dir, 'branch', '-q', '--set-upstream-to', 'origin/mid');
    const fromDefault = branches();
    git(fromDefault, 'remote', 'add', 'origin', 'git@github.com:me/app.git');
    git(fromDefault, 'update-ref', 'refs/remotes/origin/mine', 'HEAD~1');
    git(fromDefault, 'branch', '-q', '--set-upstream-to', 'origin/main');
    const { restore } = fakeGh(dir, [{ number: 5, title: 'Mine', headRefName: 'mine', baseRefName: 'mid', isCrossRepository: false }]);
    try {
        const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;
        const listed = (await api('GET', `/api/sessions/${id}/bases`)).body;

        assert.deepEqual(listed.slice(2), [
            { ref: 'origin/HEAD', name: 'main (default branch)' },
            { ref: 'refs/remotes/origin/mid', name: 'mid (base branch)' },
            { ref: 'refs/remotes/origin/mine', name: 'origin/mine (remote branch)' },
        ]);
    } finally {
        restore();
    }
    const { id } = (await api('POST', '/api/sessions', { worktree: fromDefault })).body;
    const listed = (await api('GET', `/api/sessions/${id}/bases`)).body;

    assert.deepEqual(listed.slice(4), [{ ref: 'refs/remotes/origin/mine', name: 'origin/mine (remote branch)' }]);
});

test('the remote branch is where git pushes the branch, a fork of remote.pushDefault while the upstream is the base branch', async () => {
    const dir = branches();
    git(dir, 'remote', 'add', 'origin', 'git@github.com:upstream/app.git');
    git(dir, 'remote', 'add', 'fork', 'git@github.com:me/app.git');
    git(dir, 'update-ref', 'refs/remotes/fork/mine', 'HEAD~1');
    git(dir, 'branch', '-q', '--set-upstream-to', 'origin/mid');
    git(dir, 'config', 'remote.pushDefault', 'fork');
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;

    const listed = (await api('GET', `/api/sessions/${id}/bases`)).body;

    assert.deepEqual(listed.slice(4), [{ ref: 'refs/remotes/fork/mine', name: 'fork/mine (remote branch)' }]);
});

test('the branch of its pushRemote is the remote branch, before an upstream of the same name', async () => {
    const dir = branches();
    git(dir, 'remote', 'add', 'origin', 'git@github.com:upstream/app.git');
    git(dir, 'remote', 'add', 'fork', 'git@github.com:me/app.git');
    git(dir, 'update-ref', 'refs/remotes/origin/mine', 'HEAD~1');
    git(dir, 'update-ref', 'refs/remotes/fork/mine', 'HEAD~1');
    git(dir, 'branch', '-q', '--set-upstream-to', 'origin/mine');
    git(dir, 'config', 'branch.mine.pushRemote', 'fork');
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;

    const listed = (await api('GET', `/api/sessions/${id}/bases`)).body;

    assert.deepEqual(listed.slice(4), [{ ref: 'refs/remotes/fork/mine', name: 'fork/mine (remote branch)' }]);
});

test('an upstream whose name only ends with the name of the branch is not the remote branch', async () => {
    const dir = branches();
    git(dir, 'remote', 'add', 'origin', 'git@github.com:me/app.git');
    git(dir, 'update-ref', 'refs/remotes/origin/old/mine', 'HEAD~2');
    git(dir, 'update-ref', 'refs/remotes/origin/mine', 'HEAD~1');
    git(dir, 'branch', '-q', '--set-upstream-to', 'origin/old/mine');
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;

    const listed = (await api('GET', `/api/sessions/${id}/bases`)).body;

    assert.deepEqual(listed.slice(4), [{ ref: 'refs/remotes/origin/mine', name: 'origin/mine (remote branch)' }]);
});

test('the diff Since my last review shows only what changed after the Send', async () => {
    const dir = repo({ 'a.txt': 'a\n', 'b.txt': 'b\n' });
    write(dir, { 'a.txt': 'sent\n' });
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;
    await api('POST', `/api/sessions/${id}/send`, { tree: await displayedTree(id) });
    write(dir, { 'b.txt': 'after the Send\n' });

    const chosen = await api('POST', `/api/sessions/${id}/base`, { base: 'last-review' });
    const shown = await api('GET', `/api/sessions/${id}/diff`);

    assert.equal(chosen.status, 200);
    assert.equal(shown.body.ref, 'last-review');
    assert.deepEqual(shown.body.files.map((file: any) => file.path), ['b.txt']);
    assert.deepEqual(shown.body.files[0].hunks[0].lines.map((line: any) => [line.type, line.text]), [['del', 'b'], ['add', 'after the Send']]);
});

test('a diff asked again for the same base and tree does not run git diff again', async () => {
    const dir = repo({ 'a.txt': 'a\n' });
    // Content of its own: another test of the same second could have diffed the same pair already.
    write(dir, { 'a.txt': `${dir}\n` });
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;
    const { log, restore } = shim(dir);
    const diffs = () => readFileSync(log, 'utf8').split('\n').filter(args => / diff --no-color /.test(args)).length;
    try {
        const first = await api('GET', `/api/sessions/${id}/diff`);
        const second = await api('GET', `/api/sessions/${id}/diff`);

        assert.deepEqual(second.body, first.body);
        assert.equal(diffs(), 1);
        write(dir, { 'a.txt': `${dir} changed\n` });
        await api('GET', `/api/sessions/${id}/diff`);
        assert.equal(diffs(), 2);
    } finally {
        restore();
    }
});

test('Since my last review cannot be chosen before the first Send, nor a base the worktree does not have', async () => {
    const dir = repo({ 'a.txt': 'a\n' });
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;

    for (const base of ['last-review', 'origin/HEAD', 'refs/heads/nowhere', 'HEAD~1']) {
        const refused = await api('POST', `/api/sessions/${id}/base`, { base });
        assert.equal(refused.status, 400, base);
    }
    assert.equal((await api('GET', `/api/sessions/${id}`)).body.base, 'HEAD');
});

test('the lines around a thread out of the diff are numbered on the other side past hunks that only delete or only add lines', async () => {
    const lines = Array.from({ length: 30 }, (_, i) => `l${i + 1}`);
    const dir = repo({ 'a.txt': `${lines.join('\n')}\n` });
    // Without context lines, a hunk numbers lines of one side only.
    git(dir, 'config', 'diff.context', '0');
    write(dir, { 'a.txt': `${[...lines.slice(0, 4), ...lines.slice(6, 10), 'x', 'y', 'z', ...lines.slice(10)].join('\n')}\n` });
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;
    await api('POST', `/api/sessions/${id}/threads`, { author: 'claude', path: 'a.txt', side: 'new', start: 18, end: 18, body: 'Here' });
    const { base, tree } = (await api('GET', `/api/sessions/${id}/diff`)).body;

    const placed = await api('GET', `/api/sessions/${id}?base=${base}&tree=${tree}`);

    assert.deepEqual(placed.body.threads[0].at.context.map((line: any) => [line.oldNo, line.newNo, line.text]), [
        [14, 15, 'l14'], [15, 16, 'l15'], [16, 17, 'l16'], [17, 18, 'l17'], [18, 19, 'l18'], [19, 20, 'l19'], [20, 21, 'l20'],
    ]);
});

test('a thread on a file gone is Outdated, but a git that fails to read a file is a server error', async () => {
    const dir = repo({ 'a.txt': 'one\ntwo\n', 'b.txt': 'three\n' });
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;
    await api('POST', `/api/sessions/${id}/threads`, { author: 'claude', path: 'a.txt', side: 'new', start: 1, end: 1, body: 'Here' });
    await api('POST', `/api/sessions/${id}/threads`, { author: 'claude', path: 'b.txt', side: 'new', start: 1, end: 1, body: 'There' });
    unlinkSync(join(dir, 'b.txt'));
    const { base, tree } = (await api('GET', `/api/sessions/${id}/diff`)).body;
    assert.deepEqual((await api('GET', `/api/sessions/${id}?base=${base}&tree=${tree}`)).body.threads.map((thread: any) => thread.at), [
        { start: 1, end: 1, context: [{ type: 'context', oldNo: 1, newNo: 1, text: 'one' }, { type: 'context', oldNo: 2, newNo: 2, text: 'two' }] },
        null,
    ]);
    // Any read of an object's content fails, as with too many open files.
    const { restore } = shim(dir, 'case "$1 $2" in "cat-file -t") ;; cat-file*) echo "error: too many open files" >&2; exit 128;; esac');
    try {
        const placed = await api('GET', `/api/sessions/${id}?base=${base}&tree=${tree}`);

        assert.equal(placed.status, 500);
    } finally {
        restore();
    }
});

test('a diff computed with whitespace is not served from the cache when asked with ?w=1, which hides it', async () => {
    // A content of its own, so no other test cached this pair of ids.
    const dir = repo({ 'a.txt': 'cache\nwhitespace\n' });
    write(dir, { 'a.txt': 'cache\n\twhitespace\n' });
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;
    assert.deepEqual((await api('GET', `/api/sessions/${id}/diff`)).body.files.map((file: any) => file.path), ['a.txt']);

    const hidden = await api('GET', `/api/sessions/${id}/diff?w=1`);

    assert.equal(hidden.status, 200);
    assert.deepEqual(hidden.body.files, []);
});

test('/diff with ?base=&tree= diffs those ids, not the working tree of now', async () => {
    const dir = repo({ 'a.txt': 'one\ntwo\n' });
    write(dir, { 'a.txt': 'one\n  two\nthree\n' });
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;
    const shown = (await api('GET', `/api/sessions/${id}/diff`)).body;
    write(dir, { 'a.txt': 'zero\n' });

    const again = await api('GET', `/api/sessions/${id}/diff?base=${shown.base}&tree=${shown.tree}&w=1`);

    assert.equal(again.status, 200);
    assert.deepEqual([again.body.base, again.body.tree], [shown.base, shown.tree]);
    assert.deepEqual(again.body.files[0].hunks.flatMap((hunk: any) => hunk.lines.filter((line: any) => line.type === 'add').map((line: any) => line.text)), ['three']);
});

test('w takes 1 or nothing: any other value is refused with 400, on /diff as on a placed session', async () => {
    const dir = repo({ 'a.txt': 'a\n' });
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;
    const { base, tree } = (await api('GET', `/api/sessions/${id}/diff`)).body;

    for (const w of ['0', '', 'true']) {
        assert.equal((await api('GET', `/api/sessions/${id}/diff?w=${w}`)).status, 400, w);
        assert.equal((await api('GET', `/api/sessions/${id}?base=${base}&tree=${tree}&w=${w}`)).status, 400, w);
    }
    assert.equal((await api('GET', `/api/sessions/${id}/diff?w=1`)).status, 200);
});

test('placed with ?w=1, a thread on a line changed only by its spaces gets the lines around it, out of the diff', async () => {
    const dir = repo({ 'a.txt': 'one\ntwo\nthree\n' });
    write(dir, { 'a.txt': 'one\n  two\nthree\n' });
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;
    await api('POST', `/api/sessions/${id}/threads`, { author: 'claude', path: 'a.txt', side: 'new', start: 2, end: 2, body: 'Here' });
    const { base, tree } = (await api('GET', `/api/sessions/${id}/diff`)).body;

    assert.deepEqual((await api('GET', `/api/sessions/${id}?base=${base}&tree=${tree}`)).body.threads[0].at.context, []);
    assert.deepEqual((await api('GET', `/api/sessions/${id}?base=${base}&tree=${tree}&w=1`)).body.threads[0].at.context.map((line: any) => [line.oldNo, line.newNo, line.text]), [
        [1, 1, 'one'], [2, 2, '  two'], [3, 3, 'three'],
    ]);
});

test('?reanchor places the threads not Resolved on HEAD and the working tree, without a diff, reading each file once', async () => {
    const dir = repo({ 'a.txt': 'one\ntwo\nthree\n' });
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;
    for (const line of [1, 2, 3]) await api('POST', `/api/sessions/${id}/threads`, { author: 'claude', path: 'a.txt', side: 'new', start: line, end: line, body: 'Here' });
    await api('POST', `/api/sessions/${id}/threads/3/resolve`, {});
    // A working tree never diffed yet, so no cached diff hides one.
    write(dir, { 'a.txt': 'zero\none\ntwo\nthree\n' });
    const { log, restore } = shim(dir);
    try {
        const listed = await api('GET', `/api/sessions?worktree=${encodeURIComponent(dir)}&reanchor`);

        assert.deepEqual(listed.body.threads.map((thread: any) => thread.at), [{ start: 2, end: 2 }, { start: 3, end: 3 }, undefined]);
        const calls = readFileSync(log, 'utf8').split('\n');
        assert.deepEqual(calls.filter(args => / diff /.test(args)), []);
        assert.equal(calls.filter(args => args.startsWith('cat-file') && !args.startsWith('cat-file -t')).length, 1);
    } finally {
        restore();
    }
});

test('a write refuses a malformed base or tree to place threads on before it is recorded, and answers its success once recorded', async () => {
    const { id, path } = await sessionWithThread();
    const tree = await displayedTree(id);

    const refused = await api('POST', `${path}/messages?base=HEAD&tree=${tree}`, { author: 'me', body: 'Twice?' });
    assert.equal(refused.status, 400);
    assert.equal((await api('GET', `/api/sessions/${id}`)).body.threads[0].messages.length, 1);

    // Well formed, but no object of the worktree: the threads cannot be placed, the Send is recorded all the same.
    const sent = await api('POST', `/api/sessions/${id}/send?base=${'0'.repeat(40)}&tree=${tree}`, { tree });
    assert.equal(sent.status, 200);
    assert.equal(sent.body.sends, 1);
});

test('the list of sessions gives the open ones, Waiting for Claude first, then the rest, the latest active first, without the approved', async () => {
    const rest = (await api('POST', '/api/sessions', { worktree: repo({ 'a.txt': 'a\n' }) })).body.id;
    const waiting = await sessionWithThread();
    await api('POST', `${waiting.path}/messages`, { author: 'me', body: 'Why?' });
    await api('POST', `/api/sessions/${waiting.id}/send`, { tree: await displayedTree(waiting.id) });
    const replied = (await sessionWithThread()).id;
    const approved = (await sessionWithThread()).id;
    await api('POST', `/api/sessions/${approved}/approve`, {});

    const list = await api('GET', '/api/sessions');

    assert.equal(list.status, 200);
    const ours = list.body.filter((session: any) => [rest, waiting.id, replied, approved].includes(session.id));
    assert.deepEqual(ours.map((session: any) => [session.id, session.waitingForClaude]), [[waiting.id, 1], [replied, 0], [rest, 0]]);
    assert.ok(ours.every((session: any) => !('awaitingYou' in session)));
});

test('a session whose worktree is gone, with Snapshots, is closed once the sessions are read: archived, its refs deleted from the common repository, out of the list', async () => {
    const main = repo({ 'a.txt': 'a\n' });
    const dir = join(main, 'linked');
    git(main, 'worktree', 'add', '-q', dir);
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;
    await api('POST', `/api/sessions/${id}/send`, { tree: await displayedTree(id) });
    await api('POST', `/api/sessions/${id}/send`, { tree: await displayedTree(id) });
    assert.equal(git(main, 'for-each-ref', '--format=%(refname)', `refs/claude-reviews/${id}/`).split('\n').filter(Boolean).length, 2);
    vanish(dir);

    const list = await api('GET', '/api/sessions');

    assert.equal(list.body.some((session: any) => session.id === id), false);
    assert.equal(existsSync(join(data, 'sessions', `${id}.json`)), false);
    const archived = JSON.parse(readFileSync(join(data, 'archive', `${id}.json`), 'utf8'));
    assert.ok(archived.approvedAt);
    assert.equal(archived.closedBecause, 'worktree-gone');
    assert.equal(git(main, 'for-each-ref', `refs/claude-reviews/${id}/`), '');
});

test('a new worktree at the path of a session closed because its worktree was gone opens a new session, without the threads of the old one', async () => {
    const { dir, id } = await sessionWithThread();
    vanish(dir);
    await api('GET', '/api/sessions');
    mkdirSync(dir);
    git(dir, 'init', '-q');

    const opened = await api('POST', '/api/sessions', { worktree: dir });

    assert.notEqual(opened.body.id, id);
    assert.deepEqual(opened.body.threads, []);
});

test('at turn-complete after a Send where Claude replied in 3 threads and left 1, the server notifies "Claude replied in 3 threads, 1 still waiting"', async () => {
    const dir = repo({ 'a.txt': 'a\n' });
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;
    const shown = (await api('GET', `/api/sessions/${id}/diff`)).body;
    for (const body of ['One', 'Two', 'Three', 'Four']) {
        await api('POST', `/api/sessions/${id}/threads`, { author: 'me', path: 'a.txt', side: 'new', start: 1, end: 1, body, base: shown.base, tree: shown.tree });
    }
    // Claude's message before the Send is no reply to it.
    await api('POST', `/api/sessions/${id}/threads`, { author: 'claude', path: 'a.txt', side: 'new', start: 1, end: 1, body: 'Before the Send' });
    await api('POST', `/api/sessions/${id}/send`, { tree: shown.tree });
    for (const thread of [1, 2, 3]) await api('POST', `/api/sessions/${id}/threads/${thread}/messages`, { author: 'claude', body: 'Done' });
    notified.length = 0;

    const res = await api('POST', `/api/sessions/${id}/turn-complete`, {});

    assert.equal(res.status, 200);
    const text = 'Claude replied in 3 threads, 1 still waiting';
    assert.deepEqual(notified, [process.platform === 'darwin' ? notification(text, 'darwin') : ['notify-send', 'claude-reviews', text]]);
    assert.deepEqual(notification(text, 'linux'), ['notify-send', 'claude-reviews', text]);
    assert.deepEqual(notification(text, 'darwin'), ['osascript', '-e', `display notification "${text}" with title "claude-reviews"`]);
});

/** A session opened on the worktree `dir`, with a thread of Claude and my Pending reply. */
async function sessionWithPending(dir: string): Promise<string> {
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;
    await api('POST', `/api/sessions/${id}/threads`, { author: 'claude', path: 'a.txt', side: 'new', start: 1, end: 1, body: 'Look here' });
    await api('POST', `/api/sessions/${id}/threads/1/messages`, { author: 'me', body: 'Not sent yet' });
    return id;
}

test('a session whose worktree the server may not reach (EACCES) stays open, with its Pending message', { skip: process.getuid?.() === 0 && 'root reaches every path' }, async () => {
    const locked = join(repo({}), 'locked');
    const dir = join(locked, 'worktree');
    mkdirSync(dir, { recursive: true });
    git(dir, 'init', '-q');
    write(dir, { 'a.txt': 'a\n' });
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'initial');
    const id = await sessionWithPending(dir);
    chmodSync(locked, 0);
    try {
        assert.equal((await api('GET', '/api/sessions')).status, 200);
    } finally {
        chmodSync(locked, 0o755);
    }

    assert.equal(existsSync(join(data, 'archive', `${id}.json`)), false);
    const found = await api('GET', `/api/sessions?worktree=${encodeURIComponent(dir)}`);
    assert.equal(found.body.id, id);
    assert.equal(found.body.threads[0].messages.at(-1).date, null);
});

test('a linked worktree gone with its common repository, as on an unmounted disk, keeps its session open', async () => {
    const main = repo({ 'a.txt': 'a\n' });
    const dir = join(main, 'linked');
    git(main, 'worktree', 'add', '-q', dir);
    const id = await sessionWithPending(dir);
    vanish(main);

    const list = await api('GET', '/api/sessions');

    assert.ok(list.body.some((session: any) => session.id === id));
    assert.equal(existsSync(join(data, 'archive', `${id}.json`)), false);
});

test('a simple clone gone with its parent directory, as on an unmounted disk, keeps its session open, Pending included', async () => {
    const mount = join(repo({}), 'mnt');
    const dir = join(mount, 'app');
    mkdirSync(dir, { recursive: true });
    git(dir, 'init', '-q');
    write(dir, { 'a.txt': 'a\n' });
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'initial');
    const id = await sessionWithPending(dir);
    renameSync(mount, `${mount}-unmounted`);

    const list = await api('GET', '/api/sessions');

    assert.ok(list.body.some((session: any) => session.id === id));
    assert.equal(existsSync(join(data, 'archive', `${id}.json`)), false);
    assert.equal(JSON.parse(readFileSync(join(data, 'sessions', `${id}.json`), 'utf8')).threads[0].messages.at(-1).date, null);
});

test('a worktree of another repository at the path of a session, with no read of the list in between, opens a new session and closes the old one', async () => {
    const first = repo({ 'a.txt': 'a\n' });
    const dir = join(first, 'linked');
    git(first, 'worktree', 'add', '-q', dir);
    const id = await sessionWithPending(dir);
    vanish(dir);
    git(repo({ 'b.txt': 'b\n' }), 'worktree', 'add', '-q', dir);

    const opened = await api('POST', '/api/sessions', { worktree: dir });

    assert.notEqual(opened.body.id, id);
    assert.deepEqual(opened.body.threads, []);
    assert.equal(JSON.parse(readFileSync(join(data, 'archive', `${id}.json`), 'utf8')).closedBecause, 'worktree-gone');
});

test('reading the sessions does not wait for a slow Send', async () => {
    const dir = repo({ 'a.txt': 'a\n' });
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;
    const tree = await displayedTree(id);
    const { log, restore } = shim(dir, 'case "$1" in commit-tree) sleep 1;; esac');
    try {
        let sent = false;
        const sending = api('POST', `/api/sessions/${id}/send`, { tree }).then(() => { sent = true; });
        while (!existsSync(log) || !readFileSync(log, 'utf8').includes('commit-tree')) await new Promise(resolve => setTimeout(resolve, 10));

        assert.equal((await api('GET', `/api/sessions?worktree=${encodeURIComponent(dir)}`)).status, 200);
        assert.equal((await api('GET', '/api/sessions')).status, 200);

        assert.equal(sent, false);
        await sending;
    } finally {
        restore();
    }
});

test('an unreadable session file is left out of the list and the lookups, logged, and left as it is', async t => {
    const logged = t.mock.method(console, 'error', () => {});
    const file = join(data, 'sessions', '0123456789abcdef.json');
    writeFileSync(file, '{"id": "0123');
    const dir = repo({ 'a.txt': 'a\n' });

    assert.equal((await api('GET', '/api/sessions')).status, 200);
    assert.equal((await api('POST', '/api/sessions', { worktree: dir })).status, 200);
    assert.equal((await api('GET', `/api/sessions?worktree=${encodeURIComponent(dir)}`)).status, 200);

    assert.ok(logged.mock.calls.some(call => String(call.arguments.join(' ')).includes(file)));
    assert.equal(readFileSync(file, 'utf8'), '{"id": "0123');
    // The tests that follow need not see it.
    renameSync(file, `${file}.broken`);
});

/** The paths the session, placed on the displayed `shown`, gives as Viewed. */
async function viewedOn(id: string, shown: { base: string; tree: string }): Promise<string[]> {
    return Object.keys((await api('GET', `/api/sessions/${id}?base=${shown.base}&tree=${shown.tree}`)).body.viewed);
}

test('a file marked Viewed on a tree stays Viewed on the next tree that does not change it, and no longer is on one that does', async () => {
    const dir = repo({ 'a.txt': 'a\n', 'b.txt': 'b\n' });
    write(dir, { 'a.txt': 'A\n', 'b.txt': 'B\n' });
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;
    const first = (await api('GET', `/api/sessions/${id}/diff`)).body;

    const marked = await api('POST', `/api/sessions/${id}/viewed`, { path: 'a.txt', tree: first.tree, viewed: true });
    write(dir, { 'b.txt': 'B again\n' });
    const second = (await api('GET', `/api/sessions/${id}/diff`)).body;
    write(dir, { 'a.txt': 'A again\n' });
    const third = (await api('GET', `/api/sessions/${id}/diff`)).body;

    assert.equal(marked.status, 200);
    assert.deepEqual(await viewedOn(id, first), ['a.txt']);
    assert.deepEqual(await viewedOn(id, second), ['a.txt']);
    assert.deepEqual(await viewedOn(id, third), []);
});

test('a file marked Viewed stays Viewed when the base changes without changing its content', async () => {
    const dir = repo({ 'a.txt': 'a\n', 'b.txt': 'b\n' });
    write(dir, { 'a.txt': 'A\n', 'b.txt': 'B\n' });
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;
    const first = (await api('GET', `/api/sessions/${id}/diff`)).body;
    await api('POST', `/api/sessions/${id}/viewed`, { path: 'a.txt', tree: first.tree, viewed: true });

    git(dir, 'commit', '-qam', 'both');
    const second = (await api('GET', `/api/sessions/${id}/diff`)).body;

    assert.notEqual(second.base, first.base);
    assert.equal(second.tree, first.tree);
    assert.deepEqual(await viewedOn(id, second), ['a.txt']);
});

test('a submodule marked Viewed no longer is once it points at another commit', async () => {
    const dir = repo({ 'a.txt': 'a\n' });
    const sub = join(dir, 'sub');
    write(sub, { 'x.txt': 'x\n' });
    git(sub, 'init', '-q');
    git(sub, 'add', '-A');
    git(sub, 'commit', '-qm', 'x');
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;
    const first = (await api('GET', `/api/sessions/${id}/diff`)).body;
    await api('POST', `/api/sessions/${id}/viewed`, { path: 'sub', tree: first.tree, viewed: true });

    git(sub, 'commit', '-q', '--allow-empty', '-m', 'y');
    const second = (await api('GET', `/api/sessions/${id}/diff`)).body;

    assert.deepEqual(await viewedOn(id, first), ['sub']);
    assert.notEqual(second.tree, first.tree);
    assert.deepEqual(await viewedOn(id, second), []);
});

test('an approved session refuses to mark a file Viewed with 409, and writes nothing', async () => {
    const dir = repo({ 'a.txt': 'a\n' });
    write(dir, { 'a.txt': 'A\n' });
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;
    const { tree } = (await api('GET', `/api/sessions/${id}/diff`)).body;
    await api('POST', `/api/sessions/${id}/approve`, {});

    const marked = await api('POST', `/api/sessions/${id}/viewed`, { path: 'a.txt', tree, viewed: true });

    assert.equal(marked.status, 409);
    assert.equal(marked.body.error, 'session approved');
    assert.deepEqual(JSON.parse(readFileSync(join(data, 'archive', `${id}.json`), 'utf8')).viewed, {});
});

test('/lines gives lines 30 to 49 of a file of 100 lines in the displayed tree, not in the working tree', async () => {
    const lines = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`);
    const dir = repo({ 'd/a.txt': `${lines.join('\n')}\n` });
    write(dir, { 'd/a.txt': `${['shown', ...lines.slice(1)].join('\n')}\n` });
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;
    const { tree } = (await api('GET', `/api/sessions/${id}/diff`)).body;
    write(dir, { 'd/a.txt': 'changed since\n' });

    const res = await api('GET', `/api/sessions/${id}/lines?path=d/a.txt&tree=${tree}&from=30&to=49`);

    assert.equal(res.status, 200);
    assert.deepEqual(res.body.lines, lines.slice(29, 49));
});

test('/lines refuses with 400 a path that is not canonical, a tree id that is not a tree of the repository, or a range out of order', async () => {
    const dir = repo({ 'a.txt': 'a\n', 'd/b.txt': 'b\n' });
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;
    const { base, tree } = (await api('GET', `/api/sessions/${id}/diff`)).body;
    const lines = (query: string) => api('GET', `/api/sessions/${id}/lines?${query}`);

    for (const path of ['../x', './a.txt', '/a.txt', 'd//b.txt', 'd/../a.txt', '']) {
        assert.equal((await lines(`path=${encodeURIComponent(path)}&tree=${tree}&from=1&to=1`)).status, 400, path);
    }
    for (const id of ['abc', base, 'f'.repeat(40)]) assert.equal((await lines(`path=a.txt&tree=${id}&from=1&to=1`)).status, 400, id);
    for (const range of ['from=0&to=1', 'from=2&to=1', 'from=1', 'from=a&to=b', 'from=1.5&to=2', 'from=1&to=1001']) {
        assert.equal((await lines(`path=a.txt&tree=${tree}&${range}`)).status, 400, range);
    }
    assert.equal((await lines(`path=a.txt&tree=${tree}&from=1&to=1`)).status, 200);
    assert.equal((await lines(`path=a.txt&tree=${tree}&from=1&to=1000`)).status, 200);
});

test('a git grep that fails leaves the diff whole, without the line counts', async () => {
    // A content of its own, so no other test cached this pair of ids.
    const dir = repo({ 'a.txt': 'grep\nfails\n' });
    write(dir, { 'a.txt': 'grep\nfailed\n' });
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;
    const { restore } = shim(dir, 'case "$1" in grep) echo "fatal: Argument list too long" >&2; exit 128;; esac');
    try {
        const res = await api('GET', `/api/sessions/${id}/diff`);

        assert.equal(res.status, 200);
        assert.deepEqual(res.body.files.map((file: any) => [file.path, file.additions, file.lineCount]), [['a.txt', 1, 0]]);
    } finally {
        restore();
    }
});

test('/file gives the text of a path in a commit or tree of the repository, 404 without such a file, 400 for an object it lacks', async () => {
    const dir = repo({ 'a.txt': 'one\ntwo\n', 'b.txt': 'no newline' });
    write(dir, { 'a.txt': 'one\n2\n' });
    const { body: { id } } = await api('POST', '/api/sessions', { worktree: dir });
    const { body: shown } = await api('GET', `/api/sessions/${id}/tree`);
    const file = (object: string, path: string) => api('GET', `/api/sessions/${id}/file?object=${object}&path=${encodeURIComponent(path)}`);

    assert.deepEqual((await file(shown.base, 'a.txt')).body, { text: 'one\ntwo\n' });
    assert.deepEqual((await file(shown.tree, 'a.txt')).body, { text: 'one\n2\n' });
    assert.deepEqual((await file(shown.base, 'b.txt')).body, { text: 'no newline' });
    assert.equal((await file(shown.base, 'missing.txt')).status, 404);
    assert.equal((await file('0'.repeat(40), 'a.txt')).status, 400);
    assert.equal((await file('nope', 'a.txt')).status, 400);
});

test('an Approve leaves the Pending messages of Resolved threads Pending, as a Send does, and archives the session', async () => {
    const { id, path } = await sessionWithThread();
    await api('POST', `${path}/messages`, { author: 'me', body: 'Written, then resolved' });
    await api('POST', `${path}/resolve`, {});

    const approved = await api('POST', `/api/sessions/${id}/approve`, {});

    assert.equal(approved.status, 200);
    assert.ok(approved.body.approvedAt);
    assert.equal(approved.body.threads[0].messages[1].date, null);
});

test('a branch chosen as base stays offered under its name once it is no longer the base branch, until another base is chosen', async () => {
    const dir = branches();
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;
    await api('POST', `/api/sessions/${id}/base`, { base: 'refs/heads/near' });
    // A branch closer to HEAD becomes the base branch.
    git(dir, 'branch', 'closer');

    const kept = (await api('GET', `/api/sessions/${id}/bases`)).body;
    await api('POST', `/api/sessions/${id}/base`, { base: 'HEAD' });
    const left = (await api('GET', `/api/sessions/${id}/bases`)).body;

    assert.deepEqual(kept.slice(2), [
        { ref: 'origin/HEAD', name: 'main (default branch)' },
        { ref: 'refs/heads/closer', name: 'closer (base branch)' },
        { ref: 'refs/heads/near', name: 'near' },
    ]);
    assert.deepEqual(left.map((base: any) => base.ref), ['HEAD', 'last-review', 'origin/HEAD', 'refs/heads/closer']);
});

test('a local branch that holds HEAD and commits of its own, as the next branch of a stack, is not the base branch', async () => {
    const dir = repo({ 'a.txt': 'a\n' });
    git(dir, 'branch', '-m', 'parent');
    git(dir, 'checkout', '-qb', 'mine');
    commit(dir, { 'b.txt': 'b\n' });
    git(dir, 'checkout', '-qb', 'child');
    commit(dir, { 'c.txt': 'c\n' });
    git(dir, 'checkout', '-q', 'mine');
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;

    const listed = (await api('GET', `/api/sessions/${id}/bases`)).body;

    assert.deepEqual(listed.slice(2), [{ ref: 'refs/heads/parent', name: 'parent (base branch)' }]);
});

test('Claude anchors and reanchors the old side on the base of the session, where a line deleted by a commit still is', async () => {
    const dir = repo({ 'a.txt': 'one\ntwo\nthree\n' });
    git(dir, 'branch', '-m', 'main');
    git(dir, 'checkout', '-qb', 'mine');
    commit(dir, { 'a.txt': 'one\nthree\n' });
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;
    await api('POST', `/api/sessions/${id}/base`, { base: 'refs/heads/main' });
    const shown = (await api('GET', `/api/sessions/${id}/diff`)).body;
    await api('POST', `/api/sessions/${id}/threads`, { author: 'me', base: shown.base, tree: shown.tree, path: 'a.txt', side: 'old', start: 2, end: 2, body: 'Why?' });

    const opened = await api('POST', `/api/sessions/${id}/threads`, { author: 'claude', path: 'a.txt', side: 'old', start: 2, end: 2, body: 'Because' });
    const listed = (await api('GET', `/api/sessions?worktree=${encodeURIComponent(dir)}&reanchor`)).body;

    assert.equal(opened.status, 200);
    assert.deepEqual(opened.body.threads[1].anchor.lines, ['two']);
    assert.deepEqual(opened.body.threads[1].anchor.hunk.lines.map((line: any) => line.text), ['one', 'two']);
    assert.deepEqual(listed.threads.map((thread: any) => thread.at), [{ start: 2, end: 2 }, { start: 2, end: 2 }]);
    assert.deepEqual(listed.reanchoredOn, { base: shown.base, tree: shown.tree });
});

test('reading a session whose worktree is gone closes it, and answers its threads unplaced', async () => {
    const main = repo({ 'a.txt': 'a\n' });
    const dir = join(main, 'linked');
    git(main, 'worktree', 'add', '-q', dir);
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;
    const shown = (await api('GET', `/api/sessions/${id}/diff`)).body;
    await api('POST', `/api/sessions/${id}/threads`, { author: 'claude', path: 'a.txt', side: 'new', start: 1, end: 1, body: 'Here' });
    vanish(dir);

    const read = await api('GET', `/api/sessions/${id}?base=${shown.base}&tree=${shown.tree}`);

    assert.equal(read.status, 200);
    assert.ok(read.body.approvedAt);
    assert.equal(read.body.closedBecause, 'worktree-gone');
    assert.equal(read.body.threads[0].at, undefined);
    assert.ok(existsSync(join(data, 'archive', `${id}.json`)));
});

test('the repository of a session is named after its common directory: app for app/.git, or a bare app.git', async () => {
    const plain = repo({ 'a.txt': 'a\n' });
    const bare = join(plain, 'app.git');
    git(plain, 'clone', '-q', '--bare', plain, bare);
    git(bare, 'worktree', 'add', '-q', join(plain, 'wt'));
    const ids = [
        (await api('POST', '/api/sessions', { worktree: plain })).body.id,
        (await api('POST', '/api/sessions', { worktree: join(plain, 'wt') })).body.id,
    ];

    const list = (await api('GET', '/api/sessions')).body;

    assert.deepEqual(ids.map(id => list.find((session: any) => session.id === id).repo), [plain.split('/').at(-1), 'app']);
});

test('a Pending message of mine can be edited or deleted; a published one, or one of Claude, cannot', async () => {
    const { id, path } = await sessionWithThread();
    await api('POST', `${path}/messages`, { author: 'me', body: 'Typo hree' });

    const edited = await api('POST', `${path}/messages/1`, { body: 'Typo here' });
    const emptied = await api('POST', `${path}/messages/1`, { body: ' ' });
    const published = await api('POST', `${path}/messages/0`, { body: 'Rewritten' });
    const deleted = await api('POST', `${path}/messages/1/delete`, {});
    const missing = await api('POST', `${path}/messages/5/delete`, {});

    assert.equal(edited.status, 200);
    assert.equal(edited.body.threads[0].messages[1].body, 'Typo here');
    assert.equal(edited.body.threads[0].messages[1].date, null);
    assert.equal(published.status, 409);
    assert.equal(deleted.status, 200);
    assert.deepEqual(deleted.body.threads[0].messages.map((message: any) => message.body), ['Look here']);
    assert.equal(emptied.status, 400);
    assert.equal(missing.status, 404);
    assert.equal((await api('GET', `/api/sessions/${id}`)).body.threads[0].messages.length, 1);
});

test('deleting the only message of a thread deletes the thread, and the next thread takes a new id', async () => {
    const dir = repo({ 'a.txt': 'a\nb\n' });
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;
    const shown = (await api('GET', `/api/sessions/${id}/diff`)).body;
    const mine = { author: 'me', base: shown.base, tree: shown.tree, path: 'a.txt', side: 'new', body: 'Mine' };
    await api('POST', `/api/sessions/${id}/threads`, { ...mine, start: 1, end: 1 });
    await api('POST', `/api/sessions/${id}/threads`, { ...mine, start: 2, end: 2 });

    const deleted = await api('POST', `/api/sessions/${id}/threads/1/messages/0/delete`, {});
    const opened = await api('POST', `/api/sessions/${id}/threads`, { ...mine, start: 1, end: 1 });

    assert.deepEqual(deleted.body.threads.map((thread: any) => thread.id), [2]);
    assert.deepEqual(opened.body.threads.map((thread: any) => thread.id), [2, 3]);
});

test('GET /api/sessions?closed lists the closed sessions, the latest closed first', async () => {
    const first = await sessionWithThread();
    const second = await sessionWithThread();
    await api('POST', `/api/sessions/${first.id}/approve`, {});
    await api('POST', `/api/sessions/${second.id}/approve`, {});

    const closed = await api('GET', '/api/sessions?closed');

    assert.equal(closed.status, 200);
    const ours = closed.body.filter((session: any) => [first.id, second.id].includes(session.id));
    assert.deepEqual(ours.map((session: any) => session.id), [second.id, first.id]);
    assert.ok(ours[0].approvedAt);
    assert.equal(ours[0].closedBecause, null);
    assert.equal(ours[0].worktree, second.dir);
});

test('GET /api/inbox gives an entry per open session, as gh-notif reads it', async () => {
    const { dir, id, path } = await sessionWithThread();
    git(dir, 'checkout', '-qb', 'invoice-footer');
    await api('POST', `${path}/messages`, { author: 'me', body: 'Why?' });
    await api('POST', `/api/sessions/${id}/send`, { tree: await displayedTree(id) });

    const inbox = await api('GET', '/api/inbox');

    assert.equal(inbox.status, 200);
    const entry = inbox.body.find((entry: any) => entry.url.endsWith(`/s/${id}`));
    assert.deepEqual({ ...entry, updatedAt: typeof entry.updatedAt }, {
        repo: dir.split('/').at(-1), branch: 'invoice-footer', title: 'invoice-footer', url: `${base}/s/${id}`,
        openThreads: 1, awaitingMe: 0, lastActor: 'me', updatedAt: 'string',
    });
});

test('a thread on a whole file has no lines, stays placed while its file is there, and is Outdated once it is gone', async () => {
    const dir = repo({ 'a.txt': 'a\n' });
    write(dir, { 'a.txt': 'b\n' });
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;
    const shown = (await api('GET', `/api/sessions/${id}/diff`)).body;

    const opened = await api('POST', `/api/sessions/${id}/threads`, { author: 'me', base: shown.base, tree: shown.tree, path: 'a.txt', side: 'new', start: 0, end: 0, body: 'Split this file' });
    const placed = await api('GET', `/api/sessions/${id}?base=${shown.base}&tree=${shown.tree}`);
    rmSync(join(dir, 'a.txt'));
    const now = (await api('GET', `/api/sessions/${id}/diff`)).body;
    const gone = await api('GET', `/api/sessions/${id}?base=${now.base}&tree=${now.tree}`);
    const claude = await api('POST', `/api/sessions/${id}/threads`, { author: 'claude', path: 'a.txt', side: 'old', start: 0, end: 0, body: 'The old file' });

    assert.equal(opened.status, 200);
    assert.deepEqual(opened.body.threads[0].anchor, { path: 'a.txt', side: 'new', start: 0, end: 0, lines: [], before: [], after: [], hunk: null });
    assert.deepEqual(placed.body.threads[0].at, { start: 0, end: 0, context: [] });
    assert.equal(gone.body.threads[0].at, null);
    assert.equal(claude.status, 200);
    assert.equal((await api('POST', `/api/sessions/${id}/threads`, { author: 'me', base: shown.base, tree: shown.tree, path: 'a.txt', side: 'new', start: 0, end: 1, body: 'x' })).status, 400);
});

test('at turn-complete after a Send that left no thread waiting but carried a review message, the server notifies that Claude answered it', async () => {
    const dir = repo({ 'a.txt': 'a\n' });
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;
    await api('POST', `/api/sessions/${id}/send`, { tree: await displayedTree(id), body: 'Rename it' });
    notified.length = 0;

    await api('POST', `/api/sessions/${id}/turn-complete`, {});

    const text = 'Claude answered the review message';
    assert.deepEqual(notified, [process.platform === 'darwin' ? notification(text, 'darwin') : ['notify-send', 'claude-reviews', text]]);
});

/** A worktree whose diff against HEAD changes a.txt and adds the untracked c.txt, with its open session. */
async function guided(): Promise<{ dir: string; id: string }> {
    const dir = repo({ 'a.txt': 'a\n', 'b.txt': 'b\n' });
    write(dir, { 'a.txt': 'A\n', 'c.txt': 'c\n' });
    return { dir, id: (await api('POST', '/api/sessions', { worktree: dir })).body.id };
}

/** A guide of one chapter per list of paths. */
function guide(...chapters: string[][]) {
    return {
        intent: 'Rename a. Add c.',
        diagram: 'flowchart LR\n  a --> c',
        chapters: chapters.map((paths, i) => ({ title: `Chapter ${i + 1}`, body: 'What and why.', files: paths.map(path => ({ path, summary: `About ${path}.` })) })),
    };
}

test('POST /guide stores the guide stamped with the ref, base and tree of /tree and the date, and every route of the session returns it', async () => {
    const { dir, id } = await guided();
    const shown = (await api('GET', `/api/sessions/${id}/tree`)).body;

    const written = await api('POST', `/api/sessions/${id}/guide`, guide(['a.txt'], ['c.txt']));

    assert.equal(written.status, 200);
    assert.equal(written.body.id, id);
    const { writtenAt, ...stored } = written.body.guide;
    assert.deepEqual(stored, { ...guide(['a.txt'], ['c.txt']), on: shown });
    assert.ok(Date.now() - Date.parse(writtenAt) < 10_000);
    assert.deepEqual((await api('GET', `/api/sessions/${id}`)).body.guide, written.body.guide);
    assert.deepEqual((await api('GET', `/api/sessions?worktree=${encodeURIComponent(dir)}`)).body.guide, written.body.guide);
    assert.deepEqual(JSON.parse(readFileSync(join(data, 'sessions', `${id}.json`), 'utf8')).guide, written.body.guide);
});

test('a session without a guide has no guide field', async () => {
    const { id } = await guided();

    assert.equal('guide' in (await api('GET', `/api/sessions/${id}`)).body, false);
});

test('POST /guide refuses with 400 each path out of the diff and each path placed twice, named in one message, and keeps the previous guide', async () => {
    const { id } = await guided();
    const first = (await api('POST', `/api/sessions/${id}/guide`, guide(['a.txt', 'c.txt']))).body.guide;

    const refused = await api('POST', `/api/sessions/${id}/guide`, guide(['a.txt', 'b.txt'], ['a.txt', 'gone.txt', 'c.txt']));

    assert.equal(refused.status, 400);
    for (const path of ['b.txt', 'gone.txt']) assert.match(refused.body.error, new RegExp(`${path}.*not in the diff|not in the diff.*${path}`));
    assert.match(refused.body.error, /a\.txt.*twice|twice.*a\.txt/);
    assert.doesNotMatch(refused.body.error, /c\.txt/);
    assert.deepEqual((await api('GET', `/api/sessions/${id}`)).body.guide, first);
});

test('a file of the diff left out of every chapter is no error', async () => {
    const { id } = await guided();

    const written = await api('POST', `/api/sessions/${id}/guide`, guide(['a.txt']));

    assert.equal(written.status, 200);
    assert.deepEqual(written.body.guide.chapters.flatMap((chapter: any) => chapter.files.map((file: any) => file.path)), ['a.txt']);
});

test('POST /guide refuses a malformed guide with 400', async () => {
    const { id } = await guided();
    const valid = guide(['a.txt']);
    const chapter = valid.chapters[0];
    const cases: Record<string, object> = {
        'intent missing': { ...valid, intent: undefined },
        'intent empty': { ...valid, intent: ' ' },
        'diagram missing': { ...valid, diagram: undefined },
        'diagram not a string': { ...valid, diagram: 3 },
        'diagram in a fence': { ...valid, diagram: '```mermaid\nflowchart LR\n  a --> c\n```' },
        'a second diagram in intent': { ...valid, intent: 'Two.\n\n```mermaid\nflowchart LR\n  a --> b\n```' },
        'a second diagram in a chapter': { ...valid, chapters: [{ ...chapter, body: 'See:\n```mermaid\nflowchart LR\n  a --> b\n```' }] },
        'chapters missing': { ...valid, chapters: undefined },
        'chapters empty': { ...valid, chapters: [] },
        'chapter without title': { ...valid, chapters: [{ ...chapter, title: '' }] },
        'chapter without body': { ...valid, chapters: [{ ...chapter, body: undefined }] },
        'chapter without files': { ...valid, chapters: [{ ...chapter, files: [] }] },
        'summary not a string': { ...valid, chapters: [{ ...chapter, files: [{ path: 'a.txt', summary: 1 }] }] },
        'file null': { ...valid, chapters: [{ ...chapter, files: [null] }] },
        'file a string': { ...valid, chapters: [{ ...chapter, files: ['a.txt'] }] },
        'path not canonical': { ...valid, chapters: [{ ...chapter, files: [{ path: './a.txt' }] }] },
    };

    for (const [name, body] of Object.entries(cases)) {
        const refused = await api('POST', `/api/sessions/${id}/guide`, body);
        assert.equal(refused.status, 400, name);
        assert.ok(refused.body.error, name);
        if (name.startsWith('file ')) assert.match(refused.body.error, /each file a path and an optional summary/, name);
    }
    assert.equal('guide' in (await api('GET', `/api/sessions/${id}`)).body, false);
});

test('a second POST /guide replaces the guide, stamped on the base chosen since', async () => {
    const dir = repo({ 'a.txt': 'a\n', 'b.txt': 'b\n' });
    git(dir, 'branch', 'old');
    write(dir, { 'b.txt': 'B\n' });
    git(dir, 'commit', '-q', '-am', 'b');
    write(dir, { 'a.txt': 'A\n' });
    const { id } = (await api('POST', '/api/sessions', { worktree: dir })).body;
    await api('POST', `/api/sessions/${id}/guide`, guide(['a.txt']));
    assert.equal((await api('POST', `/api/sessions/${id}/base`, { base: 'refs/heads/old' })).status, 200);

    const second = await api('POST', `/api/sessions/${id}/guide`, guide(['b.txt'], ['a.txt']));

    assert.equal(second.status, 200);
    assert.deepEqual(second.body.guide.on, (await api('GET', `/api/sessions/${id}/tree`)).body);
    assert.equal(second.body.guide.on.ref, 'refs/heads/old');
    assert.deepEqual(second.body.guide.chapters.map((chapter: any) => chapter.title), ['Chapter 1', 'Chapter 2']);
    assert.deepEqual(second.body.guide.chapters[0].files, [{ path: 'b.txt', summary: 'About b.txt.' }]);
});

test('an approved session refuses POST /guide with 409, and keeps its guide; a session closed because its worktree is gone keeps it too', async () => {
    const { id } = await guided();
    const kept = (await api('POST', `/api/sessions/${id}/guide`, guide(['a.txt']))).body.guide;
    await api('POST', `/api/sessions/${id}/approve`, {});

    const refused = await api('POST', `/api/sessions/${id}/guide`, guide(['c.txt']));

    assert.equal(refused.status, 409);
    assert.equal(refused.body.error, 'session approved');
    assert.deepEqual((await api('GET', `/api/sessions/${id}`)).body.guide, kept);

    const gone = await guided();
    const left = (await api('POST', `/api/sessions/${gone.id}/guide`, guide(['a.txt']))).body.guide;
    vanish(gone.dir);
    await api('GET', '/api/sessions');
    const closed = await api('GET', `/api/sessions/${gone.id}`);
    assert.equal(closed.body.closedBecause, 'worktree-gone');
    assert.deepEqual(closed.body.guide, left);
});
