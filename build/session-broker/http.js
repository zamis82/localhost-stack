'use strict';

const fs = require('node:fs/promises');
const net = require('node:net');
const path = require('node:path');

const types = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8', '.json': 'application/json',
    '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.png': 'image/png',
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.ico': 'image/x-icon',
    '.woff': 'font/woff', '.woff2': 'font/woff2', '.map': 'application/json',
};

/**
 * Serve a file confined to a real directory, rejecting missing files and escaping symlinks.
 * @param {import('node:http').IncomingMessage} request - HTTP request, including its method.
 * @param {import('node:http').ServerResponse} response - Response to complete.
 * @param {string} directory - Root directory for allowed files.
 * @param {string} relativePath - File path relative to the root.
 * @returns {Promise<void>}
 */
async function serveFile(request, response, directory, relativePath) {
    let filename;
    try {
        const base = await fs.realpath(directory);
        const target = path.resolve(base, relativePath);
        if (target !== base && !target.startsWith(base + path.sep)) throw new Error('Invalid path');
        filename = await fs.realpath(target);
        if (filename !== base && !filename.startsWith(base + path.sep)) throw new Error('Invalid path');
        const content = await fs.readFile(filename);
        response.writeHead(200, {
            'Content-Type': types[path.extname(filename).toLowerCase()] || 'application/octet-stream',
            'Content-Length': content.length,
        });
        response.end(request.method === 'HEAD' ? undefined : content);
    } catch (error) {
        if (!['ENOENT', 'EISDIR', 'ENOTDIR'].includes(error.code) && error.message !== 'Invalid path') throw error;
        response.writeHead(404);
        response.end();
    }
}

/**
 * Check whether the HTTP(S) Origin host matches the request Host.
 * @param {import('node:http').IncomingMessage} request - Request containing Origin and Host headers.
 * @returns {boolean} Whether the origin is present and matches.
 */
function sameOrigin(request) {
    try {
        const origin = new URL(request.headers.origin);
        return (origin.protocol === 'http:' || origin.protocol === 'https:') &&
            origin.host.toLowerCase() === request.headers.host?.toLowerCase();
    } catch {
        return false;
    }
}

/**
 * Forward an HTTP upgrade and subsequent socket traffic to a local service.
 * @param {import('node:http').IncomingMessage} request - Original upgrade request.
 * @param {import('node:net').Socket} socket - Client connection.
 * @param {Buffer} head - Bytes already read after the HTTP headers.
 * @param {number} port - Loopback upstream port.
 * @returns {void}
 */
function proxyUpgrade(request, socket, head, port) {
    const upstream = net.connect({ host: '127.0.0.1', port });
    const timeout = setTimeout(() => upstream.destroy(new Error('Upstream connection timed out')), 10000);
    upstream.once('connect', () => {
        clearTimeout(timeout);
        let headers = `${request.method} ${request.url} HTTP/${request.httpVersion}\r\n`;
        for (let i = 0; i < request.rawHeaders.length; i += 2) {
            headers += `${request.rawHeaders[i]}: ${request.rawHeaders[i + 1]}\r\n`;
        }
        upstream.write(headers + '\r\n');
        if (head.length) upstream.write(head);
        socket.pipe(upstream).pipe(socket);
    });
    upstream.on('error', (error) => {
        clearTimeout(timeout);
        console.error('WebSocket upstream error:', error.message);
        socket.destroy();
    });
    socket.on('close', () => upstream.destroy());
    upstream.on('close', () => socket.destroy());
}

module.exports = { serveFile, sameOrigin, proxyUpgrade };
