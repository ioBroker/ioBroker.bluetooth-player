// Augments the ioBroker adapter config with the settings of this adapter (admin/jsonConfig.json)
export interface SpeakerConfigRow {
    enabled: boolean;
    mac: string;
    name: string;
    /** Reconnect the speaker whenever it is reachable (otherwise only on demand when playing) */
    keepConnected: boolean;
    /** Expose the speaker as Sendspin (Music Assistant) player */
    sendspin: boolean;
    /** Expose the speaker as AirPlay receiver (needs shairport-sync) */
    airplay: boolean;
    /** 0/empty = automatic */
    sendspinPort?: number | string;
    /** 0/empty = automatic */
    airplayPort?: number | string;
    /** Output delay in ms (latency of the Bluetooth chain), empty = default */
    outputDelay?: number | string;
}

declare global {
    namespace ioBroker {
        interface AdapterConfig {
            speakers: SpeakerConfigRow[];
            backend: 'pulse' | 'bluealsa' | 'custom';
            pulseServer: string;
            latencyMs: number;
            customCommand: string;
            ffmpegPath: string;
            shairportPath: string;
            bluetoothctlPath: string;
            /** MAC address of the Bluetooth controller for the speakers, empty = first free one */
            controller: string;
            sendspinBasePort: number;
            airplayBasePort: number;
            defaultOutputDelay: number;
            leadTimeMs: number;
            pollInterval: number;
            reconnectInterval: number;
            idleTimeout: number;
            bindAddress: string;
            /** Install packages, set permissions and enable services automatically (needs sudo) */
            autoSetup: boolean;
            /** UI helper fields (not used by the adapter) */
            pairMac?: string;
            /** Speaker for the test sound (MAC) */
            testSpeaker?: string;
            scanTime?: number;
        }
    }
}

export {};
