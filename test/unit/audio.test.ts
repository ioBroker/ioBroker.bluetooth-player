import assert from 'node:assert/strict';

import { applyGain, splitCommandLine, volumeToGain } from '../../build/lib/audioOutput.js';
import { isValidMac, normalizeMac } from '../../build/lib/bluetooth.js';
import { TimedPlayout } from '../../build/lib/playout.js';
import { nowUs } from '../../build/lib/sendspin/client.js';

const RATE = 48000;
const CHANNELS = 2;
const FRAME_US = 1_000_000 / RATE;
const BYTES_PER_FRAME = CHANNELS * 2;

/** PCM where every frame carries its number (1..), so the order can be checked afterwards */
function numberedChunk(firstFrame: number, frames: number): Buffer {
    const buf = Buffer.alloc(frames * BYTES_PER_FRAME);
    for (let i = 0; i < frames; i++) {
        const v = ((firstFrame + i) % 30000) + 1;
        buf.writeInt16LE(v, i * BYTES_PER_FRAME);
        buf.writeInt16LE(-v, i * BYTES_PER_FRAME + 2);
    }
    return buf;
}

function frameValues(pcm: Buffer): number[] {
    const values: number[] = [];
    for (let i = 0; i + BYTES_PER_FRAME <= pcm.length; i += BYTES_PER_FRAME) {
        values.push(pcm.readInt16LE(i));
    }
    return values;
}

function wait(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function play(
    schedule: (startUs: number) => { timeUs: number; data: Buffer }[],
    durationMs: number,
): Promise<{ values: number[]; playout: InstanceType<typeof TimedPlayout> }> {
    const written: Buffer[] = [];
    const playout = new TimedPlayout(
        { sampleRate: RATE, channels: CHANNELS },
        pcm => written.push(Buffer.from(pcm)),
        () => 0,
        () => 100_000,
    );
    const startUs = nowUs() + 250_000;
    for (const chunk of schedule(startUs)) {
        playout.push(chunk.timeUs, chunk.data);
    }
    playout.start();
    await wait(durationMs);
    playout.stop();
    return { values: frameValues(Buffer.concat(written)), playout };
}

describe('Timed playout', function () {
    this.timeout(5000);

    it('plays jittered chunk timestamps without gaps or corrections', async () => {
        const chunkFrames = 960; // 20 ms
        const chunks = 20;
        const { values, playout } = await play(
            startUs =>
                Array.from({ length: chunks }, (_, i) => ({
                    // ±300 µs timestamp jitter as produced by the server's clock conversion
                    timeUs: startUs + i * chunkFrames * FRAME_US + (i % 2 ? 300 : -300) * (i ? 1 : 0),
                    data: numberedChunk(i * chunkFrames, chunkFrames),
                })),
            900,
        );
        const first = values.findIndex(v => v !== 0);
        assert.ok(first > 0, 'starts with silence');
        const audio = values.slice(first, first + chunks * chunkFrames);
        assert.equal(audio.length, chunks * chunkFrames, 'all audio was written');
        for (let i = 0; i < audio.length; i++) {
            if (audio[i] !== (i % 30000) + 1) {
                assert.fail(`frame ${i} is ${audio[i]} instead of ${(i % 30000) + 1}`);
            }
        }
        assert.equal(playout.stats.corrections, 0);
        assert.equal(playout.stats.late, 0);
    });

    it('fills a gap in the stream with exactly the missing silence', async () => {
        const chunkFrames = 960;
        const gapFrames = 2400; // 50 ms
        const { values } = await play(
            startUs => [
                { timeUs: startUs, data: numberedChunk(0, chunkFrames) },
                {
                    timeUs: startUs + (chunkFrames + gapFrames) * FRAME_US,
                    data: numberedChunk(chunkFrames, chunkFrames),
                },
            ],
            700,
        );
        const first = values.findIndex(v => v !== 0);
        const audio = values.slice(first);
        assert.equal(audio[chunkFrames - 1], chunkFrames);
        let silence = 0;
        while (audio[chunkFrames + silence] === 0) {
            silence++;
        }
        assert.equal(silence, gapFrames);
        assert.equal(audio[chunkFrames + silence], chunkFrames + 1);
    });

    it('skips audio that is already late', async () => {
        const chunkFrames = 960;
        const { values, playout } = await play(() => {
            const late = nowUs() - 500_000;
            return [
                { timeUs: late, data: numberedChunk(0, chunkFrames) },
                { timeUs: nowUs() + 300_000, data: numberedChunk(5000, chunkFrames) },
            ];
        }, 600);
        assert.ok(!values.includes(1), 'the late chunk is not played');
        assert.ok(values.includes(5001), 'the next chunk is played');
        assert.ok(playout.stats.late >= 1);
    });
});

describe('Audio helpers', () => {
    it('volume curve', () => {
        assert.equal(volumeToGain(100, false), 1);
        assert.equal(volumeToGain(0, false), 0);
        assert.equal(volumeToGain(80, true), 0);
        assert.ok(Math.abs(volumeToGain(25, false) - 0.125) < 1e-9);
    });

    it('applies gain with clipping and keeps unity untouched', () => {
        const pcm = Buffer.alloc(8);
        pcm.writeInt16LE(20000, 0);
        pcm.writeInt16LE(-20000, 2);
        pcm.writeInt16LE(20000, 4);
        pcm.writeInt16LE(-20000, 6);
        assert.equal(applyGain(pcm, 2, 1, 1), pcm);
        const loud = applyGain(pcm, 2, 2, 2);
        assert.equal(loud.readInt16LE(0), 32767);
        assert.equal(loud.readInt16LE(2), -32768);
        const half = applyGain(pcm, 2, 0.5, 0.5);
        assert.equal(half.readInt16LE(4), 10000);
        assert.equal(pcm.readInt16LE(0), 20000, 'input not modified');
    });

    it('splits command lines', () => {
        assert.deepEqual(splitCommandLine('aplay -D "bluealsa:DEV=AA:BB,PROFILE=a2dp" -f S16_LE'), [
            'aplay',
            '-D',
            'bluealsa:DEV=AA:BB,PROFILE=a2dp',
            '-f',
            'S16_LE',
        ]);
        assert.deepEqual(splitCommandLine("sh -c 'cat > /dev/null'"), ['sh', '-c', 'cat > /dev/null']);
    });

    it('normalizes Bluetooth addresses', () => {
        assert.equal(normalizeMac('aa-bb-cc-dd-ee-ff'), 'AA:BB:CC:DD:EE:FF');
        assert.equal(normalizeMac('aabbccddeeff'), 'AA:BB:CC:DD:EE:FF');
        assert.ok(isValidMac('aa:bb:cc:dd:ee:ff'));
        assert.ok(!isValidMac('aa:bb:cc:dd:ee'));
    });
});
