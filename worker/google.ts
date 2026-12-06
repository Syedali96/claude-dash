// Google sign-in (OAuth) for your Google accounts, plus Calendar reads.
// Mail and Calendar are read-only: the server can never send, delete or change anything.
// Drive uses drive.file, which only reaches files this app created (the Coach recaps).
import type { Env } from "./index";

/** Short id of an account: its tag from GOOGLE_ACCOUNTS (e.g. "wrk"). Also its key in storage. */
export type AccountKey = string;

/**
 * Your Google accounts, from the GOOGLE_ACCOUNTS secret: "email:tag,email:tag".
 * The tag is the short label shown next to each inbox item. The first account is used for the calendar.
 * Returns { tag: email }.
 */
export function accounts(env: Env): Record<AccountKey, string> {
  const out: Record<string, string> = {};
  for (const part of (env.GOOGLE_ACCOUNTS ?? "").split(",")) {
    const [email, tag] = part.trim().split(":").map((s) => s.trim());
    if (!email || !email.includes("@")) continue;
    out[(tag || email.split("@")[0]).toLowerCase()] = email.toLowerCase();
  }
  return out;
}

/** The account whose calendar the Today card shows (the first one listed). */
export const calendarAccount = (env: Env): AccountKey | undefined => Object.keys(accounts(env))[0];

const SCOPES = [
  "openid",
  "email",
  "https://www.googleapis.com/auth/calendar.readonly",
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/drive.file",
].join(" ");

const redirectUri = (origin: string) => `${origin}/auth/google/callback`;

export async function startAuth(env: Env, origin: string, account: AccountKey): Promise<Response> {
  if (!env.GOOGLE_CLIENT_ID) return new Response("GOOGLE_CLIENT_ID is not set yet. See SETUP.md.", { status: 500 });
  // One-time state value stops anyone else from completing a sign-in into your server.
  const state = crypto.randomUUID();
  await env.TOKENS.put(`oauth-state:${state}`, account, { expirationTtl: 600 });
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.search = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri(origin),
    response_type: "code",
    scope: SCOPES,
    access_type: "offline",
    prompt: "consent",
    login_hint: accounts(env)[account],
    state,
  }).toString();
  return Response.redirect(url.toString(), 302);
}

export async function finishAuth(env: Env, origin: string, params: URLSearchParams): Promise<Response> {
  const state = params.get("state") ?? "";
  const account = (await env.TOKENS.get(`oauth-state:${state}`)) as AccountKey | null;
  if (!account) return page("Sign-in expired. Start again from the setup page.");
  await env.TOKENS.delete(`oauth-state:${state}`);
  if (params.get("error")) return page(`Google said: ${params.get("error")}`);

  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code: params.get("code") ?? "",
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: redirectUri(origin),
      grant_type: "authorization_code",
    }),
  });
  const tokens = (await tokenRes.json()) as { access_token?: string; refresh_token?: string; error?: string };
  if (!tokens.access_token || !tokens.refresh_token) return page(`Sign-in failed: ${tokens.error ?? "no token returned"}`);

  // Make sure you signed in as the account this slot is for.
  const who = (await (
    await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    })
  ).json()) as { email?: string };
  const expected = accounts(env)[account];
  if (who.email?.toLowerCase() !== expected) {
    return page(`You signed in as ${who.email}, but this slot is for ${expected}. Try again with the right account.`);
  }
  await env.TOKENS.put(`google:${account}`, JSON.stringify({ refresh_token: tokens.refresh_token, email: who.email }));
  return page(`Connected ${who.email}. You can close this tab.`);
}

export async function isConnected(env: Env, account: AccountKey): Promise<boolean> {
  return !!(await env.TOKENS.get(`google:${account}`));
}

/** Fresh access token for an account, or null if it was never connected. */
export async function accessToken(env: Env, account: AccountKey): Promise<string | null> {
  const cached = await env.TOKENS.get(`google-access:${account}`);
  if (cached) return cached;
  const stored = await env.TOKENS.get(`google:${account}`);
  if (!stored) return null;
  const { refresh_token } = JSON.parse(stored) as { refresh_token: string };
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      refresh_token,
      grant_type: "refresh_token",
    }),
  });
  const data = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!data.access_token) return null;
  await env.TOKENS.put(`google-access:${account}`, data.access_token, {
    expirationTtl: Math.max(60, (data.expires_in ?? 3600) - 120),
  });
  return data.access_token;
}

export interface AgendaEvent {
  title: string;
  start: string; // ISO date-time, or YYYY-MM-DD for all-day
  end: string;
  allDay: boolean;
  series: boolean; // part of a recurring meeting series
  location?: string;
  video: boolean; // has a Meet / Zoom link
}

interface GCalEvent {
  summary?: string;
  status?: string;
  start?: { dateTime?: string; date?: string };
  end?: { dateTime?: string; date?: string };
  recurringEventId?: string;
  location?: string;
  hangoutLink?: string;
  conferenceData?: unknown;
  attendees?: { self?: boolean; responseStatus?: string; email?: string; displayName?: string }[];
  eventType?: string;
}

export async function agenda(env: Env, timeMin: string, timeMax: string): Promise<AgendaEvent[] | null> {
  const cal = calendarAccount(env);
  const token = cal ? await accessToken(env, cal) : null;
  if (!token) return null;
  const url = new URL("https://www.googleapis.com/calendar/v3/calendars/primary/events");
  url.search = new URLSearchParams({
    timeMin,
    timeMax,
    singleEvents: "true",
    orderBy: "startTime",
    maxResults: "50",
  }).toString();
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`Calendar error ${res.status}`);
  const data = (await res.json()) as { items?: GCalEvent[] };
  return (data.items ?? [])
    .filter((e) => e.status !== "cancelled")
    .filter((e) => !e.attendees?.some((a) => a.self && a.responseStatus === "declined"))
    .filter((e) => e.eventType !== "workingLocation")
    .map((e) => ({
      title: e.summary?.trim() || "(no title)",
      start: e.start?.dateTime ?? e.start?.date ?? "",
      end: e.end?.dateTime ?? e.end?.date ?? "",
      allDay: !e.start?.dateTime,
      series: !!e.recurringEventId,
      location: e.location,
      video: !!(e.hangoutLink || e.conferenceData),
    }));
}

/** The meeting happening now (or starting within 15 minutes), for the Coach card's context. */
export async function eventNow(env: Env): Promise<{ title: string; when: string; attendees: string[]; description: string } | null> {
  const cal = calendarAccount(env);
  const token = cal ? await accessToken(env, cal) : null;
  if (!token) return null;
  const now = Date.now();
  const url = new URL("https://www.googleapis.com/calendar/v3/calendars/primary/events");
  url.search = new URLSearchParams({
    timeMin: new Date(now - 60 * 60_000).toISOString(),
    timeMax: new Date(now + 15 * 60_000).toISOString(),
    singleEvents: "true",
    orderBy: "startTime",
    maxResults: "10",
  }).toString();
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) return null;
  const items = ((await res.json()) as { items?: (GCalEvent & { description?: string })[] }).items ?? [];
  const e = items.find((x) => {
    if (x.status === "cancelled" || !x.start?.dateTime || x.eventType === "workingLocation") return false;
    const end = new Date(x.end?.dateTime ?? x.start.dateTime).getTime();
    return end > now && new Date(x.start.dateTime).getTime() < now + 15 * 60_000;
  });
  if (!e) return null;
  const t = (iso?: string) => (iso ? new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }) : "");
  return {
    title: e.summary?.trim() || "(no title)",
    when: `${t(e.start?.dateTime)} to ${t(e.end?.dateTime)}`,
    attendees: (e.attendees ?? []).filter((a) => !a.self && a.responseStatus !== "declined").map((a) => a.displayName || a.email || "").filter(Boolean).slice(0, 6),
    description: (e.description ?? "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 500),
  };
}

const DRIVE_FOLDER = "Claude Dash recaps";

/**
 * Save an HTML page as a Google Doc in the "Claude Dash recaps" folder of the calendar account's Drive.
 * Returns the Doc's link, or null when that account hasn't allowed Drive yet (reconnect on /setup).
 */
export async function saveDoc(env: Env, name: string, html: string): Promise<string | null> {
  const cal = calendarAccount(env);
  const token = cal ? await accessToken(env, cal) : null;
  if (!token) return null;
  const auth = { Authorization: `Bearer ${token}` };
  let folder = await env.TOKENS.get("drive:recaps-folder");
  if (!folder) {
    const res = await fetch("https://www.googleapis.com/drive/v3/files?fields=id", {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ name: DRIVE_FOLDER, mimeType: "application/vnd.google-apps.folder" }),
    });
    if (!res.ok) return null; // 403: signed in before Drive was added
    folder = ((await res.json()) as { id: string }).id;
    await env.TOKENS.put("drive:recaps-folder", folder);
  }
  const boundary = `cd${crypto.randomUUID()}`;
  const meta = { name, mimeType: "application/vnd.google-apps.document", parents: [folder] };
  const body = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n` +
    `--${boundary}\r\nContent-Type: text/html; charset=UTF-8\r\n\r\n<html><body>${html}</body></html>\r\n--${boundary}--`;
  const res = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,webViewLink", {
    method: "POST",
    headers: { ...auth, "Content-Type": `multipart/related; boundary=${boundary}` },
    body,
  });
  if (res.status === 404) await env.TOKENS.delete("drive:recaps-folder"); // the folder was deleted: make a new one next time
  if (!res.ok) return null;
  return ((await res.json()) as { webViewLink?: string }).webViewLink ?? null;
}

function page(message: string): Response {
  return new Response(
    `<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><title>Claude Dash</title>
     <body style="font:16px system-ui;padding:32px;background:#0e0f0f;color:#e8e8e6"><p>${message.replace(/</g, "&lt;")}</p></body>`,
    { headers: { "Content-Type": "text/html; charset=utf-8" } },
  );
}
