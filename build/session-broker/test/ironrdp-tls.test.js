'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const test = require('node:test');
const tls = require('node:tls');

const proxyPath = '/opt/ironrdp/example/lib/rdp-proxy.js';
const keyPath = '/etc/xrdp/key.pem';
const certPath = '/etc/xrdp/cert.pem';
const available = [proxyPath, keyPath, certPath].every((file) => fs.existsSync(file));

for (const host of ['127.0.0.1', 'localhost']) {
    test(`IronRDP TLS handshake uses valid SNI for ${host}`, { skip: !available, timeout: 10000 }, async (t) => {
        const { performRDPHandshake } = require(proxyPath);
        const tlsServer = tls.createServer({
            key: fs.readFileSync(keyPath),
            cert: fs.readFileSync(certPath),
        });
        const sockets = new Set();
        let servername;
        let rawSocket;
        let reportSecure;
        const secure = new Promise((resolve) => { reportSecure = resolve; });
        tlsServer.on('secureConnection', (socket) => {
            sockets.delete(rawSocket);
            sockets.add(socket);
            servername = socket.servername;
            reportSecure();
        });
        tlsServer.on('tlsClientError', (error) => t.diagnostic(`TLS server error: ${error.message}`));
        const server = net.createServer((socket) => {
            rawSocket = socket;
            sockets.add(socket);
            socket.once('data', () => {
                socket.write(Buffer.from('x224-confirm'), () => {
                    tlsServer.emit('connection', socket);
                });
            });
        });
        t.after(() => {
            for (const socket of sockets) socket.destroy();
            return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
        });
        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, resolve);
        });
        const result = await performRDPHandshake(host, server.address().port, Buffer.from('x224-request'));
        await secure;
        assert.equal(result.x224Response.toString(), 'x224-confirm');
        assert.ok(result.certChain.length > 0);
        assert.equal(servername || false, host === 'localhost' ? 'localhost' : false);
        result.tlsSocket.destroy();
    });
}
