import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";

const SB = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const SIGN_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-arc-token, content-type, x-cron-secret, apikey, x-client-info",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });
const enc = new TextEncoder();

function b64u(buf: ArrayBuffer | Uint8Array) {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = ""; b.forEach((x) => (s += String.fromCharCode(x)));
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
async function hmac(msg: string) {
  const k = await crypto.subtle.importKey("raw", enc.encode(SIGN_KEY), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64u(await crypto.subtle.sign("HMAC", k, enc.encode(msg)));
}
async function sha256hex(s: string) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s)));
  return Array.from(d).map((x) => x.toString(16).padStart(2, "0")).join("");
}
async function makeToken(m: { id: string; role: string }) {
  const body = b64u(enc.encode(JSON.stringify({ m: m.id, r: m.role, exp: Date.now() + 180 * 864e5 })));
  return body + "." + (await hmac(body));
}
async function readToken(req: Request) {
  const t = req.headers.get("x-arc-token") || "";
  const [body, sig] = t.split(".");
  if (!body || !sig || (await hmac(body)) !== sig) return null;
  try {
    const p = JSON.parse(atob(body.replace(/-/g, "+").replace(/_/g, "/")));
    if (p.exp < Date.now()) return null;
    return { id: p.m as string, role: p.r as string };
  } catch { return null; }
}

/* ---------- dates (Europe/London) ---------- */
function londonNow() {
  const f = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const p: Record<string, string> = {};
  f.formatToParts(new Date()).forEach((x) => (p[x.type] = x.value));
  return { date: `${p.year}-${p.month}-${p.day}`, mins: +p.hour * 60 + +p.minute };
}
const parts = (k: string) => k.split("-").map(Number);
const addDays = (k: string, n: number) => { const p = parts(k); return new Date(Date.UTC(p[0], p[1] - 1, p[2] + n)).toISOString().slice(0, 10); };
const dow = (k: string) => { const p = parts(k); return new Date(Date.UTC(p[0], p[1] - 1, p[2])).getUTCDay(); };
const diffDays = (a: string, b: string) => { const pa = parts(a), pb = parts(b); return Math.round((Date.UTC(pb[0], pb[1] - 1, pb[2]) - Date.UTC(pa[0], pa[1] - 1, pa[2])) / 864e5); };
const ANCHOR_US = "2026-11-10";
function weekType(k: string) { const back = (dow(k) - 2 + 7) % 7; const tue = addDays(k, -back); const w = Math.round(diffDays(ANCHOR_US, tue) / 7); return ((w % 2) + 2) % 2 === 0 ? "us" : "dad"; }
const HOLS: [string, string][] = [["2026-10-22", "2026-11-01"], ["2026-12-21", "2027-01-03"], ["2027-02-13", "2027-02-21"], ["2027-03-26", "2027-04-11"], ["2027-05-03", "2027-05-03"], ["2027-05-29", "2027-06-06"]];
const isHoliday = (k: string) => HOLS.some(([a, b]) => k >= a && k <= b);
const hm = (s: string) => { const [h, m] = s.split(":").map(Number); return h * 60 + m; };

/* ---------- evening money nags, every 30 min 6pm to 9pm ---------- */
const TIERS: [number, number][] = [[500, 5], [750, 10], [950, 15], [1150, 20]];
const potFor = (xp: number) => TIERS.reduce((a, t) => (xp >= t[0] ? t[1] : a), 0);
const mondayOf = (k: string) => { const d = dow(k); return addDays(k, d === 0 ? -6 : 1 - d); };
function eveningNags(left: number, gap: number, next: number) {
  const g = gap > 0 ? `${gap} XP to the next £${next}.` : "You're maxed out, keep the combo going.";
  return [
    { id: "eve1", at: "18:00", title: `£${left} on the table`, body: `£${left} is just sitting there this week. Your quests won't tick themselves. ${g}` },
    { id: "eve2", at: "18:30", title: "Still there...", body: `£${left} still up for grabs. Nobody else is going to claim it. ${g}` },
    { id: "eve3", at: "19:00", title: "Money check", body: `Money doesn't grow on trees. It grows on ticked quests. £${left} waiting for you.` },
    { id: "eve4", at: "19:30", title: `£${left}. Still.`, body: `Half seven and £${left} is still on the table. Open the app, clear a few quests.` },
    { id: "eve5", at: "20:00", title: "One hour to go", body: `Hour till 9. House jobs, bag, Teams. £${left} on the line. ${g}` },
    { id: "eve6", at: "20:30", title: "30 minutes", body: `Half an hour left. Every tick gets you closer to that £${next || left}.` },
    { id: "eve7", at: "21:00", title: "Last call", body: `Last call. Tick what you've done before bed. £${left} still unclaimed this week.` },
  ];
}

/* ---------- morning check-ins, every 30 min 7am to 9:30am ---------- */
// mirrors the Morning quests in the app (ids must match index.html PLAN)
const MORNING_Q: Record<number, [string, string][]> = {
  1: [["mon-up", "Up"], ["mon-bed", "Bed made"], ["mon-grab", "Bag grabbed"], ["mon-out", "Out the door by 8:08"]],
  2: [["tue-up", "Up"], ["tue-bed", "Bed made"], ["tue-swapbag", "Swap bag packed"], ["tue-out", "Out the door by 9:38"]],
  3: [["wed-up", "Up"], ["wed-bed", "Bed made"], ["wed-grab", "Bag grabbed"], ["wed-out", "Out the door by 9:38"]],
  4: [["thu-up", "Up"], ["thu-bed", "Bed made"], ["thu-grab", "Bag grabbed"], ["thu-out", "Out the door by 8:38"]],
  5: [["fri-up", "Up"], ["fri-bed", "Bed made"], ["fri-evid", "Business evidence in"], ["fri-out", "Out the door by 8:08"]],
  6: [["sat-bed", "Bed made"]],
  0: [["sun-bed", "Bed made"]],
};
const MORN_SLOTS = ["07:00", "07:30", "08:00", "08:30", "09:00", "09:30"];
const MORN_TITLES = ["Morning. Money's waiting", "Quick check", "Still on the table", "Tick tock", "Don't leave it", "Last morning call"];
function morningNags(k: string, wake: string, done: Record<string, boolean>, gapLine: string) {
  const d = dow(k), college = d >= 1 && d <= 5 && !isHoliday(k);
  const up = college ? hm(MORNING[d].up) : 9 * 60; // no nagging before he's due up; weekends and holidays from 9am
  let qs = (MORNING_Q[d] || []).filter(([id]) => college || /-bed$/.test(id));
  if (wake === "grace") qs = qs.filter(([id]) => !/-bed$/.test(id)); // bed only counts at Pez's
  const left = qs.filter(([id]) => !done[id]), got = qs.filter(([id]) => done[id]);
  if (!qs.length || !left.length) return [];
  const body = (got.length ? "Done: " + got.map((q) => q[1]).join(", ") + ". " : "Nothing ticked yet. ") + "Still to do: " + left.map((q) => q[1]).join(", ") + ". " + gapLine;
  return MORN_SLOTS.map((at, i) => ({ id: "morn" + i, at, title: MORN_TITLES[i], body })).filter((r) => hm(r.at) >= up - 20);
}

const MORNING: Record<number, { up: string; leave: string; train: string }> = {
  1: { up: "07:18", leave: "08:08", train: "8:18" },
  2: { up: "08:48", leave: "09:38", train: "9:48" },
  3: { up: "08:48", leave: "09:38", train: "9:48" },
  4: { up: "07:48", leave: "08:38", train: "8:48" },
  5: { up: "07:18", leave: "08:08", train: "8:18" },
};

function remindersFor(k: string, where: string, wake: string) {
  const d = dow(k), out: { id: string; at: string; title: string; body: string }[] = [];
  const atPez = wake === "pez" || wake === "grace" || wake === "";
  if (d >= 1 && d <= 5 && !isHoliday(k)) {
    const m = MORNING[d];
    out.push({ id: "up", at: m.up, title: "Morning quest", body: atPez ? `Up now. Your train is the ${m.train} from Ashwell.` : "Up now. Check your leave time." });
    if (atPez) {
      const l10 = hm(m.leave) - 10;
      out.push({ id: "leave10", at: `${String(Math.floor(l10 / 60)).padStart(2, "0")}:${String(l10 % 60).padStart(2, "0")}`, title: "10 minutes", body: `Leave in 10 for the ${m.train}. Bag from the launch pad.` });
      out.push({ id: "leave", at: m.leave, title: "Go now", body: `Out of the door now for the ${m.train}. Keep the combo alive.` });
    }
    if (d === 4) out.push({ id: "evid", at: "20:30", title: "Business evidence", body: "Due 9am tomorrow. Is it in the folder or on Teams?" });
  }
  if (d === 2) out.push({ id: "gym", at: "16:45", title: "Gym quest", body: "Gym session today? +25 XP." });
  if (d === 3 && where === "pez") out.push({ id: "bins", at: "19:00", title: "Bins", body: "Bins out tonight. Food waste, plus black or blue and green." });
  if (d === 0) out.push({ id: "week", at: "19:00", title: "Week ahead", body: "Pick your houses for the week and send My week." });
  const exT = EXAMS.find((x) => x.date === addDays(k, 1)), exD = EXAMS.find((x) => x.date === k);
  if (exT) out.push({ id: "exam-eve", at: "19:30", title: "Exam tomorrow", body: `${exT.title.split(":")[0]} at ${exT.start}. Be there by ${exT.arrive}. Pack your exam kit tonight.` });
  if (exD) out.push({ id: "exam-day", at: exD.start < "12:00" ? "07:00" : "10:30", title: "Exam today", body: `${exD.title.split(":")[0]} at ${exD.start}. Be there by ${exD.arrive}. Photo ID, Statement of Entry, pens, clear water bottle.` });
  out.push({ id: "bed", at: "21:30", title: "Before-bed quests", body: "Bag packed, clothes out, football stuff, phone on charge." });
  return out;
}


/* ---------- calendar feed (.ics) ---------- */
const LESSONS: Record<number, [string, string, string, string][]> = {
  1: [["09:00", "10:30", "Sport", "Room G5"], ["10:50", "12:20", "Business", "Room G18"], ["12:25", "13:55", "Psychology", "Room G118"]],
  2: [["10:50", "12:20", "Study period 2", "Private study"], ["13:05", "14:35", "Sport", "Room G5"], ["14:40", "16:10", "PlusTime", "Private study"]],
  3: [["10:50", "12:20", "Psychology", "Room G118"], ["13:05", "14:35", "Business", "Room G18"], ["14:40", "16:10", "PlusTime", "Private study"]],
  4: [["09:45", "10:30", "Tutorial", "Room E2"], ["10:50", "12:20", "Study period 3", "Private study"], ["13:05", "14:35", "Progression Planning", "Private study"], ["14:40", "16:10", "Psychology", "Room G118"]],
  5: [["09:00", "10:30", "Business", "Room G18"], ["10:50", "12:20", "Sport", "Room G5"], ["13:05", "14:35", "Study period 1", "Private study"]],
};
const EXAMS = [
  { id: "bu1", date: "2027-01-06", arrive: "13:15", start: "13:45", end: "15:45", title: "Business exam Unit 1: The Business Environment" },
  { id: "bu2", date: "2027-01-08", arrive: "08:30", start: "09:00", end: "10:30", title: "Business exam Unit 2: Working in Business" },
  { id: "sp3", date: "2027-01-11", arrive: "13:15", start: "13:45", end: "14:45", title: "Sport exam Unit 3: Sports Organisation and Development" },
  { id: "ps3", date: "2027-01-14", arrive: "13:15", start: "13:45", end: "15:45", title: "Psychology exam Unit 3: Health Psychology" },
];
const EXAM_KIT = "Photo ID, Statement of Entry, black pens, see-through pencil case, water in a clear bottle. No phone, watch or earbuds in the room.";
const TRAIN_ARR: Record<number, string> = { 1: "08:35", 2: "10:05", 3: "10:05", 4: "09:05", 5: "08:35" };
const icsEsc = (s: string) => s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\n/g, "\\n");
const icsDT = (k: string, t: string) => k.replace(/-/g, "") + "T" + t.replace(":", "") + "00";
function buildIcs(stay: Record<string, { where?: string }>, homework: { t: string; s?: string; due: string; done?: boolean }[]) {
  const L: string[] = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Archs Arc//EN", "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
    "X-WR-CALNAME:Arch's Arc", "X-WR-TIMEZONE:Europe/London", "REFRESH-INTERVAL;VALUE=DURATION:PT6H", "X-PUBLISHED-TTL:PT6H",
    "BEGIN:VTIMEZONE", "TZID:Europe/London",
    "BEGIN:DAYLIGHT", "TZOFFSETFROM:+0000", "TZOFFSETTO:+0100", "TZNAME:BST", "DTSTART:19700329T010000", "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU", "END:DAYLIGHT",
    "BEGIN:STANDARD", "TZOFFSETFROM:+0100", "TZOFFSETTO:+0000", "TZNAME:GMT", "DTSTART:19701025T020000", "RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU", "END:STANDARD",
    "END:VTIMEZONE"];
  const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z";
  const ev = (uid: string, k: string, s: string, e: string, title: string, loc = "", desc = "") => {
    L.push("BEGIN:VEVENT", "UID:" + uid + "@archs-arc", "DTSTAMP:" + stamp, "DTSTART;TZID=Europe/London:" + icsDT(k, s), "DTEND;TZID=Europe/London:" + icsDT(k, e), "SUMMARY:" + icsEsc(title));
    if (loc) L.push("LOCATION:" + icsEsc(loc));
    if (desc) L.push("DESCRIPTION:" + icsEsc(desc));
    L.push("END:VEVENT");
  };
  const allDay = (uid: string, k: string, title: string, desc = "") => {
    L.push("BEGIN:VEVENT", "UID:" + uid + "@archs-arc", "DTSTAMP:" + stamp, "DTSTART;VALUE=DATE:" + k.replace(/-/g, ""), "DTEND;VALUE=DATE:" + addDays(k, 1).replace(/-/g, ""), "SUMMARY:" + icsEsc(title), "TRANSP:TRANSPARENT");
    if (desc) L.push("DESCRIPTION:" + icsEsc(desc));
    L.push("END:VEVENT");
  };
  const today = londonNow().date;
  for (let i = -7; i <= 70; i++) {
    const k = addDays(today, i), d = dow(k);
    const pk = addDays(k, -1), v = stay[pk] || {};
    const where = v.where === "pez" || v.where === "grace" || v.where === "dad" ? v.where : (weekType(pk) === "dad" ? "dad" : "");
    if (d >= 1 && d <= 5 && !isHoliday(k)) {
      for (const [s, e, t, room] of LESSONS[d]) ev(k + "-" + t.replace(/\W/g, "").toLowerCase(), k, s, e, t, room + ", Long Road Sixth Form College");
      if (where !== "dad") {
        const m = MORNING[d];
        ev(k + "-train", k, m.train.padStart(5, "0"), TRAIN_ARR[d], "Train " + m.train + " Ashwell to Cambridge South", "Ashwell & Morden station", "Leave the house by " + m.leave + ". Up by " + m.up + ".");
      }
      if (d === 5 && k <= "2027-01-08") ev(k + "-evid", k, "09:00", "09:15", "Business evidence due", "Room G18", "Flashcards, mind maps, practice questions, video notes or diary. Folder or Teams.");
    }
    if (d === 1) ev(k + "-6aside", k, "20:00", "21:00", "6-a-side", "Baldock");
    if (d === 4) ev(k + "-training", k, "19:00", "20:00", "Football training", "King James Academy, Royston", "Be there before 7. Boots, shin pads, red top.");
    if (d === 0) ev(k + "-work", k, "11:00", "16:00", "Work", "Between Buns");
  }
  for (const x of EXAMS) ev("exam-" + x.id, x.date, x.arrive, x.end, x.title + " (be there by " + x.arrive + ", starts " + x.start + ")", "Long Road Sixth Form College", EXAM_KIT + " Candidate number 9138.");
  for (const h of homework || []) if (!h.done && h.due) allDay("hw-" + h.due + "-" + (h.t || "").replace(/\W/g, "").slice(0, 30).toLowerCase(), h.due, "Due: " + h.t + (h.s ? " (" + h.s + ")" : ""));
  L.push("END:VCALENDAR");
  return L.join("\r\n") + "\r\n";
}

async function secret(name: string) {
  const { data } = await SB.from("app_secrets").select("value").eq("name", name).maybeSingle();
  return data?.value as string | undefined;
}
let vapidReady = false;
async function setupPush() {
  if (vapidReady) return;
  webpush.setVapidDetails("https://archs-arc.vercel.app", (await secret("vapid_public"))!, (await secret("vapid_private"))!);
  vapidReady = true;
}
async function pushTo(memberId: string, payload: { title: string; body: string; tag?: string }) {
  await setupPush();
  const { data: subs } = await SB.from("push_subs").select("endpoint, sub").eq("member_id", memberId);
  let sent = 0;
  for (const s of subs || []) {
    try { await webpush.sendNotification(s.sub, JSON.stringify(payload), { TTL: 3600 }); sent++; }
    catch (e) {
      const code = (e as { statusCode?: number }).statusCode;
      if (code === 404 || code === 410) await SB.from("push_subs").delete().eq("endpoint", s.endpoint);
    }
  }
  return sent;
}

const PATH_OK = /^(days\/\d{4}-\d{2}-\d{2}|plan\/stay|log\/homework|ideas\/list|config\/rewards|jobs\/board)$/;
type Job = { id: string; t: string; pay: number; st: string; doneOn?: string };
// Archie can only tick jobs done or undo that. He can't add, remove, re-price or approve.
function jobsOk(before: Job[], after: Job[]) {
  if (!Array.isArray(after) || before.length !== after.length) return false;
  const b = new Map(before.map((j) => [j.id, j]));
  return after.every((a) => {
    const o = b.get(a.id);
    if (!o || o.t !== a.t || o.pay !== a.pay) return false;
    if (o.st === a.st) return true;
    const ok: Record<string, string[]> = { open: ["taken", "done"], taken: ["open", "done"], done: ["open", "taken"] };
    return (ok[o.st] || []).includes(a.st);
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const route = new URL(req.url).pathname.split("/").filter(Boolean).pop();
  try {
    if (route === "login" && req.method === "POST") {
      const { id, pin } = await req.json();
      const { data: m } = await SB.from("members").select("*").eq("id", String(id || "")).maybeSingle();
      if (!m) return json({ error: "Unknown name" }, 401);
      if (m.locked_until && new Date(m.locked_until) > new Date()) return json({ error: "Too many tries. Wait 15 minutes." }, 429);
      if ((await sha256hex(m.pin_salt + ":" + String(pin || ""))) !== m.pin_hash) {
        const failed = (m.failed || 0) + 1;
        await SB.from("members").update({ failed: failed >= 5 ? 0 : failed, locked_until: failed >= 5 ? new Date(Date.now() + 15 * 60e3).toISOString() : null }).eq("id", m.id);
        return json({ error: "Wrong PIN" }, 401);
      }
      await SB.from("members").update({ failed: 0, locked_until: null }).eq("id", m.id);
      return json({ token: await makeToken(m), me: { id: m.id, name: m.name, role: m.role } });
    }
    if (route === "cal" && req.method === "GET") {
      const k = new URL(req.url).searchParams.get("k") || "";
      if (!k || k !== (await secret("cal"))) return new Response("Not found", { status: 404, headers: CORS });
      const { data } = await SB.from("docs").select("path, data").in("path", ["plan/stay", "log/homework"]);
      const m: Record<string, any> = {};
      (data || []).forEach((r) => (m[r.path] = r.data));
      const body = buildIcs(m["plan/stay"]?.days || {}, m["log/homework"]?.items || []);
      return new Response(body, { status: 200, headers: { ...CORS, "Content-Type": "text/calendar; charset=utf-8", "Cache-Control": "no-cache" } });
    }
    if (route === "members" && req.method === "GET") {
      const { data } = await SB.from("members").select("id, name").order("id");
      return json({ members: data });
    }
    if (route === "notify" && req.method === "POST") {
      if (req.headers.get("x-cron-secret") !== (await secret("cron"))) return json({ error: "no" }, 403);
      const { date, mins } = londonNow();
      const { data: st } = await SB.from("docs").select("data").eq("path", "plan/stay").maybeSingle();
      const v = (st?.data as { days?: Record<string, { where?: string }> })?.days?.[date] || {};
      const where = v.where === "pez" || v.where === "grace" || v.where === "dad" ? v.where : (weekType(date) === "dad" ? "dad" : "");
      const pd = addDays(date, -1), pv = (st?.data as { days?: Record<string, { where?: string }> })?.days?.[pd] || {};
      const wake = pv.where === "pez" || pv.where === "grace" || pv.where === "dad" ? pv.where : (weekType(pd) === "dad" ? "dad" : "");
      const list = remindersFor(date, where, wake);
      const weekGap = async () => {
        const mon = mondayOf(date), paths: string[] = [];
        for (let k = mon; k <= date; k = addDays(k, 1)) paths.push("days/" + k);
        const { data: wk } = await SB.from("docs").select("path, data").in("path", paths);
        let xp = 0;
        const today = ((wk || []).find((r) => r.path === "days/" + date)?.data || {}) as { done?: Record<string, boolean>; x?: Record<string, unknown> };
        (wk || []).forEach((r) => { xp += Number((r.data as { pts?: number }).pts) || 0; });
        const got = potFor(xp), nt = TIERS.find((t) => xp < t[0]);
        const done: Record<string, boolean> = {};
        Object.keys(today.done || {}).forEach((q) => { if (today.done![q] && !(today.x || {})[q]) done[q] = true; });
        return { done, line: nt ? `${nt[0] - xp} XP to ${got ? "your next £5 (£" + nt[1] + ")" : "your first £5"}.` : "You're on the full £20, keep it there." };
      };
      if (mins >= 6 * 60 + 55 && mins <= 9 * 60 + 39 && wake !== "dad") {
        const g = await weekGap();
        list.push(...morningNags(date, wake, g.done, g.line));
      }
      if (mins >= 17 * 60 + 55 && mins <= 21 * 60 + 9) {
        const mon = mondayOf(date), paths: string[] = [];
        for (let k = mon; k <= date; k = addDays(k, 1)) paths.push("days/" + k);
        const { data: wk } = await SB.from("docs").select("path, data").in("path", paths);
        let xp = 0, perfect = false;
        (wk || []).forEach((r) => { const dd = r.data as { pts?: number; perfect?: boolean }; xp += Number(dd.pts) || 0; if (r.path === "days/" + date && dd.perfect) perfect = true; });
        const got = potFor(xp), nt = TIERS.find((t) => xp < t[0]);
        if (!perfect && got < 20) list.push(...eveningNags(20 - got, nt ? nt[0] - xp : 0, nt ? nt[1] : 0));
      }
      let n = 0;
      for (const r of list) {
        const at = hm(r.at);
        if (mins < at || mins > at + 9) continue;
        const key = `${date}:${r.id}`;
        const { error } = await SB.from("sent_log").insert({ key });
        if (error) continue; // already sent
        n += await pushTo("archie", { title: r.title, body: r.body, tag: r.id });
      }
      await SB.from("sent_log").delete().lt("sent_at", new Date(Date.now() - 14 * 864e5).toISOString());
      return json({ ok: true, date, mins, where, wake, sent: n });
    }

    const me = await readToken(req);
    if (!me) return json({ error: "Please sign in" }, 401);

    if (route === "state" && req.method === "GET") {
      const { data } = await SB.from("docs").select("path, data");
      const docs: Record<string, unknown> = {};
      (data || []).forEach((r) => (docs[r.path] = r.data));
      const { data: subs } = await SB.from("push_subs").select("endpoint").eq("member_id", me.id);
      // a new "visit" if not seen for 20 minutes
      const { data: mm } = await SB.from("members").select("last_seen").eq("id", me.id).maybeSingle();
      const gap = mm?.last_seen ? Date.now() - new Date(mm.last_seen).getTime() : Infinity;
      await SB.from("members").update({ last_seen: new Date().toISOString() }).eq("id", me.id);
      if (gap > 20 * 60e3) await SB.from("tick_log").insert({ day: londonNow().date, quest: "", action: "open", by: me.id });
      const calKey = await secret("cal");
      const calUrl = calKey ? Deno.env.get("SUPABASE_URL")!.replace(/^https:/, "webcal:") + "/functions/v1/arc/cal?k=" + calKey : null;
      return json({ docs, me, vapid: await secret("vapid_public"), subs: (subs || []).length, calUrl });
    }
    if (route === "save" && req.method === "POST") {
      const { path, data } = await req.json();
      if (!PATH_OK.test(String(path))) return json({ error: "Bad path" }, 400);
      if (String(path).startsWith("config/") && me.role !== "parent") return json({ error: "Parents only" }, 403);
      if (path === "jobs/board" && me.role !== "parent") {
        const { data: cur } = await SB.from("docs").select("data").eq("path", "jobs/board").maybeSingle();
        if (!jobsOk(((cur?.data as { items?: Job[] })?.items) || [], (data as { items?: Job[] })?.items as Job[])) return json({ error: "Only a parent can add, change or approve jobs" }, 403);
      }
      if (typeof data !== "object" || data === null || JSON.stringify(data).length > 200000) return json({ error: "Bad data" }, 400);
      if (path === "plan/stay" && me.role !== "parent") {
        const { date, mins } = londonNow(), keep = addDays(date, -7);
        const { data: cur } = await SB.from("docs").select("data").eq("path", "plan/stay").maybeSingle();
        const od = ((cur?.data as { days?: Record<string, { where?: string }> })?.days) || {}, nd = ((data as { days?: Record<string, { where?: string }> }).days) || {};
        const keys = new Set([...Object.keys(od), ...Object.keys(nd)]);
        for (const k of keys) {
          if (k < keep) continue;
          const locked = k < date || (k === date && mins >= 18 * 60);
          if (locked && (od[k]?.where || "") !== (nd[k]?.where || "")) return json({ error: "That night is locked. Ask Pez or Grace to change it." }, 403);
        }
      }
      if (String(path).startsWith("days/")) {
        const day = String(path).slice(5);
        const { data: cur } = await SB.from("docs").select("data").eq("path", path).maybeSingle();
        const old = (cur?.data || {}) as { done?: Record<string, boolean>; x?: Record<string, unknown>; focus?: number };
        const nw = data as { done?: Record<string, boolean>; x?: Record<string, unknown>; focus?: number };
        // only a parent can strike a tick or lift a strike
        const O = old as Record<string, unknown>, N = nw as Record<string, unknown>;
        if (me.role !== "parent") { nw.x = old.x || {}; N.kudos = O.kudos || []; N.hour = O.hour || []; }
        else if (!Array.isArray(N.hour)) N.hour = O.hour || [];
        const rows: { day: string; quest: string; action: string; by: string }[] = [];
        const od = old.done || {}, ndn = nw.done || {};
        for (const q of Object.keys(ndn)) if (ndn[q] && !od[q]) rows.push({ day, quest: q, action: "tick", by: me.id });
        for (const q of Object.keys(od)) if (od[q] && !ndn[q]) rows.push({ day, quest: q, action: "untick", by: me.id });
        const ox = old.x || {}, nx = nw.x || {};
        for (const q of Object.keys(nx)) if (!ox[q]) rows.push({ day, quest: q, action: "strike", by: me.id });
        for (const q of Object.keys(ox)) if (!nx[q]) rows.push({ day, quest: q, action: "unstrike", by: me.id });
        const ok0 = ((old as Record<string, unknown>).kudos as unknown[] || []).length, nk = ((nw as Record<string, unknown>).kudos as unknown[] || []).length;
        if (nk > ok0) rows.push({ day, quest: "kudos", action: "kudos", by: me.id });
        const or0 = ((old as Record<string, unknown>).rev as unknown[] || []).length, nr = ((nw as Record<string, unknown>).rev as unknown[] || []).length;
        if (nr > or0) rows.push({ day, quest: "revision", action: "tick", by: me.id });
        if ((nw.focus || 0) > (old.focus || 0)) rows.push({ day, quest: "focus", action: "tick", by: me.id });
        if (rows.length) await SB.from("tick_log").insert(rows);
      }
      const { error } = await SB.from("docs").upsert({ path, data, updated_at: new Date().toISOString(), updated_by: me.id });
      if (error) return json({ error: error.message }, 500);
      return json({ ok: true });
    }
    if (route === "subscribe" && req.method === "POST") {
      const { sub } = await req.json();
      if (!sub?.endpoint) return json({ error: "Bad subscription" }, 400);
      await SB.from("push_subs").upsert({ endpoint: sub.endpoint, member_id: me.id, sub });
      return json({ ok: true });
    }
    if (route === "unsubscribe" && req.method === "POST") {
      const { endpoint } = await req.json();
      await SB.from("push_subs").delete().eq("endpoint", String(endpoint || "")).eq("member_id", me.id);
      return json({ ok: true });
    }
    if (route === "nudge" && req.method === "POST") {
      const { kind, text, pay, st } = await req.json();
      const t = String(text || "").slice(0, 90), money = Number(pay) > 0 ? " (£" + Number(pay) + ")" : "";
      let n = 0;
      if (kind === "job-new" && me.role === "parent") n = await pushTo("archie", { title: "New job on the board", body: t + money, tag: "job" });
      if (kind === "kudos" && me.role === "parent") {
        const { data: who } = await SB.from("members").select("name").eq("id", me.id).maybeSingle();
        n = await pushTo("archie", { title: "Kudos from " + (who?.name || "a parent"), body: t + " (+10 XP)", tag: "kudos" });
      }
      if (kind === "job-remind" && me.role === "parent") {
        const tt = t.replace(/[.!\s]+$/, "");
        n = await pushTo("archie", st === "taken"
          ? { title: "Done that job yet?" + money, body: tt + ". If it's done, tap Done it so it goes on your pay.", tag: "jobremind" }
          : { title: "Job going spare" + money, body: tt + ". Tap I'll do it to claim it.", tag: "jobremind" });
      }
      if (kind === "strike" && me.role === "parent") n = await pushTo("archie", { title: "Quest taken back", body: t + " didn't happen, so the XP is off. Talk to whoever took it back if that's wrong.", tag: "strike" });
      if (kind === "job-taken" && me.role !== "parent") {
        const { data: ps } = await SB.from("members").select("id").eq("role", "parent");
        for (const x of ps || []) n += await pushTo(x.id, { title: "Archie's taken a job", body: t + money, tag: "jobtaken" });
      }
      if (kind === "job-done" && me.role !== "parent") {
        const { data: ps } = await SB.from("members").select("id").eq("role", "parent");
        for (const x of ps || []) n += await pushTo(x.id, { title: "Job done, check it", body: t + money, tag: "jobdone" });
      }
      return json({ ok: true, sent: n });
    }
    if (route === "proof" && req.method === "POST") {
      if (me.role !== "archie") return json({ error: "Archie only" }, 403);
      const { img, mins } = await req.json();
      const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(img || ""));
      if (!m || m[1].length > 4_000_000) return json({ error: "Photo missing or too big" }, 400);
      const bytes = Uint8Array.from(atob(m[1]), (c) => c.charCodeAt(0));
      const day = londonNow().date, path = `${day}/${Date.now()}.jpg`;
      const up = await SB.storage.from("proof").upload(path, bytes, { contentType: "image/jpeg" });
      if (up.error) return json({ error: up.error.message }, 500);
      const { data: cur } = await SB.from("docs").select("data").eq("path", "days/" + day).maybeSingle();
      const dd = (cur?.data || { done: {} }) as Record<string, unknown>;
      const hour = Array.isArray(dd.hour) ? dd.hour as unknown[] : [];
      hour.push({ at: new Date().toISOString(), photo: path, mins: Number(mins) || 60 });
      dd.hour = hour;
      await SB.from("docs").upsert({ path: "days/" + day, data: dd, updated_at: new Date().toISOString(), updated_by: me.id });
      await SB.from("tick_log").insert({ day, quest: path, action: "proof", by: me.id });
      return json({ ok: true, hour });
    }
    if (route === "track" && req.method === "POST") {
      if (me.role !== "archie") return json({ ok: true });
      const { ev } = await req.json();
      const e = String(ev || "").replace(/[^\w :&'().,-]/g, "").slice(0, 70);
      if (e) await SB.from("tick_log").insert({ day: londonNow().date, quest: e, action: "use", by: me.id });
      return json({ ok: true });
    }
    if (route === "insights" && req.method === "GET") {
      if (me.role !== "parent") return json({ error: "Parents only" }, 403);
      const from = addDays(londonNow().date, -42);
      const { data: log } = await SB.from("tick_log").select("day, quest, action, at, by").gte("day", from).order("at");
      const { data: ds } = await SB.from("docs").select("path, updated_at, updated_by").like("path", "days/%");
      const { data: mem } = await SB.from("members").select("id, name, role, last_seen");
      const { data: subs } = await SB.from("push_subs").select("member_id");
      const pr = (log || []).filter((r) => r.action === "proof").map((r) => r.quest);
      let photos: Record<string, string> = {};
      if (pr.length) {
        const { data: su } = await SB.storage.from("proof").createSignedUrls(pr, 3600);
        (su || []).forEach((x) => { if (x.path && x.signedUrl) photos[x.path] = x.signedUrl; });
      }
      return json({ log, days: ds, members: mem, reminders: (subs || []).map((x) => x.member_id), photos });
    }
    if (route === "testpush" && req.method === "POST") {
      const n = await pushTo(me.id, { title: "Arch's Arc", body: "Reminders are on. You're all set.", tag: "test" });
      return json({ ok: true, sent: n });
    }
    return json({ error: "Not found" }, 404);
  } catch (e) {
    return json({ error: String((e as Error).message || e) }, 500);
  }
});
