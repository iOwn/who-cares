/**
 * The Better Auth instance (issue #47): self-hosted, one sign-in email
 * carrying a magic link and a 6-digit code (issue #157), backed by Neon via
 * the Drizzle adapter. `src/app/api/auth/[...all]/route.ts` is
 * the only thing that mounts it.
 *
 * Unlike `src/db` / `src/domain`, this module is deliberately Next-coupled —
 * the `nextCookies()` plugin needs `next/headers` to set cookies from a
 * Server Action, which is inherent to Better Auth's Next integration, not a
 * choice this file makes. Per ADR-0005 this is adapter wiring, not domain
 * logic, and is exercised by the E2E smoke path (#56) rather than unit-tested.
 */

import { passkey } from "@better-auth/passkey";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { nextCookies } from "better-auth/next-js";
import { emailOTP, magicLink } from "better-auth/plugins";
// Deep imports, not the `@/db` barrel: the barrel re-exports `./migrate`,
// whose `new URL("./migrations", import.meta.url)` Turbopack tries to
// resolve as a bundled asset the moment anything pulls the barrel into the
// Next app's module graph — this route never runs migrations, so it should
// never see that module at all.
import { schema } from "@/db/client";
import { createNeonDatabase } from "@/db/neon";
import { createRepositories } from "@/db/repositories";
import { bootstrapHousehold, isAllowlistedEmail, noopAdapters } from "@/domain";
// `src/notifications/`'s adapter, not a separate auth-local mailer — Gmail
// SMTP is already the notification transport (ADR-0014); ADR-0015 puts
// magic-link sign-in mail on the same transport rather than standing up a
// second one. Only the config *reading* differs (`./env`'s `requireGmailConfig`
// is fatal on a missing credential; notifications' `getGmailConfig` is not).
import { createGmailMailer } from "@/notifications/gmailMailer";
import {
  getAllowlistedEmails,
  getAuthBaseURL,
  getPasskeyRelyingParty,
  requireEnv,
  requireGmailConfig,
} from "./env";
import { maskEmail } from "./maskEmail";
import { signInMail } from "./signInMail";

const passkeyRp = getPasskeyRelyingParty();

/**
 * Makes an allowlist drop visible to the operator (issue #213) — and only to
 * them: the client's response is the same as for a registered address. `error`
 * rather than `info` on purpose: Vercel keeps error groups for 7 days, plain
 * logs for 1 hour (docs/notifications.md "Sign-in mail doesn't arrive").
 */
function logAllowlistDrop(email: string): void {
  console.error("Sign-in mail dropped: address not on the allowlist", maskEmail(email));
}

export const db = createNeonDatabase(requireEnv("DATABASE_URL"));

/**
 * Eagerly constructed so a missing Gmail config fails at module load, same as
 * every other required env var in this file — magic-link sign-in has no
 * acceptable no-op path (issue #100, ADR-0015). `requireGmailConfig()` throws
 * rather than returning `null`, so the `createGmailMailer` overload here
 * returns a plain `Mailer`, never `null`.
 */
const gmailMailer = createGmailMailer(requireGmailConfig());

/** 45 days — the middle of the "30-60 day sliding lifetime" the spec asks for. */
const SESSION_LIFETIME_SECONDS = 60 * 60 * 24 * 45;
/** Better Auth refreshes `expiresAt` on use whenever it's within this of expiry — the "sliding" half. */
const SESSION_UPDATE_AGE_SECONDS = 60 * 60 * 24;

export const auth = betterAuth({
  // A static origin everywhere except a Vercel preview, where it is resolved
  // per request from the deployment's own hosts (issue #152) — see `getAuthBaseURL`.
  baseURL: getAuthBaseURL(),
  secret: requireEnv("BETTER_AUTH_SECRET"),
  database: drizzleAdapter(db, { provider: "pg", schema }),

  session: {
    expiresIn: SESSION_LIFETIME_SECONDS,
    updateAge: SESSION_UPDATE_AGE_SECONDS,
    /**
     * Disable Better Auth's "session freshness" gate (issue #48). `freshAge`
     * (default 1 day) makes `freshSessionMiddleware` reject any session whose
     * `createdAt` is older than it — and that guards `auth.api.listSessions`
     * (the signed-in-devices RSC) and the `passkey` plugin's
     * `generate-register-options` / `verify-registration` endpoints. The
     * sliding `updateAge` refresh only moves `expiresAt`, never `createdAt`, so
     * with the spec's 30–60 day / no-idle-timeout sessions a normal session is
     * >1 day old and every Settings visit / passkey enrollment would 403.
     * There is no step-up re-auth flow to satisfy freshness with anyway
     * (magic-link-only, no password), so 0 = off is the correct setting here.
     */
    freshAge: 0,
  },

  advanced: {
    // `useSecureCookies: false` stops Better Auth prepending its own
    // `__Secure-` prefix (it always would in production otherwise), so the
    // `__Host-` name below is the literal cookie name — `__Host-` already
    // implies Secure, and we set `attributes.secure` explicitly since
    // disabling the auto-prefix also disables the attribute it would have
    // set. `__Host-` additionally requires `Path=/` and no `Domain`
    // attribute, both true here (no `crossSubDomainCookies`).
    useSecureCookies: false,
    cookies: {
      session_token: {
        name: "__Host-whocares.session",
        attributes: {
          secure: true,
          httpOnly: true,
          sameSite: "lax",
          path: "/",
        },
      },
    },
  },

  user: {
    /**
     * The allowlist gate (SPEC.md "Identity"). Runs before `create-user` /
     * `link-account` / OAuth `sign-in`; a non-allowlisted email is refused.
     * Defense in depth — `sendMagicLink` below already never mails a
     * non-allowlisted address, so this can only fire for a hand-crafted
     * request.
     */
    async validateUserInfo({ user }) {
      if (!user.email || isAllowlistedEmail(user.email, getAllowlistedEmails())) return;
      return { error: "email_not_allowed", errorDescription: "This email is not registered." };
    },
  },

  databaseHooks: {
    user: {
      create: {
        /**
         * First allowlisted sign-in materialises the Household + both
         * Members + the Child (idempotent — the second allowlisted email
         * just attaches). `validateUserInfo` above already guarantees
         * `user.email` is allowlisted by the time this runs.
         */
        async after() {
          // A transaction, not `createRepositories(db)` directly: on a fresh
          // household this writes the household row before its members and
          // child exist, and "exactly two members / one child" is a deferred
          // constraint that only fires at COMMIT (`src/db/schema.ts`) — outside
          // a transaction the household insert would try to commit, and fail,
          // on its own.
          await db.transaction((tx) =>
            bootstrapHousehold(
              { ...createRepositories(tx), ids: noopAdapters.systemIdGenerator },
              getAllowlistedEmails(),
            ),
          );
        },
      },
    },
  },

  plugins: [
    /**
     * The sign-in email (issue #157, ADR-0019): one mail carrying two
     * credentials. The magic link signs in whichever browser opens it; the
     * 6-digit code is for an installed Home Screen app, which is its own
     * browsing context and can never receive the link (Mail hands it to
     * Safari). `emailOTP` below mints and stores the code — same
     * `verifications` table as the link, no schema of its own — and its
     * `signInEmailOTP` creates the user on first use through the same
     * `internalAdapter.createUser`, so `validateUserInfo` and the
     * `user.create.after` bootstrap above fire identically for both paths.
     */
    magicLink({
      async sendMagicLink({ email, url }): Promise<void> {
        if (!isAllowlistedEmail(email, getAllowlistedEmails())) {
          // Drop without telling the client: don't confirm-by-error which
          // emails are registered (SPEC.md "Identity" — no invite flow).
          logAllowlistDrop(email);
          return;
        }
        // `auth` inside its own initializer: legal — this runs per request,
        // long after the `const` is assigned. A server-only endpoint that
        // mints + stores the code without sending, so link and code share one
        // email. (The explicit `Promise<void>` above keeps TS from inferring
        // this callback's type through `auth`.)
        const otp = await auth.api.createVerificationOTP({ body: { email, type: "sign-in" } });
        // No try/catch: a send failure must throw and propagate up through
        // Better Auth's endpoint handler to the client's `signIn.magicLink()`
        // call, surfacing in `SignInScreen`'s error state (issue #100,
        // ADR-0015) — unlike notifications, auth has no acceptable
        // swallow-and-log path for a failed send.
        await gmailMailer.send({ to: email, ...signInMail({ url, otp }) });
      },
    }),
    emailOTP({
      otpLength: 6,
      // Matches the magic link's default 5 minutes — the email says "both".
      expiresIn: 60 * 5,
      allowedAttempts: 3,
      // The magic-link token stays `storeToken: "plain"`; hashing a 6-digit
      // code is free, so no reason to keep it in clear.
      storeOTP: "hashed",
      /**
       * Only reachable through the plugin's public
       * `POST /api/auth/email-otp/send-verification-otp`, which `SignInScreen`
       * never calls — the code normally rides along in `sendMagicLink` above.
       * The plugin mounts that endpoint regardless, so it gets the same
       * allowlist drop and a code-only mail. Note the plugin stores the new
       * code *before* calling this, and verification consumes the newest row,
       * so any unauthenticated POST here supersedes a code already in a
       * parent's inbox — the same exposure the public magic-link send has
       * (it re-mints the code too), bounded by the plugin's 3-per-minute
       * rate limit.
       */
      async sendVerificationOTP({ email, otp }): Promise<void> {
        if (!isAllowlistedEmail(email, getAllowlistedEmails())) {
          logAllowlistDrop(email);
          return;
        }
        await gmailMailer.send({ to: email, ...signInMail({ otp }) });
      },
    }),
    /**
     * Passkey (issue #48) — the additive fast re-entry path, wrapping
     * SimpleWebAuthn. Progressive enrollment ONLY: `addPasskey` keeps its
     * default `registration.requireSession: true`, so a passkey can only be
     * created from an already-signed-in session on a trusted device. No
     * `resolveUser` / passkey-first onboarding — the sign-in email stays the
     * sole bootstrap path and account recovery is email-only (SPEC.md "Auth").
     * Must come before `nextCookies()`.
     */
    passkey({
      rpID: passkeyRp.rpID,
      rpName: passkeyRp.rpName,
      origin: passkeyRp.origin,
    }),
    // Must be last — see Better Auth's Next.js integration docs.
    nextCookies(),
  ],
});
