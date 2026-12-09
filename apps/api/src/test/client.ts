import { randomInt } from "node:crypto";
import type { Express } from "express";
import request from "supertest";
import { CSRF_COOKIE, CSRF_HEADER } from "../auth/csrf.js";

/** A random private-range IP, so each test client gets its own rate-limit counters. */
const randomIp = () => `10.${randomInt(0, 256)}.${randomInt(0, 256)}.${randomInt(1, 255)}`;

/**
 * A browser-like client: keeps cookies, sends the CSRF token header on unsafe requests the way
 * the web app does, and comes from its own IP.
 */
export async function testClient(app: Express, ip = randomIp()) {
  const agent = request.agent(app);
  const first = await agent.get("/api/auth/me").set("X-Forwarded-For", ip);
  const cookies = ([] as string[]).concat(first.headers["set-cookie"] ?? []);
  const token = cookies
    .find((c) => c.startsWith(`${CSRF_COOKIE}=`))
    ?.split(";")[0]
    ?.slice(CSRF_COOKIE.length + 1);
  if (!token) throw new Error("no CSRF cookie was set");

  const withHeaders = (t: request.Test) => t.set("X-Forwarded-For", ip).set(CSRF_HEADER, token);
  return {
    agent,
    token,
    ip,
    get: (path: string) => agent.get(path).set("X-Forwarded-For", ip),
    post: (path: string, body?: object) => withHeaders(agent.post(path)).send(body ?? {}),
    delete: (path: string) => withHeaders(agent.delete(path)),
    /** Same request with arbitrary verb, for the policy matrix. */
    send: (method: "GET" | "POST" | "DELETE", path: string, body?: object) =>
      method === "GET"
        ? agent.get(path).set("X-Forwarded-For", ip)
        : withHeaders(method === "POST" ? agent.post(path) : agent.delete(path)).send(body ?? {}),
  };
}

export type TestClient = Awaited<ReturnType<typeof testClient>>;

export const DEMO = {
  resident: { email: "resident@example.com", password: "resident-pass-123" },
  staff: { email: "staff@example.com", password: "staff-pass-1234" },
} as const;

/** A client already signed in as the demo resident or staff user. */
export async function signedIn(app: Express, who: keyof typeof DEMO): Promise<TestClient> {
  const c = await testClient(app);
  const res = await c.post("/api/auth/sign-in", DEMO[who]);
  if (res.status !== 200) throw new Error(`sign-in as ${who} failed: ${res.status}`);
  return c;
}
