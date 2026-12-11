'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * @typedef {object} ProxyHelpers
 * @property {typeof import('./http').sameOrigin} sameOrigin - Checks the request origin.
 * @property {typeof import('./http').proxyUpgrade} proxyUpgrade - Forwards an upgrade to a local service.
 */

/**
 * @callback ProxyRequestHandler
 * @param {import('node:http').IncomingMessage} request - Incoming HTTP request.
 * @param {import('node:http').ServerResponse} response - Response to complete if handled.
 * @param {URL} url - Parsed request URL.
 * @returns {boolean|Promise<boolean>} Whether the module handled the request.
 */

/**
 * @callback ProxyUpgradeHandler
 * @param {import('node:http').IncomingMessage} request - HTTP upgrade request.
 * @param {import('node:net').Socket} socket - Client connection.
 * @param {Buffer} head - Bytes already read after the HTTP headers.
 * @param {URL} url - Parsed request URL.
 * @param {ProxyHelpers} helpers - Broker-provided upgrade helpers.
 * @returns {boolean|Promise<boolean>} Whether the module handled the upgrade.
 */

/**
 * @typedef {object} ProxyModule
 * @property {string} name - Display name on the home page.
 * @property {string} href - Module page URL.
 * @property {ProxyRequestHandler} handleRequest - Handles ordinary HTTP requests.
 * @property {ProxyUpgradeHandler} handleUpgrade - Handles WebSocket upgrades.
 * @property {function(): (void|Promise<void>)} [initialize] - Initializes the module before listening.
 * @property {function(): (void|Promise<void>)} [close] - Cleans up during broker shutdown.
 */

/**
 * Load and validate proxy modules from immediate child directories.
 * @param {string} directory - Directory containing proxy module directories.
 * @returns {ProxyModule[]} Loaded module exports, ordered by directory name.
 * @throws {Error} If a module does not export the required metadata and handlers.
 */
function loadModules(directory) {
    return fs.readdirSync(directory, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((entry) => {
            const module = require(path.join(directory, entry.name));
            if (typeof module.name !== 'string' || typeof module.href !== 'string' ||
                typeof module.handleRequest !== 'function' || typeof module.handleUpgrade !== 'function') {
                throw new Error(`Invalid proxy module: ${entry.name}`);
            }
            console.log(`Loaded proxy module: ${entry.name}`);
            return module;
        });
}

module.exports = { loadModules };
