/**
 * Voice channel: requests spoken to a Home Assistant voice satellite.
 *
 * Ingest is push, not poll. Home Assistant's conversation agent POSTs the
 * transcribed text to the viewer's /api/voice and moves on (it says nothing
 * itself); {@link VoiceChannel.receive} queues it and the next poll drains it,
 * like the web channel. The answer comes later, spoken on the satellite that
 * heard the request: the agent POSTs to the viewer's loopback-only
 * /api/voice/send_message, which calls {@link VoiceChannel.say}, which asks
 * Home Assistant to announce it. That goes over the same MCP connection the
 * agent already uses for Home Assistant, so this channel holds no Home
 * Assistant credential of its own.
 *
 * The shared token (compared in constant time) authenticates Home Assistant,
 * not the speaker: anyone in earshot of a satellite — a guest, the TV, a phone
 * on speaker — can be heard. So requests are not presented as the owner's.
 * The sender line says the speaker is unverified, and CLAUDE.md has the agent
 * confirm anything consequential on WhatsApp first.
 *
 * A request with no satellite to answer on (typed into Assist, say) is handed
 * to the agent as a message on the fallback thread — the owner's WhatsApp —
 * so the reply goes there instead.
 */
import {createHash, randomUUID, timingSafeEqual} from 'node:crypto';
import type {AgentEvent, Channel} from '../types.js';
import type {McpCaller} from '../mcp.js';

export const VOICE_CHANNEL_ID = 'voice';

/** What Home Assistant sends. Field names follow Home Assistant's own. */
export type VoiceRequest = {
	/** Unique per utterance; a retry with the same id is dropped (F5). */
	id: string;
	text: string;
	/** The assist_satellite entity that heard it, and so should answer. */
	satellite_entity_id?: string | undefined;
	/** Area name of the satellite, for "turn the lights on in here". */
	area?: string | undefined;
};

export type VoiceChannel = Channel & {
	/** True when the Authorization header carries the shared token. */
	authorize: (authorization: string | undefined) => boolean;
	/** Validate and queue a request. Returns the event id, or why it was refused. */
	receive: (body: unknown) => {id: string} | {error: string};
	/** Speak a reply on a satellite. Returns an id for the transcript. */
	say: (thread: string, message: string) => Promise<string>;
};

export type VoiceOptions = {
	/** The shared secret Home Assistant presents as `Authorization: Bearer <token>`. */
	token: string;
	call: McpCaller;
	/**
	 * Where a request with no satellite is answered instead, e.g. the owner's
	 * WhatsApp chat. Without one, such requests are refused, so Home Assistant
	 * falls back to its own assistant.
	 */
	fallback?: {channel: string; threadId: string} | undefined;
	/** Called after a reply is spoken, so the runner's reply-check stands down. */
	onSent?: ((threadId: string) => void) | undefined;
};

/** Far beyond any utterance; only here to bound memory. */
const MAX_TEXT_LENGTH = 4000;

/**
 * Both land outside the message fence (thread in the header, area in the
 * sender line), so neither may carry anything that could forge a line there.
 */
const SATELLITE_ENTITY = /^assist_satellite\.[a-z0-9_]+$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/;
const MAX_AREA_LENGTH = 100;

/** Hashed first so the comparison takes the same time whatever the lengths. */
function digest(value: string): Buffer {
	return createHash('sha256').update(value).digest();
}

function optionalString(body: Record<string, unknown>, field: string): string | undefined | false {
	const value = body[field];
	if (value === undefined || value === null || value === '') {
		return undefined;
	}

	return typeof value === 'string' ? value : false;
}

export function createVoiceChannel(options: VoiceOptions): VoiceChannel {
	if (options.token.length < 16) {
		// A guessable token is the whole owner check; refuse to run on one.
		throw new Error('the voice token must be at least 16 characters');
	}

	const expected = digest(`Bearer ${options.token}`);
	let pending: AgentEvent[] = [];

	const say = async (thread: string, message: string): Promise<string> => {
		if (!SATELLITE_ENTITY.test(thread)) {
			throw new Error(`not a satellite: ${thread}`);
		}

		const response = await options.call('home-assistant__ha_call_service', {
			domain: 'assist_satellite',
			service: 'announce',
			entity_id: thread,
			data: {message},
			// Announcing has no state change to wait for.
			wait: false,
		});
		if (typeof response === 'object' && response !== null && (response as {success?: unknown}).success === false) {
			throw new Error(`announce failed: ${JSON.stringify(response).slice(0, 500)}`);
		}

		options.onSent?.(thread);
		return `voice-reply-${Date.now()}-${randomUUID().slice(0, 8)}`;
	};

	return {
		id: VOICE_CHANNEL_ID,

		authorize(authorization) {
			return authorization !== undefined && timingSafeEqual(digest(authorization), expected);
		},

		receive(raw) {
			if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
				return {error: 'body must be a JSON object'};
			}

			const body = raw as Record<string, unknown>;
			const {id, text} = body;
			if (typeof id !== 'string' || id.trim() === '') {
				return {error: 'id must be a non-empty string'};
			}

			if (typeof text !== 'string' || text.trim() === '') {
				return {error: 'text must be a non-empty string'};
			}

			if (text.length > MAX_TEXT_LENGTH) {
				return {error: 'text too long'};
			}

			const satellite = optionalString(body, 'satellite_entity_id');
			if (satellite === false || (satellite !== undefined && !SATELLITE_ENTITY.test(satellite))) {
				return {error: 'satellite_entity_id must be an assist_satellite entity id'};
			}

			const area = optionalString(body, 'area');
			if (area === false || (area !== undefined && (CONTROL_CHARACTERS.test(area) || area.length > MAX_AREA_LENGTH))) {
				return {error: 'area must be a short single-line string'};
			}

			if (satellite === undefined && !options.fallback) {
				return {error: 'no satellite to answer on, and no fallback channel configured'};
			}

			const where = area ? ` at the ${area} satellite` : '';
			const eventId = `voice-${id}`;
			pending.push({
				id: eventId,
				// Without a satellite the reply goes to the fallback thread, so the
				// event belongs to that channel: its reply-check and echo detection
				// then work exactly as for a message typed there.
				channel: satellite ? VOICE_CHANNEL_ID : options.fallback!.channel,
				threadId: satellite ?? options.fallback!.threadId,
				text,
				timestamp: new Date(),
				sender: satellite
					? `spoken${where} (speaker not verified)`
					: 'spoken with no satellite to answer on (speaker not verified)',
			});
			return {id: eventId};
		},

		async poll() {
			const events = pending;
			pending = [];
			return events;
		},

		say,

		// Like the web channel: replies are the agent's own sends, so the
		// reply-check and transcript see them. Fail loudly rather than speak
		// something nobody can trace.
		async send() {
			throw new Error('the voice channel has no harness-side send: the agent replies via the viewer\'s /api/voice/send_message');
		},
	};
}
