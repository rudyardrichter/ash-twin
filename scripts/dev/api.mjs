#!/usr/bin/env node
// <note> is a note's title or its id.
//
//   node api.mjs new <title> [--body <text|->] [--tag <tag>]...
//                                  create a note, print its id
//   node api.mjs list              one line per note: id, then title
//   node api.mjs id <note>         print the id
//   node api.mjs get <note>        print the note as JSON
//   node api.mjs body <note>       print the body
//   node api.mjs set <note> [--title <t>] [--body <text|->] [--tag <tag>]...
//                                  change the fields given
//   node api.mjs rm <note>         delete the note
//   node api.mjs call <METHOD> <path> [json]
//                                  any route under /api: prints the status,
//                                  then the body (the headers for HEAD)
//
// `--body -` reads the body from stdin. `--as <handle>` acts as that user on
// a DEV_AUTH stack (default dev). ASHTWIN_DEV_INSTANCE picks the instance, as for
// stack.sh and ui.mjs.

import fs from 'node:fs';
import { DEV, WHERE, needPorts } from './instance.mjs';
import { openSession } from './session.mjs';

function fail(msg) {
	console.error(`api.mjs: ${msg}`);
	process.exit(1);
}

const ports = needPorts();
const API = `http://127.0.0.1:${ports.API_PORT}/api`;
const AUTH = ports.AUTH === 1;

const cookies = new Map();

async function request(as, method, route, body) {
	if (AUTH && !cookies.has(as)) {
		cookies.set(as, await openSession(DEV, as).catch((e) => fail(e.message)));
	}
	return fetch(`${API}${route}`, {
		method,
		headers: {
			...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
			...(AUTH ? { Cookie: cookies.get(as), Origin: `http://localhost:${ports.WEB_PORT}` } : {})
		},
		body: body === undefined ? undefined : JSON.stringify(body)
	}).catch(() => fail(`the server of ${WHERE} does not answer at ${API}`));
}

async function ok(as, method, route, body) {
	const res = await request(as, method, route, body);
	if (!res.ok) fail(`${method} /api${route} answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
	return res;
}

const notes = async (as) => (await (await ok(as, 'GET', '/notes')).json()).notes;

// Match titles before ids, so a note titled like an id is still reachable.
async function idOf(as, name) {
	if (!name) fail('name a note by its title or its id');
	const hits = (await notes(as)).filter((n) => n.title === name);
	if (hits.length > 1) fail(`${hits.length} notes are titled ${JSON.stringify(name)}: name one by id`);
	if (hits.length) return hits[0].id;
	if (/^[0-9a-z]{26}$/.test(name)) return name;
	fail(`no note is titled ${JSON.stringify(name)}`);
}

async function main() {
	const argv = process.argv.slice(2);
	const fields = {};
	const tags = [];
	const pos = [];
	let as = null;
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (!['--as', '--title', '--body', '--tag'].includes(a)) {
			if (a.startsWith('--')) fail(`unknown flag ${a}`);
			pos.push(a);
			continue;
		}
		const value = argv[++i];
		if (value === undefined) fail(`${a} requires a value`);
		if (a === '--as') as = value;
		else if (a === '--title') fields.title = value;
		else if (a === '--tag') tags.push(value);
		else fields.body = value === '-' ? fs.readFileSync(0, 'utf8').replace(/\n$/, '') : value;
	}
	if (as && !AUTH) fail(`--as requires a DEV_AUTH stack, and ${WHERE} runs without sign-in`);
	as ??= 'dev';
	if (tags.length) fields.tags = tags;
	const [cmd, name, ...rest] = pos;

	switch (cmd) {
		case 'new': {
			if (!name) fail('new requires a title');
			const res = await ok(as, 'POST', '/notes', { ...fields, title: name });
			// The server returns 200 and that note for a title-only create of a taken title.
			if (res.status !== 201) fail(`a note is already titled ${JSON.stringify(name)}`);
			console.log((await res.json()).id);
			return;
		}
		case 'list':
			for (const n of await notes(as)) console.log(`${n.id}\t${n.title}`);
			return;
		case 'id':
			console.log(await idOf(as, name));
			return;
		case 'get':
		case 'body': {
			const note = await (await ok(as, 'GET', `/notes/${await idOf(as, name)}`)).json();
			console.log(cmd === 'body' ? note.body : JSON.stringify(note, null, 1));
			return;
		}
		case 'set': {
			if (!Object.keys(fields).length) fail('set requires --title, --body or --tag');
			await ok(as, 'PUT', `/notes/${await idOf(as, name)}`, fields);
			return;
		}
		case 'rm':
			await ok(as, 'DELETE', `/notes/${await idOf(as, name)}`);
			return;
		case 'call': {
			const [route, json] = rest;
			if (!name || !route?.startsWith('/')) fail('call requires a method and a path that starts with /');
			let body;
			try {
				body = json === undefined ? undefined : JSON.parse(json);
			} catch {
				fail(`the body is not JSON: ${json}`);
			}
			const res = await request(as, name.toUpperCase(), route, body);
			console.log(res.status);
			if (name.toUpperCase() === 'HEAD') for (const [k, v] of res.headers) console.log(`${k}: ${v}`);
			else console.log(await res.text());
			return;
		}
		default:
			fail('usage: api.mjs [--as <handle>] new|list|id|get|body|set|rm|call ...');
	}
}

await main();
