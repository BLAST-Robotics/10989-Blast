// POST /api/membership: the Blast Robotics membership application (/join/) and the parent's confirmation page (/join/consent/).
// An on-demand Astro endpoint (like calendar.ts), ported from the Keystone STEM Alliance site's api/membership.ts. One file on purpose.
//
// action "submit" (default): validates the application, saves it in the Hostinger MySQL database (docs/membership-schema.sql) and,
//   when the student is under 13, emails the parent or guardian a one-time link to approve or decline. For a student 13 or older it
//   emails a "we got your application" note to the parent, and to the student if they gave an email address. The team gets an alert
//   email either way. Medical details and the date of birth are never put in an email.
// action "view" | "approve" | "decline": the parent's side. The link's token is looked up by its SHA-256 hash (the token itself is
//   only ever in the email). "view" changes nothing; approving or declining works once, while the link is unexpired. Approving also
//   emails the parent a thank-you with what happens next.
//
// Env in the Vercel project (Production and Preview), read at request time:
//   MEMBERSHIP_DB_HOST, MEMBERSHIP_DB_PORT (default 3306), MEMBERSHIP_DB_NAME, MEMBERSHIP_DB_USER, MEMBERSHIP_DB_PASSWORD,
//   MEMBERSHIP_DB_SSL: "verify" (default: encrypted, and the server's certificate must check out), "require" (encrypted, certificate
//   not checked) or "off" (never use). Hostinger's server supports "verify";
//   GMAIL_USER and GMAIL_APP_PASSWORD (a Google "app password" for that account: emails are sent through Gmail's SMTP server),
//   MAIL_FROM (optional: a "Send mail as" alias already verified in that Gmail account; default is GMAIL_USER itself) and
//   LEAD_ALERT_TO (comma-separated team addresses).
//   Emails are skipped without GMAIL_USER and GMAIL_APP_PASSWORD, which for a student under 13 means the parent is NOT emailed (the team alert says so).
import type { APIRoute } from "astro";
import { createHash, randomBytes } from "node:crypto";
import nodemailer from "nodemailer";
import mysql from "mysql2/promise";
import type { Connection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { loadDevEnv } from "../../lib/dev-env";
import { LOGO_PNG_BASE64, LOGO_WIDTH, LOGO_HEIGHT } from "../../lib/email-logo";

loadDevEnv(); // reads a local .env file in `astro dev`; does nothing on the live site, which uses Vercel's settings

const SITE = "https://team10989.org";
const REPLY_TO = "admin@team10989.org";
const CONSENT_UNDER = 13; // students younger than this need a parent's approval (COPPA). Keep in step with src/pages/join.astro
const LINK_DAYS = 14; // how long the parent's link works
const EMAILS_PER_ADDRESS_PER_DAY = 5; // applications that may name one address (as parent or as student) in a day: stops the form being used to send mail to someone else's address
const AGE_RANGE = [5, 22] as const; // anything else is a mistyped date of birth
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const LIMITS = {
  first: 80, last: 80, dob: 10, grade: 80, school: 80, schoolOther: 120, otherTeam: 80, town: 120,
  studentEmail: 200, studentPhone: 30, contactPref: 40,
  parentName: 120, parentEmail: 200, parentPhone: 30,
  experience: 1500, hopes: 1500, skills: 1500, availability: 300, siblings: 20, heard: 200,
  medical: 1000, tshirt: 20, dues: 80, duesNote: 400, liability: 3, media: 3, page: 200,
} as const;
type App = Record<keyof typeof LIMITS, string>;
const REQUIRED: (keyof App)[] = ["first", "last", "dob", "grade", "school", "otherTeam", "town", "parentName", "parentPhone", "experience", "hopes", "skills", "availability", "siblings", "heard", "medical", "tshirt", "dues"];

const json = (body: unknown, status = 200) => Response.json(body, { status });
const HOSTS = ["team10989.org", "www.team10989.org"];
const sameOrigin = (r: Request) => { try { const o = new URL(r.headers.get("origin") ?? "").host; return o === new URL(r.url).host || HOSTS.includes(o); } catch { return false; } };
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export const prerender = false;

export const POST: APIRoute = ({ request }) => handle(request);

async function handle(request: Request): Promise<Response> {
  if (!sameOrigin(request)) return json({ error: "forbidden" }, 403);
  let data: Record<string, unknown>;
  try { data = await request.json(); } catch { return json({ error: "bad request" }, 400); }
  if (typeof data !== "object" || data === null) return json({ error: "bad request" }, 400);
  const action = typeof data.action === "string" ? data.action : "submit";
  if (action === "submit") return submit(data);
  if (action === "view" || action === "approve" || action === "decline") return respond(action, data);
  return json({ error: "bad request" }, 400);
}

// ---------------------------------------------------------------------------------------------- the application

async function submit(data: Record<string, unknown>): Promise<Response> {
  if (data.website) return json({ ok: true }); // honeypot: a hidden field only bots fill in

  const f = {} as App;
  for (const [k, max] of Object.entries(LIMITS) as [keyof App, number][]) {
    const v = typeof data[k] === "string" ? (data[k] as string).trim() : "";
    if (v.length > max) return json({ error: "invalid", field: k }, 400);
    f[k] = v;
  }
  const bad = (field: string) => json({ error: "invalid", field }, 400);
  const missing = REQUIRED.find((k) => !f[k]);
  if (missing) return bad(missing);
  if (!EMAIL.test(f.parentEmail)) return bad("parentEmail");
  if (f.school === "Other" && !f.schoolOther) return bad("schoolOther");
  if (f.liability !== "yes") return bad("liability");
  if (f.media !== "yes") return bad("media");

  const born = parseDate(f.dob);
  const age = born ? ageOn(born, todayET()) : -1;
  if (!born || age < AGE_RANGE[0] || age > AGE_RANGE[1]) return bad("dob");
  const minor = age < CONSENT_UNDER;
  if (!minor) {
    if (f.studentEmail && !EMAIL.test(f.studentEmail)) return bad("studentEmail");
    if (!f.studentEmail && !f.studentPhone) return bad("studentEmail");
    if (!f.contactPref) return bad("contactPref");
  }

  const token = minor ? randomBytes(32).toString("base64url") : null;
  const row: Record<string, string | number | null> = {
    student_first: f.first, student_last: f.last, dob: f.dob, age_at_submit: age,
    grade: f.grade, school: f.school === "Other" ? `Other: ${f.schoolOther}` : f.school, other_team: f.otherTeam, town_county: f.town,
    // a student under 13 never gives their own contact details; the parent is the contact
    student_email: minor ? null : f.studentEmail || null, student_phone: minor ? null : f.studentPhone || null, student_contact_pref: minor ? null : f.contactPref,
    parent_name: f.parentName, parent_email: f.parentEmail.toLowerCase(), parent_phone: f.parentPhone,
    experience: f.experience, hopes: f.hopes, skills: f.skills, availability: f.availability, siblings_interest: f.siblings, heard_about: f.heard,
    medical: f.medical, tshirt: f.tshirt, dues_plan: f.dues, dues_note: f.duesNote || null, liability_ok: 1, media_ok: 1, source_page: f.page || null,
    consent_status: minor ? "pending" : "not_required", consent_token_hash: token && sha256(token),
  };
  // column names above are fixed strings, never visitor input; every value goes in as a ? parameter
  const cols = Object.keys(row);
  const insert = `INSERT INTO membership_applications (created_at, consent_expires_at, ${cols.join(", ")}) VALUES (UTC_TIMESTAMP(), ${minor ? `UTC_TIMESTAMP() + INTERVAL ${LINK_DAYS} DAY` : "NULL"}, ${cols.map(() => "?").join(", ")})`;

  let id: number;
  try {
    const saved = await withDb(async (c) => {
      // every address the visitor typed gets an email (the parent's, and a student 13 or older's own), so cap how many applications may name one
      for (const addr of [f.parentEmail, ...(minor ? [] : [f.studentEmail])].filter(Boolean).map((a) => a.toLowerCase())) {
        const [rows] = await c.execute<RowDataPacket[]>("SELECT COUNT(*) AS n FROM membership_applications WHERE (parent_email = ? OR student_email = ?) AND created_at > UTC_TIMESTAMP() - INTERVAL 1 DAY", [addr, addr]);
        if (Number(rows[0]?.n) >= EMAILS_PER_ADDRESS_PER_DAY) return null;
      }
      return (await c.execute<ResultSetHeader>(insert, Object.values(row)))[0].insertId;
    });
    if (saved === null) return json({ error: "limit" }, 429);
    id = saved;
  } catch (e) {
    console.error("membership: couldn't save the application:", msg(e));
    return json({ error: "unavailable" }, 502);
  }

  // the application is saved. Everything below is best effort; every email is awaited because Vercel can stop the function once it
  // has responded, which would drop an email still in flight.
  let parentEmailed = false;
  if (minor && token) {
    parentEmailed = await sendEmail({ to: [f.parentEmail], replyTo: REPLY_TO, ...parentEmail(f, `${SITE}/join/consent/?t=${token}`) });
    if (parentEmailed) await withDb((c) => c.execute("UPDATE membership_applications SET consent_email_sent_at = UTC_TIMESTAMP() WHERE id = ?", [id])).catch((e) => console.error("membership: couldn't record the parent email:", msg(e)));
  }
  // 13 or older: "we got it" to the parent, and to the student if they gave an email address (once, if it is the same address). All of these go
  // out together with the team alert, since each one is its own connection to Gmail.
  const studentTo = !minor && f.studentEmail && f.studentEmail.toLowerCase() !== f.parentEmail.toLowerCase() ? f.studentEmail : "";
  const [, parentGotIt, studentGotIt] = await Promise.all([
    sendEmail({ to: team(), replyTo: f.parentEmail, ...teamAlert(f, id, age, minor, parentEmailed) }),
    !minor && sendEmail({ to: [f.parentEmail], replyTo: REPLY_TO, ...receivedEmail(f, "parent") }),
    studentTo && sendEmail({ to: [studentTo], replyTo: REPLY_TO, ...receivedEmail(f, "student") }),
  ]);
  return json({ ok: true, minor, parentEmailed, confirmed: !!(parentGotIt || studentGotIt) });
}

// ---------------------------------------------------------------------------------------------- the parent's answer

async function respond(action: "view" | "approve" | "decline", data: Record<string, unknown>): Promise<Response> {
  const token = typeof data.token === "string" ? data.token.trim() : "";
  if (!/^[A-Za-z0-9_-]{20,80}$/.test(token)) return json({ state: "invalid" });
  const hash = sha256(token);
  let out: { changed: boolean; row?: RowDataPacket };
  try {
    out = await withDb(async (c) => {
      let changed = false;
      if (action !== "view") {
        // only a pending, unexpired link can be answered, and only once
        const [r] = await c.execute<ResultSetHeader>(
          "UPDATE membership_applications SET consent_status = ?, consent_responded_at = UTC_TIMESTAMP() WHERE consent_token_hash = ? AND consent_status = 'pending' AND consent_expires_at > UTC_TIMESTAMP()",
          [action === "approve" ? "approved" : "declined", hash]);
        changed = r.affectedRows === 1;
      }
      const [rows] = await c.execute<RowDataPacket[]>(
        "SELECT id, student_first, student_last, grade, school, parent_name, parent_email, parent_phone, consent_status, consent_expires_at <= UTC_TIMESTAMP() AS expired FROM membership_applications WHERE consent_token_hash = ?",
        [hash]);
      return { changed, row: rows[0] };
    });
  } catch (e) {
    console.error("membership: consent lookup failed:", msg(e));
    return json({ error: "unavailable" }, 502);
  }
  const row = out.row;
  if (!row) return json({ state: "invalid" });
  const status = String(row.consent_status);
  const state = status === "pending" ? (Number(row.expired) ? "expired" : "pending") : status; // pending | expired | approved | declined
  if (out.changed) {
    // the team hears either way; a parent who approved also gets a thank-you with what happens next
    await Promise.all([
      sendEmail({ to: team(), replyTo: String(row.parent_email), ...consentAlert(row, state === "approved") }),
      state === "approved" && sendEmail({ to: [String(row.parent_email)], replyTo: REPLY_TO, ...approvedEmail(row) }),
    ]);
  }
  return json({ state, first: String(row.student_first), changed: out.changed });
}

// ---------------------------------------------------------------------------------------------- database

async function withDb<T>(fn: (c: Connection) => Promise<T>): Promise<T> {
  const { MEMBERSHIP_DB_HOST: host, MEMBERSHIP_DB_PORT: port = "3306", MEMBERSHIP_DB_NAME: database, MEMBERSHIP_DB_USER: user, MEMBERSHIP_DB_PASSWORD: password, MEMBERSHIP_DB_SSL: tls = "verify" } = process.env;
  if (!host || !database || !user || !password) throw new Error("the MEMBERSHIP_DB_* environment variables are not set");
  // one short-lived connection per request: functions come and go, so a pool would only hold idle connections open on the shared host
  const c = await mysql.createConnection({
    host, port: Number(port), database, user, password, charset: "utf8mb4", timezone: "Z", connectTimeout: 8000,
    ...(tls !== "off" && { ssl: { rejectUnauthorized: tls === "verify" } }),
  });
  try { return await fn(c); } finally { await c.end().catch(() => {}); }
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

// ---------------------------------------------------------------------------------------------- dates

type Ymd = { y: number; m: number; d: number };
function parseDate(s: string): Ymd | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return undefined;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d ? { y, m: mo, d } : undefined; // rejects 2013-02-31
}
function todayET(): Ymd {
  const [y, m, d] = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date()).split("-").map(Number) as [number, number, number];
  return { y, m, d };
}
// whole years on `on`; a Feb 29 birthday counts from Mar 1 in other years
const ageOn = (b: Ymd, on: Ymd) => on.y - b.y - (on.m < b.m || (on.m === b.m && on.d < b.d) ? 1 : 0);

// ---------------------------------------------------------------------------------------------- email (Gmail SMTP with an app password)

const LOGO_CID = "blast-logo"; // the emails' header picture is attached to each message under this id (see layout() and src/lib/email-logo.ts)

const team = () => process.env.LEAD_ALERT_TO?.split(",").map((s) => s.trim()).filter(Boolean) ?? [];

async function sendEmail(m: { to: string[]; subject: string; text: string; html: string; replyTo?: string }): Promise<boolean> {
  const { GMAIL_USER: user, GMAIL_APP_PASSWORD: appPassword, MAIL_FROM: from } = process.env;
  if (!user || !appPassword || !m.to.length) return false;
  try {
    // one short-lived connection per email, like the database: functions come and go. Port 465 is TLS from the first byte.
    // Short timeouts so a slow Gmail never keeps the visitor waiting (the form gives up after 25 seconds).
    const smtp = nodemailer.createTransport({
      host: "smtp.gmail.com", port: 465, secure: true,
      auth: { user, pass: appPassword.replace(/\s+/g, "") }, // Google shows an app password in four groups of four; the spaces are not part of it
      connectionTimeout: 8000, greetingTimeout: 8000, socketTimeout: 12000,
    });
    // Gmail only lets the account's own address (or a verified "Send mail as" alias) be the sender; any other From is replaced by the account's
    await smtp.sendMail({
      from: { name: "Blast Robotics Team 10989", address: from || user },
      to: m.to,
      replyTo: m.replyTo,
      subject: m.subject.replace(/[\r\n]+/g, " "),
      text: m.text,
      html: m.html,
      attachments: [{ filename: "blast-robotics.png", content: Buffer.from(LOGO_PNG_BASE64, "base64"), contentType: "image/png", cid: LOGO_CID, contentDisposition: "inline" }],
    });
    return true;
  } catch (e) {
    console.error("membership: email failed:", msg(e)); // the message names Gmail's answer (e.g. "535 Username and Password not accepted"), never the password
    return false;
  }
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// The three emails share one layout: email-safe tables and inline styles in the site's colours. Everything a visitor typed goes through esc().
function layout(o: { label: string; accent: string; heading: string; paras: string[]; rows?: [string, string][]; button?: { href: string; label: string }; foot: string }) {
  const row = ([k, v]: [string, string]) => v && `<tr><td style="padding:9px 0;border-bottom:1px solid #e4dccf;color:#5f6b76;font-size:13px;width:130px;vertical-align:top">${esc(k)}</td><td style="padding:9px 0;border-bottom:1px solid #e4dccf;color:#0b1b2b;font-size:14px">${esc(v)}</td></tr>`;
  const stripe = ["#f4333b", "#e8892f"].map((c) => `<td style="background:${c};height:4px;font-size:0;line-height:0">&nbsp;</td>`).join("");
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${esc(o.heading)}</title></head>
<body style="margin:0;padding:0;background:#f6f1e8">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f6f1e8"><tr><td align="center" style="padding:28px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:14px;overflow:hidden;font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;box-shadow:0 2px 10px rgba(5,45,71,.08)">
<tr><td style="background:#ffffff;padding:20px 26px 16px"><img src="cid:${LOGO_CID}" width="${LOGO_WIDTH}" height="${LOGO_HEIGHT}" alt="Blast Robotics, FRC Team 10989" style="display:block;border:0;width:${LOGO_WIDTH}px;height:${LOGO_HEIGHT}px;color:#ffffff;font-size:16px;font-weight:700"></td></tr>
<tr><td style="padding:0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>${stripe}</tr></table></td></tr>
<tr><td style="padding:28px 26px 6px">
<span style="display:inline-block;background:${o.accent};color:#ffffff;font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;padding:5px 11px;border-radius:999px">${esc(o.label)}</span>
<h1 style="margin:14px 0 4px;font-size:22px;line-height:1.3;color:#0b1b2b">${esc(o.heading)}</h1>
</td></tr>
<tr><td style="padding:8px 26px 0;color:#0b1b2b;font-size:15px;line-height:1.6">${o.paras.map((p) => `<p style="margin:0 0 12px">${p}</p>`).join("")}</td></tr>
${o.rows?.length ? `<tr><td style="padding:6px 26px 0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0">${o.rows.map(row).join("")}</table></td></tr>` : ""}
${o.button ? `<tr><td style="padding:24px 26px 6px"><a href="${esc(o.button.href)}" style="display:inline-block;background:#e8353a;color:#ffffff;font-size:15px;font-weight:700;text-decoration:none;padding:12px 24px;border-radius:8px">${esc(o.button.label)}</a></td></tr>` : ""}
<tr><td style="padding:22px 26px 0"></td></tr>
<tr><td style="background:#fbf8f3;border-top:1px solid #e4dccf;padding:14px 26px;color:#5f6b76;font-size:12px;line-height:1.5">${o.foot}</td></tr>
</table></td></tr></table></body></html>`;
}

const whenET = () => new Date().toLocaleString("en-US", { timeZone: "America/New_York", dateStyle: "medium", timeStyle: "short" }) + " ET";

// To the parent of a student under 13. No medical details, date of birth or free-text answers: just who applied and what happens next.
function parentEmail(f: App, link: string) {
  const school = f.school === "Other" ? f.schoolOther : f.school;
  const subject = `Please confirm ${f.first}'s Blast Robotics application`;
  const text = [
    `Hello ${f.parentName},`, "",
    `${f.first} ${f.last} has applied to join Blast Robotics, FIRST Robotics Competition Team 10989, a program of Keystone STEM Alliance in Berwyn, PA. Because ${f.first} is under 13, we need a parent or guardian to say yes before we review the application. Until you answer, it stays unreviewed.`, "",
    `Student: ${f.first} ${f.last}`, `School: ${school}`, `Grade: ${f.grade}`, "",
    `Review and respond (the link works for ${LINK_DAYS} days):`, link, "",
    `If you weren't expecting this, you can ignore this email, or write to ${REPLY_TO} and we will delete the application.`, "",
    "Keystone STEM Alliance, 15 Waterloo Ave, Ste 200, Berwyn, PA 19312",
  ].join("\n");
  const html = layout({
    label: "Parent or guardian confirmation", accent: "#f57a26", heading: `Please confirm ${f.first}'s application`,
    paras: [
      `Hello ${esc(f.parentName)},`,
      `<strong>${esc(f.first)} ${esc(f.last)}</strong> has applied to join Blast Robotics, FIRST Robotics Competition Team 10989, a program of Keystone STEM Alliance in Berwyn, PA. Because ${esc(f.first)} is under 13, we need a parent or guardian to say yes before we review the application. Until you answer, it stays unreviewed.`,
    ],
    rows: [["Student", `${f.first} ${f.last}`], ["School", school], ["Grade", f.grade]],
    button: { href: link, label: "Review and respond" },
    foot: `The button works for ${LINK_DAYS} days. If it doesn't open, copy this address into your browser:<br><span style="word-break:break-all">${esc(link)}</span><br><br>If you weren't expecting this, you can ignore this email, or write to <a href="mailto:${REPLY_TO}" style="color:#276cb1">${REPLY_TO}</a> and we will delete the application.`,
  });
  return { subject, text, html };
}

// To a student 13 or older who gave an email address, and to their parent or guardian: the application arrived, and what happens next. No medical
// details, date of birth or free-text answers. Anyone can type any address into the form, so it also says how to have the application deleted.
function receivedEmail(f: App, to: "student" | "parent") {
  const school = f.school === "Other" ? f.schoolOther : f.school;
  const student = to === "student";
  const hello = student ? f.first : f.parentName;
  const subject = student ? "We got your Blast Robotics application" : `We got ${f.first}'s Blast Robotics application`;
  const intro = student
    ? "Thanks for applying to join Blast Robotics, FIRST Robotics Competition Team 10989, a program of Keystone STEM Alliance in Berwyn, PA. We received your application."
    : `${f.first} ${f.last} has applied to join Blast Robotics, FIRST Robotics Competition Team 10989, a program of Keystone STEM Alliance in Berwyn, PA. We received the application.`;
  const next = student
    ? `Our team will review it and contact your parent or guardian, ${f.parentName}, about next steps and dues.`
    : "Our team will review it and contact you about next steps and dues.";
  const text = [
    `Hello ${hello},`, "", `${intro} ${next}`, "",
    `Student: ${f.first} ${f.last}`, `School: ${school}`, `Grade: ${f.grade}`, "",
    `If you weren't expecting this, you can ignore this email, or write to ${REPLY_TO} and we will delete the application.`, "",
    "Keystone STEM Alliance, 15 Waterloo Ave, Ste 200, Berwyn, PA 19312",
  ].join("\n");
  const html = layout({
    label: "Application received", accent: "#276cb1", heading: student ? "We got your application" : `We got ${f.first}'s application`,
    paras: [`Hello ${esc(hello)},`, esc(intro), esc(next)],
    rows: [["Student", `${f.first} ${f.last}`], ["School", school], ["Grade", f.grade]],
    foot: `If you weren't expecting this, you can ignore this email, or write to <a href="mailto:${REPLY_TO}" style="color:#276cb1">${REPLY_TO}</a> and we will delete the application.`,
  });
  return { subject, text, html };
}

// To the parent right after they approve: a record that they did, and what happens next.
function approvedEmail(r: RowDataPacket) {
  const name = `${r.student_first} ${r.student_last}`;
  const subject = `Thank you: you approved ${r.student_first}'s Blast Robotics application`;
  const body = `Thank you for approving ${name}'s application to join Blast Robotics, FIRST Robotics Competition Team 10989, a program of Keystone STEM Alliance in Berwyn, PA. Our team will now review the application and contact you about next steps and dues.`;
  const when = whenET();
  const text = [
    `Hello ${r.parent_name},`, "", body, "",
    `Student: ${name}`, `School: ${r.school}`, `Grade: ${r.grade}`, `You approved: ${when}`, "",
    `If you approved by mistake, or want the application deleted, write to ${REPLY_TO}.`, "",
    "Keystone STEM Alliance, 15 Waterloo Ave, Ste 200, Berwyn, PA 19312",
  ].join("\n");
  const html = layout({
    label: "Parent approved", accent: "#358040", heading: `Thank you for approving ${r.student_first}'s application`,
    paras: [`Hello ${esc(String(r.parent_name))},`, esc(body)],
    rows: [["Student", name], ["School", String(r.school)], ["Grade", String(r.grade)], ["You approved", when]],
    foot: `If you approved by mistake, or want the application deleted, write to <a href="mailto:${REPLY_TO}" style="color:#276cb1">${REPLY_TO}</a>.`,
  });
  return { subject, text, html };
}

// To the team when an application arrives. The full application, including medical details, stays in the database.
function teamAlert(f: App, id: number, age: number, minor: boolean, parentEmailed: boolean) {
  const school = f.school === "Other" ? f.schoolOther : f.school;
  const consent = !minor ? "Not needed (13 or older)" : parentEmailed ? "Waiting for the parent to approve" : "PARENT EMAIL DID NOT SEND: contact the parent yourself";
  const rows: [string, string][] = [
    ["Student", `${f.first} ${f.last}, ${age}`], ["Grade", f.grade], ["School", school], ["Town / county", f.town],
    ["Parent", f.parentName], ["Parent email", f.parentEmail], ["Parent phone", f.parentPhone],
    ...(minor ? [] : [["Student contact", [f.studentEmail, f.studentPhone, f.contactPref && `prefers ${f.contactPref}`].filter(Boolean).join(" · ")] as [string, string]]),
    ["Parent approval", consent], ["Application", `#${id} in the membership database`], ["Received", whenET()],
  ];
  const label = "Blast membership application";
  const subject = `${label}: ${f.first} ${f.last}${minor ? " (under 13)" : ""}`;
  const text = [`${f.first} ${f.last}`, ...rows.slice(1).map(([k, v]) => `${k}: ${v}`)].join("\n");
  const html = layout({
    label, accent: minor && !parentEmailed ? "#ee3535" : "#276cb1", heading: `${f.first} ${f.last} applied`,
    paras: [minor && !parentEmailed ? "The email to the parent did not go out, so nobody has asked for their approval yet." : "The full application is in the membership database."],
    rows, button: { href: `mailto:${f.parentEmail}?subject=${encodeURIComponent("Blast Robotics membership application")}`, label: `Reply to ${f.parentName}` },
    foot: "Sent by the membership form at team10989.org. Hitting Reply goes to the parent.",
  });
  return { subject, text, html };
}

// To the team when a parent answers.
function consentAlert(r: RowDataPacket, approved: boolean) {
  const name = `${r.student_first} ${r.student_last}`;
  const label = approved ? "Parent approved" : "Parent declined";
  const subject = `${label}: ${name}`;
  const next = approved ? `You can now review application #${r.id} and contact the family.` : `Do not contact ${r.student_first}. Delete application #${r.id} from the membership database.`;
  const rows: [string, string][] = [["Student", name], ["Grade", String(r.grade)], ["School", String(r.school)], ["Parent", String(r.parent_name)], ["Parent email", String(r.parent_email)], ["Parent phone", String(r.parent_phone)], ["Application", `#${r.id} in the membership database`], ["Answered", whenET()]];
  const text = [`${label}: ${name}`, next, "", ...rows.map(([k, v]) => `${k}: ${v}`)].join("\n");
  const html = layout({ label, accent: approved ? "#358040" : "#ee3535", heading: `${label}: ${name}`, paras: [esc(next)], rows, foot: "Sent by the membership form at team10989.org." });
  return { subject, text, html };
}
