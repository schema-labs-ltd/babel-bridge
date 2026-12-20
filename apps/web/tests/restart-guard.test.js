import assert from 'node:assert/strict';
import test from 'node:test';
import {
  errorGuard,
  expiredSession,
  restartErrors,
} from '../verify/error-guard.ts';

const resource = 'console.error: Failed to load resource: ';
const brokenPipe = resource + 'Error sending data: Broken pipe';

test('WebKit socket interruptions are expected only during a forced restart', () => {
  const { problems, allow, report } = errorGuard();
  report(brokenPipe);
  allow(...restartErrors);
  report(brokenPipe);
  report(resource + 'Connection terminated unexpectedly');
  report(resource + 'Error sending data: Connection reset by peer');
  report(resource + 'Error receiving data: Connection reset by peer');
  assert.deepEqual(problems, [brokenPipe]);
  allow();
  report(brokenPipe);
  allow(...expiredSession);
  report(brokenPipe);
  assert.deepEqual(problems, [brokenPipe, brokenPipe, brokenPipe]);
});

test('a restart still rejects unrelated console errors and HTTP failures', () => {
  const { problems, allow, report } = errorGuard();
  allow(...restartErrors);
  const unexpected = [
    'HTTP 503 GET /api/status',
    'HTTP 401 GET /app.js',
    'page error: Error sending data: Broken pipe',
    'console.error: Error sending data: Broken pipe',
    resource + 'Error receiving data: Broken pipe',
    resource + 'Unrelated error: Error sending data: Broken pipe',
    brokenPipe + ' (unexpected detail)',
  ];
  unexpected.forEach(report);
  assert.deepEqual(problems, unexpected);
});
