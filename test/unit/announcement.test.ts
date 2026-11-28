import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { parseAnnouncement, splitStorageFile } from '../../build/lib/announcement.js';
import { Speaker } from '../../build/lib/speaker.js';
import { URL_FORMAT } from '../../build/lib/urlSource.js';

describe('Announcement value', () => {
    it('takes a URL', () => {
        assert.deepEqual(parseAnnouncement(' http://host/gong.mp3 '), { url: 'http://host/gong.mp3', speakers: [] });
    });

    it('takes JSON with a file of the ioBroker storage, the volume and the speakers', () => {
        assert.deepEqual(parseAnnouncement('{"file":"/sayit.0/tts.mp3","volume":"70","speakers":"Kitchen, Bath"}'), {
            file: '/sayit.0/tts.mp3',
            volume: 70,
            speakers: ['Kitchen', 'Bath'],
        });
        assert.deepEqual(parseAnnouncement({ url: 'http://x/a.mp3', volume: 150, speakers: ['A'] }), {
            url: 'http://x/a.mp3',
            volume: 100,
            speakers: ['A'],
        });
    });

    it('ignores empty values and JSON without URL or file', () => {
        assert.equal(parseAnnouncement(''), null);
        assert.equal(parseAnnouncement(null), null);
        assert.equal(parseAnnouncement('{"volume":50}'), null);
        assert.equal(parseAnnouncement('{broken'), null);
    });

    it('splits a file of the ioBroker storage', () => {
        assert.deepEqual(splitStorageFile('/sayit.0/tts.mp3?ts=1764351000000'), { id: 'sayit.0', path: 'tts.mp3' });
        assert.deepEqual(splitStorageFile('sayit.0/tts.userfiles/gong.mp3'), {
            id: 'sayit.0',
            path: 'tts.userfiles/gong.mp3',
        });
        assert.equal(splitStorageFile('/tts.mp3'), null);
    });
});

const FFMPEG = process.env.FFMPEG || 'ffmpeg';
const hasFfmpeg = !spawnSync(FFMPEG, ['-version']).error;

const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(condition: () => boolean): Promise<void> {
    for (let i = 0; i < 250 && !condition(); i++) {
        await delay(20);
    }
    assert.ok(condition(), 'condition not reached');
}

/** WAV with a 440 Hz tone, 48 kHz stereo */
function wav(seconds: number): Buffer {
    const rate = 48000;
    const frames = Math.round(seconds * rate);
    const data = Buffer.alloc(frames * 4);
    for (let i = 0; i < frames; i++) {
        const v = Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 8000);
        data.writeInt16LE(v, i * 4);
        data.writeInt16LE(v, i * 4 + 2);
    }
    const header = Buffer.alloc(44);
    header.write('RIFF', 0);
    header.writeUInt32LE(36 + data.length, 4);
    header.write('WAVE', 8);
    header.write('fmt ', 12);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(2, 22);
    header.writeUInt32LE(rate, 24);
    header.writeUInt32LE(rate * 4, 28);
    header.writeUInt16LE(4, 32);
    header.writeUInt16LE(16, 34);
    header.write('data', 36);
    header.writeUInt32LE(data.length, 40);
    return Buffer.concat([header, data]);
}

describe('Announcement on a speaker', function () {
    this.timeout(20000);
    let dir: string;
    let countFile: string;
    let speaker: Speaker;
    let sources: string[];

    before(function () {
        if (!hasFfmpeg) {
            this.skip();
        }
    });

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-announcement-'));
        countFile = path.join(dir, 'bytes');
        sources = [];
        const output = path.join(process.cwd(), 'test', 'fixtures', 'fake-output.cjs');
        speaker = new Speaker(
            { mac: 'AA:BB:CC:DD:EE:FF', name: 'Test', keepConnected: false, idleTimeout: 30, outputDelay: 0 },
            {
                backend: 'custom',
                customCommand: `"${process.execPath}" "${output}" "${countFile}"`,
                latencyMs: 100,
                pulseServer: '',
                pacatPath: '',
                pactlPath: '',
                aplayPath: '',
            },
            {} as never,
            {
                onStatus: (_id, changes) => {
                    if (changes.source) {
                        sources.push(changes.source);
                    }
                },
                onUrlPreempted: () => undefined,
                isUrlShared: () => false,
            },
            { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined } as never,
        );
    });

    afterEach(async () => {
        await speaker.destroy();
        await delay(100);
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('plays the sound and the speaker is idle again', async () => {
        const start = Date.now();
        assert.equal(await speaker.announce({ url: 'tone.wav', data: wav(0.5), ffmpegPath: FFMPEG }), '');
        // the output was closed: 0.5 s silence for the speaker to wake up, then the sound
        const elapsed = Date.now() - start;
        assert.ok(elapsed >= 900, `${elapsed} ms`);
        const bytes = Number(fs.readFileSync(countFile, 'utf8'));
        assert.ok(bytes >= 48000 * 4 * 0.95, `${bytes} bytes`);
        assert.deepEqual(sources, ['announcement', 'none']);
        assert.equal(speaker.isAnnouncing, false);
    });

    it('plays the announcements one after another', async () => {
        const order: string[] = [];
        const a = speaker.announce({ url: 'a', data: wav(0.3), ffmpegPath: FFMPEG }).then(e => order.push(`a${e}`));
        const b = speaker.announce({ url: 'b', data: wav(0.3), ffmpegPath: FFMPEG }).then(e => order.push(`b${e}`));
        await Promise.all([a, b]);
        assert.deepEqual(order, ['a', 'b']);
    });

    it('stop ends the announcement and drops the queued ones', async () => {
        const a = speaker.announce({ url: 'a', data: wav(5), ffmpegPath: FFMPEG });
        const b = speaker.announce({ url: 'b', data: wav(1), ffmpegPath: FFMPEG });
        await waitFor(() => speaker.isAnnouncing);
        const start = Date.now();
        await speaker.stop();
        assert.equal(await a, 'stopped');
        assert.equal(await b, 'stopped');
        assert.ok(Date.now() - start < 1500);
    });

    it('holds the URL playback and continues it afterwards', async () => {
        assert.equal(await speaker.acquire('url', URL_FORMAT), true);
        const chunk = Buffer.alloc(1024 * 4); // below the 16 kB buffer of the pipe
        assert.equal(speaker.writeUrl(chunk), true);
        const done = speaker.announce({ url: 'a', data: wav(0.3), ffmpegPath: FFMPEG });
        await waitFor(() => speaker.isAnnouncing);
        assert.equal(speaker.writeUrl(chunk), false, 'ffmpeg of the URL must wait');
        let drained = false;
        const drain = speaker.waitDrain().then(() => (drained = true));
        await delay(150);
        assert.equal(drained, false);
        assert.equal(await done, '');
        await drain;
        assert.deepEqual(sources, ['url', 'announcement', 'url']);
    });

    it('a source that starts meanwhile waits until the announcement is over', async () => {
        const done = speaker.announce({ url: 'a', data: wav(0.5), ffmpegPath: FFMPEG });
        await waitFor(() => speaker.isAnnouncing);
        let acquired = false;
        const acquire = speaker.acquire('test', URL_FORMAT).then(ok => {
            acquired = true;
            return ok;
        });
        await delay(200);
        assert.equal(acquired, false);
        assert.equal(await done, '');
        assert.equal(await acquire, true);
    });
});
