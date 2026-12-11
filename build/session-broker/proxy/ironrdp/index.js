'use strict';

const { serveFile } = require('../../lib/http');
const WebSocket = require('ws');
const proxy = require('/opt/ironrdp/example/lib/rdp-proxy.js');
const websocket = new WebSocket.Server({ noServer: true, maxPayload: 1048576 });

module.exports = {
    name: 'IronRDP',
    href: '/rdp/',
    /**
     * Serve IronRDP assets and reject ordinary HTTP requests to its WebSocket endpoint.
     * @param {import('node:http').IncomingMessage} request - Incoming request.
     * @param {import('node:http').ServerResponse} response - Response to complete if handled.
     * @param {URL} url - Parsed request URL.
     * @returns {Promise<boolean>} Whether this module handled the request.
     */
    async handleRequest(request, response, url) {
        if (url.pathname !== '/rdp' && !url.pathname.startsWith('/rdp/')) return false;
        if (url.pathname === '/rdp/ws') {
            response.writeHead(400);
            response.end();
        } else if (request.method !== 'GET' && request.method !== 'HEAD') {
            response.writeHead(405);
            response.end();
        } else if (url.pathname === '/rdp') {
            response.writeHead(308, { Location: '/rdp/' });
            response.end();
        } else {
            const relative = url.pathname.slice('/rdp/'.length) || 'index.html';
            await serveFile(request, response, '/opt/ironrdp-web', decodeURIComponent(relative));
        }
        return true;
    },
    /**
     * Handle a same-origin IronRDP WebSocket and restrict its destination to local RDP.
     * @param {import('node:http').IncomingMessage} request - Upgrade request.
     * @param {import('node:net').Socket} socket - Client connection.
     * @param {Buffer} head - Bytes already read after the HTTP headers.
     * @param {URL} url - Parsed request URL.
     * @param {object} helpers - Broker-provided upgrade helpers.
     * @param {typeof import('../../lib/http').sameOrigin} helpers.sameOrigin - Origin validation helper.
     * @returns {Promise<boolean>} Whether this module handled the upgrade.
     */
    async handleUpgrade(request, socket, head, url, { sameOrigin }) {
        if (url.pathname !== '/rdp/ws') return false;
        if (!sameOrigin(request)) {
            socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        } else if (request.url !== '/rdp/ws') {
            socket.destroy();
        } else {
            websocket.handleUpgrade(request, socket, head, (client) => {
                client.once('message', (data, binary) => {
                    try {
                        const parsed = proxy.parseRDCleanPathRequest(data);
                        if (!binary || parsed.destination !== '127.0.0.1:3389') {
                            client.close(1008, 'Invalid destination');
                            return;
                        }
                        proxy.handleConnection(client);
                        client.emit('message', data, binary);
                    } catch (error) {
                        console.error('Invalid RDCleanPath request:', error.message);
                        client.close(1008, 'Invalid request');
                    }
                });
                client.on('error', (error) => console.error('IronRDP WebSocket error:', error.message));
            });
        }
        return true;
    },
};
