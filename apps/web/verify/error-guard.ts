// Expected only between losing a session and being prompted to sign in.
// Other routes (including static assets) and application errors must still fail.
export const expiredSession = [
  /^HTTP 401 GET \/api\/(?:status|qr|topics|avatar\/[^/]+)$/,
  /^console\.error: Failed to load resource: .*status of 401/i,
  /^console\.error: WebSocket connection to .*\/ws\?.*failed:/i,
  /^console\.error: WebSocket error: (?:Event|\[object Event\]|\{\})/,
];

export const restartErrors = [
  ...expiredSession,
  /^HTTP 401 POST \/api\/contacts\/[^/]+\/read$/,
  /^console\.error: Failed to load resource: (?:net::ERR_(?:EMPTY_RESPONSE|SOCKET_NOT_CONNECTED|CONNECTION_(?:CLOSED|RESET|REFUSED))|Load failed|The network connection was lost)/i,
  // WebKit reports either the connection closing or the socket side
  // interrupted by the stop. These only apply until the sign-in prompt.
  /^console\.error: Failed to load resource: (?:Connection terminated unexpectedly|Error (?:sending|receiving) data: Connection reset by peer|Error sending data: Broken pipe)$/,
  /^console\.error: Failed to fetch avatar: (?:TypeError: )?(?:Failed to fetch|Load failed|The network connection was lost)/i,
  /^console\.error: Fetch API cannot load .*\/api\/.*due to access control checks/i,
];

export function errorGuard() {
  const problems: string[] = [];
  let allowed: RegExp[] = [];
  const report = (problem: string) => {
    if (!allowed.some((pattern) => pattern.test(problem)))
      problems.push(problem);
  };
  return {
    problems,
    report,
    allow: (...patterns: RegExp[]) => {
      allowed = patterns;
    },
  };
}
