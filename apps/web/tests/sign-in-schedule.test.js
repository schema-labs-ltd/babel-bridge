import assert from 'node:assert/strict';
import test from 'node:test';
import { errorGuard, restartErrors } from '../verify/error-guard.ts';
import { isSignIn, signInSchedule } from '../verify/sign-in-schedule.ts';

const origin = 'http://localhost:3001';

function response(status, path = '/api/auth', method = 'POST') {
  return {
    url: () => new URL(path, origin).href,
    request: () => ({ method: () => method }),
    status: () => status,
  };
}

test('the rejected password counts and each subsequent slot opens on its own timestamp', async () => {
  let now = 0;
  const schedule = signInSchedule(() => now);
  const waits = [];
  const submit = async (status) => {
    await schedule.waitForTurn(async (ms) => {
      waits.push(ms);
      now += ms;
    });
    if (isSignIn(response(status), origin)) schedule.record();
  };
  await submit(401);
  for (let i = 1; i < 15; ++i) {
    now = 1000 * i;
    await submit(200);
  }
  assert.deepEqual(waits, []);
  now = 54_700;
  await submit(200);
  assert.deepEqual(waits, [5350]);
  await submit(200);
  assert.deepEqual(waits, [5350, 1000]);
});

test('fast bursts wait once per full window and slow profiles never wait', async () => {
  for (const interval of [0, 4100]) {
    let now = 0;
    const schedule = signInSchedule(() => now);
    const waits = [];
    for (let i = 0; i < 46; ++i) {
      await schedule.waitForTurn(async (ms) => {
        waits.push(i);
        now += ms;
      });
      schedule.record();
      now += interval;
    }
    assert.deepEqual(waits, interval ? [] : [15, 30, 45]);
  }
});

test('an early timer fails clearly without repeatedly waiting', async () => {
  const schedule = signInSchedule(() => 0);
  for (let i = 0; i < 15; ++i) schedule.record();
  let waits = 0;
  await assert.rejects(
    schedule.waitForTurn(async () => {
      waits++;
    }),
    /window still full/,
  );
  assert.equal(waits, 1);
});

test('only the same-origin sign-in POST counts and 429 remains a failure', () => {
  for (const other of [
    response(200, '/api/auth', 'GET'),
    response(200, '/api/auth/logout'),
    response(200, 'http://localhost:3002/api/auth'),
  ]) {
    assert.equal(isSignIn(other, origin), false);
  }
  const limited = response(429);
  assert.equal(isSignIn(limited, origin), true);
  const guard = errorGuard();
  guard.allow(...restartErrors);
  guard.report(`HTTP ${limited.status()} POST /api/auth`);
  assert.deepEqual(guard.problems, ['HTTP 429 POST /api/auth']);
});
