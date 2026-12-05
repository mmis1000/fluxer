// SPDX-License-Identifier: AGPL-3.0-or-later

import {getElectronAPI} from '@app/features/ui/utils/NativeUtils';

// Gateway events the desktop's local RPC pipe needs to mirror servers, channels and voice states for local
// tools such as the Stream Deck plugin. Only these types leave the renderer; guild objects are cut down to the
// fields that mirror needs, to keep the IPC small.
const RELAYED_DISPATCH_TYPES = new Set([
	'READY',
	'GUILD_CREATE',
	'GUILD_DELETE',
	'CHANNEL_CREATE',
	'CHANNEL_UPDATE',
	'CHANNEL_DELETE',
	'VOICE_STATE_UPDATE',
]);

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
	return typeof value === 'object' && value !== null;
}

function projectGuild(guild: unknown): unknown {
	if (!isObject(guild)) return guild;
	const properties = isObject(guild.properties) ? {name: guild.properties.name} : undefined;
	return {
		id: guild.id,
		unavailable: guild.unavailable,
		name: guild.name,
		properties,
		channels: guild.channels,
		voice_states: guild.voice_states,
	};
}

function projectDispatch(type: string, data: unknown): unknown {
	if (!isObject(data)) return data;
	if (type === 'GUILD_CREATE') return projectGuild(data);
	if (type !== 'READY') return data;
	const user = isObject(data.user) ? data.user : {};
	return {
		session_id: data.session_id,
		user: {id: user.id, username: user.username, global_name: user.global_name},
		guilds: Array.isArray(data.guilds) ? data.guilds.map(projectGuild) : [],
		private_channels: data.private_channels,
	};
}

/** Hands a foreground gateway dispatch to the desktop main process, if it is one the local RPC pipe mirrors. */
export function relayDispatchToLocalRpc(type: string, data: unknown): void {
	if (!RELAYED_DISPATCH_TYPES.has(type)) return;
	const relay = getElectronAPI()?.relayLocalRpcDispatch;
	if (!relay) return;
	try {
		relay(type, projectDispatch(type, data));
	} catch {
		// The relay is best effort: a dispatch that cannot be cloned is simply not mirrored.
	}
}
