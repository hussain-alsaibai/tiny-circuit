'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { CircuitBreaker, CircuitOpenError } = require('./circuit');

const delay = (ms, value) => new Promise((res) => setTimeout(() => res(value), ms));

// ────────────────────────────────────────────────────────────────────────────
// Construction & validation
// ────────────────────────────────────────────────────────────────────────────

test('constructor: defaults', () => {
  const cb = new CircuitBreaker();
  assert.equal(cb.state, 'CLOSED');
  assert.equal(cb.options.failureThreshold, 5);
  assert.equal(cb.options.recoveryTimeout, 30000);
  assert.equal(cb.options.halfOpenMax, 3);
  assert.equal(cb.options.timeout, 0);
  assert.equal(cb.options.name, 'circuit');
});

test('constructor: rejects invalid failureThreshold', () => {
  assert.throws(() => new CircuitBreaker({ failureThreshold: 0 }), RangeError);
  assert.throws(() => new CircuitBreaker({ failureThreshold: -1 }), RangeError);
  assert.throws(() => new CircuitBreaker({ failureThreshold: 1.5 }), RangeError);
  assert.throws(() => new CircuitBreaker({ failureThreshold: 'banana' }), RangeError);
});

test('constructor: rejects invalid recoveryTimeout', () => {
  assert.throws(() => new CircuitBreaker({ recoveryTimeout: -1 }), RangeError);
});

test('constructor: rejects invalid halfOpenMax', () => {
  assert.throws(() => new CircuitBreaker({ halfOpenMax: 0 }), RangeError);
});

test('constructor: rejects invalid timeout', () => {
  assert.throws(() => new CircuitBreaker({ timeout: -1 }), RangeError);
});

test('constructor: custom name', () => {
  const cb = new CircuitBreaker({ name: 'anthropic-api' });
  assert.equal(cb.name, 'anthropic-api');
});

// ────────────────────────────────────────────────────────────────────────────
// Basic CLOSED behavior
// ────────────────────────────────────────────────────────────────────────────

test('closed: passes results through', async () => {
  const cb = new CircuitBreaker({ failureThreshold: 3 });
  const r = await cb.execute(async () => 42);
  assert.equal(r, 42);
  assert.equal(cb.state, 'CLOSED');
  assert.equal(cb.metrics.successes, 1);
});

test('closed: propagates errors and counts them', async () => {
  const cb = new CircuitBreaker({ failureThreshold: 3 });
  await assert.rejects(cb.execute(async () => { throw new Error('boom'); }), /boom/);
  assert.equal(cb.metrics.failures, 1);
  assert.equal(cb.metrics.successes, 0);
  assert.equal(cb.state, 'CLOSED');
});

// ────────────────────────────────────────────────────────────────────────────
// Tripping to OPEN
// ────────────────────────────────────────────────────────────────────────────

test('opens after N consecutive failures', async () => {
  const cb = new CircuitBreaker({ failureThreshold: 3, recoveryTimeout: 50 });
  const fail = async () => { throw new Error('x'); };

  for (let i = 0; i < 2; i++) {
    await assert.rejects(cb.execute(fail));
  }
  assert.equal(cb.state, 'CLOSED');

  await assert.rejects(cb.execute(fail));
  assert.equal(cb.state, 'OPEN');

  // While open, fails fast.
  const before = cb.metrics.fires;
  await assert.rejects(
    cb.execute(async () => 'should not be called'),
    (err) => err instanceof CircuitOpenError
  );
  // fire counter still increments (the attempt was made), but fn didn't run.
  assert.equal(cb.metrics.fires, before + 1);
  assert.equal(cb.metrics.rejects, 1);
});

test('intermittent success resets the failure window', async () => {
  const cb = new CircuitBreaker({ failureThreshold: 3 });
  const fail = async () => { throw new Error('x'); };

  await assert.rejects(cb.execute(fail));
  await assert.rejects(cb.execute(fail));
  // Success in between resets the consecutive-failures counter.
  await cb.execute(async () => 'ok');
  await assert.rejects(cb.execute(fail));
  await assert.rejects(cb.execute(fail));
  // Still closed: only 2 consecutive failures since the success.
  assert.equal(cb.state, 'CLOSED');
  await assert.rejects(cb.execute(fail));
  assert.equal(cb.state, 'OPEN');
});

// ────────────────────────────────────────────────────────────────────────────
// HALF_OPEN transitions
// ────────────────────────────────────────────────────────────────────────────

test('after recoveryTimeout, transitions to HALF_OPEN', async () => {
  const cb = new CircuitBreaker({ failureThreshold: 1, recoveryTimeout: 30 });

  await assert.rejects(cb.execute(async () => { throw new Error('x'); }));
  assert.equal(cb.state, 'OPEN');

  // Wait past the recovery timeout.
  await delay(50);
  // First execute after timeout flips the state to HALF_OPEN.
  const r = await cb.execute(async () => 'recovered');
  assert.equal(r, 'recovered');
  // Default successThreshold=2 → one success isn't enough.
  assert.equal(cb.state, 'HALF_OPEN');
});

test('half-open: 2 successes in a row close the circuit', async () => {
  const cb = new CircuitBreaker({
    failureThreshold: 1,
    recoveryTimeout: 20,
    successThreshold: 2,
  });

  await assert.rejects(cb.execute(async () => { throw new Error('x'); }));
  await delay(30);
  await cb.execute(async () => 'ok');
  assert.equal(cb.state, 'HALF_OPEN');
  await cb.execute(async () => 'ok');
  assert.equal(cb.state, 'CLOSED');
  assert.equal(cb.metrics.fires, 3);
});

test('half-open: any failure immediately re-opens', async () => {
  const cb = new CircuitBreaker({ failureThreshold: 1, recoveryTimeout: 20 });

  await assert.rejects(cb.execute(async () => { throw new Error('first'); }));
  await delay(30);
  // First call in half-open — fails → re-open immediately.
  await assert.rejects(cb.execute(async () => { throw new Error('still-broken'); }));
  assert.equal(cb.state, 'OPEN');

  // After another recoveryTimeout window → half-open again.
  await delay(30);
  await cb.execute(async () => 'ok');
  // But successThreshold=2 default, so still HALF_OPEN.
  assert.equal(cb.state, 'HALF_OPEN');
});

test('half-open: only N concurrent probes allowed', async () => {
  let inFlight = 0;
  let maxObserved = 0;
  const cb = new CircuitBreaker({
    failureThreshold: 1,
    recoveryTimeout: 20,
    halfOpenMax: 2,
    successThreshold: 2,
  });

  await assert.rejects(cb.execute(async () => { throw new Error('x'); }));
  await delay(30);

  const tick = async () => {
    return cb.execute(async () => {
      inFlight += 1;
      maxObserved = Math.max(maxObserved, inFlight);
      await delay(30);
      inFlight -= 1;
      return 'ok';
    });
  };

  // Fire 5 probe attempts in parallel. We expect the first 2 to be admitted
  // and the rest to be rejected with CircuitOpenError.
  const results = await Promise.allSettled([
    tick(), tick(), tick(), tick(), tick(),
  ]);

  const fulfilled = results.filter((r) => r.status === 'fulfilled');
  const rejected = results.filter((r) => r.status === 'rejected');

  assert.equal(maxObserved, 2, 'never more than halfOpenMax in flight');
  assert.equal(fulfilled.length, 2);
  assert.equal(rejected.length, 3);
  for (const r of rejected) {
    assert.ok(r.reason instanceof CircuitOpenError, 'rejections are CircuitOpenError');
  }
});

// ────────────────────────────────────────────────────────────────────────────
// Timeouts
// ────────────────────────────────────────────────────────────────────────────

test('timeout: long-running call is aborted', async () => {
  const cb = new CircuitBreaker({ failureThreshold: 1, timeout: 30, recoveryTimeout: 50 });
  await assert.rejects(
    cb.execute(() => delay(100, 'too-late')),
    (err) => err.code === 'CIRCUIT_TIMEOUT'
  );
  // One failure trips the breaker.
  assert.equal(cb.state, 'OPEN');
  assert.equal(cb.metrics.timeouts, 1);
});

test('timeout: short call returns normally', async () => {
  const cb = new CircuitBreaker({ timeout: 50 });
  const r = await cb.execute(async () => delay(5, 'fast'));
  assert.equal(r, 'fast');
});

// ────────────────────────────────────────────────────────────────────────────
// shouldTrip filtering
// ────────────────────────────────────────────────────────────────────────────

test('shouldTrip: errors not matching do not increment failure count', async () => {
  let calls = 0;
  const cb = new CircuitBreaker({
    failureThreshold: 3,
    shouldTrip: (err) => err.message === 'transient',
  });

  for (let i = 0; i < 5; i++) {
    await assert.rejects(cb.execute(async () => {
      calls += 1;
      throw new Error('permanent');
    }));
  }
  // 5 errors but none tripped the breaker — still CLOSED.
  assert.equal(cb.state, 'CLOSED');
  assert.equal(cb.metrics.successes, 5, 'non-tripping errors count as successes');

  for (let i = 0; i < 3; i++) {
    await assert.rejects(cb.execute(async () => {
      throw new Error('transient');
    }));
  }
  assert.equal(cb.state, 'OPEN');
});

// ────────────────────────────────────────────────────────────────────────────
// Events
// ────────────────────────────────────────────────────────────────────────────

test('events: open / half-open / close lifecycle', async () => {
  const cb = new CircuitBreaker({
    failureThreshold: 1,
    recoveryTimeout: 20,
    successThreshold: 1,
  });

  const events = [];
  for (const ev of CircuitBreaker.EVENTS) cb.on(ev, () => events.push(ev));

  await assert.rejects(cb.execute(async () => { throw new Error('x'); }));
  assert.ok(events.includes('failure'));
  assert.ok(events.includes('open'));

  await delay(30);
  await cb.execute(async () => 'ok');
  assert.ok(events.includes('success'));
  assert.ok(events.includes('half-open'));
  assert.ok(events.includes('close'));
});

test('events: reject fires when circuit is open', async () => {
  const cb = new CircuitBreaker({ failureThreshold: 1, recoveryTimeout: 100 });
  await assert.rejects(cb.execute(async () => { throw new Error('x'); }));

  let rejected = 0;
  cb.on('reject', () => rejected += 1);
  await assert.rejects(cb.execute(async () => 'nope'), CircuitOpenError);
  assert.equal(rejected, 1);
});

test('events: off() removes a listener', () => {
  const cb = new CircuitBreaker();
  let fired = 0;
  const fn = () => fired += 1;
  cb.on('success', fn);
  cb.off('success', fn);
  cb._emit('success', {});
  assert.equal(fired, 0);
});

test('events: once() unsubscribes after first fire', async () => {
  const cb = new CircuitBreaker();
  let fired = 0;
  cb.once('success', () => fired += 1);
  cb._emit('success', {});
  cb._emit('success', {});
  assert.equal(fired, 1);
});

test('events: listener exceptions do not break the breaker', async () => {
  const cb = new CircuitBreaker();
  cb.on('success', () => { throw new Error('listener-bomb'); });
  // Should not throw despite listener blowing up.
  const r = await cb.execute(async () => 7);
  assert.equal(r, 7);
});

test('on() rejects unknown event names', () => {
  const cb = new CircuitBreaker();
  assert.throws(() => cb.on('nope', () => {}), RangeError);
  assert.throws(() => cb.on('success', 'not-a-fn'), TypeError);
});

// ────────────────────────────────────────────────────────────────────────────
// Manual control & metrics
// ────────────────────────────────────────────────────────────────────────────

test('manual open() trips the breaker immediately', async () => {
  const cb = new CircuitBreaker();
  cb.open();
  assert.equal(cb.state, 'OPEN');
  await assert.rejects(cb.execute(async () => 1), CircuitOpenError);
  assert.equal(cb.metrics.rejects, 1);
});

test('manual close() resets state and counters', async () => {
  const cb = new CircuitBreaker({ failureThreshold: 1 });
  await assert.rejects(cb.execute(async () => { throw new Error('x'); }));
  assert.equal(cb.state, 'OPEN');
  cb.close();
  assert.equal(cb.state, 'CLOSED');
  // Counters should be reset.
  assert.equal(cb._consecutiveFailures, 0);
});

test('metrics: tracks fires, successes, failures, rejects, timeouts', async () => {
  const cb = new CircuitBreaker({ failureThreshold: 10 });
  await cb.execute(async () => 1);
  await cb.execute(async () => 2);
  await assert.rejects(cb.execute(async () => { throw new Error('x'); }));
  await assert.rejects(cb.execute(async () => { throw new Error('y'); }));

  const m = cb.metrics;
  assert.equal(m.fires, 4);
  assert.equal(m.successes, 2);
  assert.equal(m.failures, 2);
  assert.equal(m.rejects, 0);
  assert.equal(typeof m.lastSuccessAt, 'number');
  assert.equal(typeof m.lastFailureAt, 'number');
  assert.equal(typeof m.closedAt, 'number');
});

test('isAllowing reflects state', async () => {
  const cb = new CircuitBreaker({ failureThreshold: 1, recoveryTimeout: 50 });
  assert.equal(cb.isAllowing(), true);
  await assert.rejects(cb.execute(async () => { throw new Error('x'); }));
  assert.equal(cb.isAllowing(), false);

  await delay(60);
  await cb.execute(async () => 'ok');
  assert.equal(cb.isAllowing(), true);
});

test('CircuitOpenError carries retryAfterMs and state', async () => {
  const cb = new CircuitBreaker({ failureThreshold: 1, recoveryTimeout: 1000 });
  await assert.rejects(cb.execute(async () => { throw new Error('x'); }));

  try {
    await cb.execute(async () => 1);
    assert.fail('should have thrown');
  } catch (err) {
    assert.ok(err instanceof CircuitOpenError);
    assert.equal(err.state, 'OPEN');
    assert.ok(err.retryAfterMs <= 1000 && err.retryAfterMs > 0);
    assert.equal(err.name, 'CircuitOpenError');
  }
});

// ────────────────────────────────────────────────────────────────────────────
// Concurrency / re-entrancy
// ────────────────────────────────────────────────────────────────────────────

test('concurrent failures in CLOSED accumulate correctly', async () => {
  const cb = new CircuitBreaker({ failureThreshold: 3 });
  const fail = async () => { throw new Error('x'); };

  const results = await Promise.allSettled([
    cb.execute(fail),
    cb.execute(fail),
    cb.execute(fail),
  ]);
  for (const r of results) assert.equal(r.status, 'rejected');
  assert.equal(cb.state, 'OPEN');
  assert.equal(cb.metrics.failures, 3);
});

test('execute rejects non-functions', async () => {
  const cb = new CircuitBreaker();
  await assert.rejects(cb.execute(123), TypeError);
  await assert.rejects(cb.execute(null), TypeError);
});

test('destroy clears timers and listeners', () => {
  const cb = new CircuitBreaker();
  cb.on('success', () => {});
  cb.destroy();
  assert.equal(cb._listeners.size, 0);
  assert.equal(cb._timer, null);
});
