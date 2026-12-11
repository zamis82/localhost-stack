'use strict';

const http = require('node:http');
const path = require('node:path');
const { serveFile, sameOrigin, proxyUpgrade } = require('./lib/http');
const { loadModules } = require('./lib/modules');

const root = __dirname;
const modules = loadModules(path.join(root, 'proxy'));

const server = http.createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    try {
        const url = new URL(request.url, 'http://localhost');
        if ((request.method === 'GET' || request.method === 'HEAD') &&
            (url.pathname === '/' || url.pathname === '/index.html')) {
            await serveFile(request, response, path.join(root, 'public'), 'index.html');
            return;
        }
        if (request.method === 'GET' && url.pathname === '/modules') {
            const body = JSON.stringify(modules.map(({ name, href }) => ({ name, href })));
            response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            response.end(body);
            return;
        }
        for (const module of modules) {
            if (await module.handleRequest(request, response, url)) return;
        }
        response.writeHead(404);
        response.end();
    } catch (error) {
        console.error('HTTP request failed:', error);
        if (!response.headersSent) response.writeHead(500);
        response.end();
    }
});

server.on('upgrade', async (request, socket, head) => {
    socket.on('error', (error) => console.error('Client socket error:', error.message));
    try {
        const url = new URL(request.url, 'http://localhost');
        for (const module of modules) {
            if (await module.handleUpgrade(request, socket, head, url, { sameOrigin, proxyUpgrade })) return;
        }
        socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    } catch (error) {
        console.error('WebSocket upgrade failed:', error);
        socket.destroy();
    }
});

Promise.all(modules.map((module) => module.initialize?.())).then(() => {
    server.listen(6901, '0.0.0.0', () => console.log('Session broker listening on port 6901'));
}).catch((error) => {
    console.error('Could not initialize proxy modules:', error);
    process.exitCode = 1;
});

let stopping = false;
/**
 * Stop accepting requests, close active HTTP connections, and clean up modules.
 * @returns {Promise<void>}
 */
async function shutdown() {
    if (stopping) return;
    stopping = true;
    server.close();
    server.closeAllConnections();
    await Promise.all(modules.map((module) => module.close?.()));
    process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
