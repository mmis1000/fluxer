// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import {createChildLogger} from '@electron/common/Logger';
import type {TrayRuntimeStatePayload} from '@electron/common/Types';
import {app} from 'electron';

const logger = createChildLogger('LocalVoiceStateFile');

/**
 * `voice-state.json` in the user data folder tells local tools (such as a Stream Deck plugin) which voice
 * channel this desktop app is connected to. The gateway can't say which of a user's clients holds a voice
 * connection, so this file is the only way for them to tell the desktop app apart from a browser tab.
 * `pid` lets a reader ignore a file left behind by a crash.
 */
export const LOCAL_VOICE_STATE_FILE_NAME = 'voice-state.json';

interface LocalVoiceStateFile {
	version: 1;
	pid: number;
	connected: boolean;
	guildId: string | null;
	channelId: string | null;
	selfMute: boolean;
	selfDeaf: boolean;
	updatedAt: string;
}

let lastWritten: string | null = null;
let quitHooked = false;

function filePath(): string {
	return path.join(app.getPath('userData'), LOCAL_VOICE_STATE_FILE_NAME);
}

function write(contents: LocalVoiceStateFile): void {
	const key = JSON.stringify({...contents, updatedAt: null});
	if (key === lastWritten) return;
	lastWritten = key;
	const target = filePath();
	const temp = `${target}.${process.pid}.tmp`;
	try {
		fs.writeFileSync(temp, `${JSON.stringify(contents, null, '\t')}\n`);
		fs.renameSync(temp, target);
	} catch (error) {
		lastWritten = null;
		logger.warn('Could not write the local voice state file', {error});
		fs.rmSync(temp, {force: true});
	}
}

export function writeLocalVoiceStateFile(state: TrayRuntimeStatePayload): void {
	if (!quitHooked) {
		quitHooked = true;
		app.once('will-quit', () => writeDisconnected());
	}
	const connected = state.voiceConnected && state.voiceChannelId !== null;
	write({
		version: 1,
		pid: process.pid,
		connected,
		guildId: connected ? state.voiceGuildId : null,
		channelId: connected ? state.voiceChannelId : null,
		selfMute: state.selfMute,
		selfDeaf: state.selfDeaf,
		updatedAt: new Date().toISOString(),
	});
}

function writeDisconnected(): void {
	write({
		version: 1,
		pid: process.pid,
		connected: false,
		guildId: null,
		channelId: null,
		selfMute: false,
		selfDeaf: false,
		updatedAt: new Date().toISOString(),
	});
}
