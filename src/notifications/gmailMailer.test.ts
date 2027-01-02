/**
 * `createGmailMailer` (issue #112) — the Gmail SMTP adapter. `nodemailer` is
 * mocked; the seam under test is config gating and the check-error/throw
 * contract the previous Resend adapter had (a send failure must surface as a
 * thrown error, never be swallowed here — `./services.ts` decides whether to
 * swallow it).
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const sendMail = vi.fn();
const createTransport = vi.fn((..._args: unknown[]) => ({ sendMail }));
vi.mock("nodemailer", () => ({
  createTransport: (...args: unknown[]) => createTransport(...args),
}));

const { createGmailMailer } = await import("./gmailMailer");

const CONFIG = { user: "parent@gmail.com", appPassword: "app-password" };

/** What nodemailer's SMTP transport resolves with; `envelope` and `accepted` name the recipient. */
const SENT = {
  messageId: "<id-1@gmail.com>",
  response: "250 2.0.0 OK - gsmtp",
  envelope: { from: "parent@gmail.com", to: ["other@example.com"] },
  accepted: ["other@example.com"],
  rejected: [],
};

const consoleInfo = vi.spyOn(console, "info");

beforeEach(() => {
  sendMail.mockReset();
  createTransport.mockClear();
  consoleInfo.mockReset().mockImplementation(() => {});
});

describe("createGmailMailer", () => {
  it("returns null without Gmail config", () => {
    expect(createGmailMailer(null)).toBeNull();
  });

  it("authenticates the transport with the Gmail service + App Password", () => {
    createGmailMailer(CONFIG);
    expect(createTransport).toHaveBeenCalledWith({
      service: "gmail",
      auth: { user: "parent@gmail.com", pass: "app-password" },
    });
  });

  it("sends the message with a friendly display name over the configured Gmail address", async () => {
    sendMail.mockResolvedValue(SENT);
    const mailer = createGmailMailer(CONFIG);

    await mailer?.send({ to: "other@example.com", subject: "Hi", body: "Body text" });

    expect(sendMail).toHaveBeenCalledWith({
      from: "WhoCares <parent@gmail.com>",
      to: "other@example.com",
      subject: "Hi",
      text: "Body text",
    });
  });

  it("logs Gmail's acceptance, without the recipient or the message content", async () => {
    sendMail.mockResolvedValue(SENT);
    const mailer = createGmailMailer(CONFIG);

    await mailer?.send({ to: "other@example.com", subject: "Hi", body: "Body text" });

    // The exact call, so nothing else from the message or the result can ride along.
    expect(consoleInfo.mock.calls).toEqual([
      [
        "Gmail SMTP accepted mail",
        { messageId: "<id-1@gmail.com>", response: "250 2.0.0 OK - gsmtp" },
      ],
    ]);
  });

  it("throws when the send fails, carrying the underlying reason", async () => {
    sendMail.mockRejectedValue(new Error("Invalid login: 535-5.7.8"));
    const mailer = createGmailMailer(CONFIG);

    await expect(
      mailer?.send({ to: "other@example.com", subject: "Hi", body: "Body text" }),
    ).rejects.toThrow(/Gmail SMTP send failed: Invalid login: 535-5\.7\.8/);
    expect(consoleInfo).not.toHaveBeenCalled();
  });
});
