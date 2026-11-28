/**
 * One Bluetooth speaker: owns its audio output and decides which source plays on it.
 *
 * Sources: "url" (ffmpeg), "sendspin" (Music Assistant), "airplay" (shairport-sync) and "test"
 * (the test sound of the instance settings).
 * Only one source plays at a time - the source that started last wins. A Sendspin player that
 * loses the speaker reports `available: false`, so Music Assistant stops streaming to it.
 *
 * An announcement (e.g. a text of sayit) is no source: it plays over the source, which continues afterwards.
 * Meanwhile the URL playback waits (if it plays on this speaker only), Music Assistant and AirPlay go on
 * silently, so they continue in time. Announcements play one after another; a source that starts
 * meanwhile waits until they are over.
 */
import type { AirPlayReceiver } from './airplay';
import { AIRPLAY_FORMAT } from './airplay';
import { AudioSink, type OutputConfig, type PcmFormat, applyGain, sameFormat, volumeToGain } from './audioOutput';
import type { Bluetooth } from './bluetooth';
import { TimedPlayout } from './playout';
import type { SendspinClient } from './sendspin/client';
import type { Logger, SendspinGroupInfo, SendspinMetadata } from './sendspin/types';
import { TEST_FORMAT, testChime } from './testTone';
import { URL_FORMAT, UrlSource, type UrlTarget } from './urlSource';

export type SourceKind = 'url' | 'sendspin' | 'airplay' | 'test';

/** What an announcement plays */
export interface AnnouncementInput {
    /** Name for the log; the URL or file that ffmpeg reads if there is no data */
    url: string;
    /** The sound itself (e.g. read from the ioBroker file storage) */
    data?: Buffer;
    /** 0..100; undefined = the volume of the speaker */
    volume?: number;
    ffmpegPath: string;
}

/** An announcement that does not end is stopped after this time (ms) */
const ANNOUNCEMENT_MAX_MS = 5 * 60_000;

export interface SpeakerSettings {
    mac: string;
    name: string;
    keepConnected: boolean;
    /** Seconds the audio output stays open after playback stopped */
    idleTimeout: number;
    /** Output delay used for Sendspin until Music Assistant sets one (ms) */
    outputDelay: number;
}

export interface SpeakerStatus {
    btName: string;
    connected: boolean;
    paired: boolean;
    source: SourceKind | 'announcement' | 'none';
    state: 'idle' | 'connecting' | 'playing' | 'error';
    error: string;
    volume: number;
    muted: boolean;
    title: string;
    artist: string;
    album: string;
    cover: string;
    sendspinConnected: boolean;
    sendspinServer: string;
    sendspinGroup: string;
    outputDelay: number;
}

export interface SpeakerHooks {
    /** Called with every status change (only the changed fields) */
    onStatus(id: string, changes: Partial<SpeakerStatus>): void;
    /** The URL playback lost this speaker to another source */
    onUrlPreempted(id: string): void;
    /** True if the URL playback of this speaker plays on other speakers too */
    isUrlShared(id: string): boolean;
}

const AIRPLAY_PREBUFFER_MAX = 44100 * 4 * 2; // 2 s
const MAX_PENDING_SECONDS = 2;

const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

export class Speaker implements UrlTarget {
    readonly id: string;
    private owner: SourceKind | null = null;
    private sink: AudioSink | null = null;
    private sinkPromise: Promise<AudioSink | null> | null = null;
    private idleTimer: NodeJS.Timeout | null = null;
    private reopenTimer: NodeJS.Timeout | null = null;
    private gain = 1;
    private playout: TimedPlayout | null = null;
    private airplayBuffer: Buffer[] = [];
    private airplayBuffered = 0;
    private connecting: Promise<boolean> | null = null;
    private readonly status: SpeakerStatus;
    private destroyed = false;
    /** An announcement plays: the sources do not write to the output */
    private announcing = false;
    /** Resolves when the running announcement is over */
    private announcementEnd: Promise<void> | null = null;
    /** Resolves when all queued announcements are over */
    private announcementQueue: Promise<unknown> = Promise.resolve();
    private queuedAnnouncements = 0;
    /** Increased by stop(): the queued announcements are dropped */
    private announcementGeneration = 0;
    /** Stops the running announcement */
    private abortAnnouncement: ((reason: string) => void) | null = null;
    /** PCM of the URL playback, which came when the announcement started */
    private heldUrlPcm: Buffer[] = [];

    sendspin: SendspinClient | null = null;
    airplay: AirPlayReceiver | null = null;

    constructor(
        readonly settings: SpeakerSettings,
        private readonly output: OutputConfig,
        private readonly bluetooth: Bluetooth,
        private readonly hooks: SpeakerHooks,
        private readonly log: Logger,
    ) {
        this.id = settings.mac.replace(/:/g, '');
        this.status = {
            btName: settings.name,
            connected: false,
            paired: false,
            source: 'none',
            state: 'idle',
            error: '',
            volume: 50,
            muted: false,
            title: '',
            artist: '',
            album: '',
            cover: '',
            sendspinConnected: false,
            sendspinServer: '',
            sendspinGroup: '',
            outputDelay: settings.outputDelay,
        };
        this.gain = volumeToGain(this.status.volume, this.status.muted);
    }

    get mac(): string {
        return this.settings.mac;
    }

    get name(): string {
        return this.settings.name;
    }

    get currentSource(): SourceKind | null {
        return this.owner;
    }

    get isConnected(): boolean {
        return this.status.connected;
    }

    get volume(): number {
        return this.status.volume;
    }

    get muted(): boolean {
        return this.status.muted;
    }

    private update(changes: Partial<SpeakerStatus>): void {
        const diff: Partial<SpeakerStatus> = {};
        for (const [key, value] of Object.entries(changes) as [keyof SpeakerStatus, never][]) {
            if (this.status[key] !== value) {
                (this.status as unknown as Record<string, unknown>)[key] = value;
                (diff as Record<string, unknown>)[key] = value;
            }
        }
        if (Object.keys(diff).length) {
            this.hooks.onStatus(this.id, diff);
        }
    }

    // ---------------- volume ----------------

    /** Restores volume/mute from the ioBroker states at start-up */
    initVolume(volume: number, muted: boolean): void {
        this.status.volume = Math.max(0, Math.min(100, Math.round(volume)));
        this.status.muted = muted;
        this.gain = volumeToGain(this.status.volume, muted);
        this.sendspin?.setVolume(this.status.volume);
        this.sendspin?.setMuted(muted);
    }

    setVolume(volume: number): void {
        const v = Math.max(0, Math.min(100, Math.round(volume)));
        this.update({ volume: v });
        this.sendspin?.setVolume(v);
    }

    setMuted(muted: boolean): void {
        this.update({ muted });
        this.sendspin?.setMuted(muted);
    }

    setOutputDelay(ms: number): void {
        const v = Math.max(0, Math.min(5000, Math.round(ms)));
        this.update({ outputDelay: v });
        this.sendspin?.setOutputDelay(v);
    }

    private applyVolume(pcm: Buffer, channels: number): Buffer {
        const target = volumeToGain(this.status.volume, this.status.muted);
        const from = this.gain;
        this.gain = target;
        return applyGain(pcm, channels, from, target);
    }

    // ---------------- Bluetooth ----------------

    /** Status from the Bluetooth poll */
    setBluetoothInfo(info: { connected: boolean; paired: boolean; name: string } | null): void {
        if (!info) {
            this.update({ connected: false });
            return;
        }
        this.update({ connected: info.connected, paired: info.paired, btName: info.name || this.settings.name });
    }

    async ensureConnected(): Promise<boolean> {
        if (this.status.connected) {
            return true;
        }
        if (!this.connecting) {
            this.connecting = (async () => {
                this.log.info(`[${this.name}] connecting Bluetooth ${this.mac}`);
                try {
                    const ok = await this.bluetooth.connect(this.mac);
                    const info = await this.bluetooth.info(this.mac);
                    this.setBluetoothInfo(info);
                    if (!ok) {
                        this.log.warn(`[${this.name}] could not connect ${this.mac} (switched off or out of range?)`);
                    }
                    return ok;
                } finally {
                    this.connecting = null;
                }
            })();
        }
        return this.connecting;
    }

    // ---------------- source arbitration ----------------

    /**
     * Takes the speaker for a source. The previous source is pre-empted.
     * Resolves to false if the speaker cannot play (Bluetooth / audio output failed).
     */
    async acquire(kind: SourceKind, format: PcmFormat): Promise<boolean> {
        // the announcements end first
        while (this.queuedAnnouncements && !this.destroyed) {
            await this.announcementQueue;
        }
        if (this.destroyed) {
            return false;
        }
        const previous = this.owner;
        if (previous && previous !== kind) {
            this.log.info(`[${this.name}] ${kind} takes over from ${previous}`);
            this.preempt(previous);
        }
        this.owner = kind;
        this.cancelIdle();
        this.update({ source: kind, state: 'connecting', error: '' });
        if (kind !== 'sendspin') {
            this.updateSendspinAvailability();
            if (kind !== 'airplay' || previous !== 'airplay') {
                this.update({ title: '', artist: '', album: '', cover: '' });
            }
        }
        const sink = await this.openSink(format);
        if (this.owner !== kind) {
            // pre-empted while connecting
            return false;
        }
        if (!sink) {
            this.owner = null;
            this.update({ source: 'none', state: 'error' });
            this.updateSendspinAvailability();
            return false;
        }
        this.update({ state: 'playing' });
        return true;
    }

    release(kind: SourceKind): void {
        if (this.owner !== kind) {
            return;
        }
        this.owner = null;
        if (kind === 'sendspin') {
            this.playout?.stop();
        }
        if (kind === 'airplay') {
            this.airplayBuffer = [];
            this.airplayBuffered = 0;
        }
        if (kind === 'url') {
            this.heldUrlPcm = [];
        }
        if (!this.announcing) {
            // otherwise the end of the announcement sets the status
            this.update({ source: 'none', state: 'idle' });
        }
        this.updateSendspinAvailability();
        this.scheduleIdle();
    }

    private preempt(kind: SourceKind): void {
        switch (kind) {
            case 'url':
                this.hooks.onUrlPreempted(this.id);
                break;
            case 'sendspin':
                this.playout?.stop();
                break;
            case 'airplay':
                // shairport keeps sending; its audio is dropped until it stops
                this.airplayBuffer = [];
                this.airplayBuffered = 0;
                break;
        }
    }

    private updateSendspinAvailability(): void {
        this.sendspin?.setAvailable(!this.owner || this.owner === 'sendspin');
    }

    // ---------------- audio output ----------------

    /**
     * Opens the audio output in this format (connects the speaker if needed).
     *
     * @param format PCM format
     * @param forAnnouncement the announcement opens it; the sources wait until the announcements are over
     */
    private openSink(format: PcmFormat, forAnnouncement = false): Promise<AudioSink | null> {
        if (this.announcementEnd && !forAnnouncement) {
            return this.announcementEnd.then(() => this.openSink(format));
        }
        if (this.sink?.isOpen && sameFormat(this.sink.format, format)) {
            return Promise.resolve(this.sink);
        }
        if (this.sinkPromise) {
            // another acquire is opening the output - wait and re-check the format
            return this.sinkPromise.then(() => this.openSink(format, forAnnouncement));
        }
        this.sinkPromise = (async (): Promise<AudioSink | null> => {
            try {
                this.closeSink();
                if (this.output.backend !== 'custom' && !(await this.ensureConnected())) {
                    this.update({ error: 'Bluetooth not connected' });
                    return null;
                }
                const sink = new AudioSink(this.mac, format, this.output, this.name, this.log);
                sink.on('closed', reason => this.onSinkClosed(sink, reason));
                // PulseAudio/PipeWire need a moment until the Bluetooth sink appears after connecting
                let lastError: Error | null = null;
                for (let attempt = 0; attempt < 6; attempt++) {
                    try {
                        await sink.open();
                        lastError = null;
                        break;
                    } catch (e) {
                        lastError = e as Error;
                        await new Promise(resolve => setTimeout(resolve, 1000));
                    }
                }
                if (lastError) {
                    this.log.error(`[${this.name}] ${lastError.message}`);
                    this.update({ error: lastError.message });
                    return null;
                }
                this.sink = sink;
                return sink;
            } finally {
                this.sinkPromise = null;
            }
        })();
        return this.sinkPromise;
    }

    private onSinkClosed(sink: AudioSink, reason: string): void {
        if (this.sink !== sink) {
            return;
        }
        this.sink = null;
        this.abortAnnouncement?.(reason);
        if (!this.owner || this.destroyed) {
            return;
        }
        // The output died while playing (speaker switched off / disconnected): try to get it back
        this.update({ state: 'connecting', error: reason });
        if (!this.reopenTimer) {
            this.reopenTimer = setTimeout(() => {
                this.reopenTimer = null;
                if (!this.owner) {
                    return;
                }
                const kind = this.owner;
                void this.openSink(sink.format).then(s => {
                    if (this.owner !== kind) {
                        return;
                    }
                    if (s) {
                        this.update({ state: 'playing', error: '' });
                    } else {
                        this.log.warn(`[${this.name}] audio output lost, stopping ${kind}`);
                        if (kind === 'url') {
                            this.hooks.onUrlPreempted(this.id);
                        }
                        this.release(kind);
                    }
                });
            }, 3000);
        }
    }

    private closeSink(): void {
        if (this.sink) {
            this.sink.close();
            this.sink = null;
        }
    }

    private cancelIdle(): void {
        if (this.idleTimer) {
            clearTimeout(this.idleTimer);
            this.idleTimer = null;
        }
    }

    private scheduleIdle(): void {
        this.cancelIdle();
        this.idleTimer = setTimeout(
            () => {
                this.idleTimer = null;
                if (!this.owner && !this.announcing) {
                    this.closeSink();
                }
            },
            Math.max(1, this.settings.idleTimeout) * 1000,
        );
    }

    private writePcm(pcm: Buffer, format: PcmFormat): boolean {
        const sink = this.sink;
        if (this.announcing || !sink?.isOpen || !sameFormat(sink.format, format)) {
            // an announcement plays: the source goes on silently
            return true;
        }
        if (sink.pendingBytes > sink.bytesPerSecond * MAX_PENDING_SECONDS) {
            // the output is stuck - drop instead of piling up memory
            return false;
        }
        return sink.write(this.applyVolume(pcm, format.channels));
    }

    // ---------------- test sound ----------------

    /**
     * Plays the test sound; connects the speaker if needed and interrupts what plays, like every new source.
     * Resolves with '' or the reason why nothing was heard.
     */
    async playTest(): Promise<string> {
        if (!(await this.acquire('test', TEST_FORMAT))) {
            return this.status.error || 'the audio output could not be opened';
        }
        this.update({ title: 'Test' });
        const pcm = testChime(TEST_FORMAT);
        const bytesPerSecond = TEST_FORMAT.sampleRate * TEST_FORMAT.channels * 2;
        const chunk = bytesPerSecond / 10; // 100 ms
        const start = Date.now();
        for (let offset = 0, i = 0; offset < pcm.length; offset += chunk, i++) {
            if (this.owner !== 'test') {
                return 'interrupted by another source';
            }
            this.writePcm(pcm.subarray(offset, offset + chunk), TEST_FORMAT);
            // stay about 300 ms ahead of the playback, like a stream
            const wait = start + i * 100 - 300 - Date.now();
            if (wait > 0) {
                await delay(wait);
            }
        }
        // the output buffer still has to play
        const rest = start + (pcm.length / bytesPerSecond) * 1000 + this.output.latencyMs - Date.now();
        if (rest > 0) {
            await delay(rest);
        }
        if (this.owner !== 'test') {
            return 'interrupted by another source';
        }
        this.release('test');
        return '';
    }

    // ---------------- announcements ----------------

    /** True while an announcement plays */
    get isAnnouncing(): boolean {
        return this.announcing;
    }

    /**
     * Plays an announcement over what plays; that continues afterwards. Announcements play one after another.
     * Resolves with '' or the reason why it was not heard.
     *
     * @param input what to play
     */
    announce(input: AnnouncementInput): Promise<string> {
        const generation = this.announcementGeneration;
        this.queuedAnnouncements++;
        const run = this.announcementQueue
            .then(() =>
                generation === this.announcementGeneration && !this.destroyed
                    ? this.playAnnouncement(input, generation)
                    : 'stopped',
            )
            .catch((e: Error) => e.message)
            .finally(() => this.queuedAnnouncements--);
        this.announcementQueue = run;
        return run;
    }

    private async playAnnouncement(input: AnnouncementInput, generation: number): Promise<string> {
        let ended!: () => void;
        this.announcementEnd = new Promise(resolve => (ended = resolve));
        this.announcing = true;
        this.cancelIdle();
        this.update({ source: 'announcement', state: 'connecting', error: '' });
        try {
            if (this.sinkPromise) {
                // a source is opening the output: use its format
                await this.sinkPromise;
            }
            // the format of the open output, so it is not reopened (a gap and a click on the speaker)
            const open = this.sink?.isOpen ? this.sink : null;
            const sink = await this.openSink(open?.format || URL_FORMAT, true);
            if (generation !== this.announcementGeneration || this.destroyed) {
                // stopped while the speaker was connecting
                return 'stopped';
            }
            if (!sink) {
                return this.status.error || 'the audio output could not be opened';
            }
            this.update({ state: 'playing' });
            const volume = input.volume ?? this.status.volume;
            const gain = volumeToGain(volume, input.volume === undefined && this.status.muted);
            // a speaker that just woke up swallows the beginning
            return await this.streamAnnouncement(input, sink, gain, open ? 0.15 : 0.5);
        } finally {
            this.announcing = false;
            this.abortAnnouncement = null;
            const held = this.heldUrlPcm;
            this.heldUrlPcm = [];
            if (this.owner === 'url' && this.sink) {
                for (const pcm of held) {
                    this.writePcm(pcm, this.sink.format);
                }
            }
            this.announcementEnd = null;
            ended();
            if (!this.destroyed) {
                this.update({ source: this.owner || 'none', state: this.owner ? 'playing' : 'idle' });
                if (!this.owner) {
                    this.scheduleIdle();
                }
            }
        }
    }

    /**
     * Decodes the announcement with ffmpeg and writes it to the output.
     *
     * @param input what to play
     * @param sink the open output
     * @param gain volume
     * @param leadSeconds silence before the announcement
     * @returns '' when it was played, or the reason why not
     */
    private streamAnnouncement(
        input: AnnouncementInput,
        sink: AudioSink,
        gain: number,
        leadSeconds: number,
    ): Promise<string> {
        return new Promise<string>(resolve => {
            const frameBytes = sink.format.channels * 2;
            let written = 0;
            let started = 0;
            let done = false;
            let rest: NodeJS.Timeout | null = null;
            const target: UrlTarget = {
                id: `${this.id}-announcement`,
                writeUrl: (pcm: Buffer): boolean => {
                    if (!sink.isOpen) {
                        return true;
                    }
                    if (!started) {
                        started = Date.now();
                        const lead = Buffer.alloc(
                            Math.round((sink.bytesPerSecond * leadSeconds) / frameBytes) * frameBytes,
                        );
                        sink.write(lead);
                        written += lead.length;
                    }
                    written += pcm.length;
                    return sink.write(applyGain(pcm, sink.format.channels, gain, gain));
                },
                waitDrain: (): Promise<void> =>
                    new Promise(drained => {
                        const go = (): void => {
                            sink.off('drain', go);
                            sink.off('closed', go);
                            drained();
                        };
                        sink.once('drain', go);
                        sink.once('closed', go);
                        setTimeout(go, 5000).unref();
                    }),
            };
            const source = new UrlSource(input.url, [target], input.ffmpegPath, this.log, {
                data: input.data,
                format: sink.format,
            });
            const limit = setTimeout(() => source.stop('longer than 5 minutes'), ANNOUNCEMENT_MAX_MS);
            const finish = (error: string): void => {
                if (done) {
                    return;
                }
                done = true;
                clearTimeout(limit);
                if (rest) {
                    clearTimeout(rest);
                }
                source.stop(error || 'end of stream');
                resolve(error);
            };
            this.abortAnnouncement = finish;
            source.on('ended', reason => {
                if (reason !== 'end of stream') {
                    finish(reason);
                } else if (!written) {
                    finish('nothing to play (no audio in the file?)');
                } else {
                    // the output still plays what it got
                    const wait = started + (written / sink.bytesPerSecond) * 1000 + this.output.latencyMs - Date.now();
                    rest = setTimeout(() => finish(''), Math.max(0, wait));
                }
            });
            source.start().catch((e: Error) => finish(e.message));
        });
    }

    // ---------------- URL source ----------------

    writeUrl(pcm: Buffer): boolean {
        if (this.owner !== 'url') {
            return true;
        }
        if (this.announcing && !this.hooks.isUrlShared(this.id)) {
            // ffmpeg waits until the announcement is over, so a file or a podcast continues where it was
            this.heldUrlPcm.push(pcm);
            return false;
        }
        if (!this.sink) {
            return true;
        }
        return this.writePcm(pcm, this.sink.format);
    }

    waitDrain(): Promise<void> {
        if (this.announcementEnd && !this.hooks.isUrlShared(this.id)) {
            return this.announcementEnd.then(() => this.waitDrain());
        }
        const sink = this.sink;
        if (!sink || !sink.pendingBytes || this.owner !== 'url') {
            return Promise.resolve();
        }
        return new Promise(resolve => {
            // done() may run more than once (event + timeout) - that is harmless
            const done = (): void => {
                sink.off('drain', done);
                sink.off('closed', done);
                resolve();
            };
            sink.once('drain', done);
            sink.once('closed', done);
            setTimeout(done, 5000).unref();
        });
    }

    setUrlTitle(title: string): void {
        if (this.owner === 'url') {
            this.update({ title });
        }
    }

    // ---------------- Sendspin ----------------

    attachSendspin(client: SendspinClient): void {
        this.sendspin = client;
        client.setVolume(this.status.volume);
        client.setMuted(this.status.muted);
        if (!client.outputDelayMs && this.settings.outputDelay) {
            client.setOutputDelay(this.settings.outputDelay);
        }
        this.update({ outputDelay: client.outputDelayMs });
        this.updateSendspinAvailability();

        client.on('connected', serverName => this.update({ sendspinConnected: true, sendspinServer: serverName }));
        client.on('disconnected', () => this.update({ sendspinConnected: false, sendspinGroup: '' }));
        client.on('volume', volume => this.update({ volume }));
        client.on('mute', muted => this.update({ muted }));
        client.on('output-delay', outputDelay => this.update({ outputDelay }));
        client.on('group', (group: SendspinGroupInfo) => this.update({ sendspinGroup: group.groupName || '' }));
        client.on('metadata', (m: SendspinMetadata) => {
            const changes: Partial<SpeakerStatus> = {};
            if (m.title !== undefined) {
                changes.title = m.title || '';
            }
            if (m.artist !== undefined) {
                changes.artist = m.artist || '';
            }
            if (m.album !== undefined) {
                changes.album = m.album || '';
            }
            if (m.artworkUrl !== undefined) {
                changes.cover = m.artworkUrl || '';
            }
            if (this.owner === 'sendspin' || !this.owner) {
                this.update(changes);
            }
        });
        client.on('stream-start', format => {
            const pcmFormat: PcmFormat = { sampleRate: format.sampleRate, channels: format.channels };
            if (format.bitDepth !== 16) {
                this.log.warn(`[${this.name}] Sendspin stream with ${format.bitDepth} bit is not supported`);
                return;
            }
            if (!this.playout || !sameFormat(this.playout.format, pcmFormat)) {
                this.playout?.stop();
                this.playout = new TimedPlayout(
                    pcmFormat,
                    pcm => {
                        if (this.owner === 'sendspin') {
                            this.writePcm(pcm, pcmFormat);
                        }
                    },
                    () => this.sink?.pendingBytes || 0,
                    () => (this.sendspin?.outputDelayMs || 0) * 1000,
                );
            }
            const playout = this.playout;
            void this.acquire('sendspin', pcmFormat).then(ok => {
                if (ok && this.playout === playout && this.owner === 'sendspin') {
                    playout.start();
                }
            });
        });
        client.on('audio', chunk => {
            if (this.playout && (this.owner === 'sendspin' || this.owner === null)) {
                this.playout.push(chunk.clientTimeUs, chunk.data);
            }
        });
        client.on('stream-clear', from => this.playout?.clear(from));
        client.on('stream-end', () => {
            this.playout?.stop();
            this.release('sendspin');
        });
    }

    /** Sends play/pause/next/previous to Music Assistant */
    sendspinCommand(command: 'play' | 'pause' | 'stop' | 'next' | 'previous'): boolean {
        return !!this.sendspin?.sendCommand(command);
    }

    // ---------------- AirPlay ----------------

    attachAirPlay(receiver: AirPlayReceiver): void {
        this.airplay = receiver;
        receiver.on('start', () => {
            this.airplayBuffer = [];
            this.airplayBuffered = 0;
            void this.acquire('airplay', AIRPLAY_FORMAT).then(ok => {
                if (ok && this.owner === 'airplay') {
                    const buffered = this.airplayBuffer;
                    this.airplayBuffer = [];
                    this.airplayBuffered = 0;
                    for (const pcm of buffered) {
                        this.writePcm(pcm, AIRPLAY_FORMAT);
                    }
                }
            });
        });
        receiver.on('audio', pcm => {
            if (this.owner !== 'airplay') {
                return;
            }
            if (!this.sink) {
                // still connecting: keep a little audio
                if (this.airplayBuffered < AIRPLAY_PREBUFFER_MAX) {
                    this.airplayBuffer.push(pcm);
                    this.airplayBuffered += pcm.length;
                }
                return;
            }
            this.writePcm(pcm, AIRPLAY_FORMAT);
        });
        receiver.on('stop', () => this.release('airplay'));
    }

    // ---------------- control ----------------

    /** Stops whatever plays on this speaker */
    async stop(): Promise<void> {
        // the running and the queued announcements too
        this.announcementGeneration++;
        this.abortAnnouncement?.('stopped');
        const owner = this.owner;
        switch (owner) {
            case 'url':
                this.hooks.onUrlPreempted(this.id);
                this.release('url');
                break;
            case 'sendspin':
                if (!this.sendspinCommand('stop')) {
                    this.release('sendspin');
                }
                break;
            case 'airplay':
                this.release('airplay');
                await this.airplay?.restart();
                break;
            default:
                break;
        }
    }

    async destroy(): Promise<void> {
        this.destroyed = true;
        this.announcementGeneration++;
        this.abortAnnouncement?.('stopped');
        this.cancelIdle();
        if (this.reopenTimer) {
            clearTimeout(this.reopenTimer);
            this.reopenTimer = null;
        }
        this.playout?.stop();
        this.owner = null;
        this.closeSink();
        await this.sendspin?.stop();
        await this.airplay?.stop();
    }
}
