/**
 * Plays timestamped PCM chunks (Sendspin) in sync with the local monotonic clock.
 *
 * The output is written continuously: every tick all frames whose play time is due within the
 * output delay are written - real audio where a chunk covers the time, silence elsewhere. Because
 * the Bluetooth sink consumes at the rate of the system clock, the amount of buffered audio stays
 * constant and a frame written at (T - outputDelay) becomes audible at T, once the output delay
 * matches the latency of pacat/aplay + Bluetooth (calibrated by the user / Music Assistant).
 *
 * Small timing errors (a few 100 µs, e.g. from clock filter corrections) are corrected by dropping
 * or repeating single frames, large errors by skipping or inserting silence.
 */
import { nowUs } from './sendspin/client';
import type { PcmFormat } from './audioOutput';
import { startInterval, stopInterval, type Timer } from './timers';

interface QueuedChunk {
    /** play time of the first frame (local µs) */
    startUs: number;
    data: Buffer;
    frames: number;
    readFrames: number;
}

const TICK_MS = 10;
/** Errors below this are left alone */
const DEADBAND_US = 1000;
/** Errors above this are corrected at once (skip / silence) instead of frame by frame */
const SNAP_US = 15_000;
/** If the writer fell behind by more than this (event loop stall), skip ahead instead of bursting */
const MAX_CATCHUP_US = 150_000;
/** Do not keep more than this in Node's buffer of the output process */
const MAX_PENDING_US = 1_000_000;

export interface PlayoutStats {
    late: number;
    corrections: number;
    underflows: number;
}

export class TimedPlayout {
    private readonly queue: QueuedChunk[] = [];
    private cursorUs: number | null = null;
    private timer: Timer | null = null;
    private readonly frameUs: number;
    private readonly bytesPerFrame: number;
    private lastFrame: Buffer;
    /** The last written frame was audio (not silence) */
    private inAudio = false;
    readonly stats: PlayoutStats = { late: 0, corrections: 0, underflows: 0 };

    constructor(
        readonly format: PcmFormat,
        /** Writes PCM to the output (volume is applied by the writer) */
        private readonly write: (pcm: Buffer) => void,
        /** Bytes the output has not consumed yet */
        private readonly pendingBytes: () => number,
        /** Current output delay in µs */
        private readonly outputDelayUs: () => number,
    ) {
        this.frameUs = 1_000_000 / format.sampleRate;
        this.bytesPerFrame = format.channels * 2;
        this.lastFrame = Buffer.alloc(this.bytesPerFrame);
    }

    start(): void {
        if (this.timer) {
            return;
        }
        this.cursorUs = null;
        this.timer = startInterval(() => this.tick(), TICK_MS);
    }

    stop(): void {
        if (this.timer) {
            stopInterval(this.timer);
            this.timer = null;
        }
        this.queue.length = 0;
        this.cursorUs = null;
        this.inAudio = false;
    }

    get running(): boolean {
        return !!this.timer;
    }

    /** Amount of queued audio in µs */
    get bufferedUs(): number {
        let frames = 0;
        for (const c of this.queue) {
            frames += c.frames - c.readFrames;
        }
        return frames * this.frameUs;
    }

    push(clientTimeUs: number, data: Buffer): void {
        const frames = Math.floor(data.length / this.bytesPerFrame);
        if (!frames) {
            return;
        }
        const chunk: QueuedChunk = { startUs: clientTimeUs, data, frames, readFrames: 0 };
        // chunks normally arrive in order; keep the queue sorted anyway
        let i = this.queue.length;
        while (i > 0 && this.queue[i - 1].startUs > clientTimeUs) {
            i--;
        }
        this.queue.splice(i, 0, chunk);
    }

    /** Drops queued audio (from `fromUs` on, or everything) */
    clear(fromUs?: number): void {
        if (fromUs === undefined) {
            this.queue.length = 0;
            return;
        }
        for (let i = this.queue.length - 1; i >= 0; i--) {
            const c = this.queue[i];
            if (c.startUs >= fromUs) {
                this.queue.splice(i, 1);
            } else {
                // cut a chunk that reaches into the cleared range
                const keep = Math.max(0, Math.floor((fromUs - c.startUs) / this.frameUs));
                if (keep < c.frames) {
                    c.frames = Math.max(keep, c.readFrames);
                }
            }
        }
    }

    private tick(): void {
        const now = nowUs();
        const horizon = now + this.outputDelayUs();
        if (this.cursorUs === null) {
            // start writing (silence first) so that the output buffer is primed before the audio starts
            this.cursorUs = horizon - TICK_MS * 1000;
        }
        if (horizon - this.cursorUs > MAX_CATCHUP_US) {
            // the event loop was stalled: skip the missed time
            this.stats.underflows++;
            this.cursorUs = horizon - TICK_MS * 1000;
        }
        if (this.pendingBytes() > (MAX_PENDING_US / 1_000_000) * this.format.sampleRate * this.bytesPerFrame) {
            // the output does not consume - do not pile up data, just advance the time line
            this.discardUntil(horizon);
            this.cursorUs = horizon;
            return;
        }
        let frames = Math.floor((horizon - this.cursorUs) / this.frameUs);
        if (frames <= 0) {
            return;
        }
        const parts: Buffer[] = [];
        let corrected = false;
        while (frames > 0) {
            // Drop what is completely in the past. Within continuous audio the chunk timestamps jitter, so the
            // nominal end of a chunk may lie a few frames before the write position while its last frames are
            // still to be written: the same tolerance as for late audio applies, or the tail would be cut off.
            const pastUs = this.cursorUs - (this.inAudio ? SNAP_US : 0);
            while (this.queue.length && this.chunkEndUs(this.queue[0]) <= pastUs) {
                const c = this.queue.shift()!;
                if (c.readFrames === 0) {
                    this.stats.late++;
                }
            }
            const chunk = this.queue[0];
            if (!chunk) {
                parts.push(this.silence(frames));
                this.cursorUs += frames * this.frameUs;
                break;
            }
            const nextUs = chunk.startUs + chunk.readFrames * this.frameUs;
            const error = nextUs - this.cursorUs; // > 0: the audio is due later than the write position
            // Coming from silence (start, gap) the audio is placed exactly; within continuous audio
            // the chunk boundaries jitter a little and are only corrected outside the dead band.
            const tolerance = this.inAudio ? SNAP_US : this.frameUs;
            if (error >= tolerance) {
                // gap (or the stream starts in the future): silence until the chunk is due
                const n = Math.min(frames, Math.floor(error / this.frameUs));
                parts.push(this.silence(n));
                this.cursorUs += n * this.frameUs;
                frames -= n;
                continue;
            }
            if (error <= -tolerance) {
                // late: skip the frames that are already over
                const skip = Math.min(chunk.frames - chunk.readFrames, Math.ceil(-error / this.frameUs));
                chunk.readFrames += skip;
                this.stats.late++;
                if (chunk.readFrames >= chunk.frames) {
                    this.queue.shift();
                }
                continue;
            }
            if (this.inAudio && !corrected && error > DEADBAND_US) {
                // slightly early: repeat one frame
                parts.push(Buffer.from(this.lastFrame));
                this.cursorUs += this.frameUs;
                frames--;
                corrected = true;
                this.stats.corrections++;
                continue;
            }
            if (this.inAudio && !corrected && error < -DEADBAND_US) {
                // slightly late: drop one frame
                chunk.readFrames++;
                corrected = true;
                this.stats.corrections++;
                if (chunk.readFrames >= chunk.frames) {
                    this.queue.shift();
                }
                continue;
            }
            const n = Math.min(frames, chunk.frames - chunk.readFrames);
            const from = chunk.readFrames * this.bytesPerFrame;
            const part = chunk.data.subarray(from, from + n * this.bytesPerFrame);
            parts.push(part);
            this.lastFrame = Buffer.from(part.subarray(part.length - this.bytesPerFrame));
            this.inAudio = true;
            chunk.readFrames += n;
            frames -= n;
            this.cursorUs += n * this.frameUs;
            if (chunk.readFrames >= chunk.frames) {
                this.queue.shift();
            }
        }
        if (parts.length) {
            this.write(parts.length === 1 ? parts[0] : Buffer.concat(parts));
        }
    }

    private discardUntil(timeUs: number): void {
        while (this.queue.length && this.chunkEndUs(this.queue[0]) <= timeUs) {
            this.queue.shift();
        }
    }

    private chunkEndUs(chunk: QueuedChunk): number {
        return chunk.startUs + chunk.frames * this.frameUs;
    }

    private silence(frames: number): Buffer {
        this.lastFrame = Buffer.alloc(this.bytesPerFrame);
        this.inAudio = false;
        return Buffer.alloc(frames * this.bytesPerFrame);
    }
}
