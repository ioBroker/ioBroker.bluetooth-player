/**
 * Two-dimensional Kalman filter (offset + drift) for the Sendspin clock synchronisation.
 * 1:1 port of the reference implementation (aiosendspin `SendspinTimeFilter`, itself a port of ESPHome).
 *
 * All times are in microseconds. `offset` = server clock - client clock.
 */
const ADAPTIVE_FORGETTING_CUTOFF = 3.0;
const MAX_ERROR_SCALE = 0.5;
const DRIFT_SIGNIFICANCE_THRESHOLD_SQUARED = 2.0 * 2.0;
const MIN_SAMPLES_FOR_FORGETTING = 100;

interface TimeElement {
    lastUpdate: number;
    offset: number;
    drift: number;
    useDrift: boolean;
}

/** Round half away from zero (Python's round() on .5 would be banker's rounding, the spec says away from zero). */
function roundHalfAway(value: number): number {
    return value < 0 ? -Math.round(-value) : Math.round(value);
}

export class SendspinTimeFilter {
    private lastUpdate = 0;
    private count = 0;
    private offset = 0;
    private drift = 0;
    private offsetCovariance = Infinity;
    private offsetDriftCovariance = 0;
    private driftCovariance = 0;
    private readonly processVariance: number;
    private readonly driftProcessVariance: number;
    private readonly forgetVarianceFactor: number;
    private current: TimeElement = { lastUpdate: 0, offset: 0, drift: 0, useDrift: false };

    constructor(processStdDev = 0.0, forgetFactor = 2.0, driftProcessStdDev = 1e-11) {
        this.processVariance = processStdDev * processStdDev;
        this.driftProcessVariance = driftProcessStdDev * driftProcessStdDev;
        this.forgetVarianceFactor = forgetFactor * forgetFactor;
    }

    /**
     * @param measurement ((T2-T1)+(T3-T4))/2 in µs
     * @param maxError ((T4-T1)-(T3-T2))/2 in µs
     * @param timeAdded client time (T4) of the measurement in µs
     */
    update(measurement: number, maxError: number, timeAdded: number): void {
        if (timeAdded <= this.lastUpdate) {
            return;
        }
        if (maxError <= 0) {
            return;
        }
        const dt = timeAdded - this.lastUpdate;
        this.lastUpdate = timeAdded;

        const updateStdDev = maxError * MAX_ERROR_SCALE;
        const measurementVariance = updateStdDev * updateStdDev;

        if (this.count <= 0) {
            this.count++;
            this.offset = measurement;
            this.offsetCovariance = measurementVariance;
            this.drift = 0;
            this.current = { lastUpdate: this.lastUpdate, offset: this.offset, drift: 0, useDrift: false };
            return;
        }

        if (this.count === 1) {
            this.count++;
            this.drift = (measurement - this.offset) / dt;
            this.offset = measurement;
            this.driftCovariance = (this.offsetCovariance + measurementVariance) / (dt * dt);
            this.offsetCovariance = measurementVariance;
            this.current = { lastUpdate: this.lastUpdate, offset: this.offset, drift: this.drift, useDrift: false };
            return;
        }

        // Prediction
        const offset = this.offset + this.drift * dt;
        const dtSquared = dt * dt;
        let newDriftCovariance = this.driftCovariance + dt * this.driftProcessVariance;
        let newOffsetDriftCovariance = this.offsetDriftCovariance + this.driftCovariance * dt;
        let newOffsetCovariance =
            this.offsetCovariance +
            2 * this.offsetDriftCovariance * dt +
            this.driftCovariance * dtSquared +
            dt * this.processVariance;

        // Innovation and adaptive forgetting
        const residual = measurement - offset;
        const maxResidualCutoff = maxError * ADAPTIVE_FORGETTING_CUTOFF;
        if (this.count < MIN_SAMPLES_FOR_FORGETTING) {
            this.count++;
        } else if (Math.abs(residual) > maxResidualCutoff) {
            newDriftCovariance *= this.forgetVarianceFactor;
            newOffsetDriftCovariance *= this.forgetVarianceFactor;
            newOffsetCovariance *= this.forgetVarianceFactor;
        }

        // Update
        const uncertainty = 1.0 / (newOffsetCovariance + measurementVariance);
        const offsetGain = newOffsetCovariance * uncertainty;
        const driftGain = newOffsetDriftCovariance * uncertainty;

        this.offset = offset + offsetGain * residual;
        this.drift += driftGain * residual;

        this.driftCovariance = newDriftCovariance - driftGain * newOffsetDriftCovariance;
        this.offsetDriftCovariance = newOffsetDriftCovariance - driftGain * newOffsetCovariance;
        this.offsetCovariance = newOffsetCovariance - offsetGain * newOffsetCovariance;

        const useDrift = this.drift * this.drift > DRIFT_SIGNIFICANCE_THRESHOLD_SQUARED * this.driftCovariance;
        this.current = { lastUpdate: this.lastUpdate, offset: this.offset, drift: this.drift, useDrift };
    }

    /** Client time (µs) -> server time (µs) */
    computeServerTime(clientTime: number): number {
        const el = this.current;
        const drift = el.useDrift ? el.drift : 0;
        return clientTime + roundHalfAway(el.offset + drift * (clientTime - el.lastUpdate));
    }

    /** Server time (µs) -> client time (µs) */
    computeClientTime(serverTime: number): number {
        const el = this.current;
        const drift = el.useDrift ? el.drift : 0;
        return roundHalfAway((serverTime - el.offset + drift * el.lastUpdate) / (1 + drift));
    }

    reset(): void {
        this.count = 0;
        this.lastUpdate = 0;
        this.offset = 0;
        this.drift = 0;
        this.offsetCovariance = Infinity;
        this.offsetDriftCovariance = 0;
        this.driftCovariance = 0;
        this.current = { lastUpdate: 0, offset: 0, drift: 0, useDrift: false };
    }

    get sampleCount(): number {
        return this.count;
    }

    get isSynchronized(): boolean {
        return this.count >= 2 && Number.isFinite(this.offsetCovariance);
    }

    /** Standard deviation estimate of the offset in µs */
    get error(): number {
        return Math.round(Math.sqrt(this.offsetCovariance));
    }

    get currentOffset(): number {
        return this.offset;
    }
}
