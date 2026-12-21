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

type ScreenState = "waiting" | "opened" | "done" | "failed" | "cancelled";

interface Session {
  id: string;
  /** Known only to the screen, so a person who scans the code can't watch the screen's feed. */
  screenToken: string;
  matchCode: string;
  expiresAt: number;
  state: ScreenState;
  task?: string;
  /** Kept so that a retry with the same key gets the same answer. */
  answer?: { key: string; body: string; result: string };
  listeners: Set<http.ServerResponse>;
}

const SESSION_SEC = 300;
const NAME = "Harbor Hotel";

/** Made-up bookings. */
const BOOKINGS: Record<string, { name: string; room: string; checkedIn: boolean }> = {
  HH4821: { name: "alex rivera", room: "1408", checkedIn: false },
};

const SCREEN_SCRIPT = `
const text={opened:["Continue on your phone","Check that your app shows the same number."],
done:["You're checked in","Your room details are on your phone."],
failed:["Please see the front desk","We couldn't check you in here."],
cancelled:["Check-in cancelled","Nothing was shared."],
expired:["This code has expired","Getting a new one."]};
const box=document.querySelector("main"),start=box.dataset;
const feed=new EventSource("/screen/events?session="+start.session+"&token="+start.token);
feed.onmessage=(event)=>{const state=JSON.parse(event.data).state;if(!text[state])return;
document.querySelector("h1").textContent=text[state][0];document.querySelector("#line").textContent=text[state][1];
if(state!=="opened"){document.querySelector("#scan").remove();feed.close();setTimeout(()=>location.reload(),state==="expired"?1500:8000)}};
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

  const newSession = (): Session => {
    for (const [id, old] of sessions) if (old.expiresAt <= now()) sessions.delete(id);
    const session: Session = {
      id: newId("ses"),
      screenToken: newId("scr"),
      matchCode: String(crypto.randomInt(10, 100)),
      expiresAt: now() + SESSION_SEC,
      state: "waiting",
      listeners: new Set(),
    };
    sessions.set(session.id, session);
    return session;
  };

  const taskFor = (session: Session): string => {
    const task: Task = {
      universaltrigger: "0.1",
      id: newId("tsk"),
      issuer: origin,
      issuer_name: NAME,
      issued_at: now(),
      expires_at: session.expiresAt,
      type: "checkin", title: "Check in", summary: "Finds your booking and gives you your room.",
      place: "Lobby screen 1",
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
        { label: "Room", value: booking.room },
        { label: "Floor", value: booking.room.slice(0, -2) },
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
      if (session.answer) throw new HttpError(410, "This code has already been used.");
      session.task ??= taskFor(session);
      if (session.state === "waiting") publish(session, "opened");
      return send(res, 200, TASK_MEDIA_TYPE, session.task);
    }

    if (req.path === "/checkin" && req.method === "POST") {
      const key = req.headers["idempotency-key"];
      if (typeof key !== "string" || key.length < 16) throw new HttpError(400, "Idempotency-Key is missing");
      const submission = parseStrictJson<Submission>(req.body);
      assertSchema("submission", submission);
      const task = verifyTask(submission.task, issuer.keys, origin, { allowLocalhost });
      const session = liveSession(task.screen?.session ?? "");
      if (session.task !== submission.task) throw new HttpError(409, "This is not the current code.");
      if (session.answer) {
        if (session.answer.key === key && session.answer.body === req.body) {
          return send(res, 200, RESULT_MEDIA_TYPE, session.answer.result);
        }
        throw new HttpError(409, "This code has already been used.");
      }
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
      session.answer = { key, body: req.body, result };
      publish(session, outcome.status); // The screen gets the state only, never a name or room.
      return send(res, 200, RESULT_MEDIA_TYPE, result);
    }

    throw new HttpError(404, "Not found");
  };
}
