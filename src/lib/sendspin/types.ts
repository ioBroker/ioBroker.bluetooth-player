export type AudioCodec = 'pcm' | 'flac' | 'opus';

export interface SendspinAudioFormat {
    codec: AudioCodec;
    sampleRate: number;
    channels: number;
    bitDepth: number;
}

/** A player audio chunk with its play time already converted to the local monotonic clock. */
export interface SendspinAudioChunk {
    /** Local monotonic time (µs) at which the first sample must be audible (before output delay compensation) */
    clientTimeUs: number;
    /** Original server timestamp (µs) */
    serverTimeUs: number;
    /** Encoded audio (PCM: interleaved little-endian signed samples) */
    data: Buffer;
    format: SendspinAudioFormat;
}

export interface SendspinMetadata {
    title?: string | null;
    artist?: string | null;
    album?: string | null;
    albumArtist?: string | null;
    artworkUrl?: string | null;
    year?: number | null;
    track?: number | null;
    /** Track progress in ms at `timestampUs` */
    progressMs?: number | null;
    /** Track duration in ms (0 = unknown) */
    durationMs?: number | null;
    /** Playback speed x1000 (0 = paused) */
    playbackSpeed?: number | null;
}

export interface SendspinGroupInfo {
    /** 'playing' or 'stopped' (other values possible in future versions) */
    playbackState: string;
    groupId: string;
    groupName: string;
}

export interface SendspinControllerState {
    supportedCommands: string[];
    volume?: number;
    muted?: boolean;
    repeat?: string;
    shuffle?: boolean;
}

/** A long-term pairing with one Sendspin server. */
export interface SendspinPairingRecord {
    serverId: string;
    /** base64url of the 32-byte long-term PSK */
    psk: string;
    pskId: string;
    serverName?: string;
}

/** Everything a Sendspin client must keep across restarts. */
export interface SendspinPersistedState {
    /** base64url of the X25519 private key (the public key is the client_id) */
    privateKey?: string;
    /** base64url of the 32-byte pairing PSK (shown to the user as a pairing token) */
    pairingPsk?: string;
    records?: SendspinPairingRecord[];
    outputDelayMs?: number;
    volume?: number;
    muted?: boolean;
    lastPlaybackServerId?: string;
}

export type SendspinControllerCommand =
    | 'play'
    | 'pause'
    | 'stop'
    | 'next'
    | 'previous'
    | 'repeat_off'
    | 'repeat_one'
    | 'repeat_all'
    | 'shuffle'
    | 'unshuffle'
    | 'switch';

export interface Logger {
    /** The log level of the instance (ioBroker logger), if known */
    readonly level?: string;
    debug(msg: string): void;
    info(msg: string): void;
    warn(msg: string): void;
    error(msg: string): void;
}
