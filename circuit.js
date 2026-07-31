'use strict';

/**
 * @fileoverview Circuit breaker implementation for resilient async operations.
 *
 * A circuit breaker protects systems from repeated calls to a failing downstream
 * service. When failures cross a configured threshold, the breaker "trips" and
 * rejects calls immediately (fail-fast). After a recovery timeout, a limited
 * number of probe calls are allowed (half-open) to test whether the downstream
 * has recovered before fully closing the circuit again.
 *
 * States:
 *   - CLOSED     — normal operation, calls flow through
 *   - OPEN       — failing fast, all calls rejected with CircuitOpenError
 *   - HALF_OPEN  — testing recovery, N probe calls allowed
 *
 * Zero runtime dependencies. Targets Node.js >=18.
 */

/**
 * Error thrown when a call is rejected because the circuit is open.
 * @extends Error
 */
class CircuitOpenError extends Error {
  /**
   * @param {string} message
   * @param {Object} [opts]
   * @param {number} [opts.retryAfterMs] — ms until the breaker will transition to half-open.
   * @param {string} [opts.state] — current breaker state at rejection time.
   */
  constructor(message, opts = {}) {
    super(message);
    this.name = 'CircuitOpenError';
    if (opts.retryAfterMs !== undefined) this.retryAfterMs = opts.retryAfterMs;
    if (opts.state !== undefined) this.state = opts.state;
  }
}

/**
 * @typedef {Object} CircuitBreakerOptions
 * @property {number} [failureThreshold=5]     — consecutive failures before tripping OPEN.
 * @property {number} [successThreshold=2]     — consecutive successes in HALF_OPEN before closing.
 * @property {number} [recoveryTimeout=30000]  — ms to wait in OPEN before going HALF_OPEN.
 * @property {number} [halfOpenMax=3]          — max concurrent probe calls in HALF_OPEN.
 * @property {number} [timeout=0]              — per-call timeout in ms (0 disables).
 * @property {(err: Error) => boolean} [shouldTrip] — predicate to decide if an error counts.
 * @property {string} [name='circuit']         — label for logs/metrics.
 */

/**
 * @typedef {Object} CircuitMetrics
 * @property {number} fires
 * @property {number} successes
 * @property {number} failures
 * @property {number} rejects
 * @property {number} timeouts
 * @property {number} stateChanges
 * @property {number} lastFailureAt   — epoch ms, or null.
 * @property {number} lastSuccessAt   — epoch ms, or null.
 * @property {number} openedAt        — epoch ms, or null.
 * @property {number} closedAt        — epoch ms, or null.
 * @property {number} halfOpenAt      — epoch ms, or null.
 */

/** @type {'CLOSED' | 'OPEN' | 'HALF_OPEN'} */
const CLOSED = 'CLOSED';
const OPEN = 'OPEN';
const HALF_OPEN = 'HALF_OPEN';

/** Event names emitted by the breaker (see #on). */
const EVENT_NAMES = Object.freeze([
  'success',
  'failure',
  'reject',
  'timeout',
  'open',
  'half-open',
  'close',
]);

class CircuitBreaker {
  /**
   * @param {CircuitBreakerOptions} [options]
   */
  constructor(options = {}) {
    const {
      failureThreshold = 5,
      successThreshold = 2,
      recoveryTimeout = 30000,
      halfOpenMax = 3,
      timeout = 0,
      shouldTrip,
      name = 'circuit',
    } = options;

    if (!Number.isInteger(failureThreshold) || failureThreshold < 1) {
      throw new RangeError('failureThreshold must be a positive integer');
    }
    if (!Number.isInteger(successThreshold) || successThreshold < 1) {
      throw new RangeError('successThreshold must be a positive integer');
    }
    if (!Number.isFinite(recoveryTimeout) || recoveryTimeout < 0) {
      throw new RangeError('recoveryTimeout must be a non-negative number');
    }
    if (!Number.isInteger(halfOpenMax) || halfOpenMax < 1) {
      throw new RangeError('halfOpenMax must be a positive integer');
    }
    if (!Number.isFinite(timeout) || timeout < 0) {
      throw new RangeError('timeout must be a non-negative number');
    }

    /** @private */
    this._opts = Object.freeze({
      failureThreshold,
      successThreshold,
      recoveryTimeout,
      halfOpenMax,
      timeout,
      shouldTrip: typeof shouldTrip === 'function' ? shouldTrip : null,
      name,
    });

    this.name = name;
    /** @type {'CLOSED' | 'OPEN' | 'HALF_OPEN'} */
    this.state = CLOSED;

    /** @private */ this._consecutiveFailures = 0;
    /** @private */ this._consecutiveSuccesses = 0;
    /** @private */ this._halfOpenInFlight = 0;
    /** @private */ this._openedAt = null;
    /** @private */ this._halfOpenAt = null;
    /** @private */ this._closedAt = Date.now();
    /** @private */ this._lastFailureAt = null;
    /** @private */ this._lastSuccessAt = null;
    /** @private */ this._timer = null;
    /** @private */ this._listeners = new Map();
    /** @private */ this._metrics = {
      fires: 0,
      successes: 0,
      failures: 0,
      rejects: 0,
      timeouts: 0,
      stateChanges: 0,
      lastFailureAt: null,
      lastSuccessAt: null,
      openedAt: null,
      closedAt: this._closedAt,
      halfOpenAt: null,
    };
  }

  /** @returns {CircuitMetrics} */
  get metrics() {
    return {
      ...this._metrics,
      lastFailureAt: this._lastFailureAt,
      lastSuccessAt: this._lastSuccessAt,
      openedAt: this._openedAt,
      closedAt: this._closedAt,
      halfOpenAt: this._halfOpenAt,
    };
  }

  get options() {
    return this._opts;
  }

  /**
   * Subscribe to a breaker event. Returns an unsubscribe function.
   * @param {string} event — one of EVENT_NAMES
   * @param {(payload: any) => void} listener
   * @returns {() => void}
   */
  on(event, listener) {
    if (!EVENT_NAMES.includes(event)) {
      throw new RangeError(`Unknown event "${event}". Valid: ${EVENT_NAMES.join(', ')}`);
    }
    if (typeof listener !== 'function') {
      throw new TypeError('listener must be a function');
    }
    const arr = this._listeners.get(event) || [];
    arr.push(listener);
    this._listeners.set(event, arr);
    return () => this.off(event, listener);
  }

  /**
   * Remove a previously registered listener. No-op if not present.
   * @param {string} event
   * @param {(payload: any) => void} listener
   */
  off(event, listener) {
    const arr = this._listeners.get(event);
    if (!arr) return;
    const i = arr.indexOf(listener);
    if (i >= 0) arr.splice(i, 1);
  }

  /**
   * Register a one-shot listener.
   * @param {string} event
   * @param {(payload: any) => void} listener
   */
  once(event, listener) {
    const off = this.on(event, (payload) => {
      off();
      listener(payload);
    });
    return off;
  }

  /** @private */
  _emit(event, payload) {
    const arr = this._listeners.get(event);
    if (!arr || arr.length === 0) return;
    for (const fn of arr.slice()) {
      try {
        fn(payload);
      } catch (_err) {
        // listeners must not break the breaker
      }
    }
  }

  /**
   * Force the breaker to OPEN immediately. Useful for manual override.
   * @param {Error} [reason]
   */
  open(reason) {
    this._transitionTo(OPEN, reason ? { reason } : undefined);
  }

  /** Manually close the breaker, resetting counters. */
  close() {
    this._transitionTo(CLOSED);
  }

  /** @returns {boolean} — true if currently allowing calls through. */
  isAllowing() {
    return this.state !== OPEN;
  }

  /**
   * Execute `fn` through the breaker. Errors fall through unless the circuit
   * is OPEN (CircuitOpenError) or the per-call timeout fires.
   *
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  async execute(fn) {
    if (typeof fn !== 'function') {
      throw new TypeError('execute(fn): fn must be a function');
    }

    this._metrics.fires += 1;

    // OPEN — fail fast, scheduling transition to HALF_OPEN if not already.
    if (this.state === OPEN) {
      this._metrics.rejects += 1;
      const retryAfterMs = this._openedAt
        ? Math.max(0, this._opts.recoveryTimeout - (Date.now() - this._openedAt))
        : 0;
      const err = new CircuitOpenError(
        `Circuit "${this.name}" is OPEN; failing fast`,
        { retryAfterMs, state: this.state }
      );
      if (retryAfterMs <= 0) {
        // Recovery timeout already elapsed — schedule an immediate half-open attempt.
        this._scheduleHalfOpen(0);
      } else {
        this._scheduleHalfOpen(retryAfterMs);
      }
      this._emit('reject', { err });
      throw err;
    }

    // HALF_OPEN — allow up to halfOpenMax concurrent probes.
    if (this.state === HALF_OPEN) {
      if (this._halfOpenInFlight >= this._opts.halfOpenMax) {
        this._metrics.rejects += 1;
        const err = new CircuitOpenError(
          `Circuit "${this.name}" is HALF_OPEN; probe slots full`,
          { retryAfterMs: 0, state: this.state }
        );
        this._emit('reject', { err });
        throw err;
      }
      this._halfOpenInFlight += 1;
    }

    try {
      const result = await this._invoke(fn);
      this._onSuccess();
      return result;
    } catch (err) {
      this._onFailure(err);
      throw err;
    } finally {
      if (this.state === HALF_OPEN) {
        this._halfOpenInFlight = Math.max(0, this._halfOpenInFlight - 1);
      }
    }
  }

  /** @private */
  async _invoke(fn) {
    const t = this._opts.timeout;
    if (t <= 0) return fn();
    return new Promise((resolve, reject) => {
      let timer = null;
      let settled = false;
      const onSettle = () => {
        if (timer) clearTimeout(timer);
        timer = null;
      };
      const p = Promise.resolve()
        .then(() => fn())
        .then((v) => {
          if (settled) return;
          settled = true;
          onSettle();
          resolve(v);
        })
        .catch((e) => {
          if (settled) return;
          settled = true;
          onSettle();
          reject(e);
        });
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const err = new Error(`Circuit "${this.name}" call timed out after ${t}ms`);
        err.name = 'CircuitTimeoutError';
        err.code = 'CIRCUIT_TIMEOUT';
        /** @type {any} */ (err).cause = new Error('timeout');
        this._metrics.timeouts += 1;
        this._emit('timeout', { timeoutMs: t });
        reject(err);
      }, t);
      // If p rejects with our timeout error we don't want an unhandled rejection.
      if (timer && typeof timer.unref === 'function') timer.unref();
      void p;
    });
  }

  /** @private */
  _onSuccess() {
    this._metrics.successes += 1;
    this._lastSuccessAt = Date.now();
    this._emit('success', {});

    if (this.state === HALF_OPEN) {
      this._consecutiveSuccesses += 1;
      if (this._consecutiveSuccesses >= this._opts.successThreshold) {
        this._transitionTo(CLOSED);
      }
    } else if (this.state === CLOSED) {
      this._consecutiveFailures = 0;
    }
  }

  /** @private */
  _onFailure(err) {
    // Filter via shouldTrip (if provided).
    const t = this._opts.shouldTrip;
    if (t && !t(err)) {
      // Treat non-tripping errors like successes for counter purposes.
      this._metrics.successes += 1;
      this._lastSuccessAt = Date.now();
      this._emit('success', { ignored: true });
      if (this.state === CLOSED) this._consecutiveFailures = 0;
      return;
    }

    this._metrics.failures += 1;
    this._lastFailureAt = Date.now();
    this._emit('failure', { err });

    if (this.state === HALF_OPEN) {
      // Any failure in half-open immediately re-opens the circuit.
      this._transitionTo(OPEN, { reason: err });
      return;
    }

    if (this.state === CLOSED) {
      this._consecutiveFailures += 1;
      if (this._consecutiveFailures >= this._opts.failureThreshold) {
        this._transitionTo(OPEN, { reason: err });
      }
    }
  }

  /** @private */
  _transitionTo(nextState, meta) {
    if (this.state === nextState) return;

    const prev = this.state;
    this.state = nextState;
    this._metrics.stateChanges += 1;

    if (nextState === CLOSED) {
      this._consecutiveFailures = 0;
      this._consecutiveSuccesses = 0;
      this._halfOpenInFlight = 0;
      this._closedAt = Date.now();
      this._metrics.closedAt = this._closedAt;
      if (this._timer) {
        clearTimeout(this._timer);
        this._timer = null;
      }
      this._emit('close', { previous: prev, ...(meta || {}) });
    } else if (nextState === OPEN) {
      this._consecutiveSuccesses = 0;
      this._openedAt = Date.now();
      this._halfOpenInFlight = 0;
      this._metrics.openedAt = this._openedAt;
      // Always schedule a half-open transition; if recoveryTimeout is 0 the
      // call site will trigger on next execute().
      this._scheduleHalfOpen(this._opts.recoveryTimeout);
      this._emit('open', { previous: prev, ...(meta || {}) });
    } else if (nextState === HALF_OPEN) {
      this._consecutiveSuccesses = 0;
      this._consecutiveFailures = 0;
      this._halfOpenInFlight = 0;
      this._halfOpenAt = Date.now();
      this._metrics.halfOpenAt = this._halfOpenAt;
      this._emit('half-open', { previous: prev, ...(meta || {}) });
    }
  }

  /** @private */
  _scheduleHalfOpen(delay) {
    if (this._timer) {
      // Existing scheduled transition — let it run unless we're already going earlier.
      return;
    }
    if (this.state !== OPEN) return;
    const safe = Math.max(0, delay | 0);
    this._timer = setTimeout(() => {
      this._timer = null;
      if (this.state === OPEN) {
        this._transitionTo(HALF_OPEN);
      }
    }, safe);
    if (this._timer && typeof this._timer.unref === 'function') this._timer.unref();
  }

  /**
   * Tear down timers/listeners (mostly relevant for tests / graceful shutdown).
   */
  destroy() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    this._listeners.clear();
  }
}

CircuitBreaker.CircuitOpenError = CircuitOpenError;
CircuitBreaker.STATES = Object.freeze({ CLOSED, OPEN, HALF_OPEN });
CircuitBreaker.EVENTS = EVENT_NAMES;

module.exports = { CircuitBreaker, CircuitOpenError };
