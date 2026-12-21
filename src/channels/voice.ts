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
 * Home Assistant authenticates with its Kubernetes service-account identity
 * (see tokenReview.ts). That authenticates Home Assistant, not the speaker: anyone in earshot of a satellite — a guest, the TV, a phone
 * on speaker — can be heard. So requests are not presented as the owner's.
 * The sender line says the speaker is unverified, and CLAUDE.md has the agent
 * confirm anything consequential on WhatsApp first.
 *
 * A request with no satellite to answer on (typed into Assist, say) is
 * refused, so Home Assistant answers it itself. It used to be handed over as
 * a message on the owner's WhatsApp thread, but then an unverified speaker's
 * words sat in the very thread whose "yes" counts as the owner's.
 */
import {randomUUID} from 'node:crypto';
import type {AgentEvent, Channel} from '../types.js';
import type {McpCaller} from '../mcp.js';
import type {Verdict} from './tokenReview.js';

export const VOICE_CHANNEL_ID = 'voice';

/** What Home Assistant sends. Field names follow Home Assistant's own. */
export type VoiceRequest = {
	/** Unique per utterance; a retry with the same id is dropped (F5). */
	id: string;
	text: string;
	/** The assist_satellite entity that heard it, and so should answer. */
	satellite_entity_id: string;
	/** Area name of the satellite, for "turn the lights on in here". */
	area?: string | undefined;
};

export type VoiceChannel = Channel & {
	/** Whether the Authorization header identifies the allowed caller. */
	authorize: (authorization: string | undefined) => Promise<Verdict>;
	/** Validate and queue a request. Returns the event id, or why it was refused. */
	receive: (body: unknown) => {id: string} | {error: string};
	/** Speak a reply on a satellite. Returns an id for the transcript. */
	say: (thread: string, message: string) => Promise<string>;
};

export type VoiceOptions = {
	/** Checks the caller's bearer token; see createTokenReviewer. */
	authorize: (authorization: string | undefined) => Promise<Verdict>;
	call: McpCaller;
	/** Called after a reply is spoken, so the runner's reply-check stands down. */
	onSent?: ((threadId: string) => void) | undefined;
};

/** Far beyond any utterance; only here to bound memory. */
const MAX_TEXT_LENGTH = 4000;
const MAX_ID_LENGTH = 200;

/**
 * Both land outside the message fence (thread in the header, area in the
 * sender line), so neither may carry anything that could forge a line there.
 */
const SATELLITE_ENTITY = /^assist_satellite\.[a-z0-9_]+$/;
/** A room name, not free text: nothing that could make claims in the from: line. */
const AREA = /^[A-Za-z0-9 '&-]{1,50}$/;

/**
 * An utterance is one line. Text can also arrive typed, through Home
 * Assistant's conversation API, so newlines are possible — and a line
 * reading ` MESSAGE` followed by a forged envelope would escape the fence
 * (and the reply-check snippet). Every run of whitespace or control
 * characters, Unicode line separators included, becomes one space.
 */
// eslint-disable-next-line no-control-regex
const WHITESPACE_OR_CONTROL = /[\s\u0000-\u001F\u007F-\u009F\u2028\u2029]+/g;

export function toOneLine(text: string): string {
	return text.replace(WHITESPACE_OR_CONTROL, ' ').trim();
}

export function createVoiceChannel(options: VoiceOptions): VoiceChannel {
	let pending: AgentEvent[] = [];

	const say = async (thread: string, message: string): Promise<string> => {
		if (!SATELLITE_ENTITY.test(thread)) {
			throw new Error(`not a satellite: ${thread}`);
		}

		const response = await options.call('home-assistant__ha_call_service', {
			domain: 'assist_satellite',
			service: 'announce',
			entity_id: thread,
			// No chime first: on a Voice PE it silences this and every later
			// announcement until the device is power-cycled (seen 2026-12-21).
			data: {message, preannounce: false},
			// Announcing has no state change to wait for.
			wait: false,
		});
		// Only an explicit success counts. call-mcp prints MCP errors ("Unknown
		// tool", validation errors, "Authentication required ...") as plain
		// strings and exits 0, so anything else must not be reported as spoken:
		// the agent would be told success and the reply-check would stand down.
		if (typeof response !== 'object' || response === null || (response as {success?: unknown}).success !== true) {
			throw new Error(`announce failed: ${(JSON.stringify(response) ?? String(response)).slice(0, 500)}`);
		}

		// success:true only means the service call ran. A real announce lists the
		// satellite among the changed states in `result`. A missing or unavailable
		// one leaves it empty, and ha-mcp's 30s timeout ({partial: true}) leaves it
		// out: that can be a long answer or a hung speaker, so it isn't confirmed.
		const {result} = response as {result?: unknown};
		if (!Array.isArray(result) || !result.some((state) => (state as {entity_id?: unknown} | null)?.entity_id === thread)) {
			throw new Error('announce not confirmed: the satellite may be unavailable or stuck');
		}

		options.onSent?.(thread);
		return `voice-reply-${Date.now()}-${randomUUID().slice(0, 8)}`;
	};

	return {
		id: VOICE_CHANNEL_ID,

		authorize: options.authorize,

		receive(raw) {
			if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
				return {error: 'body must be a JSON object'};
			}

			const body = raw as Record<string, unknown>;
			const {id} = body;
			if (typeof id !== 'string' || id.trim() === '') {
				return {error: 'id must be a non-empty string'};
			}

			if (id.length > MAX_ID_LENGTH) {
				return {error: 'id too long'};
			}

			if (typeof body.text !== 'string' || body.text.length > MAX_TEXT_LENGTH) {
				return {error: 'text must be a string of at most 4000 characters'};
			}

			const text = toOneLine(body.text);
			if (text === '') {
				return {error: 'text must be non-empty'};
			}

			const satellite = body.satellite_entity_id;
			if (satellite === undefined || satellite === null || satellite === '') {
				return {error: 'satellite_entity_id is required: with no satellite to answer on, Home Assistant should answer itself'};
			}

			if (typeof satellite !== 'string' || !SATELLITE_ENTITY.test(satellite)) {
				return {error: 'satellite_entity_id must be an assist_satellite entity id'};
			}

			// Absent, null and empty all mean "no area".
			const area = body.area === undefined || body.area === null || body.area === '' ? undefined : body.area;
			if (area !== undefined && (typeof area !== 'string' || !AREA.test(area))) {
				return {error: 'area must be a room name: letters, digits, spaces and \' & -, at most 50 characters'};
			}

			const where = area ? ` at the ${area} satellite` : '';
			const eventId = `voice-${id}`;
			pending.push({
				id: eventId,
				channel: VOICE_CHANNEL_ID,
				threadId: satellite,
				text,
				timestamp: new Date(),
				sender: `spoken${where} (speaker not verified)`,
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
