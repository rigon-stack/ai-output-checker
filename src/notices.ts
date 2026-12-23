// Short notices to ourselves by email, through Resend's HTTP API. A notice never has a visitor's message or email in
// it: a copy in a mailbox would outlive the 90 days after which we delete them.
import { logOnce } from "./log.js";

const RESEND_URL = "https://api.resend.com/emails";
// Resend's own test sender. It only delivers to the address of the Resend account, so FEEDBACK_TO must be that one.
const FROM = "onboarding@resend.dev";

// Tests make this short.
export const noticeTiming = { timeoutMs: 5_000 };

// Never throws; returns whether Resend took the notice.
export async function sendNotice(subject: string, text: string): Promise<boolean> {
  const key = process.env.RESEND_API_KEY?.trim();
  const to = process.env.FEEDBACK_TO?.trim();
  if (!key || !to) {
    logOnce("No notices are sent: RESEND_API_KEY or FEEDBACK_TO is not set. Messages are still saved.");
    return false;
  }
  try {
    const response = await fetch(RESEND_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: FROM, to: [to], subject, text }),
      redirect: "error",
      signal: AbortSignal.timeout(noticeTiming.timeoutMs),
    });
    await response.body?.cancel();
    // Only the status: Resend's own message can name our address.
    if (!response.ok) console.error(`Resend refused a notice (${response.status}).`);
    return response.ok;
  } catch (err) {
    const timedOut = (err as Error | undefined)?.name === "TimeoutError";
    console.error(`Resend didn't take a notice: ${timedOut ? "timeout" : "network error"}.`);
    return false;
  }
}
