// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {createChildLogger} from '@electron/common/Logger';
import type {TrayRuntimeStatePayload} from '@electron/common/Types';
import {sendDeepLinkToRendererQuietly} from '@electron/main/DeepLinks';
import {isPrivilegedRendererDocumentSender} from '@electron/main/PrivilegedRendererDocuments';
import {app, dialog, ipcMain} from 'electron';

const logger = createChildLogger('LocalRpcServer');

/**
 * Local RPC for tools on this PC, such as the Fluxer Local Stream Deck plugin, over a named pipe.
 *
 * Protocol: one JSON object per line, both ways.
 *  client → `{op: 'hello', client: '<name>'}` first. The user is asked once per client name; the answer is kept.
 *  server → `{op: 'hello', v: 1}`, then a READY dispatch rebuilt from the mirror below, then live dispatches
 *           `{op: 'dispatch', t, d}` and the desktop's own voice state `{op: 'local_voice', d}`.
 *  client → `{op: 'voice', guildId, channelId, action: 'toggle'|'join'|'leave'}`
 *           `{op: 'voice_setting', setting: 'mute'|'deafen', action: 'toggle'|'on'|'off'}`
 *
 * The renderer forwards a fixed set of gateway dispatches (see LocalRpcRelay in the app); this module keeps a
 * mirror of them so a tool that connects later still gets the current servers, channels and voice states.
 */
export const LOCAL_RPC_PIPE = process.platform === 'win32' ? '\\\\.\\pipe\\fluxer-local-rpc' : null;
const CONSENT_FILE = 'local-rpc.json';
const MAX_LINE_BYTES = 64 * 1024;
const SNOWFLAKE = /^\d{1,20}$/u;

type Json = Record<string, any>;

interface LocalVoice {
	connected: boolean;
	guildId: string | null;
	channelId: string | null;
	selfMute: boolean;
	selfDeaf: boolean;
}

interface Client {
	socket: net.Socket;
	name: string | null;
	allowed: boolean;
}

// ---- Mirror of the relayed gateway state ----------------------------------------------------------------

let readyBase: Json | null = null;
const guilds = new Map<string, Json>();
const guildChannels = new Map<string, Map<string, Json>>();
const privateChannels = new Map<string, Json>();
const voiceStates = new Map<string, Json>(); // `${guild_id ?? 'dm'}:${user_id}`

function addGuild(guild: Json): void {
	if (!guild?.id || guild.unavailable) return;
	const channels = new Map<string, Json>();
	for (const c of guild.channels ?? []) channels.set(c.id, c);
	guilds.set(guild.id, {id: guild.id, name: guild.name, properties: guild.properties});
	guildChannels.set(guild.id, channels);
	for (const key of Array.from(voiceStates.keys())) if (key.startsWith(`${guild.id}:`)) voiceStates.delete(key);
	for (const v of guild.voice_states ?? []) {
		if (v?.channel_id) voiceStates.set(`${guild.id}:${v.user_id}`, {...v, guild_id: guild.id});
	}
}

function applyToMirror(type: string, d: Json): void {
	switch (type) {
		case 'READY':
			readyBase = {session_id: d.session_id, user: d.user};
			guilds.clear();
			guildChannels.clear();
			privateChannels.clear();
			voiceStates.clear();
			for (const g of d.guilds ?? []) addGuild(g);
			for (const c of d.private_channels ?? []) if (c?.id) privateChannels.set(c.id, c);
			break;
		case 'GUILD_CREATE':
			addGuild(d);
			break;
		case 'GUILD_DELETE':
			guilds.delete(d.id);
			guildChannels.delete(d.id);
			break;
		case 'CHANNEL_CREATE':
		case 'CHANNEL_UPDATE':
			if (d.guild_id) guildChannels.get(d.guild_id)?.set(d.id, d);
			else privateChannels.set(d.id, d);
			break;
		case 'CHANNEL_DELETE':
			if (d.guild_id) guildChannels.get(d.guild_id)?.delete(d.id);
			else privateChannels.delete(d.id);
			break;
		case 'VOICE_STATE_UPDATE': {
			const key = `${d.guild_id ?? 'dm'}:${d.user_id}`;
			if (d.channel_id) voiceStates.set(key, d);
			else voiceStates.delete(key);
			break;
		}
	}
}

/** The mirror as a READY payload plus the DM voice states READY can't carry, for a tool that just connected. */
function snapshot(): Array<{t: string; d: Json}> {
	if (!readyBase) return [];
	const byGuild = new Map<string, Array<Json>>();
	const dmVoice: Array<{t: string; d: Json}> = [];
	for (const v of voiceStates.values()) {
		if (!v.guild_id) {
			dmVoice.push({t: 'VOICE_STATE_UPDATE', d: v});
			continue;
		}
		const list = byGuild.get(v.guild_id) ?? [];
		list.push(v);
		byGuild.set(v.guild_id, list);
	}
	const ready = {
		...readyBase,
		guilds: Array.from(guilds.values()).map((g) => ({
			...g,
			channels: Array.from(guildChannels.get(g.id)?.values() ?? []),
			voice_states: byGuild.get(g.id) ?? [],
		})),
		private_channels: Array.from(privateChannels.values()),
	};
	return [{t: 'READY', d: ready}, ...dmVoice];
}

// ---- Desktop voice state ---------------------------------------------------------------------------------

let localVoice: LocalVoice = {connected: false, guildId: null, channelId: null, selfMute: false, selfDeaf: false};

export function updateLocalRpcVoiceState(state: TrayRuntimeStatePayload): void {
	const connected = state.voiceConnected && state.voiceChannelId !== null;
	const next: LocalVoice = {
		connected,
		guildId: connected ? state.voiceGuildId : null,
		channelId: connected ? state.voiceChannelId : null,
		selfMute: state.selfMute,
		selfDeaf: state.selfDeaf,
	};
	if (JSON.stringify(next) === JSON.stringify(localVoice)) return;
	localVoice = next;
	broadcast({op: 'local_voice', d: localVoice});
}

// ---- Consent ---------------------------------------------------------------------------------------------

function consentPath(): string {
	return path.join(app.getPath('userData'), CONSENT_FILE);
}

function loadAllowedClients(): Set<string> {
	try {
		const parsed = JSON.parse(fs.readFileSync(consentPath(), 'utf8')) as {allowedClients?: unknown};
		return new Set(
			Array.isArray(parsed.allowedClients) ? parsed.allowedClients.filter((n) => typeof n === 'string') : [],
		);
	} catch {
		return new Set();
	}
}

function saveAllowedClients(names: Set<string>): void {
	try {
		fs.writeFileSync(consentPath(), `${JSON.stringify({allowedClients: Array.from(names)}, null, '\t')}\n`);
	} catch (error) {
		logger.warn('Could not save local RPC consent', {error});
	}
}

const pendingConsent = new Map<string, Promise<boolean>>();

function askConsent(name: string): Promise<boolean> {
	const allowed = loadAllowedClients();
	if (allowed.has(name)) return Promise.resolve(true);
	const pending = pendingConsent.get(name);
	if (pending) return pending;
	const question = dialog
		.showMessageBox({
			type: 'question',
			title: 'Fluxer',
			message: `Allow "${name}" to connect to Fluxer?`,
			detail:
				'It runs on this PC. It will see your servers, channels, DMs and who is in voice, and it can join or leave voice channels, mute and deafen. It cannot read or send messages.\n\nYou are asked once; to undo, delete local-rpc.json in the Fluxer data folder.',
			buttons: ['Allow', 'Deny'],
			defaultId: 1,
			cancelId: 1,
			noLink: true,
		})
		.then(({response}) => {
			const ok = response === 0;
			if (ok) {
				const names = loadAllowedClients();
				names.add(name);
				saveAllowedClients(names);
			}
			logger.info(`Local RPC client "${name}" was ${ok ? 'allowed' : 'denied'}`);
			return ok;
		})
		.catch(() => false)
		.finally(() => pendingConsent.delete(name));
	pendingConsent.set(name, question);
	return question;
}

// ---- Pipe server -----------------------------------------------------------------------------------------

const clients = new Set<Client>();

function send(client: Client, message: Json): void {
	if (!client.socket.writable) return;
	client.socket.write(`${JSON.stringify(message)}\n`);
}

function broadcast(message: Json): void {
	for (const client of clients) if (client.allowed) send(client, message);
}

/** Runs a command; returns an error message for the client, or null. */
function runCommand(message: Json): string | null {
	if (message.op === 'voice') {
		const {guildId, channelId} = message;
		const action = ['toggle', 'join', 'leave'].includes(message.action) ? message.action : 'toggle';
		if (typeof channelId !== 'string' || !SNOWFLAKE.test(channelId)) return 'bad channelId';
		if (guildId !== '@me' && !(typeof guildId === 'string' && SNOWFLAKE.test(guildId))) return 'bad guildId';
		sendDeepLinkToRendererQuietly(`/voice/${guildId}/${channelId}?action=${action}`);
		return null;
	}
	if (message.op === 'voice_setting') {
		const setting = message.setting;
		const action = ['toggle', 'on', 'off'].includes(message.action) ? message.action : 'toggle';
		if (setting !== 'mute' && setting !== 'deafen') return 'bad setting';
		sendDeepLinkToRendererQuietly(`/voice/${setting}?action=${action}`);
		return null;
	}
	return `unknown op ${String(message.op)}`;
}

async function onMessage(client: Client, message: Json): Promise<void> {
	if (!client.name) {
		const name = typeof message.client === 'string' ? message.client.trim().slice(0, 64) : '';
		if (message.op !== 'hello' || !name) {
			client.socket.end(`${JSON.stringify({op: 'error', message: 'send hello first'})}\n`);
			return;
		}
		client.name = name;
		if (!(await askConsent(name))) {
			client.socket.end(`${JSON.stringify({op: 'denied'})}\n`);
			return;
		}
		client.allowed = true;
		send(client, {op: 'hello', v: 1});
		for (const {t, d} of snapshot()) send(client, {op: 'dispatch', t, d});
		send(client, {op: 'local_voice', d: localVoice});
		return;
	}
	if (!client.allowed) return;
	const error = runCommand(message);
	if (error) send(client, {op: 'error', message: error});
}

function onConnection(socket: net.Socket): void {
	const client: Client = {socket, name: null, allowed: false};
	clients.add(client);
	let buffer = '';
	socket.setEncoding('utf8');
	socket.on('data', (chunk: string) => {
		buffer += chunk;
		if (buffer.length > MAX_LINE_BYTES) {
			socket.destroy();
			return;
		}
		let newline = buffer.indexOf('\n');
		while (newline !== -1) {
			const line = buffer.slice(0, newline).trim();
			buffer = buffer.slice(newline + 1);
			if (line) {
				try {
					void onMessage(client, JSON.parse(line) as Json);
				} catch {
					send(client, {op: 'error', message: 'invalid JSON'});
				}
			}
			newline = buffer.indexOf('\n');
		}
	});
	socket.on('error', () => {});
	socket.on('close', () => clients.delete(client));
}

let started = false;

export function startLocalRpcServer(): void {
	if (started || !LOCAL_RPC_PIPE) return;
	started = true;
	ipcMain.on('local-rpc-dispatch', (event, payload: unknown) => {
		if (!isPrivilegedRendererDocumentSender(event)) return;
		const {type, data} = (payload ?? {}) as {type?: unknown; data?: unknown};
		if (typeof type !== 'string' || typeof data !== 'object' || data === null) return;
		applyToMirror(type, data as Json);
		broadcast({op: 'dispatch', t: type, d: data});
	});
	const server = net.createServer(onConnection);
	server.on('error', (error) => logger.warn('Local RPC pipe server failed; local tools cannot connect', {error}));
	server.listen(LOCAL_RPC_PIPE, () => logger.info(`Local RPC listening on ${LOCAL_RPC_PIPE}`));
	app.once('will-quit', () => {
		for (const client of clients) client.socket.destroy();
		server.close();
	});
}
