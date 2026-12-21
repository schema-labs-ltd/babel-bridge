import type { Response } from "@playwright/test";

export function isSignIn(response: Response, origin: string) {
  const url = new URL(response.url());
  return (
    url.origin === origin &&
    url.pathname === "/api/auth" &&
    response.request().method() === "POST"
  );
}

// One worker and one temporary server per profile. Count responses (including
// rejected passwords) conservatively, even when the server has restarted.
export function signInSchedule(now = () => performance.now()) {
  const responses: number[] = [];
  const limit = 15;
  const windowMs = 60_000;
  const remaining = () =>
    responses.length < limit ? 0 : responses[0] + windowMs - now();

  return {
    record() {
      responses.push(now());
      if (responses.length > limit) responses.shift();
    },
    async waitForTurn(wait: (ms: number) => Promise<void>) {
      const delay = remaining();
      if (delay <= 0) return;
      // Leave a small margin for timer rounding. Never loop or retry a POST.
      await wait(Math.ceil(delay) + 50);
      if (remaining() > 0) {
        throw new Error("Sign-in window still full after the scheduled wait");
      }
    },
  };
}
