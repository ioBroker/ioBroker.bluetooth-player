/**
 * Announcements: a sound or a spoken text (e.g. from sayit) played over what plays on a speaker.
 * The interrupted playback continues afterwards.
 *
 * The value of the states `speakers.<id>.announce` and `control.announce` (and the message "announce"):
 *  - a URL or a local file that ffmpeg reads: `http://192.168.1.10:8082/sounds/gong.mp3`
 *  - JSON: `{"url": "...", "volume": 70}`, or `{"file": "/sayit.0/tts.mp3"}` for a file of the ioBroker
 *    file storage (read by the adapter, so no web server is needed), and for control.announce
 *    `"speakers": ["Kitchen", "AA:BB:CC:DD:EE:FF"]` (default: all speakers)
 */

export interface AnnouncementRequest {
    /** URL or local file that ffmpeg reads */
    url?: string;
    /** File in the ioBroker file storage, like "/sayit.0/tts.mp3" */
    file?: string;
    /** Volume of the announcement 0..100; undefined = the volume of the speaker */
    volume?: number;
    /** Names, MAC addresses or ids of the speakers; empty = all (only control.announce and the message) */
    speakers: string[];
}

function toVolume(value: unknown): number | undefined {
    const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
    return Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : undefined;
}

function toList(value: unknown): string[] {
    const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
    return list.map(v => String(v).trim()).filter(Boolean);
}

/**
 * Reads the value of an announce state or the message "announce".
 *
 * @param value URL, JSON text or object
 * @returns the request, or null if it names nothing to play
 */
export function parseAnnouncement(value: unknown): AnnouncementRequest | null {
    let data: unknown = value;
    if (typeof value === 'string') {
        const text = value.trim();
        if (!text) {
            return null;
        }
        if (!text.startsWith('{')) {
            return { url: text, speakers: [] };
        }
        try {
            data = JSON.parse(text);
        } catch {
            return null;
        }
    }
    if (!data || typeof data !== 'object') {
        return null;
    }
    const o = data as Record<string, unknown>;
    const file = typeof o.file === 'string' ? o.file.trim() : '';
    const url = typeof o.url === 'string' ? o.url.trim() : '';
    if (!file && !url) {
        return null;
    }
    return {
        ...(file ? { file } : { url }),
        volume: toVolume(o.volume),
        speakers: toList(o.speakers),
    };
}

/**
 * Splits a file of the ioBroker file storage.
 *
 * @param file like "/sayit.0/tts.mp3?ts=1764351000000"
 * @returns id "sayit.0" and path "tts.mp3", or null if it is no such file
 */
export function splitStorageFile(file: string): { id: string; path: string } | null {
    const m = /^\/?([^/?]+)\/([^?]+)/.exec(file.trim());
    return m ? { id: m[1], path: m[2] } : null;
}
