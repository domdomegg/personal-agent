/**
 * Transcript viewer: every tool call, note and reply as it happens.
 *
 * There was a second, conversation-shaped view alongside this one. It was
 * dropped: WhatsApp already is that view, and filtering this one to
 * adam + reply reproduces it from the same data without a second renderer.
 *
 * Deliberately dependency-free, and polling rather than websockets — the
 * transcript is a file on disk, so watching it is enough.
 */
import {
	createServer, request as httpRequest, type IncomingMessage, type ServerResponse,
} from 'node:http';
import {connect as netConnect, type Socket} from 'node:net';
import {
	watch, existsSync, mkdirSync, type FSWatcher, readFileSync, readdirSync, statSync,
} from 'node:fs';
import {dirname, basename, resolve} from 'node:path';
import {hostname, homedir} from 'node:os';
import {
	createTranscriptReader, readImage, type Entry,
} from './transcript.js';
import {streamPage} from './stream.js';
import {connectPage} from './connect.js';
import type {WebChannel} from '../channels/web.js';
import type {VoiceChannel} from '../channels/voice.js';

export type ViewerOptions = {
	transcriptPath: string;
	port: number;
	/** Whether a turn is running right now; the page shows working/idle from this. */
	isRunning?: (() => boolean) | undefined;
	/** Directory of throwaway UI prototypes served at /proto/<file>; default ./proto. */
	protoDir?: string | undefined;
	/** Directory of files the agent publishes for Adam at /a/<file>; default ~/work/artifacts. */
	artifactsDir?: string | undefined;
	/**
	 * Where noVNC (websockify) for the agent's desktop listens. /desktop/ is
	 * proxied to it, so the desktop shares the viewer's hostname and auth
	 * instead of needing a second Service + Ingress. Default 6080.
	 */
	desktopPort?: number | undefined;
	/** The message box. Omitted, the page is read-only. */
	web?: Pick<WebChannel, 'receive' | 'noteSent' | 'replyText' | 'recent'> | undefined;
	/** Home Assistant voice requests in, spoken replies out. Omitted, /api/voice does not exist. */
	voice?: Pick<VoiceChannel, 'authorize' | 'receive' | 'say'> | undefined;
	/**
	 * Where the transcript really is, asked whenever transcriptPath does not
	 * exist. Claude Code decides the directory from the session's cwd and has
	 * changed how (symlinks resolved since 2026-10); a wrong guess used to leave
	 * the page empty for the whole session, with nothing to say it was wrong.
	 */
	locateTranscript?: (() => string | undefined) | undefined;
};

export type Viewer = {
	close: () => void;
	/** Resolves with the bound port once listening (port 0 picks a free one). */
	ready: Promise<number>;
};

const DESKTOP_PREFIX = '/desktop';

/** Far beyond anything typed by hand; only here to bound memory. */
const MAX_MESSAGE_BYTES = 64 * 1024;

function isLoopback(request: IncomingMessage): boolean {
	const address = request.socket.remoteAddress;
	return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

/**
 * Reads a small JSON body, or returns an error message for the client.
 *
 * Insisting on a JSON content type doubles as CSRF protection: a cross-site
 * form can only send form encodings or text/plain, and a cross-origin fetch
 * with application/json needs a CORS preflight this server never approves.
 */
async function readJson(request: IncomingMessage): Promise<{value: unknown} | {error: string}> {
	if (!request.headers['content-type']?.startsWith('application/json')) {
		return {error: 'content-type must be application/json'};
	}

	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of request) {
		size += (chunk as Buffer).length;
		if (size > MAX_MESSAGE_BYTES) {
			return {error: 'message too large'};
		}

		chunks.push(chunk as Buffer);
	}

	try {
		return {value: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown};
	} catch {
		return {error: 'body is not valid JSON'};
	}
}

/** Reads a small JSON body and returns one non-empty string field from it. */
async function readField(request: IncomingMessage, field: string): Promise<{value: string} | {error: string}> {
	const result = await readJson(request);
	if ('error' in result) {
		return result;
	}

	const value = typeof result.value === 'object' && result.value !== null
		? (result.value as Record<string, unknown>)[field]
		: undefined;
	if (typeof value !== 'string' || value.trim() === '') {
		return {error: `${field} must be a non-empty string`};
	}

	return {value};
}

/**
 * Plain HTTP pass-through for noVNC's static files. The prefix is stripped so
 * noVNC sees the paths it expects; its own links are relative, so they stay
 * under /desktop/ on the way back.
 */
function proxyDesktopHttp(request: IncomingMessage, response: ServerResponse, desktopPort: number): void {
	const upstream = httpRequest({
		host: '127.0.0.1',
		port: desktopPort,
		method: request.method,
		path: (request.url ?? '/').slice(DESKTOP_PREFIX.length) || '/',
		headers: {...request.headers, host: `127.0.0.1:${desktopPort}`},
	}, (upstreamResponse) => {
		response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
		upstreamResponse.pipe(response);
	});
	upstream.on('error', () => {
		response.writeHead(502, {'content-type': 'text/plain'});
		response.end(`desktop is not running: nothing answering on 127.0.0.1:${desktopPort} (desktop-start brings it up)`);
	});
	request.pipe(upstream);
}

/**
 * The VNC connection itself is a WebSocket. Node's http server hands upgrade
 * requests to us raw, so replay the request line and headers to websockify
 * over a plain TCP socket and splice the two sockets together. No WebSocket
 * framing is touched: both ends speak it, we only carry bytes.
 */
function proxyDesktopUpgrade(request: IncomingMessage, socket: Socket, head: Buffer, desktopPort: number): void {
	const path = (request.url ?? '/').slice(DESKTOP_PREFIX.length) || '/';
	const upstream = netConnect(desktopPort, '127.0.0.1', () => {
		const lines = [`${request.method ?? 'GET'} ${path} HTTP/1.1`];
		for (const [name, value] of Object.entries(request.headers)) {
			for (const v of Array.isArray(value) ? value : [value]) {
				if (v !== undefined) {
					lines.push(`${name}: ${v}`);
				}
			}
		}

		upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
		if (head.length > 0) {
			upstream.write(head);
		}

		upstream.pipe(socket);
		socket.pipe(upstream);
	});
	upstream.on('error', () => socket.destroy());
	socket.on('error', () => upstream.destroy());
}

/**
 * A message typed into the page is handed to the agent within a second, but
 * Claude Code only surfaces it at its next tool-result boundary — behind
 * whatever thinking and command are in flight, sometimes tens of seconds.
 * Until the transcript has it, show it as a pending row so the wait is
 * visible rather than silent. Matched by text once the transcript catches up.
 */
export function withPending(entries: Entry[], recent: {text: string; at: string}[]): Entry[] {
	const seen = new Set(entries.filter((e) => e.kind === 'incoming').map((e) => e.text));
	const pending = recent
		.filter((m) => !seen.has(m.text))
		.map((m): Entry => ({
			kind: 'incoming', at: m.at, text: m.text, queued: true, pending: true,
		}));
	return pending.length > 0 ? [...entries, ...pending] : entries;
}

export function startViewer(options: ViewerOptions): Viewer {
	const desktopPort = options.desktopPort ?? 6080;
	// Bumped on every file change; clients poll it to know when to refetch.
	// changedAt feeds the working/idle indicator: fresh writes mean a turn is
	// in progress even when no tool call is visibly unresolved.
	let version = 0;
	let changedAt = 0;
	const reader = createTranscriptReader({replyText: options.web?.replyText});

	// Claude Code writes the transcript on the session's first turn, so on a
	// fresh session there is no file — and often no projects/ directory — when
	// the agent comes up. Watching the file directly threw ENOENT and left the
	// viewer dead for the whole session, which is exactly the session you most
	// want to watch. So watch the directory and attach once the file appears.
	let {transcriptPath} = options;
	const directory = dirname(transcriptPath);
	const filename = basename(transcriptPath);

	let fileWatcher: FSWatcher | undefined;
	let directoryWatcher: FSWatcher | undefined;

	const watchFile = (): void => {
		fileWatcher = watch(transcriptPath, () => {
			version += 1;
			changedAt = Date.now();
		});
	};

	// Before answering "no transcript", check whether it exists somewhere else
	// and move over to it. The version bump makes the switch visible to the page.
	const relocate = (): void => {
		if (existsSync(transcriptPath) || !options.locateTranscript) {
			return;
		}

		const found = options.locateTranscript();
		if (!found || found === transcriptPath) {
			return;
		}

		transcriptPath = found;
		fileWatcher?.close();
		directoryWatcher?.close();
		directoryWatcher = undefined;
		watchFile();
		version += 1;
		changedAt = Date.now();
	};

	if (existsSync(transcriptPath)) {
		watchFile();
	} else {
		mkdirSync(directory, {recursive: true});
		directoryWatcher = watch(directory, (_event, changed) => {
			if (fileWatcher || (changed !== null && changed !== filename)) {
				return;
			}

			if (existsSync(transcriptPath)) {
				// The file exists now: count its arrival as a change, hand over to
				// watching it directly, and stop watching the directory.
				version += 1;
				watchFile();
				directoryWatcher?.close();
				directoryWatcher = undefined;
			}
		});
	}

	const server = createServer((request, response) => {
		const url = new URL(request.url ?? '/', 'http://localhost');

		const send = (status: number, type: string, body: string): void => {
			response.writeHead(status, {'content-type': type, 'cache-control': 'no-store'});
			response.end(body);
		};

		// Owner typing into the page. Behind the ingress auth like the rest of
		// the viewer (see channels/web.ts for why that is the owner check).
		if (url.pathname === '/api/message' && options.web) {
			const {web} = options;
			if (request.method !== 'POST') {
				send(405, 'text/plain', 'POST only');
				return;
			}

			void readField(request, 'text').then((result) => {
				if ('error' in result) {
					send(400, 'application/json', JSON.stringify(result));
					return;
				}

				send(200, 'application/json', JSON.stringify({id: web.receive(result.value)}));
			});
			return;
		}

		// The agent replying. Loopback only: arriving through the ingress, this
		// would let a viewer forge the agent's side of the conversation. The
		// path keeps "send_message" so the transcript shows the curl as a reply,
		// and the response carries "success":true for the same reason.
		if (url.pathname === '/api/send_message' && options.web) {
			const {web} = options;
			if (request.method !== 'POST' || !isLoopback(request)) {
				send(403, 'text/plain', 'loopback POST only: this is how the agent replies');
				return;
			}

			void readField(request, 'message').then((result) => {
				if ('error' in result) {
					send(400, 'application/json', JSON.stringify(result));
					return;
				}

				const id = web.noteSent(result.value);
				send(200, 'application/json', JSON.stringify({success: true, message_id: id}));
			});
			return;
		}

		// Home Assistant handing over something said to a satellite. Reachable
		// in-cluster without the ingress auth, so the caller's service-account
		// token is checked here (see channels/tokenReview.ts). Answers at once:
		// Home Assistant waits on this before asking its own assistant instead.
		if (url.pathname === '/api/voice' && options.voice) {
			const {voice} = options;
			if (request.method !== 'POST') {
				send(405, 'text/plain', 'POST only');
				return;
			}

			void voice.authorize(request.headers.authorization).then(async (verdict) => {
				// Fail closed, and say which way: 503 means "could not check",
				// so Home Assistant answers itself either way.
				if (verdict === 'unavailable') {
					send(503, 'application/json', JSON.stringify({error: 'could not verify the caller'}));
					return;
				}

				if (verdict !== 'ok') {
					send(401, 'application/json', JSON.stringify({error: 'bad or missing bearer token'}));
					return;
				}

				const result = await readJson(request);
				const received = 'error' in result ? result : voice.receive(result.value);
				if ('error' in received) {
					send(400, 'application/json', JSON.stringify(received));
					return;
				}

				send(202, 'application/json', JSON.stringify({accepted: true, id: received.id}));
			}).catch(() => {
				// The body stream failed (client hung up mid-request). Unhandled,
				// this rejection would take the whole process down.
				if (!response.headersSent) {
					send(400, 'application/json', JSON.stringify({error: 'could not read body'}));
				}
			});
			return;
		}

		// The agent answering out loud. Loopback only, like /api/send_message:
		// from outside, this would let anyone make the house talk. The path
		// keeps "send_message" so the transcript shows the curl as a reply.
		if (url.pathname === '/api/voice/send_message' && options.voice) {
			const {voice} = options;
			if (request.method !== 'POST' || !isLoopback(request)) {
				send(403, 'text/plain', 'loopback POST only: this is how the agent replies');
				return;
			}

			void readJson(request).then(async (result) => {
				const body = 'error' in result || typeof result.value !== 'object' || result.value === null
					? {}
					: result.value as Record<string, unknown>;
				const {thread, message} = body;
				if ('error' in result || typeof thread !== 'string' || typeof message !== 'string' || message.trim() === '') {
					send(400, 'application/json', JSON.stringify({success: false, error: 'error' in result ? result.error : 'thread and message must be strings'}));
					return;
				}

				try {
					const id = await voice.say(thread, message);
					send(200, 'application/json', JSON.stringify({success: true, message_id: id}));
				} catch (error) {
					send(502, 'application/json', JSON.stringify({success: false, error: error instanceof Error ? error.message : String(error)}));
				}
			}).catch(() => {
				if (!response.headersSent) {
					send(400, 'application/json', JSON.stringify({success: false, error: 'could not read body'}));
				}
			});
			return;
		}

		if (url.pathname === '/api/version') {
			relocate();
			send(200, 'application/json', JSON.stringify({version, changedAt, running: options.isRunning?.() ?? false}));
			return;
		}

		// Artifacts: a poor-man's artifact host. Files the agent drops into
		// artifactsDir are served at /a/<name> (with /a/ as an index), read
		// fresh each time, behind the same auth as the rest of the viewer. UI
		// prototypes live in ./proto and are served the same way at /proto/<name>.
		const served: [string, string][] = [
			['/a/', options.artifactsDir ?? resolve(homedir(), 'work', 'artifacts')],
			['/proto/', options.protoDir ?? resolve(process.cwd(), 'proto')],
		];
		for (const [prefix, dirRaw] of served) {
			if (!url.pathname.startsWith(prefix)) {
				continue;
			}

			const dir = resolve(dirRaw);
			const name = decodeURIComponent(url.pathname.slice(prefix.length));
			if (name === '') {
				const files = existsSync(dir)
					? readdirSync(dir).filter((f) => !f.startsWith('.') && statSync(resolve(dir, f)).isFile()).sort()
					: [];
				const items = files.map((f) => `<li><a href="${prefix}${encodeURIComponent(f)}">${escapeHtml(f)}</a> <small>${statSync(resolve(dir, f)).mtime.toISOString().slice(0, 16).replace('T', ' ')}</small></li>`).join('');
				send(200, 'text/html; charset=utf-8', `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${prefix}</title><style>body{font:15px system-ui;margin:24px;color:#222}li{margin:4px 0}small{color:#888;margin-left:8px}</style><h1>${prefix}</h1>${files.length ? `<ul>${items}</ul>` : '<p>nothing here yet</p>'}`);
				return;
			}

			const file = resolve(dir, name);
			if (!/^[\w][\w.\- ]*\.(html|htm|css|js|mjs|json|svg|png|jpe?g|gif|webp|pdf|txt|md|csv)$/i.test(name) || !file.startsWith(`${dir}/`) || !existsSync(file)) {
				send(404, 'text/plain', 'no such file');
				return;
			}

			const types: Record<string, string> = {
				html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8',
				js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8', json: 'application/json',
				svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
				pdf: 'application/pdf', txt: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8', csv: 'text/csv; charset=utf-8',
			};
			const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
			response.writeHead(200, {'content-type': types[ext] ?? 'application/octet-stream', 'cache-control': 'no-store'});
			response.end(readFileSync(file));
			return;
		}

		// Images referenced by entries, fetched when a row is expanded. The id
		// names a specific block of a specific tool call, so the bytes never
		// change and the browser may cache them for good.
		if (url.pathname === '/api/image') {
			const id = url.searchParams.get('id') ?? '';
			if (!existsSync(transcriptPath)) {
				send(404, 'text/plain', 'no transcript');
				return;
			}

			readImage(transcriptPath, id)
				.then((image) => {
					if (!image) {
						send(404, 'text/plain', 'no such image');
						return;
					}

					response.writeHead(200, {'content-type': image.mediaType, 'cache-control': 'private, max-age=31536000, immutable'});
					response.end(image.data);
				})
				.catch((error: unknown) => {
					send(500, 'text/plain', String(error));
				});
			return;
		}

		if (url.pathname === '/api/entries') {
			relocate();
			// `from` lets the page fetch just the tail: with thousands of entries,
			// shipping and re-rendering all of them on every change made it lag.
			const from = Math.max(0, Number(url.searchParams.get('from') ?? 0) || 0);
			const reply = (entries: Entry[]) => {
				const all = withPending(entries, options.web?.recent() ?? []);
				send(200, 'application/json', JSON.stringify({
					version, total: all.length, from: Math.min(from, all.length), entries: from > 0 ? all.slice(from) : all,
				}));
			};

			// Before the first turn there is nothing to read; an empty transcript
			// is the honest answer, not a 500.
			if (!existsSync(transcriptPath)) {
				reply([]);
				return;
			}

			reader.read(transcriptPath)
				.then(reply)
				.catch((error: unknown) => {
					send(500, 'application/json', JSON.stringify({error: String(error)}));
				});
			return;
		}

		// The agent's desktop, by way of noVNC. `path` tells noVNC where its
		// WebSocket lives, since the page is served under a prefix.
		if (url.pathname === DESKTOP_PREFIX) {
			response.writeHead(302, {location: `${DESKTOP_PREFIX}/vnc.html?autoconnect=1&resize=scale&path=desktop/websockify`});
			response.end();
			return;
		}

		if (url.pathname.startsWith(`${DESKTOP_PREFIX}/`)) {
			proxyDesktopHttp(request, response, desktopPort);
			return;
		}

		// /stream kept as an alias so existing tabs and bookmarks still work.
		if (url.pathname === '/' || url.pathname === '/stream') {
			send(200, 'text/html; charset=utf-8', streamPage({chat: options.web !== undefined}));
			return;
		}

		if (url.pathname === '/connect') {
			// The pod name is the hostname, so the page stays correct across
			// rollouts without any config.
			send(200, 'text/html; charset=utf-8', connectPage({
				podName: hostname(),
				namespace: 'default',
				container: 'personal-agent',
			}));
			return;
		}

		send(404, 'text/plain', 'not found');
	});

	server.on('upgrade', (request, socket, head) => {
		if (request.url?.startsWith(`${DESKTOP_PREFIX}/`)) {
			proxyDesktopUpgrade(request, socket as Socket, head, desktopPort);
			return;
		}

		socket.destroy();
	});

	const ready = new Promise<number>((resolve) => {
		server.once('listening', () => {
			const address = server.address();
			resolve(typeof address === 'object' && address !== null ? address.port : options.port);
		});
	});
	server.listen(options.port);

	return {
		ready,
		close(): void {
			fileWatcher?.close();
			directoryWatcher?.close();
			server.close();
		},
	};
}

export type {Entry};

function escapeHtml(text: string): string {
	return text.replace(/[&<>"']/g, (c) => ({
		'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;',
	}[c] ?? c));
}
