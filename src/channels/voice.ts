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
 * Owner check (S1): possession of the shared token. Home Assistant is the
 * only thing that should hold it, and it only forwards what was said to the
 * owner's own satellites. Compared in constant time.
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
	device_id?: string | undefined;
	/** The assist_satellite entity that heard it, and so should answer. */
	satellite_entity_id?: string | undefined;
	conversation_id?: string | undefined;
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
		if (!thread.startsWith('assist_satellite.')) {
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

			const fields: Record<string, string | undefined> = {};
			for (const field of ['device_id', 'satellite_entity_id', 'conversation_id', 'area']) {
				const value = optionalString(body, field);
				if (value === false) {
					return {error: `${field} must be a string`};
				}

				fields[field] = value;
			}

			const satellite = fields.satellite_entity_id;
			if (satellite !== undefined && !satellite.startsWith('assist_satellite.')) {
				return {error: 'satellite_entity_id must be an assist_satellite entity'};
			}

			if (satellite === undefined && !options.fallback) {
				return {error: 'no satellite to answer on, and no fallback channel configured'};
			}

			const where = fields.area ? ` in ${fields.area}` : '';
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
					? `the owner, spoken${where}`
					: `the owner, spoken${where} with no speaker to answer on`,
			});
			return {id: eventId};
		},

		async poll() {
			const events = pending;
			pending = [];
			return events;
		},

		say,

		async send(message) {
			await say(message.threadId, message.text);
		},
	};
}
