/**
 * Who is calling, by Kubernetes service-account identity.
 *
 * The caller (Home Assistant) presents a projected service-account token, a
 * JWT the kubelet rotates, minted for {@link VOICE_AUDIENCE}. We ask the API
 * server whether it is valid via a TokenReview, using this pod's own mounted
 * service-account token, and accept only the one configured identity. No
 * shared secret to store, leak or lose across a restart.
 *
 * Fails closed: if the API server cannot be asked, the answer is
 * 'unavailable' (the endpoint answers 503 and Home Assistant answers itself).
 */
import {createHash} from 'node:crypto';
import {existsSync, readFileSync} from 'node:fs';
import {request} from 'node:https';

export const VOICE_AUDIENCE = 'personal-agent-voice';

export type Verdict = 'ok' | 'denied' | 'unavailable';

/** Sends a TokenReview body; resolves with the HTTP status and parsed JSON. */
export type ReviewTransport = (body: unknown) => Promise<{status: number; body: unknown}>;

export type TokenReviewerOptions = {
	/** e.g. `system:serviceaccount:default:home-assistant`. */
	allowedUser: string;
	transport: ReviewTransport;
	/** Positive results are reused this long, so a burst asks the API once. */
	cacheMs?: number | undefined;
	now?: (() => number) | undefined;
};

const SA_DIR = '/var/run/secrets/kubernetes.io/serviceaccount';

/**
 * The real transport: the in-cluster API server, authenticated as this pod.
 * Undefined when not running in a cluster (no mounted token or no API host).
 * The token file is re-read on every call because the kubelet rotates it.
 */
export function inClusterTransport(dir = SA_DIR, env: NodeJS.ProcessEnv = process.env): ReviewTransport | undefined {
	const host = env.KUBERNETES_SERVICE_HOST;
	const port = env.KUBERNETES_SERVICE_PORT ?? '443';
	const tokenPath = `${dir}/token`;
	const caPath = `${dir}/ca.crt`;
	if (!host || !existsSync(tokenPath) || !existsSync(caPath)) {
		return undefined;
	}

	const ca = readFileSync(caPath);
	return async (body) => new Promise((resolve, reject) => {
		const payload = JSON.stringify(body);
		const req = request({
			host,
			port: Number(port),
			method: 'POST',
			path: '/apis/authentication.k8s.io/v1/tokenreviews',
			ca,
			timeout: 2500,
			headers: {
				authorization: `Bearer ${readFileSync(tokenPath, 'utf8').trim()}`,
				'content-type': 'application/json',
				'content-length': Buffer.byteLength(payload),
			},
		}, (res) => {
			const chunks: Buffer[] = [];
			res.on('data', (chunk: Buffer) => chunks.push(chunk));
			res.on('end', () => {
				let parsed: unknown;
				try {
					parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
				} catch {
					parsed = undefined;
				}

				resolve({status: res.statusCode ?? 0, body: parsed});
			});
			res.on('error', reject);
		});
		req.on('timeout', () => req.destroy(new Error('TokenReview timed out')));
		req.on('error', reject);
		req.end(payload);
	});
}

type ReviewStatus = {
	authenticated?: unknown;
	audiences?: unknown;
	user?: {username?: unknown};
};

export function createTokenReviewer(options: TokenReviewerOptions): (authorization: string | undefined) => Promise<Verdict> {
	const cacheMs = options.cacheMs ?? 60_000;
	const now = options.now ?? Date.now;
	// sha256(token) -> expiry. Only positive results: a denial costs the
	// caller nothing to retry, and caching it would gain nothing.
	const cache = new Map<string, number>();

	return async (authorization) => {
		const match = /^Bearer (\S+)$/.exec(authorization ?? '');
		if (!match) {
			return 'denied';
		}

		const token = match[1]!;
		const key = createHash('sha256').update(token).digest('hex');
		const expiry = cache.get(key);
		if (expiry !== undefined && expiry > now()) {
			return 'ok';
		}

		cache.delete(key);

		let response: {status: number; body: unknown};
		try {
			response = await options.transport({
				apiVersion: 'authentication.k8s.io/v1',
				kind: 'TokenReview',
				spec: {token, audiences: [VOICE_AUDIENCE]},
			});
		} catch {
			return 'unavailable';
		}

		if (response.status !== 200 && response.status !== 201) {
			return 'unavailable';
		}

		const status = (response.body as {status?: ReviewStatus} | undefined)?.status;
		const ok = status?.authenticated === true
			&& Array.isArray(status.audiences) && status.audiences.includes(VOICE_AUDIENCE)
			&& status.user?.username === options.allowedUser;
		if (!ok) {
			return 'denied';
		}

		// Bounded: a handful of callers, but never let it grow without limit.
		if (cache.size > 100) {
			cache.clear();
		}

		cache.set(key, now() + cacheMs);
		return 'ok';
	};
}
