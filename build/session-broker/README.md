# Session broker

The broker loads each directory under `proxy/` at startup. Each module exports
`name`, `href`, `handleRequest(request, response, url)` and
`handleUpgrade(request, socket, head, url, helpers)`. The handlers return `true`
when they handled a request. Modules can also export asynchronous `initialize`
and `close` functions. Add or remove a module directory and restart the broker
to update the home page and routes.

`novnc` manages per-user Wayland sessions and uses the system `pamtester` PAM
client; passwords are sent via stdin, not command-line arguments. Passwords
containing line breaks or NUL are rejected because the client reads one line.
`ironrdp` serves the RDP client and handles its WebSocket proxy inside the broker;
it requires no separate proxy service. The client assets and external proxy
dependencies are installed by the Compose build.
