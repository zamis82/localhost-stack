'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const net = require('node:net');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);
const tokenFile = '/run/websockify/tokens';
const sessions = new Map();
const tokens = new Map();
const failures = new Map();
let queue = Promise.resolve();
let closing = false;

function serialized(action) {
    const result = queue.then(action);
    queue = result.catch(() => {});
    return result;
}

async function accounts() {
    const { stdout } = await execFileAsync('/usr/bin/getent', ['passwd'], { maxBuffer: 8 * 1024 * 1024 });
    return stdout.trim().split('\n').map((line) => {
        const [name, , uid, gid, , home, shell] = line.split(':');
        return { name, uid: Number(uid), gid: Number(gid), home, shell };
    }).filter((account) => Number.isInteger(account.uid) && account.uid >= 1000 &&
        !['/usr/sbin/nologin', '/sbin/nologin', '/bin/false'].includes(account.shell));
}

function authenticate(username, password) {
    return new Promise((resolve, reject) => {
        const child = spawn('/usr/bin/pamtester', ['login', username, 'authenticate', 'acct_mgmt'], {
            stdio: ['pipe', 'ignore', 'pipe'], env: { ...process.env, LANG: 'C', LC_ALL: 'C' },
        });
        let stderr = '';
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (data) => { stderr += data; });
        child.stdin.on('error', (error) => {
            if (error.code !== 'EPIPE') console.error('PAM input error:', error.message);
        });
        child.on('error', reject);
        child.on('close', (code, signal) => {
            if (code === 0) resolve(true);
            else if (code === 1 && /^(?:Password: )*pamtester: (Authentication failure|User not known to the underlying authentication module|Account expired|Permission denied|Authentication token is no longer valid; new one required)\s*$/.test(stderr)) resolve(false);
            else reject(new Error(`PAM client failed (${signal || code}): ${stderr.trim()}`));
        });
        child.stdin.end(password + '\n');
    });
}

function startProcess(account, env, command, args) {
    const child = spawn('/usr/sbin/gosu', [account.name, command, ...args], {
        cwd: account.home, env, detached: true, stdio: ['ignore', 'inherit', 'inherit'],
    });
    child.failed = null;
    child.on('error', (error) => { child.failed = error; });
    return child;
}

function alive(child) {
    return !child.failed && child.exitCode === null && child.signalCode === null;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitReady(child, check, description) {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
        if (!alive(child)) throw new Error(`${description} exited before becoming ready: ${child.failed || child.exitCode}`);
        const value = await check();
        if (value) return value;
        await sleep(100);
    }
    throw new Error(`Timed out waiting for ${description}`);
}

async function stopSession(session) {
    for (const child of [...session.processes].reverse()) {
        if (alive(child) && child.pid) {
            try { process.kill(-child.pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
        }
    }
    const deadline = Date.now() + 3000;
    while (session.processes.some(alive) && Date.now() < deadline) await sleep(100);
    for (const child of session.processes) {
        if (alive(child) && child.pid) {
            try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
        }
    }
}

function reservePort() {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const port = server.address().port;
            server.close((error) => error ? reject(error) : resolve(port));
        });
    });
}

function canConnect(port) {
    return new Promise((resolve) => {
        const socket = net.connect(port, '127.0.0.1');
        socket.setTimeout(200);
        socket.once('connect', () => { socket.destroy(); resolve(true); });
        socket.once('timeout', () => socket.destroy());
        socket.once('error', () => resolve(false));
        socket.once('close', () => resolve(false));
    });
}

async function getSession(account) {
    const existing = sessions.get(account.name);
    if (existing && existing.processes.every(alive)) return existing;
    if (existing) {
        await stopSession(existing);
        sessions.delete(account.name);
    }
    const runtimeDir = `/run/user/${account.uid}`;
    await fs.mkdir(runtimeDir, { recursive: true, mode: 0o700 });
    await fs.chown(runtimeDir, account.uid, account.gid);
    await fs.chmod(runtimeDir, 0o700);
    const env = {
        HOME: account.home, USER: account.name, LOGNAME: account.name,
        PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        LANG: 'C.UTF-8', XDG_RUNTIME_DIR: runtimeDir, XDG_SESSION_TYPE: 'wayland',
    };
    const session = { processes: [] };
    try {
        const xfce = startProcess(account, {
            ...env, WLR_BACKENDS: 'headless', WLR_HEADLESS_OUTPUTS: '1',
            WLR_LIBINPUT_NO_DEVICES: '1', WLR_RENDERER: 'pixman',
            XDG_CONFIG_DIRS: '/etc/xdg/xfce-headless:/etc/xdg',
        }, '/usr/bin/dbus-run-session', ['/usr/bin/startxfce4', '--wayland']);
        session.processes.push(xfce);
        const waylandSocket = await waitReady(xfce, async () => {
            for (const entry of await fs.readdir(runtimeDir)) {
                if (!entry.startsWith('wayland-')) continue;
                const filename = path.join(runtimeDir, entry);
                try {
                    if ((await fs.stat(filename)).isSocket()) return filename;
                } catch (error) {
                    if (error.code !== 'ENOENT') throw error;
                }
            }
            return null;
        }, 'XFCE Wayland session');
        const port = await reservePort();
        const wayvncEnv = { ...env, WAYLAND_DISPLAY: waylandSocket };
        await execFileAsync('/usr/sbin/gosu', [
            account.name, '/usr/bin/wlr-randr', '--output', 'HEADLESS-1', '--custom-mode', '1280x800',
        ], { env: wayvncEnv, cwd: account.home, timeout: 20000 });
        const wayvnc = startProcess(account, wayvncEnv, '/usr/bin/wayvnc', ['127.0.0.1', String(port)]);
        session.processes.push(wayvnc);
        await waitReady(wayvnc, () => canConnect(port), 'WayVNC');
        session.port = port;
        sessions.set(account.name, session);
        console.log(`Started Wayland session for ${account.name} (uid=${account.uid})`);
        return session;
    } catch (error) {
        await stopSession(session);
        throw error;
    }
}

async function writeTokens() {
    await fs.mkdir(path.dirname(tokenFile), { recursive: true, mode: 0o700 });
    const lines = [];
    for (const [token, entry] of tokens) {
        const session = sessions.get(entry.username);
        if (entry.expires > Date.now() && session) lines.push(`${token}: 127.0.0.1:${session.port}`);
    }
    const temporary = tokenFile + '.tmp';
    await fs.writeFile(temporary, lines.length ? lines.join('\n') + '\n' : '', { mode: 0o600 });
    await fs.chmod(temporary, 0o600);
    await fs.rename(temporary, tokenFile);
}

async function pruneTokens() {
    let changed = false;
    for (const [token, entry] of tokens) {
        if (entry.expires <= Date.now()) { tokens.delete(token); changed = true; }
    }
    if (changed) await writeTokens();
}

async function login(username, password) {
    return serialized(async () => {
        if (closing) throw new Error('Broker is shutting down');
        const now = Date.now();
        const failure = failures.get(username) || { count: 0, until: 0 };
        if (failure.until > now) return { status: 429, body: { error: 'Too many failed sign-in attempts' } };
        const account = (await accounts()).find((item) => item.name === username);
        if (!account || !await authenticate(username, password)) {
            failure.count++;
            failure.until = now + (failure.count >= 3 ? Math.min(30, 2 ** (failure.count - 3)) * 1000 : 0);
            failures.set(username, failure);
            return { status: 401, body: { error: 'Invalid username or password' } };
        }
        failures.delete(username);
        await pruneTokens();
        await getSession(account);
        const token = crypto.randomBytes(32).toString('base64url');
        tokens.set(token, { username, expires: Date.now() + 43200000 });
        await writeTokens();
        return { status: 200, body: { token } };
    });
}

function validToken(token) {
    return serialized(async () => {
        await pruneTokens();
        return tokens.has(token);
    });
}

async function initialize() {
    await serialized(writeTokens);
}

async function close() {
    closing = true;
    await serialized(async () => {
        for (const session of sessions.values()) await stopSession(session);
        sessions.clear();
        tokens.clear();
        await writeTokens();
    });
}

module.exports = { accounts, login, validToken, initialize, close };
