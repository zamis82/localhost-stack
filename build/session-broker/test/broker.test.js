'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const test = require('node:test');
const vm = require('node:vm');
const { loadModules } = require('../lib/modules');
const { serveFile, sameOrigin } = require('../lib/http');

test('discovers only present modules and rejects invalid modules', async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'broker-modules-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await fs.mkdir(path.join(root, 'novnc'));
    await fs.writeFile(path.join(root, 'novnc/index.js'),
        "module.exports = { name: 'noVNC', href: '/novnc/', handleRequest() {}, handleUpgrade() {} };");
    await fs.writeFile(path.join(root, 'ignored.txt'), '');
    assert.deepEqual(loadModules(root).map(({ name, href }) => ({ name, href })), [
        { name: 'noVNC', href: '/novnc/' },
    ]);
    await fs.mkdir(path.join(root, 'invalid'));
    await fs.writeFile(path.join(root, 'invalid/index.js'), 'module.exports = {};');
    assert.throws(() => loadModules(root), /Invalid proxy module: invalid/);
    await fs.rm(path.join(root, 'invalid'), { recursive: true });
    await fs.rm(path.join(root, 'novnc'), { recursive: true });
    assert.deepEqual(loadModules(root), []);
});

test('serves assets but rejects paths and symlinks outside the module', async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'broker-static-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const dir = path.join(root, 'static');
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir, 'index.html'), 'hello');
    await fs.writeFile(path.join(root, 'secret'), 'private');
    await fs.symlink(path.join(root, 'secret'), path.join(dir, 'link'));
    /**
     * Serve a test path into an in-memory response.
     * @param {string} filename - Path relative to the test static directory.
     * @returns {Promise<object>} Captured response.
     */
    async function request(filename) {
        const response = {
            /**
             * Capture response headers.
             * @param {number} status - HTTP status.
             * @param {object} headers - HTTP headers.
             * @returns {void}
             */
            writeHead(status, headers) { this.status = status; this.headers = headers; },
            /**
             * Capture the response body.
             * @param {Buffer|undefined} body - Response content.
             * @returns {void}
             */
            end(body) { this.body = body; },
        };
        await serveFile({ method: 'GET' }, response, dir, filename);
        return response;
    }
    assert.equal((await request('index.html')).body.toString(), 'hello');
    assert.equal((await request('../secret')).status, 404);
    assert.equal((await request('link')).status, 404);
    assert.equal((await request('missing')).status, 404);
});

test('requires a matching HTTP origin', () => {
    assert.equal(sameOrigin({ headers: { origin: 'https://example.test:6901', host: 'example.test:6901' } }), true);
    assert.equal(sameOrigin({ headers: { origin: 'https://other.test', host: 'example.test' } }), false);
    assert.equal(sameOrigin({ headers: { host: 'example.test' } }), false);
});

test('rejects line breaks in PAM passwords before starting a login', async () => {
    const novnc = require('../proxy/novnc');
    const body = JSON.stringify({ username: 'test', password: 'valid\nextra' });
    const request = Readable.from([Buffer.from(body)]);
    request.method = 'POST';
    request.headers = {
        origin: 'http://localhost:6901', host: 'localhost:6901',
        'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)),
    };
    const response = {
        /** @param {number} status - Captured HTTP status. */
        writeHead(status) { this.status = status; },
        /** Complete the mock response. */
        end() {},
    };
    assert.equal(await novnc.handleRequest(request, response, new URL('/auth', 'http://localhost:6901')), true);
    assert.equal(response.status, 400);
});

test('routes authorized noVNC upgrades to its proxy', async (t) => {
    const novnc = require('../proxy/novnc');
    const session = require('../proxy/novnc/session');
    const original = session.validToken;
    t.after(() => { session.validToken = original; });
    session.validToken = async () => true;
    const routed = [];
    const socket = {
        /** @param {string} message - Captured socket response. */
        end(message) { this.message = message; },
    };
    const request = { headers: { origin: 'http://localhost:6901', host: 'localhost:6901' } };
    const helpers = {
        sameOrigin,
        /**
         * Record the selected proxy port.
         * @param {object} _request - Mock request.
         * @param {object} _socket - Mock socket.
         * @param {Buffer} _head - Upgrade head.
         * @param {number} port - Upstream port.
         * @returns {void}
         */
        proxyUpgrade(_request, _socket, _head, port) { routed.push(port); },
    };
    assert.equal(await novnc.handleUpgrade(request, socket, Buffer.alloc(0),
        new URL('/websockify', 'http://localhost:6901'), helpers), true);
    assert.deepEqual(routed, [6902]);
    assert.equal(new URL('../websockify', 'http://localhost:6901/novnc/vnc.html').pathname, '/websockify');
});

test('handles IronRDP upgrades directly and restricts the destination', async () => {
    let activeClient;
    let forwarded;
    let destination = '127.0.0.1:3389';
    const proxy = {
        /** @returns {{destination: string}} Current mock RDCleanPath destination. */
        parseRDCleanPathRequest() { return { destination }; },
        /** @param {EventEmitter} client - Mock WebSocket client. */
        handleConnection(client) { client.on('message', /** @param {Buffer} data - Forwarded request. */ (data) => { forwarded = data.toString(); }); },
    };
    class FakeServer {
        /** @param {object} options - WebSocket server configuration. */
        constructor(options) {
            assert.deepEqual(options, { noServer: true, maxPayload: 1048576 });
        }
        /**
         * Invoke the upgrade callback with a mock WebSocket client.
         * @param {object} _request - Mock upgrade request.
         * @param {object} _socket - Mock connection.
         * @param {Buffer} _head - Upgrade head.
         * @param {(client: EventEmitter) => void} callback - Upgrade completion callback.
         * @returns {void}
         */
        handleUpgrade(_request, _socket, _head, callback) {
            activeClient = new EventEmitter();
            activeClient.close = /**
             * @param {number} code - Close status.
             * @param {string} reason - Close reason.
             */ (code, reason) => { activeClient.closed = { code, reason }; };
            callback(activeClient);
        }
    }
    const filename = path.join(__dirname, '../proxy/ironrdp/index.js');
    const source = fsSync.readFileSync(filename, 'utf8');
    /** @type {(require: (name: string) => object, module: { exports: any }, exports: any) => void} */
    const compiled = vm.runInThisContext(`(function (require, module, exports) { ${source}\n})`, { filename });
    const fakeModule = { exports: {} };
    compiled((name) => {
        if (name === '../../lib/http') return { serveFile };
        if (name === 'ws') return { Server: FakeServer };
        if (name === '/opt/ironrdp/example/lib/rdp-proxy.js') return proxy;
        throw new Error(`Unexpected dependency: ${name}`);
    }, fakeModule, fakeModule.exports);
    const ironrdp = fakeModule.exports;
    const url = new URL('/rdp/ws', 'http://localhost:6901');
    const request = { url: '/rdp/ws', headers: { origin: 'http://localhost:6901', host: 'localhost:6901' } };
    const socket = {
        /** @param {string} message - Captured HTTP response. */
        end(message) { this.message = message; },
        /** Mark the mock socket as destroyed. */
        destroy() { this.destroyed = true; },
    };
    const helpers = { sameOrigin };
    request.headers.origin = 'http://other.example';
    await ironrdp.handleUpgrade(request, socket, Buffer.alloc(0), url, helpers);
    assert.match(socket.message, /^HTTP\/1\.1 403/);
    assert.equal(activeClient, undefined);
    request.headers.origin = 'http://localhost:6901';
    request.url = '/rdp/ws?unexpected=1';
    await ironrdp.handleUpgrade(request, socket, Buffer.alloc(0), url, helpers);
    assert.equal(socket.destroyed, true);
    request.url = '/rdp/ws';
    await ironrdp.handleUpgrade(request, socket, Buffer.alloc(0), url, helpers);
    activeClient.emit('message', Buffer.from('request'), true);
    assert.equal(forwarded, 'request');
    destination = 'example.com:3389';
    await ironrdp.handleUpgrade(request, socket, Buffer.alloc(0), url, helpers);
    activeClient.emit('message', Buffer.from('request'), true);
    assert.deepEqual(activeClient.closed, { code: 1008, reason: 'Invalid destination' });
    destination = '127.0.0.1:3389';
    await ironrdp.handleUpgrade(request, socket, Buffer.alloc(0), url, helpers);
    activeClient.emit('message', Buffer.from('request'), false);
    assert.deepEqual(activeClient.closed, { code: 1008, reason: 'Invalid destination' });
});
