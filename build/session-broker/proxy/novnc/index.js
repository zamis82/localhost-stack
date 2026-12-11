'use strict';

const path = require('node:path');
const { serveFile, sameOrigin } = require('../../lib/http');
const session = require('./session');

/**
 * Send a JSON response.
 * @param {import('node:http').ServerResponse} response - Response to complete.
 * @param {number} status - HTTP status code.
 * @param {unknown} value - JSON-serializable response payload.
 * @returns {void}
 */
function json(response, status, value) {
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify(value));
}

/**
 * Read and validate a size-limited login request body.
 * @param {import('node:http').IncomingMessage} request - Request containing JSON credentials.
 * @returns {Promise<{username: string, password: string}|{status: number}>} Credentials or an HTTP error status.
 */
async function readCredentials(request) {
    const length = Number(request.headers['content-length']);
    if (!Number.isInteger(length) || length <= 0 || length > 8192) return { status: 413 };
    let size = 0;
    const chunks = [];
    for await (const chunk of request) {
        size += chunk.length;
        if (size > 8192) return { status: 413 };
        chunks.push(chunk);
    }
    try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!value || typeof value.username !== 'string' || typeof value.password !== 'string' ||
            value.username.includes('\0') || /[\0\r\n]/.test(value.password) ||
            value.password.length > 1024) return { status: 400 };
        return { username: value.username, password: value.password };
    } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        return { status: 400 };
    }
}

module.exports = {
    name: 'noVNC (Wayland)',
    href: '/novnc/',
    initialize: session.initialize,
    close: session.close,
    /**
     * Handle noVNC login, user listing, and static asset requests.
     * @param {import('node:http').IncomingMessage} request - Incoming request.
     * @param {import('node:http').ServerResponse} response - Response to complete if handled.
     * @param {URL} url - Parsed request URL.
     * @returns {Promise<boolean>} Whether this module handled the request.
     */
    async handleRequest(request, response, url) {
        if (url.pathname === '/users' && request.method === 'GET') {
            json(response, 200, (await session.accounts()).map((account) => account.name).sort());
            return true;
        }
        if (url.pathname === '/auth' && request.method === 'POST') {
            if (!sameOrigin(request)) { response.writeHead(403); response.end(); return true; }
            if (request.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
                response.writeHead(415); response.end(); return true;
            }
            const credentials = await readCredentials(request);
            if (credentials.status) { response.writeHead(credentials.status); response.end(); return true; }
            try {
                const result = await session.login(credentials.username, credentials.password);
                json(response, result.status, result.body);
            } catch (error) {
                console.error(`Could not authenticate or start Wayland session for ${credentials.username}:`, error);
                json(response, 503, { error: 'Could not start the desktop session' });
            }
            return true;
        }
        if (url.pathname === '/websockify') {
            response.writeHead(400); response.end(); return true;
        }
        if (request.method !== 'GET' && request.method !== 'HEAD') return false;
        if (url.pathname === '/novnc') {
            response.writeHead(308, { Location: '/novnc/' }); response.end(); return true;
        }
        if (url.pathname === '/novnc/') {
            await serveFile(request, response, __dirname, 'login.html');
            return true;
        }
        if (url.pathname.startsWith('/novnc/')) {
            await serveFile(request, response, '/opt/noVNC', decodeURIComponent(url.pathname.slice('/novnc/'.length)));
            return true;
        }
        if (url.pathname === '/vnc.html' || /^\/(app|core|vendor)\//.test(url.pathname)) {
            await serveFile(request, response, '/opt/noVNC', decodeURIComponent(url.pathname.slice(1)));
            return true;
        }
        return false;
    },
    /**
     * Authenticate a noVNC WebSocket upgrade and forward it to websockify.
     * @param {import('node:http').IncomingMessage} request - Upgrade request.
     * @param {import('node:net').Socket} socket - Client connection.
     * @param {Buffer} head - Bytes already read after the HTTP headers.
     * @param {URL} url - Parsed request URL, including its token.
     * @param {object} helpers - Broker-provided upgrade helpers.
     * @param {typeof import('../../lib/http').proxyUpgrade} helpers.proxyUpgrade - Local WebSocket proxy.
     * @returns {Promise<boolean>} Whether this module handled the upgrade.
     */
    async handleUpgrade(request, socket, head, url, { proxyUpgrade }) {
        if (url.pathname !== '/websockify') return false;
        if (!await session.validToken(url.searchParams.get('token') || '')) {
            socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        } else {
            proxyUpgrade(request, socket, head, 6902);
        }
        return true;
    },
};
