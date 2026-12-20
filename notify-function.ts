// Supabase Edge Function: שולחת התראות Push ומייל
// סוגים:
//   announcement   – הודעה חדשה מהוועד, לכל הדיירים המאושרים (רק ועד יכול להפעיל)
//   ticket_update  – עדכון בדיווח, למי שפתח אותו (רק חברת ניהול / ועד יכולים להפעיל)
//
// סודות שצריך להגדיר (Project Settings ← Edge Functions ← Secrets):
//   VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT (למשל mailto:you@example.com)
//   BREVO_API_KEY, MAIL_FROM, MAIL_FROM_NAME, APP_URL
//   APP_PUBLISHABLE_KEY (sb_publishable_...), APP_SECRET_KEY (sb_secret_...)
// SUPABASE_URL מוגדר אוטומטית.

import { createClient } from "npm:@supabase/supabase-js@2.119.2";
import webpush from "npm:web-push@3.6.7";

const env = (k: string) => Deno.env.get(k) ?? "";
const APP_URL = env("APP_URL");

webpush.setVapidDetails(env("VAPID_SUBJECT"), env("VAPID_PUBLIC_KEY"), env("VAPID_PRIVATE_KEY"));

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { ...cors, "Content-Type": "application/json" } });

// מה שדייר רואה: בלי הבחנה בין חברת הניהול לוועד
const RES_STATUS: Record<string, string> = {
  open: "פתוחה", in_progress_mgmt: "בטיפול", in_progress_committee: "בטיפול", done: "טופלה",
};

type Recipient = { id: string; email: string | null; notify_email: boolean; notify_push: boolean };

const esc = (s: string) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const userClient = createClient(env("SUPABASE_URL"), env("APP_PUBLISHABLE_KEY"), {
      global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } },
    });
    const { data: { user } } = await userClient.auth.getUser();
    if (!user) return json({ error: "unauthorized" }, 401);

    const admin = createClient(env("SUPABASE_URL"), env("APP_SECRET_KEY"));
    const { data: caller } = await admin.from("profiles").select("role, approved").eq("id", user.id).single();
    // מנהל המערכת (admin) מקבל את כל הרשאות הוועד
    const isCommittee = !!caller?.approved && ["committee", "admin"].includes(caller.role);
    const isStaff = !!caller?.approved && ["management", "committee", "admin"].includes(caller.role);

    const body = await req.json();
    const cols = "id, email, notify_email, notify_push";
    let recipients: Recipient[] = [];
    let title = "";
    let text = "";

    if (body.kind === "announcement") {
      if (!isCommittee) return json({ error: "forbidden" }, 403);
      const { data: a } = await admin.from("announcements").select("*").eq("id", body.id).single();
      if (!a || a.notified_at) return json({ skipped: true });
      await admin.from("announcements").update({ notified_at: new Date().toISOString() }).eq("id", a.id);
      const { data } = await admin.from("profiles").select(cols).eq("approved", true).neq("id", user.id);
      recipients = data ?? [];
      title = `הודעה מהוועד: ${a.title}`;
      text = a.body;
    } else if (body.kind === "ticket_update") {
      if (!isStaff) return json({ error: "forbidden" }, 403);
      const { data: t } = await admin.from("tickets").select("*").eq("id", body.ticket_id).single();
      if (!t || (t.hidden && !isCommittee)) return json({ error: "not found" }, 404);
      const lines: string[] = [];
      if (body.status_changed) lines.push(`הסטטוס עודכן: ${RES_STATUS[t.status] ?? t.status}`);
      if (body.comment_id) {
        const { data: c } = await admin.from("ticket_comments").select("*").eq("id", body.comment_id).single();
        if (c && c.ticket_id === t.id && c.notify_reporter && !c.notified_at) {
          await admin.from("ticket_comments").update({ notified_at: new Date().toISOString() }).eq("id", c.id);
          lines.push(`הערה חדשה: ${c.body}`);
        }
      }
      if (!lines.length) return json({ skipped: true });
      const { data } = await admin.from("profiles").select(cols).eq("id", t.reporter_id);
      recipients = data ?? [];
      title = `עדכון בדיווח שלך: ${t.location}`;
      text = lines.join("\n");
    } else {
      return json({ error: "unknown kind" }, 400);
    }

    const [push, mail] = await Promise.all([
      sendPush(admin, recipients.filter((r) => r.notify_push), title, text),
      sendMail(recipients.filter((r) => r.notify_email && r.email), title, text),
    ]);
    return json({ ok: true, push, mail });
  } catch (e) {
    console.error(e);              // הפרטים נשמרים בלוג של Supabase, לא נחשפים למשתמש
    return json({ error: "internal error" }, 500);
  }
});

// deno-lint-ignore no-explicit-any
async function sendPush(admin: any, rs: Recipient[], title: string, text: string) {
  if (!rs.length) return 0;
  const { data: subs } = await admin.from("push_subscriptions").select("*").in("user_id", rs.map((r) => r.id));
  const payload = JSON.stringify({ title, body: text.slice(0, 180), url: APP_URL });
  let sent = 0;
  await Promise.all((subs ?? []).map(async (s: { endpoint: string; p256dh: string; auth: string }) => {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload);
      sent++;
    } catch (err) {
      const code = (err as { statusCode?: number }).statusCode;
      // מכשיר שביטל את ההרשמה: מנקים
      if (code === 404 || code === 410) await admin.from("push_subscriptions").delete().eq("endpoint", s.endpoint);
    }
  }));
  return sent;
}

async function sendMail(rs: Recipient[], title: string, text: string) {
  if (!rs.length || !env("BREVO_API_KEY")) return 0;
  const html = `<div dir="rtl" style="font-family:Arial,sans-serif;font-size:16px;line-height:1.5">
    <h2 style="margin:0 0 12px">${esc(title)}</h2>
    <p style="white-space:pre-wrap">${esc(text)}</p>
    <p><a href="${esc(APP_URL)}">לפתיחת האפליקציה</a></p>
    <p style="color:#777;font-size:13px">אפשר לכבות התראות במייל דרך "התראות" באפליקציה.</p></div>`;
  let sent = 0;
  // Brevo: עד 1000 נמענים בבקשה; כל נמען מקבל מייל נפרד ולא רואה את האחרים
  for (let i = 0; i < rs.length; i += 900) {
    const chunk = rs.slice(i, i + 900);
    const res = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: { "api-key": env("BREVO_API_KEY"), "Content-Type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        sender: { email: env("MAIL_FROM"), name: env("MAIL_FROM_NAME") || "Jerusalem-123" },
        subject: title,
        htmlContent: html,
        messageVersions: chunk.map((r) => ({ to: [{ email: r.email }] })),
      }),
    });
    if (res.ok) sent += chunk.length;
    else console.error("brevo", res.status, await res.text());
  }
  return sent;
}
