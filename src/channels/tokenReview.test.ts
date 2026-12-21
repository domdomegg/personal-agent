import {test, expect, vi} from 'vitest';
import {mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
	createTokenReviewer, inClusterTransport, VOICE_AUDIENCE, type ReviewTransport,
} from './tokenReview.js';

const ALLOWED = 'system:serviceaccount:default:home-assistant';

function reviewed(status: unknown, httpStatus = 201): ReviewTransport {
	return vi.fn(async () => ({status: httpStatus, body: {status}}));
}

const good = {authenticated: true, audiences: [VOICE_AUDIENCE], user: {username: ALLOWED}};

test('accepts the allowed service account, asking for the voice audience', async () => {
	const transport = reviewed(good);
	const review = createTokenReviewer({allowedUser: ALLOWED, transport});

	expect(await review('Bearer jwt-1')).toBe('ok');
	expect(transport).toHaveBeenCalledWith({
		apiVersion: 'authentication.k8s.io/v1',
		kind: 'TokenReview',
		spec: {token: 'jwt-1', audiences: [VOICE_AUDIENCE]},
	});
});

test('denies a different service account', async () => {
	const review = createTokenReviewer({allowedUser: ALLOWED, transport: reviewed({...good, user: {username: 'system:serviceaccount:default:other'}})});
	expect(await review('Bearer jwt')).toBe('denied');
});

test('denies an unauthenticated token', async () => {
	const review = createTokenReviewer({allowedUser: ALLOWED, transport: reviewed({authenticated: false, error: 'expired'})});
	expect(await review('Bearer jwt')).toBe('denied');
});

test('denies a token not valid for the voice audience', async () => {
	const review = createTokenReviewer({allowedUser: ALLOWED, transport: reviewed({...good, audiences: ['https://kubernetes.default.svc']})});
	expect(await review('Bearer jwt')).toBe('denied');
	const noAudiences = createTokenReviewer({allowedUser: ALLOWED, transport: reviewed({authenticated: true, user: {username: ALLOWED}})});
	expect(await noAudiences('Bearer jwt')).toBe('denied');
});

test('denies a missing or malformed header without asking the API', async () => {
	const transport = reviewed(good);
	const review = createTokenReviewer({allowedUser: ALLOWED, transport});
	expect(await review(undefined)).toBe('denied');
	expect(await review('jwt')).toBe('denied');
	expect(await review('Bearer ')).toBe('denied');
	expect(transport).not.toHaveBeenCalled();
});

test('fails closed as unavailable when the API errors or cannot be reached', async () => {
	const forbidden = createTokenReviewer({allowedUser: ALLOWED, transport: reviewed(undefined, 403)});
	expect(await forbidden('Bearer jwt')).toBe('unavailable');
	const unreachable = createTokenReviewer({
		allowedUser: ALLOWED,
		transport: vi.fn(async () => {
			throw new Error('ECONNREFUSED');
		}),
	});
	expect(await unreachable('Bearer jwt')).toBe('unavailable');
});

test('caches a positive result for up to 60s, per token, and never a denial', async () => {
	let now = 0;
	const transport = reviewed(good);
	const review = createTokenReviewer({allowedUser: ALLOWED, transport, now: () => now});

	await review('Bearer jwt-a');
	now = 59_000;
	await review('Bearer jwt-a');
	expect(transport).toHaveBeenCalledTimes(1);

	await review('Bearer jwt-b');
	expect(transport).toHaveBeenCalledTimes(2);

	now = 60_001;
	await review('Bearer jwt-a');
	expect(transport).toHaveBeenCalledTimes(3);

	const denying = reviewed({authenticated: false});
	const strict = createTokenReviewer({allowedUser: ALLOWED, transport: denying});
	await strict('Bearer x');
	await strict('Bearer x');
	expect(denying).toHaveBeenCalledTimes(2);
});

test('there is no in-cluster transport without the service-account files and API host', () => {
	const dir = mkdtempSync(join(tmpdir(), 'sa-'));
	expect(inClusterTransport(dir, {KUBERNETES_SERVICE_HOST: '10.0.0.1'})).toBeUndefined();
	writeFileSync(join(dir, 'token'), 't');
	writeFileSync(join(dir, 'ca.crt'), 'c');
	expect(inClusterTransport(dir, {})).toBeUndefined();
	expect(inClusterTransport(dir, {KUBERNETES_SERVICE_HOST: '10.0.0.1'})).toBeTypeOf('function');
});
