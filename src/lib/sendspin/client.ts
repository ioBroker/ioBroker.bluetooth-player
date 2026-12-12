/**
 * Sendspin player client (protocol 1.0, "player@v1" + "controller@v1" + "metadata@v1").
 *
 * Sendspin is the open multi-room protocol of the Open Home Foundation that Music Assistant uses to
 * stream to its own players (ESPHome speakers, Third Reality speakers, ...). This client runs in the
 * "server initiated" mode: it advertises `_sendspin._tcp` via mDNS, listens for WebSocket connections
 * on `ws://<host>:<port>/sendspin`, and the Music Assistant server connects to it.
 *
 * Wire summary:
 *  - cleartext:  client/init -> server/init -> noise/handshake (msg 1) -> noise/handshake (msg 2)
 *  - encrypted (Noise KKpsk2): server/hello -> client/hello -> server/activate -> ...
 *    every WebSocket frame is a binary Noise transport message, the first plaintext byte is the
 *    message type (0 = JSON, 1 = fragment, 4 = player audio chunk).
 */
import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import http from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket } from 'ws';

import {
    type CipherState,
    MAX_TRANSPORT_PLAINTEXT,
    NOISE_SUITE,
    NoiseKKpsk2Responder,
    X25519KeyPair,
    b64urlDecode,
    b64urlEncode,
    sha256,
} from './noise';
import { SendspinTimeFilter } from './timeFilter';
import { startTimeout, stopTimeout, startInterval, stopInterval, type Timer } from '../timers';
import type {
    Logger,
    SendspinAudioChunk,
    SendspinAudioFormat,
    SendspinControllerCommand,
    SendspinControllerState,
    SendspinGroupInfo,
    SendspinMetadata,
    SendspinPairingRecord,
    SendspinPersistedState,
} from './types';

export const SENDSPIN_DEFAULT_PORT = 8928;
export const SENDSPIN_DEFAULT_PATH = '/sendspin';
const PROTOCOL_VERSION = 1;

const SENTINEL_PSK = sha256(Buffer.from('sendspin-sentinel-psk-v1', 'ascii'));
const PSK_ID_LABEL = Buffer.from('sendspin-psk-id-v1', 'ascii');

export function pskIdFor(psk: Buffer): string {
    return b64urlEncode(sha256(PSK_ID_LABEL, psk));
}
const SENTINEL_PSK_ID = pskIdFor(SENTINEL_PSK);

const MSG_JSON = 0;
const MSG_FRAGMENT = 1;
const MSG_PLAYER_AUDIO = 4;
const FRAGMENT_FLAG_LAST = 0x01;
const FRAGMENT_FLAG_FIRST = 0x02;
const FRAGMENT_FLAGS_RESERVED = 0xfc;
const MAX_REASSEMBLED_BYTES = 16 * 1024 * 1024;
const PLAYER_AUDIO_HEADER_SIZE = 13;

const HANDSHAKE_TIMEOUT_MS = 30_000;
const PING_INTERVAL_MS = 20_000;
const PAIRING_TIMEOUT_MS = 30_000;

const PLAYER_ROLE = 'player@v1';
const CONTROLLER_ROLE = 'controller@v1';
const METADATA_ROLE = 'metadata@v1';
const SUPPORTED_ROLES = [PLAYER_ROLE, CONTROLLER_ROLE, METADATA_ROLE];
const PLAYER_COMMANDS = ['volume', 'mute', 'set_output_delay'];
const KNOWN_ACTIVITIES = ['playback', 'pairing'];

type PskCategory = 'lt' | 'pr' | 'sn';

type GoodbyeReason =
    | 'another_server'
    | 'shutdown'
    | 'restart'
    | 'user_request'
    | 'unauthorized'
    | 'pairing_required'
    | 'concurrent_attempt'
    | 'unpaired';

/** Monotonic clock in microseconds - the "client clock" of the protocol. */
export function nowUs(): number {
    return Number(process.hrtime.bigint() / 1000n);
}

/** Truncate a string to at most `maxBytes` UTF-8 bytes without splitting a character. */
function truncateUtf8(text: string, maxBytes: number): string {
    let result = text;
    while (Buffer.byteLength(result, 'utf8') > maxBytes) {
        result = Array.from(result).slice(0, -1).join('');
    }
    return result;
}

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(data: Buffer): string {
    let out = '';
    let bits = 0;
    let value = 0;
    for (const byte of data) {
        value = (value << 8) | byte;
        bits += 8;
        while (bits >= 5) {
            out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
            bits -= 5;
        }
        value &= (1 << bits) - 1;
    }
    if (bits > 0) {
        out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
    }
    return out;
}

/** Encodes the version-0 Sendspin pairing token: "SP:0" + base32(client public key + pairing PSK), '2' written as '9'. */
export function encodePairingToken(clientPublicKey: Buffer, pairingPsk: Buffer): string {
    return `SP:0${base32Encode(Buffer.concat([clientPublicKey, pairingPsk])).replace(/2/g, '9')}`;
}

interface JsonMessage {
    type: string;
    payload: Record<string, any>;
}

export interface SendspinClientOptions {
    /** Friendly name shown in Music Assistant */
    name: string;
    port: number;
    path?: string;
    bindAddress?: string;
    /** mDNS responder (`@homebridge/ciao`), null = do not advertise */
    mdnsResponder: MdnsResponderLike | null;
    persisted: SendspinPersistedState;
    persist: (state: SendspinPersistedState) => void;
    log: Logger;
    /** Supported formats in priority order */
    supportedFormats?: SendspinAudioFormat[];
    /** Max bytes of outstanding audio */
    bufferCapacity?: number;
    /** Startup lead time the player needs (opening the audio output, waking the Bluetooth sink) */
    requiredLeadTimeMs?: number;
    /** Ongoing buffer the player wants to have */
    minBufferMs?: number;
    softwareVersion?: string;
    productName?: string;
}

/** The subset of the `@homebridge/ciao` API used here. */
export interface MdnsResponderLike {
    createService(options: { name: string; type: string; port: number; txt?: Record<string, string> }): MdnsServiceLike;
}
export interface MdnsServiceLike {
    advertise(): Promise<void>;
    end(): Promise<void>;
    destroy(): Promise<void>;
}

export interface SendspinClientEvents {
    connected: [serverName: string, serverId: string];
    disconnected: [];
    'stream-start': [format: SendspinAudioFormat];
    'stream-clear': [fromClientTimeUs: number | undefined];
    'stream-end': [];
    audio: [chunk: SendspinAudioChunk];
    volume: [volume: number];
    mute: [muted: boolean];
    'output-delay': [ms: number];
    metadata: [metadata: SendspinMetadata];
    group: [group: SendspinGroupInfo];
    controller: [state: SendspinControllerState];
    paired: [record: SendspinPairingRecord];
}

export class SendspinClient extends EventEmitter<SendspinClientEvents> {
    readonly options: Required<Omit<SendspinClientOptions, 'mdnsResponder' | 'bindAddress'>> &
        Pick<SendspinClientOptions, 'mdnsResponder' | 'bindAddress'>;
    readonly identity: X25519KeyPair;
    readonly clientId: string;
    private readonly pairingPsk: Buffer;
    readonly pairingPskId: string;
    private state: SendspinPersistedState;
    private server: http.Server | null = null;
    private wss: WebSocketServer | null = null;
    private mdnsService: MdnsServiceLike | null = null;
    private readonly connections = new Set<SendspinConnection>();
    private active: SendspinConnection | null = null;
    private available = true;
    private stopped = false;
    readonly log: Logger;

    constructor(options: SendspinClientOptions) {
        super();
        this.options = {
            path: SENDSPIN_DEFAULT_PATH,
            supportedFormats: [
                { codec: 'pcm', sampleRate: 48000, channels: 2, bitDepth: 16 },
                { codec: 'pcm', sampleRate: 44100, channels: 2, bitDepth: 16 },
            ],
            bufferCapacity: 1_500_000,
            requiredLeadTimeMs: 1000,
            minBufferMs: 300,
            softwareVersion: '0.0.0',
            productName: 'ioBroker Bluetooth Player',
            ...options,
        };
        this.log = options.log;
        this.state = { ...options.persisted };
        let dirty = false;
        if (!this.state.privateKey) {
            this.state.privateKey = b64urlEncode(X25519KeyPair.generate().privateKey);
            dirty = true;
        }
        if (!this.state.pairingPsk) {
            this.state.pairingPsk = b64urlEncode(crypto.randomBytes(32));
            dirty = true;
        }
        this.identity = X25519KeyPair.fromPrivateKey(b64urlDecode(this.state.privateKey));
        this.clientId = b64urlEncode(this.identity.publicKey);
        this.pairingPsk = b64urlDecode(this.state.pairingPsk);
        this.pairingPskId = pskIdFor(this.pairingPsk);
        if (dirty) {
            this.save();
        }
    }

    /** Pairing token the user can enter in Music Assistant to pair this player permanently. */
    get pairingToken(): string {
        return encodePairingToken(this.identity.publicKey, this.pairingPsk);
    }

    get volume(): number {
        return this.state.volume ?? 50;
    }

    get muted(): boolean {
        return !!this.state.muted;
    }

    get outputDelayMs(): number {
        return this.state.outputDelayMs ?? 0;
    }

    get isAvailable(): boolean {
        return this.available;
    }

    /** True if a Sendspin server (Music Assistant) is connected and has activated this player */
    get isConnected(): boolean {
        return !!this.active?.isOpen;
    }

    get serverName(): string {
        return this.active?.serverName || '';
    }

    get records(): SendspinPairingRecord[] {
        return this.state.records || [];
    }

    async start(): Promise<void> {
        this.stopped = false;
        const server = http.createServer((_req, res) => {
            res.writeHead(404);
            res.end();
        });
        const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 4 * 1024 * 1024 });
        server.on('upgrade', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
            const path = (req.url || '').split('?')[0];
            if (path !== this.options.path) {
                socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
                socket.destroy();
                return;
            }
            // Spec: a client must reject WebSocket upgrades carrying an Origin header (browsers)
            if (req.headers.origin) {
                socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
                socket.destroy();
                return;
            }
            wss.handleUpgrade(req, socket, head, ws => {
                const remote = `${req.socket.remoteAddress}:${req.socket.remotePort}`;
                const connection = new SendspinConnection(this, ws, remote);
                this.connections.add(connection);
                connection.begin();
            });
        });
        this.server = server;
        this.wss = wss;
        await new Promise<void>((resolve, reject) => {
            const onError = (err: Error): void => reject(err);
            server.once('error', onError);
            server.listen(this.options.port, this.options.bindAddress || undefined, () => {
                server.off('error', onError);
                server.on('error', err => this.log.error(`Sendspin listener error: ${err.message}`));
                resolve();
            });
        });
        this.log.info(
            `Sendspin player "${this.options.name}" listening on port ${this.options.port}${this.options.path}`,
        );
        if (this.options.mdnsResponder) {
            try {
                this.mdnsService = this.options.mdnsResponder.createService({
                    name: truncateUtf8(this.options.name, 63),
                    type: 'sendspin',
                    port: this.options.port,
                    txt: { path: this.options.path, name: truncateUtf8(this.options.name, 64) },
                });
                await this.mdnsService.advertise();
                this.log.debug(`mDNS: advertising _sendspin._tcp "${this.options.name}" on ${this.options.port}`);
            } catch (e) {
                this.log.warn(`Could not advertise Sendspin player via mDNS: ${(e as Error).message}`);
            }
        }
    }

    async stop(): Promise<void> {
        this.stopped = true;
        for (const connection of this.connections) {
            connection.goodbye('shutdown');
        }
        this.connections.clear();
        this.setActive(null);
        if (this.mdnsService) {
            try {
                await this.mdnsService.end();
                await this.mdnsService.destroy();
            } catch {
                // ignore
            }
            this.mdnsService = null;
        }
        this.wss?.close();
        this.wss = null;
        if (this.server) {
            const server = this.server;
            this.server = null;
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    }

    /** false = the speaker is used by another source (URL, AirPlay): MA stops streaming to it. */
    setAvailable(available: boolean): void {
        if (this.available === available) {
            return;
        }
        this.available = available;
        this.active?.sendState();
    }

    /** Local volume change (e.g. from ioBroker) - reported to the server */
    setVolume(volume: number): void {
        const v = Math.max(0, Math.min(100, Math.round(volume)));
        if (v === this.state.volume) {
            return;
        }
        this.state.volume = v;
        this.save();
        this.active?.sendState();
    }

    setMuted(muted: boolean): void {
        if (!!this.state.muted === muted) {
            return;
        }
        this.state.muted = muted;
        this.save();
        this.active?.sendState();
    }

    setOutputDelay(ms: number): void {
        const v = Math.max(0, Math.min(5000, Math.round(ms)));
        if (v === this.state.outputDelayMs) {
            return;
        }
        this.state.outputDelayMs = v;
        this.save();
        this.active?.sendState();
    }

    /** Sends a controller command (play, pause, next, ...) for the group this player is in. */
    sendCommand(command: SendspinControllerCommand): boolean {
        return !!this.active?.sendControllerCommand(command);
    }

    /** Removes all pairings (the server has to pair again or use guest access) */
    clearPairings(): void {
        this.state.records = [];
        this.save();
    }

    // ---- internal API for SendspinConnection ----

    save(): void {
        try {
            this.options.persist({ ...this.state, records: [...(this.state.records || [])] });
        } catch (e) {
            this.log.warn(`Could not persist the Sendspin state: ${(e as Error).message}`);
        }
    }

    resolvePsk(
        pskId: string,
        category: string,
        serverId: string,
    ): { psk: Buffer; category: PskCategory; record?: SendspinPairingRecord } | null {
        if (category === 'sn') {
            return pskId === SENTINEL_PSK_ID ? { psk: SENTINEL_PSK, category: 'sn' } : null;
        }
        if (category === 'lt') {
            const record = this.records.find(r => r.pskId === pskId);
            if (!record) {
                return null;
            }
            if (record.serverId !== serverId) {
                throw new Error(`PSK bound to server ${record.serverId}, but connected to ${serverId}`);
            }
            return { psk: b64urlDecode(record.psk), category: 'lt', record };
        }
        if (category === 'pr') {
            return pskId === this.pairingPskId ? { psk: this.pairingPsk, category: 'pr' } : null;
        }
        throw new Error(`Unknown psk_category ${category}`);
    }

    sentinelPsk(): { psk: Buffer; category: PskCategory } {
        return { psk: SENTINEL_PSK, category: 'sn' };
    }

    storePairing(record: SendspinPairingRecord): void {
        const records = this.records.filter(r => r.serverId !== record.serverId);
        records.push(record);
        // Keep the store bounded
        this.state.records = records.slice(-8);
        this.save();
        this.emit('paired', record);
    }

    removePairing(serverId: string): void {
        this.state.records = this.records.filter(r => r.serverId !== serverId);
        this.save();
    }

    applyServerVolume(volume: number): void {
        this.state.volume = Math.max(0, Math.min(100, Math.round(volume)));
        this.save();
        this.emit('volume', this.state.volume);
    }

    applyServerMute(muted: boolean): void {
        this.state.muted = muted;
        this.save();
        this.emit('mute', muted);
    }

    applyServerOutputDelay(ms: number): void {
        this.state.outputDelayMs = Math.max(0, Math.min(5000, Math.round(ms)));
        this.save();
        this.emit('output-delay', this.state.outputDelayMs);
    }

    isActive(connection: SendspinConnection): boolean {
        return this.active === connection;
    }

    /** Admission policy for multiple servers: playback > pairing > nothing; equal rank: the newer one wins. */
    admit(connection: SendspinConnection): boolean {
        if (this.stopped) {
            return false;
        }
        const current = this.active;
        if (!current || !current.isOpen || current === connection) {
            this.setActive(connection);
            return true;
        }
        const rank = (c: SendspinConnection): number =>
            c.activities.includes('playback') ? 2 : c.activities.includes('pairing') ? 1 : 0;
        const incomingRank = rank(connection);
        const currentRank = rank(current);
        if (current.pairingInProgress && incomingRank >= 1) {
            return false;
        }
        let admit: boolean;
        if (incomingRank !== currentRank) {
            admit = incomingRank > currentRank;
        } else if (incomingRank === 0) {
            admit =
                connection.serverId === this.state.lastPlaybackServerId &&
                current.serverId !== this.state.lastPlaybackServerId;
        } else {
            admit = true;
        }
        if (current.serverId === connection.serverId) {
            // A reconnect of the same server replaces the (probably dead) old connection
            admit = true;
        }
        if (admit) {
            current.goodbye('another_server');
            this.setActive(connection);
        }
        return admit;
    }

    rememberPlaybackServer(serverId: string): void {
        if (this.state.lastPlaybackServerId !== serverId) {
            this.state.lastPlaybackServerId = serverId;
            this.save();
        }
    }

    connectionClosed(connection: SendspinConnection): void {
        this.connections.delete(connection);
        if (this.active === connection) {
            this.setActive(null);
        }
    }

    private setActive(connection: SendspinConnection | null): void {
        const previous = this.active;
        if (previous === connection) {
            return;
        }
        this.active = connection;
        if (previous) {
            if (previous.streamActive) {
                previous.streamActive = false;
                this.emit('stream-end');
            }
            if (!connection) {
                this.emit('disconnected');
            }
        }
        if (connection) {
            this.emit('connected', connection.serverName, connection.serverId);
        }
    }
}

type Phase = 'init' | 'handshake' | 'hello' | 'activate' | 'active' | 'closed';

class SendspinConnection {
    private phase: Phase = 'init';
    private clientInitText = Buffer.alloc(0);
    serverId = '';
    private serverStatic: Buffer | null = null;
    serverName = '';
    private responder: NoiseKKpsk2Responder | null = null;
    private sendCipher: CipherState | null = null;
    private receiveCipher: CipherState | null = null;
    private handshakeHash: Buffer | null = null;
    private pskCategory: PskCategory = 'sn';
    private credentialMismatch = false;
    activities: string[] = [];
    private activeRoles: string[] = [];
    private admitted = false;
    private readonly timeFilter = new SendspinTimeFilter();
    private timeTimer: Timer | null = null;
    private stateSent = false;
    private format: SendspinAudioFormat | null = null;
    streamActive = false;
    private reassembly: { type: number; parts: Buffer[]; size: number } | null = null;
    private handshakeTimer: Timer | null = null;
    private pingTimer: Timer | null = null;
    private alive = true;
    private pairingIndex = 0;
    private pairing: { psk: Buffer; timer: Timer } | null = null;
    private readonly log: Logger;

    constructor(
        private readonly client: SendspinClient,
        private readonly ws: WebSocket,
        private readonly remote: string,
    ) {
        this.log = client.log;
    }

    get isOpen(): boolean {
        return this.phase === 'active' && this.ws.readyState === WebSocket.OPEN;
    }

    get pairingInProgress(): boolean {
        return !!this.pairing;
    }

    private get playerActive(): boolean {
        return (
            this.phase === 'active' && this.activities.includes('playback') && this.activeRoles.includes(PLAYER_ROLE)
        );
    }

    begin(): void {
        this.log.debug(`Sendspin: incoming connection from ${this.remote}`);
        this.ws.on('message', (data: Buffer, isBinary: boolean) => {
            const receivedUs = nowUs();
            try {
                this.onFrame(Buffer.isBuffer(data) ? data : Buffer.from(data), isBinary, receivedUs);
            } catch (e) {
                this.log.debug(`Sendspin: closing connection from ${this.remote}: ${(e as Error).message}`);
                this.close();
            }
        });
        this.ws.on('close', () => this.onClosed());
        this.ws.on('error', err => this.log.debug(`Sendspin: WebSocket error from ${this.remote}: ${err.message}`));
        this.ws.on('pong', () => (this.alive = true));
        this.pingTimer = startInterval(() => {
            if (!this.alive) {
                this.log.debug(`Sendspin: no pong from ${this.remote}, dropping the connection`);
                this.ws.terminate();
                return;
            }
            this.alive = false;
            try {
                this.ws.ping();
            } catch {
                // ignore
            }
        }, PING_INTERVAL_MS);

        const init = {
            type: 'client/init',
            payload: { client_id: this.client.clientId, version: PROTOCOL_VERSION, suite: NOISE_SUITE },
        };
        this.clientInitText = Buffer.from(JSON.stringify(init), 'utf8');
        this.ws.send(this.clientInitText, { binary: false });
        this.armHandshakeTimer('server/init');
    }

    private armHandshakeTimer(what: string): void {
        this.clearHandshakeTimer();
        this.handshakeTimer = startTimeout(() => {
            this.log.debug(`Sendspin: timed out awaiting ${what} from ${this.remote}`);
            this.close();
        }, HANDSHAKE_TIMEOUT_MS);
    }

    private clearHandshakeTimer(): void {
        if (this.handshakeTimer) {
            stopTimeout(this.handshakeTimer);
            this.handshakeTimer = null;
        }
    }

    private onFrame(data: Buffer, isBinary: boolean, receivedUs: number): void {
        if (this.phase === 'closed') {
            return;
        }
        if (this.phase === 'init' || this.phase === 'handshake') {
            if (isBinary) {
                throw new Error('binary frame during the cleartext handshake');
            }
            if (this.phase === 'init') {
                this.onServerInit(data);
            } else {
                this.onHandshakeMessage1(data);
            }
            return;
        }
        // Transport mode: only binary Noise messages
        if (!isBinary) {
            throw new Error('text frame after the Noise handshake');
        }
        const plaintext = this.receiveCipher!.decrypt(data);
        if (!plaintext.length) {
            throw new Error('empty plaintext');
        }
        const type = plaintext[0];
        if (type === MSG_FRAGMENT) {
            this.onFragment(plaintext, receivedUs);
            return;
        }
        if (this.reassembly) {
            throw new Error('non-fragment frame while a fragmented message is in flight');
        }
        this.dispatch(plaintext, receivedUs);
    }

    private onFragment(plaintext: Buffer, receivedUs: number): void {
        if (plaintext.length < 2) {
            throw new Error('fragment without flags');
        }
        const flags = plaintext[1];
        if (flags & FRAGMENT_FLAGS_RESERVED) {
            throw new Error('fragment with reserved flags');
        }
        let data: Buffer;
        if (flags & FRAGMENT_FLAG_FIRST) {
            if (this.reassembly || plaintext.length < 3 || plaintext[2] === MSG_FRAGMENT) {
                throw new Error('malformed first fragment');
            }
            this.reassembly = { type: plaintext[2], parts: [], size: 0 };
            data = plaintext.subarray(3);
        } else {
            if (!this.reassembly) {
                throw new Error('continuation fragment without a first fragment');
            }
            data = plaintext.subarray(2);
        }
        this.reassembly.parts.push(data);
        this.reassembly.size += data.length;
        if (this.reassembly.size > MAX_REASSEMBLED_BYTES) {
            throw new Error('fragmented message too large');
        }
        if (flags & FRAGMENT_FLAG_LAST) {
            const { type, parts } = this.reassembly;
            this.reassembly = null;
            this.dispatch(Buffer.concat([Buffer.from([type]), ...parts]), receivedUs);
        }
    }

    private dispatch(plaintext: Buffer, receivedUs: number): void {
        const type = plaintext[0];
        if (type === MSG_JSON) {
            const text = plaintext.subarray(1).toString('utf8');
            let message: JsonMessage;
            try {
                const parsed = JSON.parse(text);
                if (!parsed || typeof parsed !== 'object' || typeof parsed.type !== 'string') {
                    throw new Error('not a typed object');
                }
                message = {
                    type: parsed.type,
                    payload: parsed.payload && typeof parsed.payload === 'object' ? parsed.payload : {},
                };
            } catch (e) {
                throw new Error(`malformed JSON message: ${(e as Error).message}`);
            }
            this.onJson(message, receivedUs);
        } else if (type === MSG_PLAYER_AUDIO) {
            this.onAudio(plaintext);
        }
        // Unknown binary types are ignored (spec)
    }

    // ---- cleartext handshake ----

    private onServerInit(raw: Buffer): void {
        const message = JSON.parse(raw.toString('utf8'));
        if (message?.type === 'server/error') {
            this.log.warn(`Sendspin server ${this.remote} rejected the connection: ${message.payload?.reason}`);
            this.close();
            return;
        }
        if (message?.type !== 'server/init') {
            throw new Error(`expected server/init, got ${message?.type}`);
        }
        const payload = message.payload || {};
        if (payload.version !== PROTOCOL_VERSION) {
            throw new Error(`unsupported protocol version ${payload.version}`);
        }
        const serverId = payload.server_id;
        if (typeof serverId !== 'string' || serverId.length !== 43) {
            throw new Error('invalid server_id');
        }
        const serverStatic = b64urlDecode(serverId);
        if (serverStatic.length !== 32) {
            throw new Error('invalid server_id');
        }
        this.serverId = serverId;
        this.serverStatic = serverStatic;
        // The prologue binds the cleartext init messages exactly as they were sent
        const prologue = Buffer.concat([this.clientInitText, raw]);
        this.responder = new NoiseKKpsk2Responder(this.client.identity, serverStatic, prologue);
        this.phase = 'handshake';
        this.armHandshakeTimer('Noise message 1');
    }

    private onHandshakeMessage1(raw: Buffer): void {
        const message = JSON.parse(raw.toString('utf8'));
        if (message?.type !== 'noise/handshake' || typeof message.payload?.data !== 'string') {
            throw new Error(`expected noise/handshake, got ${message?.type}`);
        }
        const { transport, psk } = this.respondToMessage1(this.responder!, message.payload.data, text =>
            this.ws.send(Buffer.from(text, 'utf8'), { binary: false }),
        );
        this.sendCipher = transport.send;
        this.receiveCipher = transport.receive;
        this.handshakeHash = transport.handshakeHash;
        this.pskCategory = psk.category;
        this.responder = null;
        this.phase = 'hello';
        this.armHandshakeTimer('server/hello');
        this.log.debug(
            `Sendspin: Noise handshake with ${this.remote} done (${psk.category === 'lt' ? 'paired' : psk.category === 'pr' ? 'pairing' : 'unpaired'})`,
        );
    }

    /** Reads Noise message 1, resolves the PSK it names and sends message 2 via `send`. */
    private respondToMessage1(
        responder: NoiseKKpsk2Responder,
        data: string,
        send: (text: string) => void,
    ): {
        transport: { send: CipherState; receive: CipherState; handshakeHash: Buffer };
        psk: { psk: Buffer; category: PskCategory };
    } {
        // throws on an authentication failure -> connection is closed silently
        const payload1 = JSON.parse(responder.readMessage1(b64urlDecode(data)).toString('utf8'));
        const pskId = payload1?.psk_id;
        const category = payload1?.psk_category;
        if (typeof pskId !== 'string' || typeof category !== 'string') {
            throw new Error('malformed Noise message 1 payload');
        }
        let psk = this.client.resolvePsk(pskId, category, this.serverId);
        this.credentialMismatch = false;
        if (!psk) {
            // The server references a credential this client does not hold (lost / never had): continue
            // under the Sentinel so that the server can offer guest access or a new pairing
            this.log.debug(`Sendspin: unknown ${category} credential from ${this.remote}, using the Sentinel PSK`);
            psk = this.client.sentinelPsk();
            this.credentialMismatch = true;
        }
        const { message, transport } = responder.writeMessage2(psk.psk, Buffer.from('{}', 'utf8'));
        send(JSON.stringify({ type: 'noise/handshake', payload: { data: b64urlEncode(message) } }));
        return { transport, psk };
    }

    // ---- encrypted messages ----

    private sendPlaintext(plaintext: Buffer): void {
        if (!this.sendCipher || this.ws.readyState !== WebSocket.OPEN) {
            return;
        }
        if (plaintext.length <= MAX_TRANSPORT_PLAINTEXT) {
            this.ws.send(this.sendCipher.encrypt(plaintext), { binary: true });
            return;
        }
        const type = plaintext[0];
        const data = plaintext.subarray(1);
        const firstCap = MAX_TRANSPORT_PLAINTEXT - 3;
        const contCap = MAX_TRANSPORT_PLAINTEXT - 2;
        let offset = 0;
        let first = true;
        while (offset < data.length) {
            const cap = first ? firstCap : contCap;
            const part = data.subarray(offset, offset + cap);
            offset += part.length;
            const last = offset >= data.length;
            const flags = (first ? FRAGMENT_FLAG_FIRST : 0) | (last ? FRAGMENT_FLAG_LAST : 0);
            const header = first ? Buffer.from([MSG_FRAGMENT, flags, type]) : Buffer.from([MSG_FRAGMENT, flags]);
            this.ws.send(this.sendCipher.encrypt(Buffer.concat([header, part])), { binary: true });
            first = false;
        }
    }

    private sendJson(type: string, payload: Record<string, unknown>): void {
        this.sendPlaintext(Buffer.concat([Buffer.from([MSG_JSON]), Buffer.from(JSON.stringify({ type, payload }))]));
    }

    private onJson(message: JsonMessage, receivedUs: number): void {
        const { type, payload } = message;
        // every message (but the frequent clock sync) at the log level "silly" of the instance
        if (this.log.level === 'silly' && type !== 'server/time') {
            this.log.debug(`Sendspin <- ${type} ${JSON.stringify(payload)}`);
        }
        if (this.phase === 'hello') {
            if (type !== 'server/hello') {
                throw new Error(`expected server/hello, got ${type}`);
            }
            this.serverName = typeof payload.name === 'string' ? payload.name : 'Sendspin server';
            this.sendHello();
            this.phase = 'activate';
            this.armHandshakeTimer('server/activate');
            return;
        }
        if (this.phase === 'activate' && type !== 'server/activate' && type !== 'noise/handshake') {
            // nothing but server/activate is expected before the first activation
            this.log.debug(`Sendspin: ignoring ${type} before server/activate`);
            return;
        }
        switch (type) {
            case 'server/activate':
                this.onActivate(payload);
                break;
            case 'noise/handshake':
                this.onRehandshake(payload);
                break;
            case 'server/time':
                this.onServerTime(payload, receivedUs);
                break;
            case 'stream/start':
                this.onStreamStart(payload);
                break;
            case 'stream/clear':
                this.onStreamClear(payload);
                break;
            case 'stream/end':
                this.onStreamEnd(payload);
                break;
            case 'server/command':
                this.onServerCommand(payload);
                break;
            case 'server/state':
                this.onServerState(payload);
                break;
            case 'group/update':
                if (this.client.isActive(this)) {
                    this.client.emit('group', {
                        playbackState: payload.playback_state,
                        groupId: payload.group_id,
                        groupName: payload.group_name,
                    });
                }
                break;
            case 'server/unpair':
                this.onUnpair();
                break;
            case 'server/pair-finalize':
                this.onPairFinalize();
                break;
            case 'pair/abort':
                this.onPairAbort(payload);
                break;
            default:
                this.log.debug(`Sendspin: unhandled message ${type}`);
        }
    }

    private sendHello(): void {
        const opts = this.client.options;
        this.sendJson('client/hello', {
            name: truncateUtf8(opts.name, 64),
            supported_roles: SUPPORTED_ROLES,
            device_info: {
                product_name: truncateUtf8(opts.productName, 64),
                manufacturer: 'ioBroker',
                software_version: truncateUtf8(opts.softwareVersion, 64),
            },
            'player@v1_support': {
                supported_formats: opts.supportedFormats.map(f => ({
                    codec: f.codec,
                    channels: f.channels,
                    sample_rate: f.sampleRate,
                    bit_depth: f.bitDepth,
                })),
                buffer_capacity: opts.bufferCapacity,
            },
            supported_pair_methods: { pairing_psk: {} },
            unpaired_access: { enabled: true },
        });
    }

    private onActivate(payload: Record<string, any>): void {
        const activities: string[] = Array.isArray(payload.activities) ? payload.activities : [];
        if (activities.some(a => !KNOWN_ACTIVITIES.includes(a))) {
            this.log.warn(`Sendspin: server requested unknown activities ${activities.join(', ')}`);
            this.goodbye('unauthorized');
            return;
        }
        // Allowed activity sets: a long-term pairing allows playback, an unpaired session (guest access is
        // enabled) allows playback and pairing.
        const allowed = this.pskCategory === 'lt' ? ['playback'] : ['playback', 'pairing'];
        if (
            activities.some(a => !allowed.includes(a)) ||
            (this.credentialMismatch && activities.includes('playback'))
        ) {
            this.goodbye('unauthorized');
            return;
        }
        const wasPlayerActive = this.playerActive;
        this.activities = activities;
        if (Array.isArray(payload.active_roles)) {
            this.activeRoles = payload.active_roles.filter((r: unknown) => typeof r === 'string');
        } else {
            // active_roles persists across activations that omit it (e.g. activities: [] on stop), it is
            // only dropped when the connection is no longer playback-capable
            const playbackCapable = [...activities, 'playback'].every(a => allowed.includes(a));
            if (!playbackCapable) {
                this.activeRoles = [];
            }
        }
        const first = this.phase === 'activate';
        this.phase = 'active';
        this.clearHandshakeTimer();

        if (!this.admitted) {
            this.admitted = true;
            if (!this.client.admit(this)) {
                this.log.info(`Sendspin: ${this.serverName} not admitted, another server holds this player`);
                this.goodbye('another_server');
                return;
            }
            this.log.info(`Sendspin: connected to "${this.serverName}" (${this.remote})`);
        }
        if (first) {
            this.startTimeSync();
        }
        if (activities.includes('playback')) {
            this.client.rememberPlaybackServer(this.serverId);
        } else if (!first && activities.length === 0) {
            this.log.debug('Sendspin: server deactivated playback');
        }
        if (wasPlayerActive && !this.playerActive && this.streamActive) {
            this.streamActive = false;
            this.format = null;
            this.client.emit('stream-end');
        }
        if (!this.playerActive) {
            this.stateSent = false;
        }
        if (this.playerActive && (!wasPlayerActive || !this.stateSent) && this.timeFilter.sampleCount >= 1) {
            this.sendState();
        }
        if (activities.includes('pairing')) {
            this.startPairing(payload.pairing);
        }
    }

    // ---- Re-handshake (e.g. after pairing, onto the new long-term PSK) ----

    private onRehandshake(payload: Record<string, any>): void {
        if (!this.handshakeHash || !this.serverStatic || typeof payload.data !== 'string') {
            throw new Error('unexpected noise/handshake');
        }
        this.cancelPairing();
        const responder = new NoiseKKpsk2Responder(this.client.identity, this.serverStatic, this.handshakeHash);
        // message 2 still goes out under the old keys
        const { transport, psk } = this.respondToMessage1(responder, payload.data, text =>
            this.sendPlaintext(Buffer.concat([Buffer.from([MSG_JSON]), Buffer.from(text, 'utf8')])),
        );
        this.sendCipher = transport.send;
        this.receiveCipher = transport.receive;
        this.handshakeHash = transport.handshakeHash;
        this.pskCategory = psk.category;
        // The server follows with a new server/activate; the time filter survives a re-handshake
        this.log.debug(`Sendspin: re-handshake with ${this.serverName} done (${psk.category})`);
    }

    // ---- Pairing (Pairing PSK method) ----

    private startPairing(pairing: Record<string, any> | undefined): void {
        if (this.pairing) {
            return;
        }
        if (pairing?.method !== 'pairing_psk' || this.pskCategory !== 'pr') {
            this.sendJson('pair/abort', { reason: 'method_not_supported' });
            return;
        }
        this.pairingIndex++;
        const psk = crypto.randomBytes(32);
        this.pairing = {
            psk,
            timer: startTimeout(() => {
                this.log.warn('Sendspin: pairing timed out');
                this.pairing = null;
            }, PAIRING_TIMEOUT_MS),
        };
        this.sendJson('client/pair-init', { pairing_index: this.pairingIndex });
        this.sendJson('client/pair-finalize', { long_term_psk: b64urlEncode(psk) });
    }

    private onPairFinalize(): void {
        if (!this.pairing) {
            return;
        }
        const { psk } = this.pairing;
        this.cancelPairing();
        this.client.storePairing({
            serverId: this.serverId,
            psk: b64urlEncode(psk),
            pskId: pskIdFor(psk),
            serverName: this.serverName,
        });
        this.log.info(`Sendspin: paired with "${this.serverName}"`);
    }

    private onPairAbort(payload: Record<string, any>): void {
        if (this.pairing) {
            this.log.info(`Sendspin: pairing aborted by the server (${payload.reason})`);
        }
        this.cancelPairing();
    }

    private cancelPairing(): void {
        if (this.pairing) {
            stopTimeout(this.pairing.timer);
            this.pairing = null;
        }
    }

    private onUnpair(): void {
        if (this.pskCategory !== 'lt') {
            // A Sentinel session ignores server/unpair
            return;
        }
        this.client.removePairing(this.serverId);
        this.goodbye('unpaired');
    }

    // ---- Clock synchronisation ----

    private startTimeSync(): void {
        if (this.timeTimer) {
            return;
        }
        const tick = (): void => {
            if (this.phase !== 'active') {
                return;
            }
            this.sendJson('client/time', { client_transmitted: nowUs() });
            this.timeTimer = startTimeout(tick, this.timeSyncInterval());
        };
        tick();
    }

    private timeSyncInterval(): number {
        if (!this.timeFilter.isSynchronized) {
            return 200;
        }
        const error = this.timeFilter.error;
        if (error < 1000) {
            return 3000;
        }
        if (error < 2000) {
            return 1000;
        }
        if (error < 5000) {
            return 500;
        }
        return 200;
    }

    private onServerTime(payload: Record<string, any>, receivedUs: number): void {
        const t1 = Number(payload.client_transmitted);
        const t2 = Number(payload.server_received);
        const t3 = Number(payload.server_transmitted);
        if (![t1, t2, t3].every(Number.isFinite)) {
            return;
        }
        const t4 = receivedUs;
        const measurement = Math.trunc((t2 - t1 + (t3 - t4)) / 2);
        const maxError = Math.trunc((t4 - t1 - (t3 - t2)) / 2);
        const before = this.timeFilter.sampleCount;
        this.timeFilter.update(measurement, maxError, t4);
        if (before === 0 && this.timeFilter.sampleCount >= 1 && this.playerActive && !this.stateSent) {
            this.sendState();
        }
    }

    // ---- Player state ----

    sendState(): void {
        if (this.phase !== 'active') {
            return;
        }
        if (this.playerActive) {
            if (this.timeFilter.sampleCount < 1) {
                // the initial state goes out once the clock is synchronised
                return;
            }
            const opts = this.client.options;
            this.sendJson('client/state', {
                available: this.client.isAvailable,
                player: {
                    volume: this.client.volume,
                    muted: this.client.muted,
                    output_delay_ms: this.client.outputDelayMs,
                    required_lead_time_ms: Math.max(0, Math.round(opts.requiredLeadTimeMs)),
                    min_buffer_ms: Math.max(0, Math.min(5000, Math.round(opts.minBufferMs))),
                    supported_commands: PLAYER_COMMANDS,
                },
            });
            this.stateSent = true;
        } else if (this.activeRoles.length) {
            this.sendJson('client/state', { available: this.client.isAvailable });
        }
    }

    sendControllerCommand(command: SendspinControllerCommand): boolean {
        if (!this.isOpen || !this.activeRoles.includes(CONTROLLER_ROLE)) {
            return false;
        }
        this.sendJson('client/command', { controller: { command } });
        return true;
    }

    private onServerCommand(payload: Record<string, any>): void {
        const player = payload.player;
        if (!player || typeof player !== 'object' || !this.playerActive) {
            return;
        }
        switch (player.command) {
            case 'volume':
                if (typeof player.volume === 'number') {
                    this.client.applyServerVolume(player.volume);
                }
                break;
            case 'mute':
                if (typeof player.mute === 'boolean') {
                    this.client.applyServerMute(player.mute);
                }
                break;
            case 'set_output_delay':
                if (typeof player.output_delay_ms === 'number') {
                    this.client.applyServerOutputDelay(player.output_delay_ms);
                }
                break;
            default:
                return;
        }
        this.sendState();
    }

    private onServerState(payload: Record<string, any>): void {
        if (!this.client.isActive(this)) {
            return;
        }
        const metadata = payload.metadata;
        if (metadata && typeof metadata === 'object' && this.activeRoles.includes(METADATA_ROLE)) {
            const result: SendspinMetadata = {};
            const map: [keyof SendspinMetadata, string][] = [
                ['title', 'title'],
                ['artist', 'artist'],
                ['album', 'album'],
                ['albumArtist', 'album_artist'],
                ['artworkUrl', 'artwork_url'],
                ['year', 'year'],
                ['track', 'track'],
            ];
            for (const [key, wire] of map) {
                if (wire in metadata) {
                    (result as Record<string, unknown>)[key] = metadata[wire];
                }
            }
            if ('progress' in metadata) {
                const progress = metadata.progress;
                result.progressMs = progress ? progress.track_progress : null;
                result.durationMs = progress ? progress.track_duration : null;
                result.playbackSpeed = progress ? progress.playback_speed : null;
            }
            this.client.emit('metadata', result);
        }
        const controller = payload.controller;
        if (controller && typeof controller === 'object' && this.activeRoles.includes(CONTROLLER_ROLE)) {
            this.client.emit('controller', {
                supportedCommands: Array.isArray(controller.supported_commands) ? controller.supported_commands : [],
                volume: controller.volume,
                muted: controller.muted,
                repeat: controller.repeat,
                shuffle: controller.shuffle,
            });
        }
    }

    // ---- Audio streams ----

    private onStreamStart(payload: Record<string, any>): void {
        const player = payload.player;
        if (!player || typeof player !== 'object' || !this.playerActive || !this.client.isActive(this)) {
            return;
        }
        const format: SendspinAudioFormat = {
            codec: player.codec,
            sampleRate: Number(player.sample_rate),
            channels: Number(player.channels),
            bitDepth: Number(player.bit_depth),
        };
        if (format.codec !== 'pcm') {
            this.log.warn(`Sendspin: unsupported codec ${format.codec} offered by the server`);
            return;
        }
        this.format = format;
        this.streamActive = true;
        this.client.rememberPlaybackServer(this.serverId);
        this.log.debug(
            `Sendspin: stream started (${format.codec} ${format.sampleRate} Hz, ${format.channels} ch, ${format.bitDepth} bit)`,
        );
        this.client.emit('stream-start', format);
    }

    private onStreamClear(payload: Record<string, any>): void {
        const roles: string[] | undefined = Array.isArray(payload.roles) ? payload.roles : undefined;
        if ((roles && !roles.includes('player')) || !this.streamActive || !this.client.isActive(this)) {
            return;
        }
        const from = typeof payload.from_timestamp === 'number' ? payload.from_timestamp : undefined;
        this.client.emit('stream-clear', from === undefined ? undefined : this.timeFilter.computeClientTime(from));
    }

    private onStreamEnd(payload: Record<string, any>): void {
        const roles: string[] | undefined = Array.isArray(payload.roles) ? payload.roles : undefined;
        if ((roles && !roles.includes('player')) || !this.streamActive) {
            return;
        }
        this.streamActive = false;
        this.format = null;
        if (this.client.isActive(this)) {
            this.client.emit('stream-end');
        }
    }

    private onAudio(plaintext: Buffer): void {
        if (plaintext.length < PLAYER_AUDIO_HEADER_SIZE) {
            throw new Error('player audio chunk shorter than its header');
        }
        if (!this.playerActive || !this.streamActive || !this.format || !this.client.isActive(this)) {
            return;
        }
        const serverTimeUs = Number(plaintext.readBigInt64BE(1));
        this.client.emit('audio', {
            serverTimeUs,
            clientTimeUs: this.timeFilter.computeClientTime(serverTimeUs),
            data: plaintext.subarray(PLAYER_AUDIO_HEADER_SIZE),
            format: this.format,
        });
    }

    // ---- teardown ----

    goodbye(reason: GoodbyeReason): void {
        if (this.phase === 'closed') {
            return;
        }
        this.log.debug(`Sendspin: saying goodbye to ${this.serverName || this.remote} (${reason})`);
        if (this.sendCipher) {
            try {
                this.sendJson('client/goodbye', { reason });
            } catch {
                // ignore
            }
        }
        this.close();
    }

    close(): void {
        if (this.phase === 'closed') {
            return;
        }
        this.phase = 'closed';
        this.cleanup();
        try {
            this.ws.close();
        } catch {
            // ignore
        }
        // give the close handshake a moment, then make sure the socket is gone
        startTimeout(() => this.ws.terminate(), 2000, { unref: true });
        this.client.connectionClosed(this);
    }

    private onClosed(): void {
        if (this.phase !== 'closed') {
            this.log.debug(`Sendspin: connection from ${this.remote} closed`);
            this.phase = 'closed';
        }
        this.cleanup();
        this.client.connectionClosed(this);
    }

    private cleanup(): void {
        this.clearHandshakeTimer();
        this.cancelPairing();
        if (this.timeTimer) {
            stopTimeout(this.timeTimer);
            this.timeTimer = null;
        }
        if (this.pingTimer) {
            stopInterval(this.pingTimer);
            this.pingTimer = null;
        }
    }
}
