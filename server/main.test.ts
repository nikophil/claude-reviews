import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { connect, type AddressInfo } from 'node:net';
import { networkInterfaces } from 'node:os';
import { after, before, test } from 'node:test';
import { createServer, get, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import { dataHome, git, removeRepos, repo, write } from './fixture.ts';
import { listen, listeners, start } from './main.ts';

const dataRoot = join(dataHome(), 'claude-reviews');
let server: Server;
let port: number;
let token: string;
before(async () => {
    server = await start(0);
    port = (server.address() as AddressInfo).port;
    token = (server as unknown as { token: string }).token;
});
after(() => {
    server.close();
    removeRepos();
});

test('/ serves the HTML page', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/`);

    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type')!, /^text\/html/);
    assert.match(await res.text(), /<html data-color-mode="auto" data-light-theme="light" data-dark-theme="dark">/);
});

test('/s/<id> serves the HTML page of a session', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/s/0123456789abcdef`);

    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type')!, /^text\/html/);
    assert.match(await res.text(), /<script type="module" src="\/app.js">/);
});

test('the page names the logo as its favicon, served as SVG', async () => {
    assert.match(await (await fetch(`http://127.0.0.1:${port}/`)).text(), /<link rel="icon" href="\/logo.svg" type="image\/svg\+xml">/);
    const res = await fetch(`http://127.0.0.1:${port}/logo.svg`);

    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/svg+xml');
    assert.match(await res.text(), /^<svg /);
});

test('static files cannot escape the UI directory', async () => {
    // fetch() would normalize the path before sending it.
    const status = await new Promise(resolve => get({ host: '127.0.0.1', port, path: '/../package.json' }, res => resolve(res.resume().statusCode)));

    assert.equal(status, 404);
});

/** A raw request, since fetch() would not send some of these headers as given. */
function request(path: string, headers: Record<string, string>, method = 'GET', body = ''): Promise<{ status: number; body: string; headers: IncomingHttpHeaders }> {
    return new Promise(resolve => httpRequest({ host: '127.0.0.1', port, path, headers: { authorization: `Bearer ${token}`, ...headers }, method }, res => {
        let body = '';
        res.setEncoding('utf8').on('data', chunk => body += chunk).on('end', () => resolve({ status: res.statusCode!, body, headers: res.headers }));
    }).end(body));
}

test('a write needs Content-Type: application/json and no Origin but the server\'s, and no answer carries CORS headers', async () => {
    const host = `127.0.0.1:${port}`;
    const json = 'application/json';
    const body = JSON.stringify({ worktree: repo({ 'a.txt': 'a\n' }) });
    const answers = [];

    for (const type of ['text/plain', 'application/x-www-form-urlencoded']) {
        const refused = await request('/api/sessions', { host, 'content-type': type }, 'POST', body);
        assert.equal(refused.status, 415, type);
        assert.match(JSON.parse(refused.body).error, /Content-Type/);
        answers.push(refused);
    }
    answers.push(await request('/api/sessions', { host }, 'POST', body));
    assert.equal(answers.at(-1)!.status, 415);
    for (const origin of ['http://evil.example', `http://localhost:${port}`, 'null']) {
        const refused = await request('/api/sessions', { host, origin, 'content-type': json }, 'POST', body);
        assert.equal(refused.status, 403, origin);
        assert.match(JSON.parse(refused.body).error, /Origin/);
        answers.push(refused);
    }
    answers.push(await request('/api/sessions', { host, 'content-type': `${json}; charset=utf-8` }, 'POST', body));
    assert.equal(answers.at(-1)!.status, 200, 'a write without Origin, as the mod sends it, passes');
    answers.push(await request('/api/sessions', { host, origin: `http://${host}`, 'content-type': json }, 'POST', body));
    assert.equal(answers.at(-1)!.status, 200, 'a write from the page itself passes');
    answers.push(await request('/api/sessions', { host, origin: 'http://evil.example', 'access-control-request-method': 'POST' }, 'OPTIONS'));
    answers.push(await request('/', { host, origin: 'http://evil.example' }));

    for (const answer of answers) assert.equal(answer.headers['access-control-allow-origin'], undefined);
});

test('a request whose Host is not the local server is refused, against DNS rebinding', async () => {
    const refused = await request('/', { host: 'evil.example:7778' });
    assert.equal(refused.status, 403);
    assert.match(JSON.parse(refused.body).error, /Host/);
    assert.equal((await request('/', { host: `evil.example:${port}` })).status, 403);
    assert.equal((await request('/', { host: `127.0.0.1:${port + 1}` })).status, 403);
    assert.equal((await request('/api/sessions/0123456789abcdef', { host: `evil.example:${port}` })).status, 403);
    assert.equal((await request('/', { host: `localhost:${port}` })).status, 200);
    assert.equal((await request('/', { host: `127.0.0.1:${port}` })).status, 200);
});

test('a request sent by another site is refused before git runs', async () => {
    const dir = repo({ 'a.txt': 'a\n' });
    write(dir, { 'a.txt': 'b\n' });
    const { id } = await (await fetch(`http://127.0.0.1:${port}/api/sessions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ worktree: dir }) })).json();
    const path = `/api/sessions/${id}/diff`;
    const host = `127.0.0.1:${port}`;
    const objectsBefore = git(dir, 'count-objects');

    for (const site of ['cross-site', 'same-site']) {
        const refused = await request(path, { host, 'sec-fetch-site': site });
        assert.equal(refused.status, 403, site);
        assert.match(JSON.parse(refused.body).error, /Sec-Fetch-Site/);
    }
    assert.equal(git(dir, 'count-objects'), objectsBefore, 'no git object was written');
    assert.equal((await request(path, { host, 'sec-fetch-site': 'same-origin' })).status, 200);
    assert.equal((await request(path, { host, 'sec-fetch-site': 'none' })).status, 200);
});

test('a link from another site opens the page, but cannot call the API', async () => {
    const headers = { host: `127.0.0.1:${port}`, 'sec-fetch-site': 'cross-site' };

    assert.equal((await request('/', headers)).status, 200);
    assert.equal((await request('/api/sessions/0123456789abcdef', headers)).status, 403);
});

test('a worktree that does not exist gets a 400 naming its path', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/sessions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ worktree: '/no/such/worktree' }) });

    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /\/no\/such\/worktree/);
});

test('the server listens on 127.0.0.1 only', async () => {
    assert.equal((server.address() as AddressInfo).address, '127.0.0.1');
    // IPv6 link-local addresses need a scope id to be reachable, so IPv4 interfaces stand for the others.
    const others = Object.values(networkInterfaces()).flat().filter(i => i && !i.internal && i.family === 'IPv4').map(i => i!.address);
    for (const host of ['::1', ...others]) {
        await assert.rejects(new Promise((resolve, reject) => {
            const socket = connect({ host, port }, () => resolve(socket.end()));
            socket.setTimeout(1000, () => socket.destroy(new Error('timeout')));
            socket.on('error', reject);
        }), `${host} should refuse the connection`);
    }
});

test('GET /api/health names the app, the version of the plugin and the date of the code of the server', async () => {
    const { version } = JSON.parse(readFileSync(new URL('../.claude-plugin/plugin.json', import.meta.url), 'utf8'));

    const res = await fetch(`http://127.0.0.1:${port}/api/health`);

    assert.equal(res.status, 200);
    const codeDate = Math.max(...readdirSync(import.meta.dirname).map(name => statSync(join(import.meta.dirname, name)).mtimeMs));
    assert.deepEqual(await res.json(), { app: 'claude-reviews', version, codeDate });
});

test('POST /api/shutdown is guarded like any write and by the token, then stops the server', async () => {
    const other = await start(0);
    const url = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;
    const json = { 'content-type': 'application/json' };
    const closed = new Promise(resolve => other.once('close', resolve));

    assert.equal((await fetch(`${url}/api/shutdown`, { method: 'POST' })).status, 415);
    assert.equal((await fetch(`${url}/api/shutdown`, { method: 'POST', headers: json, body: '{}' })).status, 401, 'no token');
    const res = await fetch(`${url}/api/shutdown`, { method: 'POST', headers: { ...json, authorization: `Bearer ${other.token}` }, body: '{}' });
    assert.equal(res.status, 200);

    await closed;
    await assert.rejects(fetch(`${url}/api/health`));
});

test('a second server on the same port exits on EADDRINUSE, and the first keeps answering', async () => {
    const second = spawnSync(process.execPath, [new URL('main.ts', import.meta.url).pathname], {
        env: { ...process.env, CLAUDE_REVIEWS_PORT: String(port) }, encoding: 'utf8', timeout: 10_000,
    });

    assert.notEqual(second.status, 0);
    assert.match(second.stderr, /EADDRINUSE/);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/health`)).status, 200);
});

const MONA = '[user]\n\tname = Mona Lisa\n';

/**
 * A server started with `gh` running `script` (or no `gh` at all) and the global git config `files.config`, in `bin`;
 * `log` gets each call of gh.
 */
async function withMe(script: string | null, use: (url: string, log: string, bin: string) => Promise<void>, files: Record<string, string> = { config: MONA }): Promise<void> {
    const bin = join(repo({}), 'bin');
    const log = join(bin, 'log');
    write(bin, { ...files, log: '' });
    if (script !== null) {
        write(bin, { gh: `#!/bin/sh\necho "$*" >> '${log}'\n${script}\n` });
        chmodSync(join(bin, 'gh'), 0o755);
    }
    const { PATH, GIT_CONFIG_GLOBAL } = process.env;
    // A directory holding a gh installed on the machine (/usr/bin in the CI) is mirrored without it:
    // git, the commands of the fake gh and the shell of a git shim (asdf, mise) are still found.
    const path = PATH!.split(':').map((dir, i) => {
        if (!existsSync(join(dir, 'gh'))) return dir;
        const mirror = join(bin, `path-${i}`);
        mkdirSync(mirror);
        for (const name of readdirSync(dir)) if (name !== 'gh') symlinkSync(join(dir, name), join(mirror, name));
        return mirror;
    });
    Object.assign(process.env, { PATH: [bin, ...path].join(':'), GIT_CONFIG_GLOBAL: join(bin, 'config') });
    const other = await start(0);
    meToken = other.token;
    try {
        await use(`http://127.0.0.1:${(other.address() as AddressInfo).port}`, log, bin);
    } finally {
        Object.assign(process.env, { PATH, GIT_CONFIG_GLOBAL });
        if (GIT_CONFIG_GLOBAL === undefined) delete process.env.GIT_CONFIG_GLOBAL;
        other.close();
    }
}

/** The token of the server withMe last started, for the /api/me helpers below. */
let meToken = '';

function meFetch(url: string): Promise<Response> {
    return fetch(`${url}/api/me`, { headers: { authorization: `Bearer ${meToken}` } });
}

async function me(url: string): Promise<unknown> {
    return (await meFetch(url)).json();
}

test('GET /api/me answers the github.com login gh reads, once, and the name of git config user.name', async () => {
    await withMe('echo octocat', async (url, log) => {
        const first = await meFetch(url);
        const second = await meFetch(url);

        assert.equal(first.status, 200);
        assert.deepEqual(await first.json(), { login: 'octocat', name: 'Mona Lisa' });
        assert.deepEqual(await second.json(), { login: 'octocat', name: 'Mona Lisa' });
        assert.equal(readFileSync(log, 'utf8'), 'api --hostname github.com user --jq .login\n', 'gh ran once, on github.com');
    });
});

test('without gh, or with a gh that fails or answers after 2 s, GET /api/me answers a null login and the name of git config user.name', async () => {
    // exec, so the 2 s timeout kills the sleep itself and not a shell that would leave it holding the output.
    for (const script of [null, 'exit 1', 'exec sleep 4']) {
        await withMe(script, async url => {
            const started = Date.now();
            const answer = await me(url);

            assert.deepEqual(answer, { login: null, name: 'Mona Lisa' }, String(script));
            assert.ok(Date.now() - started < 3000, `${script} answered within 2 s`);
        });
    }
});

test('GET /api/me reads the name from a file the global git config includes', async () => {
    await withMe('exit 1', async url => {
        assert.deepEqual(await me(url), { login: null, name: 'Mona Lisa' });
    }, { config: '[include]\n\tpath = named\n', named: MONA });
});

test('GET /api/me keeps a failure of gh or of the name 60 s, then reads them again, and keeps them once read', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    // gh fails on its first call only.
    await withMe(`[ -e "$0.ran" ] && echo octocat && exit; touch "$0.ran"; exit 1`, async (url, log, bin) => {
        const calls = () => readFileSync(log, 'utf8').split('\n').filter(Boolean).length;
        assert.deepEqual(await me(url), { login: null, name: null });
        write(bin, { config: MONA });

        t.mock.timers.tick(59_000);
        assert.deepEqual(await me(url), { login: null, name: null });
        assert.equal(calls(), 1);
        t.mock.timers.tick(1_000);
        assert.deepEqual(await me(url), { login: 'octocat', name: 'Mona Lisa' });
        assert.equal(calls(), 2);
        t.mock.timers.tick(60_000);
        assert.deepEqual(await me(url), { login: 'octocat', name: 'Mona Lisa' });
        assert.equal(calls(), 2);
    }, { config: '' });
});

test('an idle connection stays open longer than the JDK HTTP client keeps it, 30 s: the IDE never writes on a connection the server is closing', () => {
    assert.ok(server.keepAliveTimeout > 30_000, String(server.keepAliveTimeout));
});

test('a link from another site cannot open the session of a worktree, and no other site may frame the page', async () => {
    const host = `127.0.0.1:${port}`;
    const path = `/?worktree=${encodeURIComponent(repo({ 'a.txt': 'a\n' }))}`;

    for (const site of ['cross-site', 'same-site']) assert.equal((await request(path, { host, 'sec-fetch-site': site })).status, 403, site);
    const opened = await request(path, { host, 'sec-fetch-site': 'none' });
    assert.equal(opened.status, 200);
    assert.match(String(opened.headers['content-security-policy']), /frame-ancestors 'none'/);
});

test('every API route but /api/health needs the token', async () => {
    const url = `http://127.0.0.1:${port}`;

    assert.equal((await fetch(`${url}/api/sessions`)).status, 401, 'no token');
    assert.equal((await fetch(`${url}/api/sessions`, { headers: { authorization: 'Bearer wrong' } })).status, 401, 'wrong token');
    assert.equal((await fetch(`${url}/api/sessions`, { headers: { authorization: `Bearer ${token}` } })).status, 200, 'valid token');
    // The auth gate runs before the route, so gh never runs: /api/me cannot leak the login without the token.
    assert.equal((await fetch(`${url}/api/me`)).status, 401, '/api/me needs the token');
    assert.equal((await fetch(`${url}/api/health`)).status, 200, 'health stays open');
});

// A legacy port where nothing listens: the tests never stop a real server left on 7778.
const quiet = { legacy: 1 };

test('listen writes the endpoint file, port and token, 0600 in a 0700 data directory', async () => {
    const other = await listen(quiet);
    assert.ok(other);
    try {
        const endpoint = JSON.parse(readFileSync(join(dataRoot, 'endpoint'), 'utf8'));
        assert.equal(endpoint.port, (other.address() as AddressInfo).port);
        assert.equal(endpoint.token, other.token);
        assert.equal(statSync(join(dataRoot, 'endpoint')).mode & 0o777, 0o600);
        assert.equal(statSync(dataRoot).mode & 0o777, 0o700);
    } finally {
        other.close();
    }
});

test('listen defers to a server already serving the data directory, so one account runs one server', async () => {
    const first = await listen(quiet);
    assert.ok(first);
    try {
        assert.equal(await listen(quiet), null, 'the second listen defers to the first');
    } finally {
        first.close();
    }
});

/** /proc/net/tcp then /proc/net/tcp6: a listener of uid 1000 on 127.0.0.1:0xA609, a connection of uid 1001 from that port, a listener of 1001 on 0.0.0.0:7778, one of 1002 on [::ffff:127.0.0.1]:0xA609. */
const PROC = [
    '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
    '   0: 0100007F:A609 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 84322 1 0000000000000000 100 0 0 10 0',
    '   1: 0100007F:A609 0100007F:C350 01 00000000:00000000 00:00000000 00000000  1001        0 0 1 0000000000000000 20 4 30 10 -1',
    '   2: 00000000:1E62 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1001        0 7964741 1 0000000000000000 100 0 0 10 0',
    '   0: 0000000000000000FFFF00000100007F:A609 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1002        0 10494914 1 0000000000000000 100 0 0 10 0',
].join('\n');

test('the listeners of a port are the sockets listening on it, IPv4 or IPv6, with their uid', () => {
    assert.deepEqual(listeners(PROC, 0xA609), [1000, 1002], 'a connection from the port is no listener');
    assert.deepEqual(listeners(PROC, 7778), [1001], 'any address, 0.0.0.0 included');
    assert.deepEqual(listeners(PROC, 1234), []);
});

test('listen does not defer to the port of its endpoint once another account listens on it, and starts a server of its own', { skip: !existsSync('/proc/net/tcp') }, async () => {
    const first = await listen(quiet);
    assert.ok(first);
    try {
        // Seen from another uid, the listener of the endpoint's port is another account's: a squatter of the port of a dead server.
        const second = await listen({ ...quiet, uid: process.getuid!() + 1 });
        assert.ok(second, 'a server of its own starts');
        try {
            assert.notEqual((second.address() as AddressInfo).port, (first.address() as AddressInfo).port);
            assert.equal(JSON.parse(readFileSync(join(dataRoot, 'endpoint'), 'utf8')).port, (second.address() as AddressInfo).port);
        } finally {
            second.close();
        }
    } finally {
        first.close();
    }
});

test('listen starts over a corrupt endpoint file, and writes it again', async () => {
    mkdirSync(dataRoot, { recursive: true });
    writeFileSync(join(dataRoot, 'endpoint'), '{"port":');

    const other = await listen(quiet);

    try {
        assert.ok(other);
        assert.equal(JSON.parse(readFileSync(join(dataRoot, 'endpoint'), 'utf8')).port, (other.address() as AddressInfo).port);
    } finally {
        other?.close();
    }
});

test('listen stops a server from before the token left on the legacy port, which serves the data directory to anyone', async () => {
    const calls: string[] = [];
    const legacy = createServer((req, res) => {
        calls.push(`${req.method} ${req.url}`);
        if (req.url === '/api/health') return res.end(JSON.stringify({ app: 'claude-reviews', version: '0.6.0' }));
        if (req.url === '/api/shutdown') {
            legacy.close();
            return res.end('{}');
        }
        // Before the token, an unknown session answered 404 to anyone.
        res.writeHead(404).end('{"error":"No session"}');
    });
    await new Promise<void>(resolve => legacy.listen(0, '127.0.0.1', resolve));

    const other = await listen({ legacy: (legacy.address() as AddressInfo).port });

    try {
        assert.ok(other);
        assert.ok(calls.includes('POST /api/shutdown'), calls.join(', '));
        assert.equal(legacy.listening, false);
    } finally {
        other?.close();
        legacy.closeAllConnections();
    }
});

test('listen leaves a server of this version on the legacy port, which refuses its API without the token', async () => {
    const other = await listen({ legacy: port });

    try {
        assert.ok(other);
        assert.equal((await fetch(`http://127.0.0.1:${port}/api/health`)).status, 200);
    } finally {
        other?.close();
    }
});
