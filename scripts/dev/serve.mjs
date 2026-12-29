#!/usr/bin/env node
// Keep the proxied paths the same as server.proxy in web/vite.config.ts.
// This server stays up when ashtwin-server is killed, which the offline
// flows rely on.

import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';

const [dir, port, api, slot] = process.argv.slice(2);
if (!dir || !port || !api) {
	console.error('usage: serve.mjs <build dir> <port> <api url> [slot file]');
	process.exit(1);
}
const target = new URL(api);
const root = path.resolve(dir);

// A hidden tab closes its feed socket, so keep touching the slot for GRACE_MS
// after the last socket closes. utimes never recreates a freed slot.
const GRACE_MS = 15 * 60_000;
let sockets = 0;
let closed = 0;
const touch = () => {
	if (slot && (sockets > 0 || Date.now() - closed < GRACE_MS))
		fs.utimes(slot, new Date(), new Date(), () => {});
};
setInterval(touch, 60_000).unref();

const TYPES = {
	'.html': 'text/html; charset=utf-8',
	'.js': 'text/javascript; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.json': 'application/json',
	'.webmanifest': 'application/manifest+json',
	'.svg': 'image/svg+xml',
	'.png': 'image/png',
	'.ico': 'image/x-icon',
	'.wasm': 'application/wasm',
	'.woff2': 'font/woff2',
	'.txt': 'text/plain; charset=utf-8'
};

const PROXIED = ['/api', '/sync', '/mcp', '/oauth', '/.well-known/oauth'];
const proxied = (url = '') => PROXIED.some((prefix) => url.startsWith(prefix));

const server = http.createServer((req, res) => {
	if (proxied(req.url)) {
		const up = http.request(
			{ host: target.hostname, port: target.port, method: req.method, path: req.url, headers: req.headers },
			(r) => {
				res.writeHead(r.statusCode ?? 502, r.headers);
				r.pipe(res);
			}
		);
		up.on('error', () => {
			res.writeHead(502);
			res.end();
		});
		req.pipe(up);
		return;
	}
	let rel;
	try {
		rel = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname);
	} catch {
		res.writeHead(400);
		res.end();
		return;
	}
	const asked = path.join(root, rel);
	if (asked !== root && !asked.startsWith(root + path.sep)) {
		res.writeHead(403);
		res.end();
		return;
	}
	fs.stat(asked, (err, st) => {
		let file = asked;
		if (err || !st.isFile()) {
			if (path.extname(rel)) {
				res.writeHead(404);
				res.end();
				return;
			}
			file = path.join(root, 'index.html');
		}
		res.writeHead(200, {
			'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream',
			'Cache-Control': 'no-cache'
		});
		fs.createReadStream(file)
			.on('error', () => res.end())
			.pipe(res);
	});
});

server.on('upgrade', (req, socket, head) => {
	if (!proxied(req.url)) {
		socket.destroy();
		return;
	}
	sockets++;
	touch();
	socket.on('close', () => {
		sockets--;
		closed = Date.now();
	});
	const up = net.connect(Number(target.port), target.hostname, () => {
		const lines = [`${req.method} ${req.url} HTTP/1.1`];
		for (let i = 0; i < req.rawHeaders.length; i += 2)
			lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
		up.write(lines.join('\r\n') + '\r\n\r\n');
		if (head.length) up.write(head);
		socket.pipe(up).pipe(socket);
	});
	up.on('error', () => socket.destroy());
	socket.on('error', () => up.destroy());
});

server.listen(Number(port), '127.0.0.1');
