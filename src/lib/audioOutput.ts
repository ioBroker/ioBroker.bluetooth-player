/**
 * Audio output to one Bluetooth speaker.
 *
 * The PCM (s16le) is piped into a player process:
 *  - "pulse":    `pacat` to the speaker's PulseAudio / PipeWire (pipewire-pulse) sink
 *  - "bluealsa": `aplay` to the bluez-alsa PCM of the speaker
 *  - "custom":   any command line, reading raw PCM from stdin
 */
import { type ChildProcessWithoutNullStreams, execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';

import type { Logger } from './sendspin/types';
import { startTimeout, stopTimeout } from './timers';

export interface PcmFormat {
    sampleRate: number;
    channels: number;
}

export type OutputBackend = 'pulse' | 'bluealsa' | 'custom';

export interface OutputConfig {
    backend: OutputBackend;
    /** PULSE_SERVER, e.g. "unix:/run/user/1000/pulse/native" (empty = default) */
    pulseServer: string;
    /** Buffer of the player process (pacat --latency-msec / aplay --buffer-time) */
    latencyMs: number;
    /** Command for the "custom" backend. Placeholders: {mac} {mac_} {rate} {channels} {latency} */
    customCommand: string;
    pacatPath: string;
    pactlPath: string;
    aplayPath: string;
}

export function sameFormat(a: PcmFormat | null, b: PcmFormat | null): boolean {
    return !!a && !!b && a.sampleRate === b.sampleRate && a.channels === b.channels;
}

/** Splits a command line into arguments, honouring "double" and 'single' quotes. */
export function splitCommandLine(command: string): string[] {
    const args: string[] = [];
    let current = '';
    let quote: string | null = null;
    let has = false;
    for (const ch of command) {
        if (quote) {
            if (ch === quote) {
                quote = null;
            } else {
                current += ch;
            }
        } else if (ch === '"' || ch === "'") {
            quote = ch;
            has = true;
        } else if (/\s/.test(ch)) {
            if (has || current) {
                args.push(current);
                current = '';
                has = false;
            }
        } else {
            current += ch;
        }
    }
    if (has || current) {
        args.push(current);
    }
    return args;
}

function execText(binary: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs = 5000): Promise<string> {
    return new Promise(resolve => {
        execFile(binary, args, { env, timeout: timeoutMs, windowsHide: true }, (_error, stdout, stderr) =>
            resolve(`${stdout || ''}${stderr || ''}`),
        );
    });
}

export function outputEnv(config: OutputConfig): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (config.pulseServer) {
        env.PULSE_SERVER = config.pulseServer;
    } else if (!env.XDG_RUNTIME_DIR && typeof process.getuid === 'function') {
        // ioBroker runs as a system service without a session: point pacat/pactl to the runtime
        // directory of the ioBroker user, where a lingering PipeWire / PulseAudio has its socket
        const dir = `/run/user/${process.getuid()}`;
        if (existsSync(dir)) {
            env.XDG_RUNTIME_DIR = dir;
        }
    }
    return env;
}

/** Finds the PulseAudio / PipeWire sink of a Bluetooth device, e.g. `bluez_output.AA_BB_CC_DD_EE_FF.1`. */
export async function findPulseSink(config: OutputConfig, mac: string): Promise<string | null> {
    const key = mac.replace(/:/g, '_').toUpperCase();
    const out = await execText(config.pactlPath, ['list', 'short', 'sinks'], outputEnv(config));
    for (const line of out.split('\n')) {
        const name = line.split('\t')[1]?.trim();
        if (name && name.toUpperCase().includes(key)) {
            return name;
        }
    }
    return null;
}

/** Tries to switch the Bluetooth card to the A2DP profile (names differ between PulseAudio and PipeWire). */
export async function selectA2dpProfile(config: OutputConfig, mac: string): Promise<void> {
    const card = `bluez_card.${mac.replace(/:/g, '_').toUpperCase()}`;
    const env = outputEnv(config);
    for (const profile of ['a2dp-sink', 'a2dp_sink', 'a2dp-sink-sbc', 'a2dp-sink-aac']) {
        const out = await execText(config.pactlPath, ['set-card-profile', card, profile], env);
        if (!out.trim()) {
            return;
        }
    }
}

export interface AudioSinkEvents {
    drain: [];
    closed: [reason: string];
}

/** One running player process for one speaker and one PCM format. */
export class AudioSink extends EventEmitter<AudioSinkEvents> {
    private proc: ChildProcessWithoutNullStreams | null = null;
    private closedByUs = false;
    private stderr = '';
    readonly bytesPerSecond: number;

    constructor(
        readonly mac: string,
        readonly format: PcmFormat,
        private readonly config: OutputConfig,
        private readonly label: string,
        private readonly log: Logger,
    ) {
        super();
        this.bytesPerSecond = format.sampleRate * format.channels * 2;
    }

    get isOpen(): boolean {
        return !!this.proc && !this.proc.killed && this.proc.exitCode === null;
    }

    /** Bytes waiting in Node's buffer (the process does not consume them fast enough) */
    get pendingBytes(): number {
        return this.proc?.stdin.writableLength || 0;
    }

    async open(): Promise<void> {
        const { binary, args } = await this.commandLine();
        this.log.debug(`[${this.label}] starting audio output: ${binary} ${args.join(' ')}`);
        const proc = spawn(binary, args, { env: outputEnv(this.config), windowsHide: true });
        this.proc = proc;
        proc.stdin.on('error', err => {
            if (!this.closedByUs) {
                this.log.debug(`[${this.label}] audio output stdin: ${err.message}`);
            }
        });
        proc.stdin.on('drain', () => this.emit('drain'));
        proc.stdout.on('data', () => undefined);
        proc.stderr.on('data', (data: Buffer) => {
            this.stderr = (this.stderr + data.toString()).slice(-2000);
        });
        proc.on('error', err => {
            this.log.error(`[${this.label}] cannot start "${binary}": ${err.message}`);
        });
        proc.on('close', (code, signal) => {
            if (this.proc === proc) {
                this.proc = null;
            }
            const reason = this.stderr.trim().split('\n').pop() || `exit code ${code ?? signal}`;
            if (!this.closedByUs) {
                this.log.warn(`[${this.label}] audio output stopped: ${reason}`);
            }
            this.emit('closed', reason);
        });
    }

    private async commandLine(): Promise<{ binary: string; args: string[] }> {
        const { sampleRate, channels } = this.format;
        const latency = Math.max(20, Math.round(this.config.latencyMs));
        switch (this.config.backend) {
            case 'bluealsa':
                return {
                    binary: this.config.aplayPath,
                    args: [
                        '-q',
                        '-t',
                        'raw',
                        '-f',
                        'S16_LE',
                        '-r',
                        String(sampleRate),
                        '-c',
                        String(channels),
                        `--buffer-time=${latency * 1000}`,
                        '-D',
                        `bluealsa:DEV=${this.mac},PROFILE=a2dp`,
                    ],
                };
            case 'custom': {
                const replaced = (this.config.customCommand || '')
                    .replace(/\{mac\}/g, this.mac)
                    .replace(/\{mac_\}/g, this.mac.replace(/:/g, '_'))
                    .replace(/\{rate\}/g, String(sampleRate))
                    .replace(/\{channels\}/g, String(channels))
                    .replace(/\{latency\}/g, String(latency));
                const parts = splitCommandLine(replaced);
                if (!parts.length) {
                    throw new Error('No custom output command configured');
                }
                return { binary: parts[0], args: parts.slice(1) };
            }
            case 'pulse':
            default: {
                let sink = await findPulseSink(this.config, this.mac);
                if (!sink) {
                    await selectA2dpProfile(this.config, this.mac);
                    sink = await findPulseSink(this.config, this.mac);
                }
                if (!sink) {
                    throw new Error(
                        `No PulseAudio/PipeWire sink found for ${this.mac} - is the speaker connected and does "pactl list short sinks" work for the ioBroker user?`,
                    );
                }
                return {
                    binary: this.config.pacatPath,
                    args: [
                        '--playback',
                        '--raw',
                        '--format=s16le',
                        `--rate=${sampleRate}`,
                        `--channels=${channels}`,
                        `--latency-msec=${latency}`,
                        `--device=${sink}`,
                        '--client-name=ioBroker',
                        `--stream-name=${this.label}`,
                    ],
                };
            }
        }
    }

    /** Returns false if the caller should wait for 'drain' */
    write(data: Buffer): boolean {
        if (!this.proc || !this.proc.stdin.writable) {
            return true;
        }
        return this.proc.stdin.write(data);
    }

    close(): void {
        this.closedByUs = true;
        const proc = this.proc;
        this.proc = null;
        if (proc) {
            try {
                proc.stdin.end();
            } catch {
                // ignore
            }
            const timer = startTimeout(() => proc.kill('SIGKILL'), 1500, { unref: true });
            proc.once('close', () => stopTimeout(timer));
            proc.kill('SIGTERM');
        }
    }
}

/** Perceptual volume curve of Sendspin: amplitude = (volume / 100) ^ 1.5 */
export function volumeToGain(volume: number, muted: boolean): number {
    if (muted) {
        return 0;
    }
    const v = Math.max(0, Math.min(100, volume)) / 100;
    return Math.pow(v, 1.5);
}

/**
 * Applies a gain to s16le PCM. Ramps from `fromGain` to `toGain` over the buffer to avoid clicks.
 * Returns a new buffer (the input is not modified).
 */
export function applyGain(pcm: Buffer, channels: number, fromGain: number, toGain: number): Buffer {
    if (fromGain === 1 && toGain === 1) {
        return pcm;
    }
    const samples = pcm.length >> 1;
    const out = Buffer.allocUnsafe(samples << 1);
    if (fromGain === 0 && toGain === 0) {
        out.fill(0);
        return out;
    }
    const frames = Math.floor(samples / channels) || 1;
    const step = (toGain - fromGain) / frames;
    let gain = fromGain;
    for (let i = 0; i < samples; i++) {
        if (i % channels === 0 && i) {
            gain += step;
        }
        let v = Math.round(pcm.readInt16LE(i << 1) * gain);
        if (v > 32767) {
            v = 32767;
        } else if (v < -32768) {
            v = -32768;
        }
        out.writeInt16LE(v, i << 1);
    }
    return out;
}
