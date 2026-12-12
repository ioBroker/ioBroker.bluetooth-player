/**
 * ioBroker.bluetooth-player
 *
 * Plays on one or more Bluetooth speakers:
 *  - any URL (internet radio, files, playlists) - state `url`
 *  - Music Assistant via Sendspin (the protocol of Music Assistant's own players, e.g. Third Reality)
 *  - AirPlay (via shairport-sync)
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';

import ciao, { type Responder } from '@homebridge/ciao';
import * as utils from '@iobroker/adapter-core';

import type { SpeakerConfigRow } from './lib/adapter-config';
import { AirPlayReceiver, airplayUdpPorts } from './lib/airplay';
import { parseAnnouncement, splitStorageFile } from './lib/announcement';
import type { OutputConfig } from './lib/audioOutput';
import {
    Bluetooth,
    type BluetoothController,
    type BluetoothDevice,
    isValidMac,
    noControllerReason,
    normalizeMac,
} from './lib/bluetooth';
import { SENDSPIN_DEFAULT_PORT, SendspinClient } from './lib/sendspin/client';
import type { SendspinPersistedState } from './lib/sendspin/types';
import { Speaker, type SpeakerStatus } from './lib/speaker';
import { type CheckContext, checkAirPlay, checkAll, checkAudio, checkBluetooth, checkFfmpeg } from './lib/checks';
import { planDeletion } from './lib/cleanup';
import { type SetupReport, SystemSetup } from './lib/systemSetup';
import { URL_FORMAT, UrlSource } from './lib/urlSource';
import { releaseAdapterTimers, startTimeout, stopTimeout, useAdapterTimers } from './lib/timers';

const pkg = require('../package.json') as { version: string };

/** Feature a js-controller announces once it keeps the registry of used resources (js-controller 8+). */
const USED_RESOURCES_FEATURE = 'CONTROLLER_USED_RESOURCES';
type UsedResourceKind = 'tcpPort' | 'udpPort' | 'bluetooth';
interface HostUsedResource {
    type: string;
    data: Record<string, unknown>;
    instance: string;
    isBlocked: boolean;
}
interface UsedResourcesApi {
    registerUsedResource(type: UsedResourceKind, data: Record<string, string | number>): Promise<void>;
    freeUsedResource(type: UsedResourceKind, data?: Record<string, string | number>): Promise<void>;
    getHostUsedResources?(type: UsedResourceKind): Promise<HostUsedResource[]>;
    supportsFeature?(feature: string): boolean;
}

/** "hci1", "1" or 1 -> "hci1"; a MAC address stays as it is; anything else -> '' */
function controllerKey(value: unknown): string {
    if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
        return `hci${value}`;
    }
    if (typeof value !== 'string') {
        return '';
    }
    const v = value.trim();
    if (isValidMac(v)) {
        return normalizeMac(v);
    }
    if (/^\d+$/.test(v)) {
        return `hci${v}`;
    }
    return /^hci\d+$/i.test(v) ? v.toLowerCase() : '';
}

interface StateDefinition {
    common: Partial<ioBroker.StateCommon>;
    /** Only created when Sendspin is enabled for the speaker */
    sendspin?: boolean;
}

const SPEAKER_STATES: Record<string, StateDefinition> = {
    name: { common: { name: 'Name', type: 'string', role: 'info.name', read: true, write: false, def: '' } },
    mac: {
        common: { name: 'Bluetooth address', type: 'string', role: 'info.address', read: true, write: false, def: '' },
    },
    connected: {
        common: {
            name: 'Bluetooth connected (write true/false to connect/disconnect)',
            type: 'boolean',
            role: 'switch',
            read: true,
            write: true,
            def: false,
        },
    },
    paired: { common: { name: 'Paired', type: 'boolean', role: 'indicator', read: true, write: false, def: false } },
    state: {
        common: {
            name: 'Playback state',
            type: 'string',
            role: 'text',
            read: true,
            write: false,
            def: 'idle',
            states: { idle: 'idle', connecting: 'connecting', playing: 'playing', error: 'error' },
        },
    },
    source: {
        common: {
            name: 'Source that plays',
            type: 'string',
            role: 'text',
            read: true,
            write: false,
            def: 'none',
            states: {
                none: 'none',
                url: 'URL',
                sendspin: 'Music Assistant (Sendspin)',
                airplay: 'AirPlay',
                test: 'Test sound',
                announcement: 'Announcement',
            },
        },
    },
    error: { common: { name: 'Last error', type: 'string', role: 'text', read: true, write: false, def: '' } },
    url: {
        common: {
            name: 'Play URL (internet radio, mp3, m3u/pls playlist, ...). Empty = stop',
            type: 'string',
            role: 'media.url',
            read: true,
            write: true,
            def: '',
        },
    },
    announce: {
        common: {
            name: 'Announcement over what plays (that continues afterwards): URL, or JSON {"url" or "file" of the ioBroker storage, "volume"}',
            type: 'string',
            role: 'text',
            read: true,
            write: true,
            def: '',
        },
    },
    stop: { common: { name: 'Stop', type: 'boolean', role: 'button.stop', read: false, write: true, def: false } },
    volume: {
        common: {
            name: 'Volume',
            type: 'number',
            role: 'level.volume',
            unit: '%',
            min: 0,
            max: 100,
            read: true,
            write: true,
            def: 50,
        },
    },
    muted: { common: { name: 'Muted', type: 'boolean', role: 'media.mute', read: true, write: true, def: false } },
    title: { common: { name: 'Title', type: 'string', role: 'media.title', read: true, write: false, def: '' } },
    artist: { common: { name: 'Artist', type: 'string', role: 'media.artist', read: true, write: false, def: '' } },
    album: { common: { name: 'Album', type: 'string', role: 'media.album', read: true, write: false, def: '' } },
    cover: { common: { name: 'Cover URL', type: 'string', role: 'media.cover', read: true, write: false, def: '' } },
    outputDelay: {
        common: {
            name: 'Output delay for Music Assistant sync (latency of the Bluetooth chain)',
            type: 'number',
            role: 'level.timer',
            unit: 'ms',
            min: 0,
            max: 5000,
            read: true,
            write: true,
            def: 300,
        },
        sendspin: true,
    },
    'sendspin.connected': {
        common: {
            name: 'Music Assistant connected',
            type: 'boolean',
            // the connection to the server: indicator.connected is for instances only, indicator.reachable is deprecated
            role: 'indicator',
            read: true,
            write: false,
            def: false,
        },
        sendspin: true,
    },
    'sendspin.server': {
        common: { name: 'Music Assistant server', type: 'string', role: 'text', read: true, write: false, def: '' },
        sendspin: true,
    },
    'sendspin.group': {
        common: { name: 'Music Assistant group', type: 'string', role: 'text', read: true, write: false, def: '' },
        sendspin: true,
    },
    'sendspin.pairingToken': {
        common: {
            name: 'Pairing token (enter in Music Assistant to pair this player permanently)',
            type: 'string',
            role: 'text',
            read: true,
            write: false,
            def: '',
        },
        sendspin: true,
    },
    'sendspin.play': {
        common: { name: 'Play (Music Assistant)', type: 'boolean', role: 'button.play', read: false, write: true },
        sendspin: true,
    },
    'sendspin.pause': {
        common: { name: 'Pause (Music Assistant)', type: 'boolean', role: 'button.pause', read: false, write: true },
        sendspin: true,
    },
    'sendspin.next': {
        common: {
            name: 'Next track (Music Assistant)',
            type: 'boolean',
            role: 'button.next',
            read: false,
            write: true,
        },
        sendspin: true,
    },
    'sendspin.previous': {
        common: {
            name: 'Previous track (Music Assistant)',
            type: 'boolean',
            role: 'button.prev',
            read: false,
            write: true,
        },
        sendspin: true,
    },
};

const STATUS_TO_STATE: Record<keyof SpeakerStatus, string> = {
    btName: 'name',
    connected: 'connected',
    paired: 'paired',
    source: 'source',
    state: 'state',
    error: 'error',
    volume: 'volume',
    muted: 'muted',
    title: 'title',
    artist: 'artist',
    album: 'album',
    cover: 'cover',
    sendspinConnected: 'sendspin.connected',
    sendspinServer: 'sendspin.server',
    sendspinGroup: 'sendspin.group',
    outputDelay: 'outputDelay',
};

interface ResolvedSpeakerConfig extends SpeakerConfigRow {
    id: string;
    sendspinPortNumber: number;
    airplayPortNumber: number;
    outputDelayMs: number;
}

function toInt(value: unknown, fallback: number): number {
    const n = typeof value === 'number' ? value : typeof value === 'string' ? parseInt(value, 10) : NaN;
    return Number.isFinite(n) && n > 0 ? Math.round(n) : fallback;
}

function toIntAllowZero(value: unknown, fallback: number): number {
    const n = typeof value === 'number' ? value : typeof value === 'string' ? parseInt(value, 10) : NaN;
    return Number.isFinite(n) && n >= 0 ? Math.round(n) : fallback;
}

/** Devices that can be speakers: audio devices, paired devices and classic (BR/EDR) devices - no BLE sensors */
function speakerCandidates(devices: BluetoothDevice[]): BluetoothDevice[] {
    return devices
        .filter(d => d.audioSink || d.paired || d.classic)
        .sort((a, b) => Number(b.audioSink) - Number(a.audioSink) || a.name.localeCompare(b.name));
}

class BluetoothPlayer extends utils.Adapter {
    private bluetooth!: Bluetooth;
    /** Resolves once onReady created `bluetooth`: the admin asks for the controllers while the instance starts */
    private readonly bluetoothCreated: Promise<void>;
    private markBluetoothCreated: () => void = () => undefined;
    private outputConfig!: OutputConfig;
    private readonly speakers = new Map<string, Speaker>();
    private readonly speakerConfigs = new Map<string, ResolvedSpeakerConfig>();
    private readonly urlSessions = new Map<string, UrlSource>();
    private mdns: Responder | null = null;
    private pollTimer: ioBroker.Interval | undefined;
    private reconnectTimer: ioBroker.Interval | undefined;
    private persistTimer: ioBroker.Timeout | undefined;
    private sendspinState: Record<string, SendspinPersistedState> = {};
    private stateFile = '';
    private btAvailable = false;
    private unloading = false;
    /** Resources registered with the host in this run ("type:payload") */
    private readonly registeredResources = new Set<string>();
    private systemSetup: SystemSetup | null = null;
    /** Language of the texts the adapter sends to the admin (device and controller lists) */
    private lang: 'de' | 'en' = 'en';

    constructor(options: Partial<utils.AdapterOptions> = {}) {
        super({ ...options, name: 'bluetooth-player' });
        // the library classes (speakers, Sendspin, AirPlay, ...) use the timers of the adapter
        useAdapterTimers(this);
        this.bluetoothCreated = new Promise(resolve => (this.markBluetoothCreated = resolve));
        this.on('ready', () => this.onReady());
        this.on('stateChange', (id, state) => this.onStateChange(id, state));
        this.on('message', obj => this.onMessage(obj));
        this.on('unload', callback => this.onUnload(callback));
    }

    private async onReady(): Promise<void> {
        await this.setState('info.connection', { val: false, ack: true });
        const systemConfig = await this.getForeignObjectAsync('system.config').catch(() => null);
        this.lang = systemConfig?.common?.language === 'de' ? 'de' : 'en';
        const cfg = this.config;
        this.outputConfig = {
            backend: cfg.backend || 'bluealsa',
            pulseServer: (cfg.pulseServer || '').trim(),
            latencyMs: toInt(cfg.latencyMs, 150),
            customCommand: cfg.customCommand || '',
            pacatPath: 'pacat',
            pactlPath: 'pactl',
            aplayPath: 'aplay',
        };
        this.bluetooth = new Bluetooth(
            (cfg.bluetoothctlPath || '').trim() || 'bluetoothctl',
            this.log,
            (cfg.controller || '').trim(),
        );
        this.bluetooth.setTranslator((en, de) => this.t(en, de));
        this.markBluetoothCreated();

        // packages, permissions and services - nothing has to be set up on the command line
        try {
            await this.runSystemSetup();
        } catch (e) {
            this.log.warn(`System setup failed: ${(e as Error).message}`);
        }
        if (this.unloading) {
            return;
        }

        this.bluetooth.setExcluded(await this.foreignControllers());
        this.btAvailable = await this.bluetooth.isAvailable();
        await this.setState('info.connection', { val: this.btAvailable, ack: true });
        if (this.btAvailable) {
            await this.registerController();
        }
        if (process.platform !== 'linux') {
            this.log.warn('This adapter needs Linux with BlueZ for Bluetooth speakers');
        }

        await this.loadSendspinState();
        const rows = this.resolveSpeakerConfigs();
        await this.syncObjects(rows);

        if (rows.some(r => r.sendspin)) {
            this.mdns = ciao.getResponder();
        }

        let airplayIndex = 0;
        for (const row of rows) {
            if (this.unloading) {
                return;
            }
            await this.startSpeaker(row, airplayIndex);
            if (row.airplay) {
                airplayIndex++;
            }
        }

        await this.subscribeStatesAsync('speakers.*');
        await this.subscribeStatesAsync('control.*');

        await this.pollBluetooth();
        this.pollTimer = this.setInterval(() => void this.pollBluetooth(), toInt(cfg.pollInterval, 15) * 1000);
        this.reconnectTimer = this.setInterval(
            () => void this.reconnectSpeakers(),
            toInt(cfg.reconnectInterval, 60) * 1000,
        );
        if (!rows.length) {
            this.log.info('No speakers configured yet - open the instance settings, scan and pair a Bluetooth speaker');
        }
    }

    private resolveSpeakerConfigs(): ResolvedSpeakerConfig[] {
        const cfg = this.config;
        const result: ResolvedSpeakerConfig[] = [];
        const seen = new Set<string>();
        const sendspinBase = toInt(cfg.sendspinBasePort, SENDSPIN_DEFAULT_PORT);
        const airplayBase = toInt(cfg.airplayBasePort, 7000);
        let sendspinIndex = 0;
        let airplayIndex = 0;
        for (const row of cfg.speakers || []) {
            if (!row || row.enabled === false) {
                continue;
            }
            const mac = normalizeMac(row.mac);
            if (!isValidMac(mac)) {
                this.log.warn(`Ignoring speaker "${row.name}" with invalid Bluetooth address "${row.mac}"`);
                continue;
            }
            if (seen.has(mac)) {
                this.log.warn(`Speaker ${mac} is configured twice, using the first entry`);
                continue;
            }
            seen.add(mac);
            const resolved: ResolvedSpeakerConfig = {
                ...row,
                mac,
                name: (row.name || '').trim() || mac,
                id: mac.replace(/:/g, ''),
                keepConnected: row.keepConnected !== false,
                sendspin: row.sendspin !== false,
                airplay: !!row.airplay,
                sendspinPortNumber: 0,
                airplayPortNumber: 0,
                outputDelayMs: toIntAllowZero(row.outputDelay, toIntAllowZero(cfg.defaultOutputDelay, 300)),
            };
            if (resolved.sendspin) {
                resolved.sendspinPortNumber = toInt(row.sendspinPort, sendspinBase + sendspinIndex++);
            }
            if (resolved.airplay) {
                resolved.airplayPortNumber = toInt(row.airplayPort, airplayBase + airplayIndex++);
            }
            result.push(resolved);
        }
        return result;
    }

    /** Creates the objects of the configured speakers and removes the ones of deleted speakers */
    private async syncObjects(rows: ResolvedSpeakerConfig[]): Promise<void> {
        const wanted = new Set(rows.map(r => r.id));
        const existing = await this.getObjectViewAsync('system', 'device', {
            startkey: `${this.namespace}.speakers.`,
            endkey: `${this.namespace}.speakers.香`,
        });
        for (const row of existing.rows) {
            const id = row.id.split('.').pop()!;
            if (!wanted.has(id)) {
                this.log.info(`Removing objects of the speaker ${id} (no longer configured)`);
                await this.deleteObjects(`speakers.${id}`);
            }
        }
        await this.extendObject('speakers', { type: 'folder', common: { name: 'Speakers' }, native: {} });
        for (const row of rows) {
            const base = `speakers.${row.id}`;
            await this.extendObject(base, {
                type: 'device',
                common: { name: row.name },
                native: { mac: row.mac },
            });
            if (row.sendspin) {
                await this.extendObject(`${base}.sendspin`, {
                    type: 'channel',
                    common: { name: 'Music Assistant (Sendspin)' },
                    native: {},
                });
            } else {
                await this.deleteObjects(`${base}.sendspin`);
                await this.deleteObjects(`${base}.outputDelay`);
            }
            for (const [key, def] of Object.entries(SPEAKER_STATES)) {
                if (def.sendspin && !row.sendspin) {
                    continue;
                }
                await this.extendObject(`${base}.${key}`, {
                    type: 'state',
                    common: def.common,
                    native: {},
                });
            }
            await this.setState(`${base}.mac`, { val: row.mac, ack: true });
            await this.setState(`${base}.name`, { val: row.name, ack: true });
        }
    }

    /**
     * Deletes an object with everything below it, but keeps the states that other adapters have settings for
     * (`common.custom`, e.g. history, sql or influxdb: they would be lost for good) and the objects above them
     *
     * @param id the object, without the namespace
     */
    private async deleteObjects(id: string): Promise<void> {
        const fullId = `${this.namespace}.${id}`;
        try {
            const objects: Record<string, ioBroker.Object> = await this.getForeignObjectsAsync(`${fullId}.*`);
            const own = await this.getForeignObjectAsync(fullId);
            if (own) {
                objects[fullId] = own;
            }
            if (!Object.keys(objects).length) {
                return;
            }
            const plan = planDeletion(fullId, objects);
            if (plan.all) {
                await this.delObjectAsync(id, { recursive: true });
                return;
            }
            for (const oid of plan.remove) {
                await this.delForeignObjectAsync(oid);
            }
            this.log.warn(
                `${plan.kept.length} state(s) of ${id} not deleted, because other adapters (e.g. history) have settings for them: ${plan.kept.join(', ')}. Delete them by hand if they are not needed anymore`,
            );
        } catch (e) {
            this.log.warn(`Cannot delete ${id}: ${(e as Error).message}`);
        }
    }

    private async startSpeaker(row: ResolvedSpeakerConfig, airplayIndex: number): Promise<void> {
        const cfg = this.config;
        const speaker = new Speaker(
            {
                mac: row.mac,
                name: row.name,
                keepConnected: row.keepConnected,
                idleTimeout: toInt(cfg.idleTimeout, 15),
                outputDelay: row.outputDelayMs,
            },
            this.outputConfig,
            this.bluetooth,
            {
                onStatus: (id, changes) => void this.onSpeakerStatus(id, changes),
                onUrlPreempted: id => this.detachUrl(id),
                isUrlShared: id => (this.urlSessions.get(id)?.targetIds.length || 0) > 1,
            },
            this.log,
        );
        this.speakers.set(row.id, speaker);
        this.speakerConfigs.set(row.id, row);

        const volume = await this.getStateAsync(`speakers.${row.id}.volume`);
        const muted = await this.getStateAsync(`speakers.${row.id}.muted`);
        speaker.initVolume(
            typeof volume?.val === 'number' ? volume.val : 50,
            typeof muted?.val === 'boolean' ? muted.val : false,
        );
        await this.setState(`speakers.${row.id}.volume`, {
            val: typeof volume?.val === 'number' ? volume.val : 50,
            ack: true,
        });
        await this.setState(`speakers.${row.id}.state`, { val: 'idle', ack: true });
        await this.setState(`speakers.${row.id}.source`, { val: 'none', ack: true });

        if (row.sendspin) {
            const client = new SendspinClient({
                name: row.name,
                port: row.sendspinPortNumber,
                bindAddress: (cfg.bindAddress || '').trim() || undefined,
                mdnsResponder: this.mdns,
                persisted: this.sendspinState[row.mac] || {},
                persist: state => this.persistSendspinState(row.mac, state),
                log: this.log,
                requiredLeadTimeMs: toInt(cfg.leadTimeMs, 1000),
                softwareVersion: pkg.version,
            });
            speaker.attachSendspin(client);
            try {
                await client.start();
                await this.registerResource('tcpPort', { port: row.sendspinPortNumber });
                await this.setState(`speakers.${row.id}.sendspin.pairingToken`, {
                    val: client.pairingToken,
                    ack: true,
                });
                await this.setState(`speakers.${row.id}.outputDelay`, { val: client.outputDelayMs, ack: true });
            } catch (e) {
                this.log.error(
                    `[${row.name}] cannot start the Sendspin player on port ${row.sendspinPortNumber}: ${(e as Error).message}`,
                );
            }
        }
        if (row.airplay) {
            const airplayReceiverIndex = (this.instance ?? 0) * 10 + airplayIndex;
            const receiver = new AirPlayReceiver({
                name: row.name,
                port: row.airplayPortNumber,
                index: airplayReceiverIndex,
                binary: (cfg.shairportPath || '').trim() || 'shairport-sync',
                configDir: path.join(utils.getAbsoluteInstanceDataDir(this), 'airplay'),
                log: this.log,
            });
            speaker.attachAirPlay(receiver);
            try {
                await receiver.start();
                await this.registerResource('tcpPort', { port: row.airplayPortNumber });
                for (const port of airplayUdpPorts(airplayReceiverIndex)) {
                    await this.registerResource('udpPort', { port });
                }
            } catch (e) {
                this.log.error(`[${row.name}] cannot start AirPlay: ${(e as Error).message}`);
            }
        }
    }

    private async onSpeakerStatus(id: string, changes: Partial<SpeakerStatus>): Promise<void> {
        if (this.unloading) {
            return;
        }
        const row = this.speakerConfigs.get(id);
        for (const [key, value] of Object.entries(changes) as [keyof SpeakerStatus, unknown][]) {
            const stateId = STATUS_TO_STATE[key];
            if (
                !stateId ||
                (stateId.startsWith('sendspin.') && !row?.sendspin) ||
                (key === 'outputDelay' && !row?.sendspin)
            ) {
                continue;
            }
            if (key === 'btName' && !value) {
                continue;
            }
            try {
                await this.setState(`speakers.${id}.${stateId}`, { val: value as ioBroker.StateValue, ack: true });
            } catch (e) {
                this.log.debug(`Cannot set speakers.${id}.${stateId}: ${(e as Error).message}`);
            }
        }
    }

    // ---------------- Bluetooth ----------------

    private async pollBluetooth(): Promise<void> {
        if (this.unloading) {
            return;
        }
        for (const speaker of this.speakers.values()) {
            try {
                speaker.setBluetoothInfo(await this.bluetooth.info(speaker.mac));
            } catch (e) {
                this.log.debug(`Bluetooth poll of ${speaker.mac} failed: ${(e as Error).message}`);
            }
        }
    }

    private async reconnectSpeakers(): Promise<void> {
        if (this.unloading || !this.btAvailable) {
            return;
        }
        for (const speaker of this.speakers.values()) {
            if (speaker.settings.keepConnected && !speaker.isConnected) {
                await speaker.ensureConnected().catch(() => false);
            }
        }
    }

    // ---------------- URL playback ----------------

    private targetsFromState(text: string): string[] {
        const wanted = (text || '')
            .split(/[,;]/)
            .map(t => t.trim().toLowerCase())
            .filter(Boolean);
        if (!wanted.length) {
            return [...this.speakers.keys()];
        }
        const result: string[] = [];
        for (const [id, speaker] of this.speakers) {
            const mac = speaker.mac.toLowerCase();
            if (
                wanted.includes(id.toLowerCase()) ||
                wanted.includes(mac) ||
                wanted.includes(speaker.name.toLowerCase())
            ) {
                result.push(id);
            }
        }
        return result;
    }

    private async playUrl(url: string, ids: string[]): Promise<void> {
        const trimmed = (url || '').trim();
        if (!trimmed) {
            for (const id of ids) {
                this.detachUrl(id);
                this.speakers.get(id)?.release('url');
            }
            return;
        }
        const speakers = ids.map(id => this.speakers.get(id)).filter((s): s is Speaker => !!s);
        if (!speakers.length) {
            this.log.warn(`No speaker to play ${trimmed} on`);
            return;
        }
        for (const s of speakers) {
            this.detachUrl(s.id);
        }
        this.log.info(`Playing ${trimmed} on ${speakers.map(s => s.name).join(', ')}`);
        const acquired = await Promise.all(speakers.map(s => s.acquire('url', URL_FORMAT).then(ok => (ok ? s : null))));
        const targets = acquired.filter((s): s is Speaker => !!s);
        if (!targets.length) {
            this.log.warn(`Cannot play ${trimmed}: no speaker available`);
            return;
        }
        const session = new UrlSource(trimmed, targets, (this.config.ffmpegPath || '').trim() || 'ffmpeg', this.log);
        for (const t of targets) {
            this.urlSessions.set(t.id, session);
        }
        session.on('title', title => {
            for (const id of session.targetIds) {
                this.speakers.get(id)?.setUrlTitle(title);
            }
        });
        session.on('ended', reason => {
            for (const [id, s] of [...this.urlSessions]) {
                if (s === session) {
                    this.urlSessions.delete(id);
                    this.speakers.get(id)?.release('url');
                }
            }
            if (reason !== 'stopped' && reason !== 'no speakers left') {
                this.log.info(`Playback of ${trimmed} ended: ${reason}`);
            }
        });
        try {
            await session.start();
        } catch (e) {
            this.log.error(`Cannot play ${trimmed}: ${(e as Error).message}`);
            session.stop('error');
        }
    }

    /**
     * Plays an announcement over what plays on the speakers; that continues afterwards.
     *
     * @param value URL, JSON or object (see lib/announcement)
     * @param ids the speakers; undefined = the "speakers" of the value, or all
     * @returns the reasons why it was not heard, per speaker
     */
    private async announce(value: unknown, ids?: string[]): Promise<string[]> {
        const request = parseAnnouncement(value);
        if (!request) {
            if (value !== '' && value !== null && value !== undefined) {
                this.log.warn(`Announcement ${JSON.stringify(value)}: no URL or file`);
            }
            return ['no URL or file'];
        }
        const speakers = (ids || this.targetsFromState(request.speakers.join(',')))
            .map(id => this.speakers.get(id))
            .filter((s): s is Speaker => !!s);
        const label = request.file || request.url || '';
        if (!speakers.length) {
            this.log.warn(`No speaker for the announcement ${label}`);
            return ['no speaker'];
        }
        let data: Buffer | undefined;
        if (request.file) {
            // read at once: sayit overwrites the file with the next text
            const file = splitStorageFile(request.file);
            if (!file) {
                this.log.warn(
                    `Announcement: "${request.file}" is no file of the ioBroker storage, like "/sayit.0/tts.mp3"`,
                );
                return ['no file of the ioBroker storage'];
            }
            try {
                const result = await this.readFileAsync(file.id, file.path);
                data = Buffer.isBuffer(result.file) ? result.file : Buffer.from(String(result.file), 'binary');
            } catch (e) {
                this.log.warn(`Announcement: cannot read ${request.file}: ${(e as Error).message}`);
                return [`cannot read ${request.file}`];
            }
        }
        this.log.info(`Announcement ${label} on ${speakers.map(s => s.name).join(', ')}`);
        const ffmpegPath = (this.config.ffmpegPath || '').trim() || 'ffmpeg';
        const errors = await Promise.all(
            speakers.map(async s => {
                const error = await s.announce({ url: label, data, volume: request.volume, ffmpegPath });
                if (error && error !== 'stopped') {
                    this.log.warn(`[${s.name}] announcement ${label} not played: ${error}`);
                }
                return error ? `${s.name}: ${error}` : '';
            }),
        );
        return errors.filter(Boolean);
    }

    private detachUrl(id: string): void {
        const session = this.urlSessions.get(id);
        if (session) {
            this.urlSessions.delete(id);
            session.removeTarget(id);
        }
    }

    // ---------------- states ----------------

    private async onStateChange(id: string, state: ioBroker.State | null | undefined): Promise<void> {
        if (!state || state.ack || this.unloading) {
            return;
        }
        const local = id.substring(this.namespace.length + 1);
        const parts = local.split('.');
        try {
            if (parts[0] === 'control') {
                await this.onControlState(parts.slice(1).join('.'), state);
                return;
            }
            if (parts[0] !== 'speakers' || parts.length < 3) {
                return;
            }
            const speaker = this.speakers.get(parts[1]);
            if (!speaker) {
                return;
            }
            const key = parts.slice(2).join('.');
            switch (key) {
                case 'url':
                    await this.setState(local, { val: state.val, ack: true });
                    await this.playUrl(String(state.val ?? ''), [speaker.id]);
                    break;
                case 'announce':
                    await this.setState(local, { val: state.val, ack: true });
                    void this.announce(state.val, [speaker.id]);
                    break;
                case 'stop':
                    await speaker.stop();
                    await this.setState(local, { val: false, ack: true });
                    break;
                case 'volume':
                    speaker.setVolume(Number(state.val) || 0);
                    await this.setState(local, { val: Math.max(0, Math.min(100, Number(state.val) || 0)), ack: true });
                    break;
                case 'muted':
                    speaker.setMuted(!!state.val);
                    await this.setState(local, { val: !!state.val, ack: true });
                    break;
                case 'outputDelay':
                    speaker.setOutputDelay(Number(state.val) || 0);
                    await this.setState(local, {
                        val: Math.max(0, Math.min(5000, Math.round(Number(state.val) || 0))),
                        ack: true,
                    });
                    break;
                case 'connected':
                    if (state.val) {
                        await speaker.ensureConnected();
                    } else {
                        await this.bluetooth.disconnect(speaker.mac);
                    }
                    speaker.setBluetoothInfo(await this.bluetooth.info(speaker.mac));
                    await this.setState(local, { val: speaker.isConnected, ack: true });
                    break;
                case 'sendspin.play':
                case 'sendspin.pause':
                case 'sendspin.next':
                case 'sendspin.previous': {
                    const command = key.split('.')[1] as 'play' | 'pause' | 'next' | 'previous';
                    if (!speaker.sendspinCommand(command)) {
                        this.log.warn(`[${speaker.name}] "${command}" not possible: no Music Assistant connection`);
                    }
                    break;
                }
                default:
                    break;
            }
        } catch (e) {
            this.log.error(`Cannot handle ${local}: ${(e as Error).message}`);
        }
    }

    private async onControlState(key: string, state: ioBroker.State): Promise<void> {
        switch (key) {
            case 'url': {
                await this.setState('control.url', { val: state.val, ack: true });
                const targets = await this.getStateAsync('control.targets');
                await this.playUrl(String(state.val ?? ''), this.targetsFromState(String(targets?.val ?? '')));
                break;
            }
            case 'targets':
                await this.setState('control.targets', { val: state.val, ack: true });
                break;
            case 'announce':
                await this.setState('control.announce', { val: state.val, ack: true });
                void this.announce(state.val);
                break;
            case 'stop':
                for (const speaker of this.speakers.values()) {
                    await speaker.stop();
                }
                await this.setState('control.stop', { val: false, ack: true });
                break;
            case 'volume': {
                const volume = Math.max(0, Math.min(100, Number(state.val) || 0));
                for (const speaker of this.speakers.values()) {
                    speaker.setVolume(volume);
                }
                await this.setState('control.volume', { val: volume, ack: true });
                break;
            }
            default:
                break;
        }
    }

    // ---------------- messages (admin) ----------------

    private async onMessage(obj: ioBroker.Message): Promise<void> {
        if (!obj?.command) {
            return;
        }
        const reply = (data: unknown): void => {
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, data as ioBroker.MessagePayload, obj.callback);
            }
        };
        const msg = (obj.message && typeof obj.message === 'object' ? obj.message : {}) as Record<string, any>;
        try {
            // a message right after the start (the admin lists the controllers) must not find bluetooth undefined
            await this.bluetoothCreated;
            switch (obj.command) {
                case 'scan': {
                    if (!this.btAvailable) {
                        this.bluetooth.setExcluded(await this.foreignControllers());
                        this.btAvailable = await this.bluetooth.isAvailable();
                        if (this.btAvailable) {
                            await this.registerController();
                        }
                        if (!this.btAvailable) {
                            reply({
                                error: this.t(
                                    'No free Bluetooth controller available (see the log)',
                                    'Kein freier Bluetooth-Controller verfügbar (siehe Log)',
                                ),
                            });
                            return;
                        }
                    }
                    const devices = await this.bluetooth.scan(toInt(msg.seconds, 15));
                    const candidates = speakerCandidates(devices);
                    const list = (items: BluetoothDevice[]): string =>
                        items.map(d => `${d.name} (${d.mac})`).join(', ');
                    const audio = candidates.filter(d => d.audioSink);
                    const controller = await this.bluetooth.currentController();
                    reply({
                        // changing scanTime makes the admin reload the device list (alsoDependsOn)
                        native: {
                            scanTime: Date.now(),
                            ...(candidates.length && !msg.pairMac ? { pairMac: (audio[0] || candidates[0]).mac } : {}),
                        },
                        result: candidates.length
                            ? this.t(
                                  `Found ${candidates.length} Bluetooth device(s) with ${controller?.mac || 'the controller'}, ${audio.length} of them audio: ${list(candidates)}. Select the speaker and press "Pair and add".`,
                                  `${candidates.length} Bluetooth-Gerät(e) mit ${controller?.mac || 'dem Controller'} gefunden, davon ${audio.length} Audio: ${list(candidates)}. Lautsprecher auswählen und „Koppeln und hinzufügen“ drücken.`,
                              )
                            : this.t(
                                  `No Bluetooth speaker found with ${controller?.mac || 'the controller'}. Put the speaker into pairing mode (usually: hold the Bluetooth button until it blinks) and scan again.`,
                                  `Kein Bluetooth-Lautsprecher mit ${controller?.mac || 'dem Controller'} gefunden. Lautsprecher in den Kopplungsmodus versetzen (meist: Bluetooth-Taste halten, bis sie blinkt) und erneut suchen.`,
                              ),
                    });
                    break;
                }
                case 'listDevices': {
                    const devices = speakerCandidates(await this.bluetooth.listDevices());
                    reply(
                        devices.map(d => ({
                            value: d.mac,
                            label: `${d.name} (${d.mac})${d.audioSink ? '' : this.t(' - no audio device?', ' – kein Audiogerät?')}${
                                d.connected
                                    ? this.t(' - connected', ' – verbunden')
                                    : d.paired
                                      ? this.t(' - paired', ' – gekoppelt')
                                      : ''
                            }`,
                        })),
                    );
                    break;
                }
                case 'listControllers': {
                    const controllers = await this.bluetooth.listControllers();
                    const current = await this.bluetooth.currentController();
                    reply([
                        {
                            value: '',
                            label: controllers.length
                                ? this.t(
                                      `Automatic (first free controller${current ? `: ${current.mac}` : ''})`,
                                      `Automatisch (erster freier Controller${current ? `: ${current.mac}` : ''})`,
                                  )
                                : `${this.t('Automatic', 'Automatisch')} (${noControllerReason((en, de) => this.t(en, de), true)})`,
                        },
                        ...controllers.map(c => ({
                            value: c.mac || c.hci || '',
                            label: this.controllerLabel(c),
                        })),
                    ]);
                    break;
                }
                case 'diagnostics': {
                    reply({
                        controllers: (await this.bluetooth.listControllers()).map(c => ({
                            ...c,
                            usedBy: this.bluetooth.usedBy(c) || null,
                        })),
                        current: await this.bluetooth.currentController(),
                        devices: await this.bluetooth.listDevices(),
                    });
                    break;
                }
                case 'pair': {
                    const mac = normalizeMac(String(msg.mac || ''));
                    if (!isValidMac(mac)) {
                        reply({
                            error: this.t(
                                'Select a speaker first (press "Scan")',
                                'Zuerst einen Lautsprecher auswählen („Suchen“ drücken)',
                            ),
                        });
                        return;
                    }
                    const info = await this.bluetooth.pairAndConnect(mac);
                    let speakers: SpeakerConfigRow[] = Array.isArray(msg.speakers)
                        ? msg.speakers
                        : [...(this.config.speakers || [])];
                    speakers = speakers.filter(s => s && typeof s === 'object');
                    if (!speakers.some(s => normalizeMac(s.mac) === mac)) {
                        speakers.push({
                            enabled: true,
                            mac,
                            name: info?.name || mac,
                            keepConnected: true,
                            sendspin: true,
                            airplay: false,
                            sendspinPort: '',
                            airplayPort: '',
                            outputDelay: '',
                        });
                    }
                    reply({
                        native: { speakers },
                        result: this.t(
                            `${info?.name || mac} is paired${info?.connected ? ' and connected' : ''}. It was added to the speaker list - save the settings.`,
                            `${info?.name || mac} ist gekoppelt${info?.connected ? ' und verbunden' : ''}. Er wurde in die Lautsprecherliste eingetragen – Einstellungen speichern.`,
                        ),
                    });
                    break;
                }
                case 'connect': {
                    const ok = await this.bluetooth.connect(String(msg.mac || ''));
                    reply(ok ? { result: 'Connected' } : { error: 'Could not connect' });
                    break;
                }
                case 'disconnect':
                    await this.bluetooth.disconnect(String(msg.mac || ''));
                    reply({ result: 'Disconnected' });
                    break;
                case 'remove':
                    await this.bluetooth.remove(String(msg.mac || ''));
                    reply({ result: 'Removed' });
                    break;
                case 'checkBluetooth':
                    reply(
                        this.checkResult(
                            'Check bluetoothctl',
                            'bluetoothctl prüfen',
                            await checkBluetooth(this.checkContext()),
                        ),
                    );
                    break;
                case 'checkAudio':
                    reply(
                        this.checkResult(
                            'Check audio output',
                            'Audioausgabe prüfen',
                            await checkAudio(this.checkContext()),
                        ),
                    );
                    break;
                case 'checkAirPlay':
                    reply(
                        this.checkResult(
                            'Check shairport-sync',
                            'shairport-sync prüfen',
                            await checkAirPlay(this.checkContext()),
                        ),
                    );
                    break;
                case 'checkFfmpeg':
                    reply(this.checkResult('Check ffmpeg', 'ffmpeg prüfen', await checkFfmpeg(this.checkContext())));
                    break;
                case 'listSpeakers':
                    reply(
                        [...this.speakers.values()].map(sp => ({
                            value: sp.mac,
                            label: `${sp.name} (${sp.mac})${sp.isConnected ? this.t(' - connected', ' – verbunden') : ''}`,
                        })),
                    );
                    break;
                case 'testPlay': {
                    const wanted = String(msg.speaker || '');
                    const speaker =
                        [...this.speakers.values()].find(sp => sp.mac === normalizeMac(wanted)) ||
                        this.speakers.get(wanted);
                    if (!speaker) {
                        reply({
                            error: this.t(
                                'Select a speaker first. A new speaker has to be saved before.',
                                'Zuerst einen Lautsprecher auswählen. Ein neuer Lautsprecher muss vorher gespeichert werden.',
                            ),
                        });
                        return;
                    }
                    const error = await speaker.playTest();
                    if (error) {
                        reply({ error: `${speaker.name}: ${this.testError(error)}` });
                        return;
                    }
                    const quiet = speaker.muted || speaker.volume < 10;
                    reply({
                        result: this.t(
                            `The test sound was played on ${speaker.name}.${quiet ? ` The volume is ${speaker.volume} %${speaker.muted ? ' and muted' : ''} - maybe nothing was heard.` : ''}`,
                            `Der Testton wurde auf ${speaker.name} abgespielt.${quiet ? ` Die Lautstärke ist ${speaker.volume} %${speaker.muted ? ' und stumm' : ''} – evtl. war nichts zu hören.` : ''}`,
                        ),
                    });
                    break;
                }
                case 'checkSystem':
                    reply(this.checkResult('Check system', 'System prüfen', await this.checkSystem()));
                    break;
                case 'play': {
                    // sendTo('bluetooth-player.0', 'play', { url, speakers: ['Kitchen'] })
                    const ids = this.targetsFromState(
                        Array.isArray(msg.speakers) ? msg.speakers.join(',') : String(msg.speakers || ''),
                    );
                    await this.playUrl(String(msg.url || ''), ids);
                    reply({ result: 'ok' });
                    break;
                }
                case 'announce': {
                    // sendTo('bluetooth-player.0', 'announce', { url | file, volume, speakers: ['Kitchen'] })
                    // also a plain URL: sendTo('bluetooth-player.0', 'announce', 'http://...')
                    const errors = await this.announce(typeof obj.message === 'string' ? obj.message : msg);
                    reply(errors.length ? { error: errors.join('; ') } : { result: 'ok' });
                    break;
                }
                case 'stop': {
                    const ids = this.targetsFromState(
                        Array.isArray(msg.speakers) ? msg.speakers.join(',') : String(msg.speakers || ''),
                    );
                    for (const id of ids) {
                        await this.speakers.get(id)?.stop();
                    }
                    reply({ result: 'ok' });
                    break;
                }
                default:
                    reply({ error: `Unknown command ${obj.command}` });
            }
        } catch (e) {
            this.log.warn(`Command ${obj.command} failed: ${(e as Error).message}`);
            reply({ error: (e as Error).message });
        }
    }

    private t(en: string, de: string): string {
        return this.lang === 'de' ? de : en;
    }

    /**
     * The result of a check button: admin shows "copyDialog" as a dialog with the lines and a copy button
     * ("result" would become a one-line toast)
     */
    private checkResult(en: string, de: string, text: string): { copyDialog: { title: string; text: string } } {
        return { copyDialog: { title: this.t(en, de), text } };
    }

    private testError(error: string): string {
        const known: Record<string, string> = {
            'Bluetooth not connected': this.t(
                'Bluetooth not connected - is the speaker switched on and in range?',
                'Bluetooth nicht verbunden – ist der Lautsprecher eingeschaltet und in Reichweite?',
            ),
            'interrupted by another source': this.t(
                'interrupted by another source',
                'von einer anderen Quelle unterbrochen',
            ),
            'the audio output could not be opened': this.t(
                'the audio output could not be opened - see "Check audio output"',
                'die Audioausgabe ließ sich nicht öffnen – siehe „Audioausgabe prüfen“',
            ),
        };
        return known[error] || error;
    }

    private checkContext(): CheckContext {
        const cfg = this.config;
        return {
            output: this.outputConfig,
            bluetooth: this.bluetooth,
            setup: (this.systemSetup ||= new SystemSetup(this.log)),
            autoSetup: cfg.autoSetup !== false,
            bluetoothctlPath: (cfg.bluetoothctlPath || '').trim(),
            ffmpegPath: (cfg.ffmpegPath || '').trim(),
            shairportPath: (cfg.shairportPath || '').trim(),
            speakers: [...this.speakers.values()].map(sp => ({ name: sp.name, mac: sp.mac, airplay: sp.airplay })),
            airplayConfigured: [...this.speakerConfigs.values()].some(row => row.airplay),
            configuredController: (cfg.controller || '').trim(),
            t: (en, de) => this.t(en, de),
            controllerLabel: c => this.controllerLabel(c),
            refreshExcluded: async () => this.bluetooth.setExcluded(await this.foreignControllers()),
        };
    }

    private controllerLabel(c: BluetoothController): string {
        const bus =
            c.bus === 'usb'
                ? `USB${c.product ? ` ${c.product}` : ''}`
                : c.bus === 'serial'
                  ? this.t('built-in (UART)', 'eingebaut (UART)')
                  : c.bus === 'sdio' || c.bus === 'mmc'
                    ? this.t('built-in (SDIO)', 'eingebaut (SDIO)')
                    : c.bus || '';
        const owner = this.bluetooth.usedBy(c);
        const status = owner
            ? this.t(` - used by ${owner}, not usable`, ` – belegt von ${owner}, nicht nutzbar`)
            : c.inBluez
              ? ''
              : this.t(' - used by another program, not usable', ' – von einem anderen Programm belegt, nicht nutzbar');
        return `${c.mac || '??:??:??:??:??:??'} (${[c.hci, bus].filter(Boolean).join(', ')})${status}`;
    }

    /**
     * Controllers other instances on this host are configured for (e.g. ble-gateway "hciDevice").
     * Instances that take their data from a gateway (source = gateway) do not use their own setting.
     */
    private async foreignControllers(): Promise<Map<string, string>> {
        const result = new Map<string, string>();
        const add = (key: string, instance: string): void => {
            const users = result.get(key)?.split(', ') || [];
            if (key && !users.includes(instance)) {
                result.set(key, [...users, instance].join(', '));
            }
        };
        // registered with js-controller 8 (e.g. by the BLE gateway)
        const api = this.usedResourcesApi();
        if (api?.getHostUsedResources) {
            try {
                for (const entry of await api.getHostUsedResources('bluetooth')) {
                    if (entry?.instance && entry.instance !== this.namespace) {
                        add(controllerKey(entry.data?.hci), entry.instance);
                    }
                }
            } catch (e) {
                this.log.debug(`Cannot read the used Bluetooth controllers: ${(e as Error).message}`);
            }
        }
        try {
            const view = await this.getObjectViewAsync('system', 'instance', {
                startkey: 'system.adapter.',
                endkey: 'system.adapter.\u9999',
            });
            for (const row of view.rows) {
                const obj = row.value;
                const id = row.id.replace(/^system\.adapter\./, '');
                if (!obj?.common || id === this.namespace || obj.common.host !== this.host || !obj.common.enabled) {
                    continue;
                }
                const native = (obj.native || {}) as Record<string, unknown>;
                if (native.source === 'gateway') {
                    continue;
                }
                for (const [key, value] of Object.entries(native)) {
                    if (/hci|controller/i.test(key)) {
                        add(controllerKey(value), id);
                    }
                }
            }
        } catch (e) {
            this.log.debug(`Cannot read the other instances: ${(e as Error).message}`);
        }
        return result;
    }

    private runSystemSetup(): Promise<SetupReport> {
        this.systemSetup ||= new SystemSetup(this.log);
        return this.systemSetup.run({
            backend: this.outputConfig.backend,
            airplay: (this.config.speakers || []).some(r => r && r.enabled !== false && !!r.airplay),
            dataDir: utils.getAbsoluteInstanceDataDir(this),
            autoSetup: this.config.autoSetup !== false,
        });
    }

    private async checkSystem(): Promise<string> {
        // the setup also repairs what it can (packages, permissions, services)
        const setup = await this.runSystemSetup();
        const head: string[] = [
            ...setup.done.map(line => `✔ ${this.t('set up', 'eingerichtet')}: ${line}`),
            ...setup.problems.map(line => `✘ ${line}`),
        ];
        if (setup.manual.length) {
            head.push(
                `✘ ${this.t(
                    `no root rights (sudo) for the setup. Run once on this host: ${setup.manual.join(' ; ')}`,
                    `keine Root-Rechte (sudo) für die Einrichtung. Einmal auf diesem Rechner ausführen: ${setup.manual.join(' ; ')}`,
                )}`,
            );
        }
        const checks = await checkAll(this.checkContext());
        return head.length ? `${head.join('\n')}\n\n${checks}` : checks;
    }

    // ---------------- persistence ----------------

    private async loadSendspinState(): Promise<void> {
        const dir = utils.getAbsoluteInstanceDataDir(this);
        this.stateFile = path.join(dir, 'sendspin.json');
        try {
            await fs.mkdir(dir, { recursive: true });
            this.sendspinState = JSON.parse(await fs.readFile(this.stateFile, 'utf8'));
        } catch {
            this.sendspinState = {};
        }
    }

    private persistSendspinState(mac: string, state: SendspinPersistedState): void {
        this.sendspinState[mac] = state;
        if (this.persistTimer) {
            this.clearTimeout(this.persistTimer);
        }
        this.persistTimer = this.setTimeout(() => {
            this.persistTimer = undefined;
            void this.writeSendspinState();
        }, 500);
    }

    private async writeSendspinState(): Promise<void> {
        if (!this.stateFile) {
            return;
        }
        try {
            const tmp = `${this.stateFile}.tmp`;
            await fs.writeFile(tmp, JSON.stringify(this.sendspinState, null, 2), { encoding: 'utf8', mode: 0o600 });
            await fs.rename(tmp, this.stateFile);
        } catch (e) {
            this.log.warn(`Cannot save ${this.stateFile}: ${(e as Error).message}`);
        }
    }

    // ---------------- used ports (js-controller 8) ----------------

    private usedResourcesApi(): UsedResourcesApi | null {
        const api = this as unknown as UsedResourcesApi;
        if (typeof api.registerUsedResource !== 'function' || typeof api.freeUsedResource !== 'function') {
            return null;
        }
        return api.supportsFeature?.(USED_RESOURCES_FEATURE) ? api : null;
    }

    /** Reports a resource this instance occupies to the host (js-controller 8+), once per run */
    private async registerResource(type: UsedResourceKind, data: Record<string, string | number>): Promise<void> {
        const api = this.usedResourcesApi();
        const key = `${type}:${JSON.stringify(data)}`;
        if (!api || this.registeredResources.has(key)) {
            return;
        }
        try {
            await api.registerUsedResource(type, data);
            this.registeredResources.add(key);
        } catch (e) {
            this.log.debug(`Could not register ${type} ${JSON.stringify(data)}: ${(e as Error).message}`);
        }
    }

    /** The Bluetooth controller of the speakers, so that e.g. a BLE gateway does not take it */
    private async registerController(): Promise<void> {
        const controller = await this.bluetooth.currentController();
        const hci =
            controller?.hci || (await this.bluetooth.listControllers()).find(c => c.mac === controller?.mac)?.hci;
        if (hci) {
            await this.registerResource('bluetooth', { hci });
        }
    }

    // ---------------- unload ----------------

    private onUnload(callback: () => void): void {
        this.unloading = true;
        // the adapter starts no timers any more, but the cleanup needs them (kill a process that does not end)
        releaseAdapterTimers();
        const done = (): void => {
            try {
                callback();
            } catch {
                // ignore
            }
        };
        const timeout = startTimeout(done, 4000);
        void (async () => {
            try {
                if (this.pollTimer) {
                    this.clearInterval(this.pollTimer);
                }
                if (this.reconnectTimer) {
                    this.clearInterval(this.reconnectTimer);
                }
                for (const session of new Set(this.urlSessions.values())) {
                    session.stop();
                }
                this.urlSessions.clear();
                await Promise.all([...this.speakers.values()].map(s => s.destroy().catch(() => undefined)));
                this.speakers.clear();
                if (this.mdns) {
                    await this.mdns.shutdown().catch(() => undefined);
                    this.mdns = null;
                }
                if (this.persistTimer) {
                    this.clearTimeout(this.persistTimer);
                    await this.writeSendspinState();
                }
            } finally {
                stopTimeout(timeout);
                done();
            }
        })();
    }
}

if (require.main !== module) {
    module.exports = (options: Partial<utils.AdapterOptions> | undefined) => new BluetoothPlayer(options);
} else {
    (() => new BluetoothPlayer())();
}
