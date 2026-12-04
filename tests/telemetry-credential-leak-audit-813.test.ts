import { describe, expect, it } from "vitest";
import {
  configuredSecretsForRedaction,
  createAuthFacade,
} from "../src/runtime/auth";
import { wrapFetch } from "../src/runtime/telemetry";
import { hydrateConfig } from "../src/runtime/unifiedConfiguration";

/**
 * #813: audit of every telemetry body preview and error-event path on stable/9 against the
 * redaction set (passwords, client secrets, mTLS key and passphrase, opaque-body credentials).
 *
 * Table-driven: every credential kind × every path that emits text. Paths (sinks):
 *  - silly request body preview (logger.silly)
 *  - silly response body preview, JSON / text / unknown content type (logger.silly)
 *  - http.start / http.end / http.error hook events
 *  - mirrorToLog trace lines
 *  - supportLogger lines (http.end / http.error)
 *  - auth.error / retry hook events and the thrown CamundaAuthError (token fetch path)
 */

const PW = "Basic-Pw-813!";
const CS = "Client-Secret-813&=";
const PASS = "Mtls-Pass-813";
const KEY_BODY = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC813keyline";
const KEY = `-----BEGIN PRIVATE KEY-----\n${KEY_BODY}\n-----END PRIVATE KEY-----\n`;
const OPAQUE = "Opaque-Body-Secret-813";

interface Credential {
  name: string;
  value: string;
  /** Values that must not appear anywhere (the secret and its distinctive parts). */
  needles: string[];
  /** Not known to the client: only structural (by-name / opaque-body) handling applies. */
  unconfigured?: boolean;
}

const CREDENTIALS: Credential[] = [
  { name: "basic password", value: PW, needles: [PW] },
  { name: "client secret", value: CS, needles: [CS] },
  { name: "mTLS passphrase", value: PASS, needles: [PASS] },
  { name: "mTLS key", value: KEY, needles: [KEY_BODY] },
];

function forms(s: string): string[] {
  const out = new Set<string>([
    s,
    encodeURIComponent(s),
    new URLSearchParams({ x: s }).toString().slice(2),
  ]);
  let cur = s;
  for (let i = 0; i < 3; i++) {
    cur = JSON.stringify(cur).slice(1, -1);
    out.add(cur);
  }
  return [...out];
}

function assertClean(text: string, needles: string[]) {
  for (const n of needles)
    for (const f of forms(n))
      expect(text.includes(f), `leaked ${JSON.stringify(f)}`).toBe(false);
}

function configs() {
  const oauthMtls = hydrateConfig({
    env: {
      CAMUNDA_AUTH_STRATEGY: "OAUTH",
      CAMUNDA_CLIENT_ID: "id",
      CAMUNDA_CLIENT_SECRET: CS,
      CAMUNDA_OAUTH_URL: "https://auth.test/oauth/token",
      CAMUNDA_TOKEN_AUDIENCE: "api.test",
      CAMUNDA_MTLS_CERT: "CERT",
      CAMUNDA_MTLS_KEY: KEY,
      CAMUNDA_MTLS_KEY_PASSPHRASE: PASS,
    },
  } as any).config;
  const basic = hydrateConfig({
    env: {
      CAMUNDA_AUTH_STRATEGY: "BASIC",
      CAMUNDA_BASIC_AUTH_USERNAME: "u",
      CAMUNDA_BASIC_AUTH_PASSWORD: PW,
    },
  } as any).config;
  return [
    ...configuredSecretsForRedaction(oauthMtls),
    ...configuredSecretsForRedaction(basic),
  ];
}

function sinks() {
  const lines: string[] = [];
  const events: unknown[] = [];
  const push = (e: unknown) => events.push(e);
  const text = (a: unknown[]) =>
    a
      .flatMap((x) =>
        typeof x === "function" ? (x as () => unknown[])() : [x],
      )
      .map(String)
      .join(" ");
  const logger: any = {
    level: () => "silly",
    scope: () => logger,
    silly: (...a: unknown[]) => lines.push(text(a)),
    trace: (...a: unknown[]) => lines.push(text(a)),
    debug: (...a: unknown[]) => lines.push(text(a)),
    info: (...a: unknown[]) => lines.push(text(a)),
    warn: (...a: unknown[]) => lines.push(text(a)),
    error: (...a: unknown[]) => lines.push(text(a)),
  };
  const hooks = {
    beforeRequest: push,
    afterResponse: push,
    requestError: push,
    authStart: push,
    authSuccess: push,
    authError: push,
    retry: push,
  };
  const supportLogger: any = { log: (m: string) => lines.push(m) };
  return {
    lines,
    events,
    logger,
    hooks,
    supportLogger,
    all: () => `${lines.join("\n")}\n${JSON.stringify(events)}`,
  };
}

/**
 * Request bodies a credential can travel in. `opaque` bodies cannot be inspected.
 *
 * `innocuous` marks a credential under a non-credential name (`note`, `a`). Those are only
 * caught by value, so they are covered for configured credentials and — by design, see
 * `redactBodyPreview` — not for an unconfigured credential.
 */
type BodyShape = {
  name: string;
  ct: string;
  make: (s: string) => unknown;
  innocuous?: boolean;
};
const REQUEST_BODIES: BodyShape[] = [
  {
    name: "JSON credential field",
    ct: "application/json",
    make: (s) => JSON.stringify({ password: s }),
  },
  {
    name: "JSON innocuous field",
    ct: "application/json",
    make: (s) => JSON.stringify({ note: s }),
    innocuous: true,
  },
  {
    name: "form credential field",
    ct: "application/x-www-form-urlencoded",
    make: (s) =>
      `grant_type=client_credentials&client_secret=${encodeURIComponent(s)}`,
  },
  {
    name: "form innocuous field",
    ct: "application/x-www-form-urlencoded",
    make: (s) => `a=${encodeURIComponent(s)}`,
    innocuous: true,
  },
  {
    name: "URLSearchParams",
    ct: "",
    make: (s) => new URLSearchParams({ passphrase: s }),
  },
  {
    name: "FormData",
    ct: "",
    make: (s) => {
      const fd = new FormData();
      fd.append("note", s);
      fd.append("password", s);
      return fd;
    },
  },
  { name: "free text", ct: "text/plain", make: (s) => `credential is ${s}` },
  { name: "Blob (opaque)", ct: "", make: (s) => new Blob([`password=${s}`]) },
  {
    name: "Uint8Array (opaque)",
    ct: "",
    make: (s) => new TextEncoder().encode(`password=${s}`),
  },
];

/**
 * Response payload shapes, sent under every response content type. A configured credential sits
 * under a non-credential name (`detail`, `a`), so only value-based redaction can catch it — this
 * guards the value-based pass on each content-type branch, including the unknown-type fallback.
 * An unconfigured credential sits under a credential name (structural redaction only).
 */
const RESPONSE_PAYLOADS: {
  name: string;
  make: (s: string, unconfigured: boolean) => string;
}[] = [
  {
    name: "JSON",
    make: (s, u) =>
      JSON.stringify(
        u ? { access_token: s, password: s } : { access_token: s, detail: s },
      ),
  },
  {
    name: "form",
    make: (s, u) => `${u ? "client_secret" : "a"}=${encodeURIComponent(s)}`,
  },
  { name: "free text", make: (s) => `detail ${s}` },
];

/** Response content types for the silly response-body preview path. */
const RESPONSE_TYPES = [
  "application/json",
  "text/plain",
  "application/x-unknown",
];

describe("#813 telemetry credential leak audit (credential × path)", () => {
  const known = configs();
  // The opaque-body credential is not configured: only structural handling can protect it.
  const ALL: Credential[] = [
    ...CREDENTIALS,
    {
      name: "opaque-body credential",
      value: OPAQUE,
      needles: [OPAQUE],
      unconfigured: true,
    },
  ];

  for (const cred of ALL) {
    for (const body of REQUEST_BODIES) {
      if (cred.unconfigured && body.innocuous) continue;
      it(`${cred.name} in ${body.name}: request preview + error paths`, async () => {
        const s = sinks();
        const wrapped = wrapFetch(
          (async (_i: unknown, init?: RequestInit) => {
            // A fetch wrapper that echoes the credential and the body in its rejection.
            throw new Error(`boom ${cred.value} body=${String(init?.body)}`, {
              cause: new Error(`cause ${cred.value}`),
            });
          }) as any,
          {
            hooks: s.hooks as any,
            logger: s.logger,
            mirrorToLog: true,
            supportLogger: s.supportLogger,
            knownSecrets: () => known,
          },
        );
        const headers: Record<string, string> = body.ct
          ? { "content-type": body.ct }
          : {};
        await expect(
          wrapped("https://api.test/v2/x", {
            method: "POST",
            headers,
            body: body.make(cred.value) as any,
          }),
        ).rejects.toThrow();
        expect(s.events.some((e: any) => e?.type === "http.error")).toBe(true);
        // The preview must actually run, or the leak check passes trivially.
        expect(s.lines.some((l) => l.includes("http.body"))).toBe(true);
        assertClean(s.all(), cred.needles);
      });
    }

    for (const ct of RESPONSE_TYPES) {
      for (const shape of RESPONSE_PAYLOADS) {
        it(`${cred.name} echoed in ${shape.name} ${ct} response: response preview + end paths`, async () => {
          const s = sinks();
          const payload = shape.make(cred.value, !!cred.unconfigured);
          const wrapped = wrapFetch(
            (async () =>
              new Response(payload, {
                status: 400,
                headers: { "content-type": ct },
              })) as any,
            {
              hooks: s.hooks as any,
              logger: s.logger,
              mirrorToLog: true,
              supportLogger: s.supportLogger,
              knownSecrets: () => known,
            },
          );
          const res = await wrapped("https://api.test/v2/x", { method: "GET" });
          expect(res.status).toBe(400);
          // The response preview is emitted: the path was exercised.
          expect(s.lines.some((l) => l.includes("http.response"))).toBe(true);
          assertClean(s.all(), cred.needles);
        });
      }
    }
  }

  // The token path runs under the OAuth strategy, where the client holds the client secret and
  // the mTLS key and passphrase (a Basic password is not part of an OAuth configuration).
  for (const cred of CREDENTIALS.filter((c) => c.value !== PW)) {
    it(`${cred.name}: token fetch auth.error / retry / thrown error`, async () => {
      const s = sinks();
      const cfg = hydrateConfig({
        env: {
          CAMUNDA_REST_ADDRESS: "https://api.test",
          CAMUNDA_AUTH_STRATEGY: "OAUTH",
          CAMUNDA_CLIENT_ID: "id",
          CAMUNDA_CLIENT_SECRET: CS,
          CAMUNDA_OAUTH_URL: "https://auth.test/oauth/token",
          CAMUNDA_TOKEN_AUDIENCE: "api.test",
          CAMUNDA_OAUTH_RETRY_MAX: "2",
          CAMUNDA_OAUTH_RETRY_BASE_DELAY_MS: "1",
          CAMUNDA_MTLS_CERT: "CERT",
          CAMUNDA_MTLS_KEY: KEY,
          CAMUNDA_MTLS_KEY_PASSPHRASE: PASS,
        },
      } as any).config;
      const auth = createAuthFacade(cfg, {
        fetch: (async (_i: unknown, init?: RequestInit) => {
          throw new Error(`boom ${cred.value} body=${String(init?.body)}`);
        }) as any,
        logger: s.logger,
        telemetryHooks: s.hooks as any,
      });
      let err: unknown;
      try {
        await auth.getAuthHeaders();
      } catch (e) {
        err = e;
      }
      expect(err).toBeTruthy();
      expect(s.events.some((e: any) => e?.type === "auth.error")).toBe(true);
      const e: any = err;
      assertClean(
        `${s.all()}\n${e?.message}\n${e?.cause?.message ?? ""}`,
        cred.needles,
      );
    });
  }
});
