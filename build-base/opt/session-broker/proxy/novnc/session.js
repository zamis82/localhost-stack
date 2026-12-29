'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const net = require('node:net');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');

/**
 * @typedef {object} Account
 * @property {string} name - System login name.
 * @property {number} uid - User ID.
 * @property {number} gid - Primary group ID.
 * @property {string} home - Home directory.
 * @property {string} shell - Login shell.
 */

/** @typedef {import('node:child_process').ChildProcess & {failed: Error|null}} SessionProcess */

/**
 * @typedef {object} DesktopSession
 * @property {SessionProcess[]} processes - XFCE and WayVNC processes.
 * @property {number} [port] - WayVNC port, assigned once the session is ready.
 */

const execFileAsync = promisify(execFile);
const tokenFile = '/run/websockify/tokens';
/** @type {Map<string, DesktopSession>} */
const sessions = new Map();
/** @type {Map<string, {expires: number, token: string}>>} */
const tokens = new Map();
/** @type {Map<string, Error>} */
const failures = new Map();
let queue = Promise.resolve();
let closing = false;

/**
 * Run a state-changing operation after earlier queued operations.
 * @template T
 * @param {() => (T|Promise<T>)} action - Operation to serialize.
 * @returns {Promise<Awaited<T>>} Operation result or rejection.
 */
function serialized(action) {
    const result = queue.then(action);
    queue = result.catch(() => {});
    return result;
}

/**
 * List system accounts with eligible UIDs and login shells.
 * @returns {Promise<Account[]>} Eligible accounts.
 */
async function accounts() {
    const { stdout } = await execFileAsync('/usr/bin/getent', ['passwd'], { maxBuffer: 8 * 1024 * 1024 });
    return stdout.trim().split('\n').map((line) => {
        const [name, , uid, gid, , home, shell] = line.split(':');
        return { name, uid: Number(uid), gid: Number(gid), home, shell };
    }).filter((account) => Number.isInteger(account.uid) && account.uid >= 1000 &&
        !['/usr/sbin/nologin', '/sbin/nologin', '/bin/false'].includes(account.shell));
}

/**
 * Authenticate an account and check its PAM account policy.
 * @param {string} username - System login name.
 * @param {string} password - Password passed to pamtester through stdin.
 * @returns {Promise<boolean>} False for rejected credentials; rejects for PAM client errors.
 */
function authenticate(username, password) {
    return new Promise((resolve, reject) => {
        const child = spawn('/usr/bin/pamtester', ['login', username, 'authenticate', 'acct_mgmt'], {
            stdio: ['pipe', 'ignore', 'pipe'], env: { ...process.env, LANG: 'C', LC_ALL: 'C' },
        });
        let stderr = '';
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', /** @param {string} data - PAM diagnostic output. */ (data) => { stderr += data; });
        child.stdin.on('error', /** @param {NodeJS.ErrnoException} error - Error writing credentials. */ (error) => {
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

/**
 * Start a detached process as the session user.
 * @param {Account} account - User whose identity and home directory are used.
 * @param {NodeJS.ProcessEnv} env - Child process environment.
 * @param {string} command - Executable to run through gosu.
 * @param {string[]} args - Executable arguments.
 * @returns {SessionProcess} Started process, with spawn errors recorded in `failed`.
 */
function startProcess(account, env, command, args) {
    const child = spawn('/usr/sbin/gosu', [account.name, command, ...args], {
        cwd: account.home, env, detached: true, stdio: ['ignore', 'inherit', 'inherit'],
    });
    child.failed = null;
    child.on('error', (error) => { child.failed = error; });
    return child;
}

/**
 * Check whether a session process has neither failed to start nor exited.
 * @param {SessionProcess} child - Process to check.
 * @returns {boolean} Whether the process is still running.
 */
function alive(child) {
    return !child.failed && child.exitCode === null && child.signalCode === null;
}

/**
 * Wait for a duration without blocking the event loop.
 * @param {number} ms - Delay in milliseconds.
 * @returns {Promise<void>}
 */
const sleep = (ms) => new Promise(/** @param {() => void} resolve - Completes the delay. */ (resolve) => setTimeout(resolve, ms));

/**
 * Poll a readiness check while a process remains alive.
 * @template T
 * @param {SessionProcess} child - Process expected to become ready.
 * @param {() => (T|Promise<T>)} check - Returns a truthy value when ready.
 * @param {string} description - Process description used in errors.
 * @returns {Promise<T>} The first truthy readiness value.
 * @throws {Error} If the process exits or readiness times out.
 */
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

/**
 * Terminate session process groups, escalating to SIGKILL after three seconds.
 * @param {DesktopSession} session - Session whose processes should stop.
 * @returns {Promise<void>}
 */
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

/**
 * Obtain an available loopback port and release it for WayVNC.
 * @returns {Promise<number>} Available port number.
 */
function reservePort() {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            /** @type {number} */
            const port = server.address().port;
            server.close((error) => error ? reject(error) : resolve(port));
        });
    });
}

/**
 * Probe whether a service accepts connections on a loopback port.
 * @param {number} port - Port to probe.
 * @returns {Promise<boolean>} Whether a connection succeeded.
 */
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

/**
 * Reuse a live desktop session or start XFCE Wayland and WayVNC for an account.
 * @param {Account} account - User who owns the session.
 * @returns {Promise<DesktopSession>} Ready desktop session.
 */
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

/**
 * Atomically write live session tokens for websockify with owner-only permissions.
 * @returns {Promise<void>}
 */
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

/**
 * Remove expired tokens and update the token file if necessary.
 * @returns {Promise<void>}
 */
async function pruneTokens() {
    let changed = false;
    for (const [token, entry] of tokens) {
        if (entry.expires <= Date.now()) { tokens.delete(token); changed = true; }
    }
    if (changed) await writeTokens();
}

/**
 * Authenticate a user, start or reuse their desktop, and issue a session token.
 * @param {string} username - System login name.
 * @param {string} password - Password for PAM authentication.
 * @returns {Promise<{status: number, body: {token?: string, error?: string}}>} HTTP status and response body.
 */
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

/**
 * Check whether a token is present and not expired.
 * @param {string} token - Token presented by a WebSocket client.
 * @returns {Promise<boolean>} Whether the token is valid.
 */
function validToken(token) {
    return serialized(async () => {
        await pruneTokens();
        return tokens.has(token);
    });
}

/**
 * Initialize the token file before the broker starts listening.
 * @returns {Promise<void>}
 */
async function initialize() {
    await serialized(writeTokens);
}

/**
 * Stop managed sessions and clear all tokens during broker shutdown.
 * @returns {Promise<void>}
 */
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
