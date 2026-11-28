/**
 * Prepares the Linux host for Bluetooth audio, so that nothing has to be set up on the command line:
 *  - installs the missing packages (apt)
 *  - allows the ioBroker user to use BlueZ and bluez-alsa over D-Bus (a policy file - this needs no
 *    group membership and therefore no restart of ioBroker)
 *  - unblocks Bluetooth (rfkill)
 *  - enables the services (bluetooth, bluealsa) and stops the ones that get in the way
 *
 * Root rights come from the sudo rules the ioBroker installer creates (`systemd-run` and `apt-get`
 * without password). In a hardened installation without sudo the commands are only reported.
 */
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { OutputBackend } from './audioOutput';
import type { Logger } from './sendspin/types';

export const DBUS_POLICY_FILE = '/etc/dbus-1/system.d/iobroker-bluetooth-player.conf';

const APT_TIMEOUT_MS = 15 * 60_000;
const COMMAND_TIMEOUT_MS = 60_000;

interface ExecResult {
    code: number;
    stdout: string;
    stderr: string;
    /** The binary does not exist */
    missing: boolean;
}

type RootMode = 'root' | 'systemd-run' | 'sudo' | 'none';

export interface SetupOptions {
    backend: OutputBackend;
    airplay: boolean;
    /** Directory for temporary files (readable by root) */
    dataDir: string;
    /** false: only check and report, change nothing */
    autoSetup: boolean;
}

export interface SetupReport {
    /** What was changed */
    done: string[];
    /** What is fine already */
    ok: string[];
    /** What could not be fixed */
    problems: string[];
    /** Commands to run by hand when the adapter has no root rights */
    manual: string[];
}

function exec(
    binary: string,
    args: string[],
    timeoutMs = COMMAND_TIMEOUT_MS,
    env?: NodeJS.ProcessEnv,
): Promise<ExecResult> {
    return new Promise(resolve => {
        const child = execFile(
            binary,
            args,
            { timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024, env },
            (error, stdout, stderr) => {
                const err = error as (Error & { code?: number | string }) | null;
                resolve({
                    code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
                    stdout: String(stdout || ''),
                    stderr: String(stderr || ''),
                    missing: err?.code === 'ENOENT',
                });
            },
        );
        child.stdin?.end();
    });
}

function lastLine(result: ExecResult): string {
    const text = `${result.stderr}\n${result.stdout}`.trim().split('\n').filter(Boolean);
    return text.pop()?.trim() || `exit code ${result.code}`;
}

/** Packages the adapter needs for the chosen audio system (Debian / Raspberry Pi OS names) */
export function requiredPackages(backend: OutputBackend, airplay: boolean): string[] {
    const packages = ['bluez', 'ffmpeg'];
    if (backend === 'bluealsa') {
        packages.push('bluez-alsa-utils', 'libasound2-plugin-bluez', 'alsa-utils');
    } else if (backend === 'pulse') {
        packages.push('pulseaudio-utils');
    }
    if (airplay) {
        // shairport-sync announces the receivers with Avahi (only recommended by the package)
        packages.push('shairport-sync', 'avahi-daemon');
    }
    return packages;
}

/** D-Bus policy that allows `user` to talk to BlueZ (bluetoothctl) and bluez-alsa (aplay) */
export function dbusPolicy(user: string): string {
    return [
        '<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-BUS Bus Configuration 1.0//EN"',
        ' "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">',
        '<busconfig>',
        '  <!-- created by ioBroker.bluetooth-player: Bluetooth speakers for the ioBroker user -->',
        `  <policy user="${user}">`,
        '    <allow send_destination="org.bluez"/>',
        '    <allow send_destination="org.bluealsa"/>',
        '  </policy>',
        '</busconfig>',
        '',
    ].join('\n');
}

export class SystemSetup {
    private rootMode: RootMode | null = null;

    constructor(private readonly log: Logger) {}

    /** How root commands are run */
    private async detectRootMode(): Promise<RootMode> {
        if (this.rootMode) {
            return this.rootMode;
        }
        if (typeof process.getuid === 'function' && process.getuid() === 0) {
            this.rootMode = 'root';
        } else if ((await exec('sudo', ['-n', 'systemd-run', '--version'])).code === 0) {
            // standard ioBroker installation: "systemd-run" may be used with sudo without password
            this.rootMode = 'systemd-run';
        } else if ((await exec('sudo', ['-n', 'true'])).code === 0) {
            this.rootMode = 'sudo';
        } else {
            this.rootMode = 'none';
        }
        return this.rootMode;
    }

    private async asRoot(
        command: string,
        args: string[],
        timeoutMs = COMMAND_TIMEOUT_MS,
        env: Record<string, string> = {},
    ): Promise<ExecResult> {
        const mode = await this.detectRootMode();
        const envArgs = Object.entries(env).map(([key, value]) => `${key}=${value}`);
        this.log.debug(`as root: ${[...envArgs, command, ...args].join(' ')}`);
        switch (mode) {
            case 'root':
                return exec(command, args, timeoutMs, { ...process.env, ...env });
            case 'systemd-run':
                return exec(
                    'sudo',
                    [
                        '-n',
                        'systemd-run',
                        '--quiet',
                        '--wait',
                        '--pipe',
                        '--collect',
                        ...envArgs.map(e => `--setenv=${e}`),
                        '--',
                        command,
                        ...args,
                    ],
                    timeoutMs,
                );
            case 'sudo':
                return exec('sudo', ['-n', 'env', ...envArgs, command, ...args], timeoutMs);
            default:
                return { code: 1, stdout: '', stderr: 'no root rights (sudo)', missing: false };
        }
    }

    private async installPackages(packages: string[]): Promise<ExecResult> {
        const args = [
            '-y',
            '-q',
            '--no-install-recommends',
            '-o',
            'Dpkg::Options::=--force-confdef',
            '-o',
            'Dpkg::Options::=--force-confold',
            'install',
            ...packages,
        ];
        const env = { DEBIAN_FRONTEND: 'noninteractive' };
        let result = await this.asRoot('apt-get', args, APT_TIMEOUT_MS, env);
        if (result.code !== 0) {
            // the package lists may be outdated
            await this.asRoot('apt-get', ['update', '-q'], APT_TIMEOUT_MS, env);
            result = await this.asRoot('apt-get', args, APT_TIMEOUT_MS, env);
        }
        return result;
    }

    /**
     * Installs the missing packages of a list (for the check buttons). After installing shairport-sync its
     * system service is disabled, as the adapter runs its own receivers.
     */
    async ensure(packages: string[], autoSetup: boolean): Promise<SetupReport> {
        const report: SetupReport = { done: [], ok: [], problems: [], manual: [] };
        if (process.platform !== 'linux') {
            return report;
        }
        const canRoot = autoSetup && (await this.detectRootMode()) !== 'none';
        await this.ensurePackageList(packages, report, canRoot);
        if (packages.includes('shairport-sync')) {
            await this.ensureService('shairport-sync', false, 'the adapter starts its own receivers', report, canRoot);
        }
        return report;
    }

    /** "active", "inactive", "failed", ... or "" without systemd */
    async serviceState(name: string): Promise<string> {
        const result = await exec('systemctl', ['is-active', name]);
        return result.missing ? '' : result.stdout.trim() || result.stderr.trim();
    }

    private async ensurePackages(options: SetupOptions, report: SetupReport, canRoot: boolean): Promise<void> {
        await this.ensurePackageList(requiredPackages(options.backend, options.airplay), report, canRoot);
    }

    private async ensurePackageList(packages: string[], report: SetupReport, canRoot: boolean): Promise<void> {
        const missing: string[] = [];
        for (const name of packages) {
            const result = await exec('dpkg-query', ['-W', '-f=${Status}', name]);
            if (result.missing) {
                // not a Debian based system - cannot check the packages
                return;
            }
            if (!result.stdout.includes('install ok installed')) {
                missing.push(name);
            }
        }
        if (!missing.length) {
            report.ok.push(`packages installed: ${packages.join(', ')}`);
            return;
        }
        if (!canRoot) {
            report.manual.push(`sudo apt-get install -y ${missing.join(' ')}`);
            return;
        }
        this.log.info(`Installing ${missing.join(', ')} - this can take a few minutes`);
        const result = await this.installPackages(missing);
        if (result.code === 0) {
            report.done.push(`installed ${missing.join(', ')}`);
        } else {
            report.problems.push(`cannot install ${missing.join(', ')}: ${lastLine(result)}`);
        }
    }

    private async ensureDbusPolicy(options: SetupOptions, report: SetupReport, canRoot: boolean): Promise<void> {
        const user = os.userInfo().username;
        if (user === 'root') {
            return;
        }
        if (!/^[a-z_][a-z0-9_.-]*$/i.test(user)) {
            report.problems.push(`unusual user name "${user}" - D-Bus permission not set`);
            return;
        }
        try {
            await fs.access(path.dirname(DBUS_POLICY_FILE));
        } catch {
            report.problems.push(`${path.dirname(DBUS_POLICY_FILE)} does not exist (D-Bus missing?)`);
            return;
        }
        const content = dbusPolicy(user);
        const current = await fs.readFile(DBUS_POLICY_FILE, 'utf8').catch(() => null);
        if (current === content) {
            report.ok.push(`user ${user} may use Bluetooth and bluez-alsa (${DBUS_POLICY_FILE})`);
            return;
        }
        if (!canRoot) {
            report.manual.push(`sudo usermod -aG bluetooth,audio ${user} && sudo systemctl restart iobroker`);
            return;
        }
        const tmp = path.join(options.dataDir, 'dbus-policy.conf');
        await fs.mkdir(options.dataDir, { recursive: true });
        await fs.writeFile(tmp, content, { encoding: 'utf8', mode: 0o644 });
        const result = await this.asRoot('install', ['-m', '0644', tmp, DBUS_POLICY_FILE]);
        await fs.unlink(tmp).catch(() => undefined);
        if (result.code !== 0) {
            report.problems.push(`cannot write ${DBUS_POLICY_FILE}: ${lastLine(result)}`);
            return;
        }
        // dbus-daemon reloads its configuration by itself, a reload makes it immediate
        await this.asRoot('systemctl', ['reload', 'dbus']);
        report.done.push(`allowed user ${user} to use Bluetooth and bluez-alsa (${DBUS_POLICY_FILE})`);
    }

    private async ensureUnblocked(report: SetupReport, canRoot: boolean): Promise<void> {
        let blocked = false;
        try {
            for (const entry of await fs.readdir('/sys/class/rfkill')) {
                const dir = path.join('/sys/class/rfkill', entry);
                const type = (await fs.readFile(path.join(dir, 'type'), 'utf8')).trim();
                const soft = (await fs.readFile(path.join(dir, 'soft'), 'utf8')).trim();
                if (type === 'bluetooth' && soft === '1') {
                    blocked = true;
                }
            }
        } catch {
            return;
        }
        if (!blocked) {
            return;
        }
        if (!canRoot) {
            report.manual.push('sudo rfkill unblock bluetooth');
            return;
        }
        const result = await this.asRoot('sh', [
            '-c',
            'for f in /sys/class/rfkill/*; do [ "$(cat "$f/type")" = bluetooth ] && echo 0 > "$f/soft"; done; true',
        ]);
        if (result.code === 0) {
            report.done.push('unblocked Bluetooth (rfkill)');
        } else {
            report.problems.push(`cannot unblock Bluetooth: ${lastLine(result)}`);
        }
    }

    /** Starts and enables (wanted) or stops and disables (not wanted) a systemd service */
    private async ensureService(
        name: string,
        wanted: boolean,
        reason: string,
        report: SetupReport,
        canRoot: boolean,
    ): Promise<void> {
        const enabled = await exec('systemctl', ['is-enabled', name]);
        if (enabled.missing) {
            return;
        }
        const enabledState = enabled.stdout.trim().split('\n')[0];
        if (!enabledState) {
            // unit does not exist
            if (wanted) {
                report.problems.push(`service ${name} does not exist`);
            }
            return;
        }
        const active = (await exec('systemctl', ['is-active', name])).stdout.trim().split('\n')[0] === 'active';
        if (wanted) {
            if (enabledState === 'masked') {
                report.problems.push(`service ${name} is masked (sudo systemctl unmask ${name})`);
                return;
            }
            if (active && enabledState !== 'disabled') {
                report.ok.push(`service ${name} is running`);
                return;
            }
            if (!canRoot) {
                report.manual.push(`sudo systemctl enable --now ${name}`);
                return;
            }
            const result = await this.asRoot('systemctl', ['enable', '--now', name]);
            if (result.code === 0) {
                report.done.push(`started service ${name}`);
            } else {
                report.problems.push(`cannot start service ${name}: ${lastLine(result)}`);
            }
        } else if (active || enabledState === 'enabled') {
            if (!canRoot) {
                report.manual.push(`sudo systemctl disable --now ${name}`);
                return;
            }
            const result = await this.asRoot('systemctl', ['disable', '--now', name]);
            if (result.code === 0) {
                report.done.push(`stopped service ${name} (${reason})`);
            } else {
                report.problems.push(`cannot stop service ${name}: ${lastLine(result)}`);
            }
        }
    }

    async run(options: SetupOptions): Promise<SetupReport> {
        const report: SetupReport = { done: [], ok: [], problems: [], manual: [] };
        if (process.platform !== 'linux') {
            return report;
        }
        const mode = options.autoSetup ? await this.detectRootMode() : 'none';
        const canRoot = mode !== 'none';

        await this.ensurePackages(options, report, canRoot);
        await this.ensureDbusPolicy(options, report, canRoot);
        await this.ensureUnblocked(report, canRoot);
        await this.ensureService('bluetooth', true, '', report, canRoot);
        if (options.backend === 'bluealsa') {
            await this.ensureService('bluealsa', true, '', report, canRoot);
        } else if (options.backend === 'pulse') {
            await this.ensureService('bluealsa', false, 'conflicts with PipeWire / PulseAudio', report, canRoot);
        }
        if (options.airplay) {
            // the adapter runs its own shairport-sync per speaker
            await this.ensureService('shairport-sync', false, 'the adapter starts its own receivers', report, canRoot);
        }

        for (const line of report.done) {
            this.log.info(`System setup: ${line}`);
        }
        for (const line of report.problems) {
            this.log.warn(`System setup: ${line}`);
        }
        if (report.manual.length) {
            this.log.warn(
                options.autoSetup
                    ? `The adapter has no root rights (sudo) to set up the system. Run once on this host: ${report.manual.join(' ; ')}`
                    : `Automatic system setup is off. Run once on this host: ${report.manual.join(' ; ')}`,
            );
        }
        return report;
    }
}
