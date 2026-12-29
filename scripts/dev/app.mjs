#!/usr/bin/env node
// An app that connects to a DEV_AUTH stack with OAuth.
//
//   node app.mjs connect [name]     add the app to the server, print the address
//                                   that asks a person to approve it, and wait up
//                                   to 5 minutes for the answer
//   node app.mjs call <tool> [json] call a tool with the token of the last connect
//
// ASHTWIN_DEV_INSTANCE picks the instance, as for stack.sh.

import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DEV, ROOT, needPorts } from './instance.mjs';

const TOKEN = path.join(DEV, 'app-token');
const ORIGIN = `http://localhost:${needPorts().WEB_PORT}`;

async function connect(name = 'Test app') {
	const callback = '/callback';
	const id = execFileSync(
		path.join(ROOT, 'target/debug/ashtwin-server'),
		['client', 'add', name, '--redirect', `http://127.0.0.1${callback}`],
		{ env: { ...process.env, ASHTWIN_CONFIG: path.join(DEV, 'ashtwin.dev.toml') } }
	);
	const client_id = id.toString().trim();
	const answer = Promise.withResolvers();
	const server = http.createServer((req, res) => {
		const url = new URL(req.url, 'http://127.0.0.1');
		res.end(url.pathname === callback ? 'The app has its answer.' : '');
		if (url.pathname === callback) answer.resolve(url.searchParams);
	});
	await new Promise((ready) => server.listen(0, '127.0.0.1', ready));
	const redirect_uri = `http://127.0.0.1:${server.address().port}${callback}`;
	const code_verifier = randomBytes(32).toString('base64url');
	const query = new URLSearchParams({
		response_type: 'code',
		client_id,
		redirect_uri,
		code_challenge: createHash('sha256').update(code_verifier).digest('base64url'),
		code_challenge_method: 'S256',
		resource: `${ORIGIN}/mcp`,
		state: 'dev'
	});
	console.log(`${ORIGIN}/authorize?${query}`);
	const late = setTimeout(() => answer.reject(new Error('nobody answered in 5 minutes')), 300_000);
	const got = await answer.promise.finally(() => server.close());
	clearTimeout(late);
	const code = got.get('code');
	if (!code) return console.log(`refused: ${got.get('error')}`);
	const form = { grant_type: 'authorization_code', code, redirect_uri, client_id, code_verifier };
	const res = await fetch(`${ORIGIN}/oauth/token`, {
		method: 'POST',
		body: new URLSearchParams(form)
	});
	if (!res.ok) throw new Error(`token: ${res.status} ${await res.text()}`);
	fs.writeFileSync(TOKEN, (await res.json()).access_token);
	console.log('connected');
}

async function call(name, json = '{}') {
	const params = { name, arguments: JSON.parse(json) };
	const res = await fetch(`${ORIGIN}/mcp`, {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${fs.readFileSync(TOKEN, 'utf8')}`,
			'Content-Type': 'application/json'
		},
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params })
	});
	if (!res.ok) return console.log(res.status);
	const { result, error } = await res.json();
	console.log(error ? `error: ${error.message}` : result.content[0].text);
}

const [command, ...args] = process.argv.slice(2);
const run = { connect, call }[command];
if (!run) {
	console.error('usage: app.mjs connect [name] | call <tool> [json]');
	process.exit(2);
}
await run(...args);
