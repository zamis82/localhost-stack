'use strict';

const fs = require('node:fs');
const path = require('node:path');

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
