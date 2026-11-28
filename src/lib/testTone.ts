/**
 * Test sound for the "Play test" button: a short rising chime (C5, E5, G5) and a final chord,
 * generated as s16le PCM - no file and no internet connection needed.
 */
import type { PcmFormat } from './audioOutput';

export const TEST_FORMAT: PcmFormat = { sampleRate: 48_000, channels: 2 };

/** Silence at the start: many Bluetooth speakers cut off the first few hundred milliseconds */
const LEAD_SILENCE_S = 0.4;
const NOTE_S = 0.32;
const CHORD_S = 1.1;
const AMPLITUDE = 0.28;
const NOTES = [523.25, 659.25, 783.99];

/** Envelope with a soft attack (no click) and an exponential decay like a bell */
function envelope(t: number, length: number): number {
    const attack = Math.min(1, t / 0.008);
    const release = Math.min(1, (length - t) / 0.03);
    return attack * Math.max(0, release) * Math.exp(-3.5 * (t / length));
}

/** Generates the test sound */
export function testChime(format: PcmFormat = TEST_FORMAT): Buffer {
    const rate = format.sampleRate;
    const total = LEAD_SILENCE_S + NOTES.length * NOTE_S + CHORD_S;
    const frames = Math.round(total * rate);
    const pcm = Buffer.alloc(frames * format.channels * 2);
    const tones: { start: number; length: number; freqs: number[] }[] = [
        ...NOTES.map((freq, i) => ({ start: LEAD_SILENCE_S + i * NOTE_S, length: NOTE_S, freqs: [freq] })),
        { start: LEAD_SILENCE_S + NOTES.length * NOTE_S, length: CHORD_S, freqs: [...NOTES, NOTES[0] * 2] },
    ];
    for (let frame = 0; frame < frames; frame++) {
        const time = frame / rate;
        let value = 0;
        for (const tone of tones) {
            const t = time - tone.start;
            if (t < 0 || t >= tone.length) {
                continue;
            }
            const env = envelope(t, tone.length);
            let sum = 0;
            for (const freq of tone.freqs) {
                // a little second harmonic makes it sound like a chime instead of a beep
                sum += Math.sin(2 * Math.PI * freq * t) + 0.25 * Math.sin(4 * Math.PI * freq * t);
            }
            value += (env * sum) / (tone.freqs.length * 1.25);
        }
        const sample = Math.max(-32768, Math.min(32767, Math.round(value * AMPLITUDE * 32767)));
        for (let ch = 0; ch < format.channels; ch++) {
            pcm.writeInt16LE(sample, (frame * format.channels + ch) * 2);
        }
    }
    return pcm;
}
