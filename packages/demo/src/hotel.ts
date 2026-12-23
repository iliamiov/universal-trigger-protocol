import crypto from "node:crypto";
import type http from "node:http";
import {
  assertSchema,
  parseStrictJson,
  RESULT_MEDIA_TYPE,
  signResult,
  signTask,
  TASK_MEDIA_TYPE,
  verifyTask,
} from "@universaltrigger/core";
import type { Result, Submission, Task } from "@universaltrigger/core";
import { createIssuer, HttpError, newId, now, page, send, sendHtml, sendJson, wantsTask } from "./issuer.ts";
import type { Handler } from "./issuer.ts";
import { qrSvg } from "./qr.ts";

type ScreenState = "waiting" | "opened" | "done" | "failed";

interface Session {
  id: string;
  /** Known only to the screen, so a person who scans the code can't watch the screen's feed. */
  screenToken: string;
  matchCode: string;
  expiresAt: number;
  state: ScreenState;
  /**
   * Each phone that opens the code gets its own task, so a stranger who cancels or gets it wrong can't end anyone
   * else's check-in. The answer is kept so that a retry with the same key gets the same one.
   */
  tasks: Map<string, { key: string; body: string; result: string } | null>;
  failures: number;
  listeners: Set<http.ServerResponse>;
}

const SESSION_SEC = 300;
/** Limits on one code, so it can't be used to guess bookings or fill up memory. */
const MAX_FAILURES = 5;
const MAX_TASKS = 50;
/** Reloading the screen makes a new code each time. Past this many, the oldest one goes. */
const MAX_SESSIONS = 1000;
const NAME = "Harborview Hotel";

/** Made-up bookings. */
const BOOKINGS: Record<string, { name: string; checkedIn: boolean }> = {
  "HV-4092": { name: "alex rivera", checkedIn: false },
};

const SCREEN_SCRIPT = `
const text={waiting:["Check in with your AI app","Scan the code, then approve on your phone."],
opened:["Continue on your phone","Check that your app shows the same number."],
done:["You're checked in","Collect your key at the front desk. Please have your ID ready."],
failed:["Please see the front desk","We couldn't check you in here."],
expired:["This code has expired","Getting a new one."]};
const box=document.querySelector("main"),start=box.dataset;
const feed=new EventSource("/screen/events?session="+start.session+"&token="+start.token);
feed.onmessage=(event)=>{const state=JSON.parse(event.data).state;if(!text[state])return;
document.querySelector("h1").textContent=text[state][0];document.querySelector("#line").textContent=text[state][1];
if(state!=="opened"&&state!=="waiting"){document.querySelector("#scan").remove();feed.close();setTimeout(()=>location.reload(),state==="expired"?1500:8000)}};
setTimeout(()=>feed.onmessage({data:'{"state":"expired"}'}),start.seconds*1000);`;

export function hotel(origin: string, bookings = structuredClone(BOOKINGS)): Handler {
  const issuer = createIssuer(origin);
  const allowLocalhost = true;
  const sessions = new Map<string, Session>();

  const publish = (session: Session, state: ScreenState) => {
    session.state = state;
    for (const res of session.listeners) res.write(`data: ${JSON.stringify({ state })}\n\n`);
  };

  const liveSession = (id: string): Session => {
    const session = sessions.get(id);
    if (!session || session.expiresAt <= now()) throw new HttpError(410, "This code has expired. Scan the screen again.");
    return session;
  };

  const closed = (session: Session) => session.state === "done" || session.state === "failed";

  const newSession = (): Session => {
    for (const [id, old] of sessions) if (old.expiresAt <= now()) sessions.delete(id);
    const session: Session = {
      id: newId("ses"),
      screenToken: newId("scr"),
      matchCode: String(crypto.randomInt(10, 100)),
      expiresAt: now() + SESSION_SEC,
      state: "waiting",
      tasks: new Map(),
      failures: 0,
      listeners: new Set(),
    };
    if (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value as string);
    sessions.set(session.id, session);
    return session;
  };

  const taskFor = (session: Session): string => {
    const task: Task = {
      universaltrigger: "0.1",
      id: newId("tsk"),
      issuer: origin,
      issuer_name: NAME,
      issued_at: Math.min(now(), session.expiresAt - 1), // The clock may tick after the session was checked.
      expires_at: session.expiresAt,
      type: "checkin", title: "Check in", summary: "Finds your booking and checks you in.",
      place: "Harborview Hotel, San Francisco",
      screen: { session: session.id, match_code: session.matchCode },
      asks: [
        { field: "full_name", label: "Full name", reason: "To find your booking", required: true },
        { field: "booking_reference", label: "Booking reference", reason: "To find your booking", required: true },
        { field: "phone", label: "Phone number", reason: "For a text if your room changes", required: false },
      ],
      cost: { kind: "free" },
      action: { type: "submit", url: `${origin}/checkin` },
      result_to: ["person", "screen"],
      web_url: `${origin}/t/${session.id}`,
    };
    return signTask(task, issuer.privateKey, issuer.kid, { allowLocalhost });
  };

  const checkIn = (submission: Submission): Pick<Result, "status" | "message" | "reference" | "details"> => {
    if (submission.decision === "cancel") return { status: "cancelled", message: "Check-in cancelled." };
    const booking = bookings[submission.values.booking_reference?.trim().toUpperCase()];
    // One message for every mismatch, so the screen can't be used to test which bookings exist.
    if (!booking || booking.checkedIn || booking.name !== submission.values.full_name?.trim().toLowerCase()) {
      return { status: "failed", message: "We couldn't check you in. Please see the front desk." };
    }
    booking.checkedIn = true;
    return {
      status: "done",
      message: "You're checked in.",
      reference: submission.values.booking_reference.trim().toUpperCase(),
      details: [
        // Anyone who has seen a confirmation email knows the name and reference, so neither proves who this is.
        // The room number waits for the front desk, where someone checks ID.
        { label: "Your key", value: "At the front desk, with your ID" },
      ],
    };
  };

  return (req, res) => {
    if (req.path === "/.well-known/universaltrigger.json") return sendJson(res, 200, issuer.metadata);

    if (req.path === "/" && req.method === "GET") {
      const session = newSession();
      const link = `${origin}/t/${session.id}`;
      const body = `<h1>Check in with your AI app</h1><p id="line">Scan the code, then approve on your phone.</p>
<div id="scan"><div class="qr">${qrSvg(link)}</div><p>Your app should show</p><p class="code">${session.matchCode}</p><p class="small">${link}</p></div>
<script>${SCREEN_SCRIPT}</script>`;
      const html = page(NAME, body).replace(
        "<main>",
        `<main data-session="${session.id}" data-token="${session.screenToken}" data-seconds="${SESSION_SEC}">`,
      );
      return sendHtml(res, html);
    }

    if (req.path === "/screen/events" && req.method === "GET") {
      const session = liveSession(req.query.get("session") ?? "");
      if (req.query.get("token") !== session.screenToken) throw new HttpError(403, "Not this screen");
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
      res.write(`data: ${JSON.stringify({ state: session.state })}\n\n`);
      session.listeners.add(res);
      res.on("close", () => session.listeners.delete(res));
      return;
    }

    if (req.path.startsWith("/t/") && req.method === "GET") {
      const session = liveSession(req.path.slice(3));
      if (!wantsTask(req)) {
        return sendHtml(
          res,
          page(NAME, `<h1>Check in at ${NAME}</h1><p>Open this link in an AI app that supports it, or see the front desk.</p>`),
        );
      }
      if (closed(session)) throw new HttpError(410, "This code has already been used.");
      if (session.tasks.size >= MAX_TASKS) throw new HttpError(429, "Too many people have opened this code. See the front desk.");
      const task = taskFor(session);
      session.tasks.set(task, null);
      if (session.state === "waiting") publish(session, "opened");
      return send(res, 200, TASK_MEDIA_TYPE, task);
    }

    if (req.path === "/checkin" && req.method === "POST") {
      const key = req.headers["idempotency-key"];
      if (typeof key !== "string" || key.length < 16) throw new HttpError(400, "Idempotency-Key is missing");
      const submission = parseStrictJson<Submission>(req.body);
      assertSchema("submission", submission);
      const task = verifyTask(submission.task, issuer.keys, origin, { allowLocalhost });
      const session = liveSession(task.screen?.session ?? "");
      const answer = session.tasks.get(submission.task);
      if (answer === undefined) throw new HttpError(409, "This is not the current code.");
      if (answer?.key === key && answer.body === req.body) return send(res, 200, RESULT_MEDIA_TYPE, answer.result);
      if (answer || closed(session)) throw new HttpError(409, "This code has already been used.");
      const allowed = new Set(task.asks.map((ask) => ask.field));
      if (Object.keys(submission.values).some((field) => !allowed.has(field))) {
        throw new HttpError(400, "Received a detail that wasn't asked for");
      }
      const outcome = checkIn(submission);
      const result = signResult(
        { universaltrigger: "0.1", issuer: origin, task_id: task.id, ...outcome, finished_at: now() },
        issuer.privateKey,
        issuer.kid,
      );
      session.tasks.set(submission.task, { key, body: req.body, result });
      // The screen gets the state only, never a name. It moves on when someone checks in, or after too many failures.
      if (outcome.status === "failed") session.failures += 1;
      if (outcome.status === "done") publish(session, "done");
      else if (session.failures >= MAX_FAILURES) publish(session, "failed");
      else if ([...session.tasks.values()].every((item) => item !== null)) publish(session, "waiting");
      return send(res, 200, RESULT_MEDIA_TYPE, result);
    }

    throw new HttpError(404, "Not found");
  };
}
