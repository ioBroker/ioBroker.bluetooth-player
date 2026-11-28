/**
 * Plays any URL (internet radio, mp3/aac/flac files, HLS, local files) by decoding it with ffmpeg
 * into s16le PCM. Playlists (.m3u / .pls) are resolved to their first stream.
 */
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';

import type { PcmFormat } from './audioOutput';
import type { Logger } from './sendspin/types';
import { startTimeout, stopTimeout } from './timers';

export const URL_FORMAT: PcmFormat = { sampleRate: 48000, channels: 2 };

const PLAYLIST_MAX_BYTES = 256 * 1024;
const PLAYLIST_TIMEOUT_MS = 10_000;

function parsePlaylist(text: string, base: string): string | null {
    const lines = text
        .split(/\r?\n/)
        .map(l => l.trim())
        .filter(Boolean);
    // PLS: File1=http://...
    for (const line of lines) {
        const m = line.match(/^File\d+\s*=\s*(.+)$/i);
        if (m) {
            return new URL(m[1].trim(), base).toString();
        }
    }
    // ASX / XSPF: <ref href="..."/> or <location>...</location>
    const xml = text.match(/<ref\s+href\s*=\s*"([^"]+)"/i) || text.match(/<location>\s*([^<\s]+)\s*<\/location>/i);
    if (xml) {
        return new URL(xml[1], base).toString();
    }
    // M3U: first line that is not a comment
    for (const line of lines) {
        if (!line.startsWith('#') && !line.startsWith('[')) {
            try {
                return new URL(line, base).toString();
            } catch {
                return null;
            }
        }
    }
    return null;
}

/** Resolves radio playlists (.m3u, .pls, .asx, .xspf) to the stream URL. HLS (.m3u8) is left to ffmpeg. */
export async function resolveStreamUrl(url: string, log: Logger, depth = 0): Promise<string> {
    if (!/^https?:\/\//i.test(url) || depth > 3) {
        return url;
    }
    let path: string;
    try {
        path = new URL(url).pathname.toLowerCase();
    } catch {
        return url;
    }
    if (!/\.(m3u|pls|asx|xspf)$/.test(path)) {
        return url;
    }
    const controller = new AbortController();
    const timer = startTimeout(() => controller.abort(), PLAYLIST_TIMEOUT_MS);
    try {
        const response = await fetch(url, { signal: controller.signal, redirect: 'follow' });
        if (!response.ok || !response.body) {
            throw new Error(`HTTP ${response.status}`);
        }
        const contentType = response.headers.get('content-type') || '';
        if (/^audio\/(mpeg|aac|aacp|ogg|flac)|^application\/ogg/i.test(contentType)) {
            // it is actually the stream
            void response.body.cancel();
            return url;
        }
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let size = 0;
        while (size < PLAYLIST_MAX_BYTES) {
            const { done, value } = await reader.read();
            if (done) {
                break;
            }
            chunks.push(value);
            size += value.length;
        }
        void reader.cancel().catch(() => undefined);
        const text = Buffer.concat(chunks).toString('utf8');
        const stream = parsePlaylist(text, response.url || url);
        if (!stream) {
            throw new Error('no stream in the playlist');
        }
        log.debug(`Playlist ${url} -> ${stream}`);
        return resolveStreamUrl(stream, log, depth + 1);
    } catch (e) {
        log.warn(`Could not read the playlist ${url}: ${(e as Error).message}; trying it directly`);
        return url;
    } finally {
        stopTimeout(timer);
    }
}

export interface UrlTarget {
    readonly id: string;
    /** Returns false if the output is congested and the source should pause */
    writeUrl(pcm: Buffer): boolean;
    /** Resolves when the output accepts data again */
    waitDrain(): Promise<void>;
}

export interface UrlSourceEvents {
    started: [];
    ended: [reason: string];
    title: [title: string];
}

export interface UrlSourceOptions {
    /** The sound itself (e.g. read from the ioBroker file storage): ffmpeg reads it from stdin, "url" is only a label */
    data?: Buffer;
    /** PCM format of the output, default URL_FORMAT */
    format?: PcmFormat;
}

/** One running ffmpeg decoding one URL to one or more speakers. */
export class UrlSource extends EventEmitter<UrlSourceEvents> {
    private proc: ChildProcessWithoutNullStreams | null = null;
    private readonly targets = new Map<string, UrlTarget>();
    private stopped = false;
    private paused = false;
    private stderr = '';
    private gotData = false;
    readonly format: PcmFormat;

    constructor(
        readonly url: string,
        targets: UrlTarget[],
        private readonly ffmpegPath: string,
        private readonly log: Logger,
        private readonly options: UrlSourceOptions = {},
    ) {
        super();
        this.format = options.format || URL_FORMAT;
        for (const t of targets) {
            this.targets.set(t.id, t);
        }
    }

    get targetIds(): string[] {
        return [...this.targets.keys()];
    }

    get isRunning(): boolean {
        return !this.stopped;
    }

    async start(): Promise<void> {
        const data = this.options.data;
        const input = data ? 'pipe:0' : await resolveStreamUrl(this.url, this.log);
        if (this.stopped) {
            return;
        }
        const isHttp = !data && /^https?:\/\//i.test(input);
        const args = ['-hide_banner', '-nostdin', '-loglevel', 'info'];
        if (isHttp) {
            args.push(
                '-reconnect',
                '1',
                '-reconnect_streamed',
                '1',
                '-reconnect_on_network_error',
                '1',
                '-reconnect_delay_max',
                '10',
                '-user_agent',
                'ioBroker.bluetooth-player',
                '-icy',
                '1',
            );
        }
        args.push(
            '-i',
            input,
            '-vn',
            '-sn',
            '-dn',
            '-acodec',
            'pcm_s16le',
            '-f',
            's16le',
            '-ac',
            String(this.format.channels),
            '-ar',
            String(this.format.sampleRate),
            'pipe:1',
        );
        this.log.debug(`ffmpeg ${args.join(' ')}`);
        const proc = spawn(this.ffmpegPath, args, { windowsHide: true });
        this.proc = proc;
        proc.on('error', err => {
            this.log.error(`Cannot start ffmpeg ("${this.ffmpegPath}"): ${err.message}`);
        });
        proc.stderr.on('data', (data: Buffer) => this.onStderr(data.toString()));
        proc.stdout.on('data', (pcm: Buffer) => this.onData(pcm));
        // ffmpeg stops reading when it is stopped early: that is no error
        proc.stdin.on('error', () => undefined);
        proc.stdin.end(data);
        proc.on('close', code => {
            this.proc = null;
            if (this.stopped) {
                return;
            }
            this.stopped = true;
            const reason =
                code === 0
                    ? 'end of stream'
                    : this.stderr
                          .trim()
                          .split('\n')
                          .filter(l => !/^\s*(Stream|Metadata|Duration|Input|Output|Press|size=)/.test(l))
                          .pop() || `ffmpeg exit code ${code}`;
            this.emit('ended', reason);
        });
    }

    private onStderr(text: string): void {
        this.stderr = (this.stderr + text).slice(-4000);
        // ICY / stream metadata: "    StreamTitle     : Artist - Title"
        const m = text.match(/StreamTitle\s*:\s*(.+)/) || text.match(/^\s*title\s*:\s*(.+)$/im);
        if (m) {
            this.emit('title', m[1].trim());
        }
    }

    private onData(pcm: Buffer): void {
        if (!this.gotData) {
            this.gotData = true;
            this.emit('started');
        }
        let congested = false;
        for (const target of this.targets.values()) {
            if (!target.writeUrl(pcm)) {
                congested = true;
            }
        }
        if (congested && !this.paused && this.proc) {
            this.paused = true;
            this.proc.stdout.pause();
            void Promise.all([...this.targets.values()].map(t => t.waitDrain())).then(() => {
                this.paused = false;
                this.proc?.stdout.resume();
            });
        }
    }

    removeTarget(id: string): void {
        this.targets.delete(id);
        if (!this.targets.size) {
            this.stop('no speakers left');
        }
    }

    stop(reason = 'stopped'): void {
        if (this.stopped) {
            return;
        }
        this.stopped = true;
        const proc = this.proc;
        this.proc = null;
        if (proc) {
            const timer = startTimeout(() => proc.kill('SIGKILL'), 2000, { unref: true });
            proc.once('close', () => stopTimeout(timer));
            proc.kill('SIGTERM');
        }
        this.emit('ended', reason);
    }
}
