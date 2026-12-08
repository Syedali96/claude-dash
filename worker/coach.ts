// "Coach" card (replaces Listen). While it's on, the phone sends every ~10 s of speech
// (silence dropped) to /api/coach/transcribe and keeps the text. After each chunk it asks
// /api/coach/tick: a fast model checks whether the newest words are a key moment (a
// question to you, pushback, a term or number worth decoding, a new topic). Only then
// does Opus write one screen (TOPIC / LEARN / ASK / SAY), streamed line by line,
// and a web search may sharpen LEARN a few seconds later.
// /api/coach/brief turns a spoken pre-meeting brief + the calendar event into context,
// and /api/coach/recap writes the recap when you stop (saved to Drive, or here if Drive
// isn't connected). Transcripts are never stored; only the recap is.
import Anthropic from "@anthropic-ai/sdk";
import { eventNow, saveDoc } from "./google";
import { transcribe } from "./gym";
import type { Env } from "./index";
import { ownerIntro, ownerName } from "./profile";

const MODEL = "claude-opus-5-5";
const GATE_MODEL = "claude-haiku-5-5";
const MIN_AUDIO = 16_000 * 2 * 0.8; // under 0.8 s of speech isn't worth sending to Groq

// $ per million tokens (Nov 2026), and per web search, to keep each session under its budget.
const PRICE: Record<string, { in: number; out: number; read: number; write: number }> = {
  [MODEL]: { in: 4, out: 20, read: 0.4, write: 8 }, // write at the 1 h cache rate
  [GATE_MODEL]: { in: 0.1, out: 0.5, read: 0.01, write: 0.125 },
};
const SEARCH_PRICE = 0.01;

interface Usage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  server_tool_use?: { web_search_requests?: number } | null;
}

export function costOf(model: string, u: Usage | null | undefined): number {
  if (!u) return 0;
  const p = PRICE[model] ?? PRICE[MODEL];
  return (
    (u.input_tokens * p.in + u.output_tokens * p.out + (u.cache_read_input_tokens ?? 0) * p.read + (u.cache_creation_input_tokens ?? 0) * p.write) / 1e6 +
    (u.server_tool_use?.web_search_requests ?? 0) * SEARCH_PRICE
  );
}

const textOf = (content: { type: string; text?: string }[]) => content.flatMap((b) => (b.type === "text" && b.text ? [b.text] : [])).join("");
const nowLine = (form: FormData) => `(Now: ${form.get("now") ?? new Date().toISOString()}, time zone ${form.get("timeZone") || "America/New_York"})`;

// ---------- what Coach always knows ----------
// Two notes in KV (private, never in git): `coach:context` is what you wrote about yourself
// (edited in phone settings), and `coach:memory` is short notes Coach learned: facts you said with
// "remember ..." in a brief, plus what each recap taught it, merged and capped so it stays cheap.
const CONTEXT_KEY = "coach:context";
const MEMORY_KEY = "coach:memory";
const MEMORY_MAX = 6000; // characters (~1.5k tokens) of learned notes, oldest dropped first
const CONTEXT_MAX = 200_000;

async function savedContext(env: Env): Promise<string> {
  const [base, memory] = await Promise.all([env.TOKENS.get(CONTEXT_KEY), env.TOKENS.get(MEMORY_KEY)]);
  const about = base?.trim() || env.COACH_CONTEXT?.trim() || "";
  const parts = [];
  if (about) parts.push(`About ${ownerName(env)} and their work (use only when relevant):\n${about}`);
  if (memory?.trim()) parts.push(`Notes learned from ${ownerName(env)}'s past conversations (newest last):\n${memory.trim()}`);
  return parts.join("\n\n");
}

/** Keeps the newest bullets that fit in MEMORY_MAX. */
function capMemory(text: string): string {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  while (lines.join("\n").length > MEMORY_MAX && lines.length > 1) lines.shift();
  return lines.join("\n").slice(-MEMORY_MAX);
}

async function remember(env: Env, fact: string): Promise<void> {
  const day = new Date().toISOString().slice(0, 10);
  const old = (await env.TOKENS.get(MEMORY_KEY)) ?? "";
  await env.TOKENS.put(MEMORY_KEY, capMemory(`${old}\n- ${fact} (${day})`));
}

/** GET: {context, memory}. POST JSON {context?, memory?}: replaces whichever is given. */
export async function coachContext(req: Request, env: Env): Promise<Record<string, unknown>> {
  if (req.method === "POST") {
    const body = (await req.json().catch(() => ({}))) as { context?: unknown; memory?: unknown };
    if (typeof body.context === "string") await env.TOKENS.put(CONTEXT_KEY, body.context.slice(0, CONTEXT_MAX));
    if (typeof body.memory === "string") await env.TOKENS.put(MEMORY_KEY, capMemory(body.memory));
  }
  const [context, memory] = await Promise.all([env.TOKENS.get(CONTEXT_KEY), env.TOKENS.get(MEMORY_KEY)]);
  return { context: context ?? env.COACH_CONTEXT ?? "", memory: memory ?? "", memoryMax: MEMORY_MAX };
}

const learnSystem = (env: Env) => `You keep ${ownerIntro(env)}'s running notes for a conversation coach on smart glasses.
You get the current notes and the recap of a conversation that just ended. Return the full updated notes:
- Add only durable facts that will help in future conversations: people (name, role, company, what they care
  about), companies, deals, prices and numbers, commitments, and ${ownerName(env)}'s own preferences.
- Skip one-off small talk and anything already covered. Merge duplicates, and when a fact changed, keep only the new one.
- One fact per line starting with "- ", short, keep the (YYYY-MM-DD) date on each line; oldest first.
- At most ${MEMORY_MAX} characters in total: when over, drop the least useful old lines.
Reply with the notes only. If nothing is worth keeping, return the current notes unchanged.`;

/** After a recap: fold what was learned into the notes (Haiku, about a tenth of a cent). */
async function learnFrom(env: Env, recap: string, day: string): Promise<void> {
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  const old = (await env.TOKENS.get(MEMORY_KEY)) ?? "";
  const r = await client.beta.messages.create({
    model: GATE_MODEL,
    max_tokens: 3000,
    thinking: { type: "disabled" },
    output_config: { effort: "low" },
    system: learnSystem(env),
    messages: [{ role: "user", content: `Current notes:\n${old || "(none yet)"}\n\nRecap of today's conversation (${day}):\n${recap.slice(0, 12_000)}` }],
  });
  const next = textOf(r.content).trim();
  if (next && next.split("\n").some((l) => l.trim().startsWith("-"))) await env.TOKENS.put(MEMORY_KEY, capMemory(next));
}

/** The saved context plus this conversation's brief. */
function contextBlock(saved: string, env: Env, session: string): string {
  const parts = [];
  if (saved) parts.push(saved);
  if (session.trim()) parts.push(`This conversation (from ${ownerName(env)}'s brief and calendar):\n${session.trim()}`);
  return parts.join("\n\n");
}

// ---------- transcription ----------

/** POST raw 16 kHz PCM, get back {text}. `?prev=` is the end of the transcript so far (helps Whisper). */
export async function coachTranscribe(req: Request, env: Env, url: URL): Promise<{ text: string }> {
  const pcm = new Uint8Array(await req.arrayBuffer());
  if (pcm.length < MIN_AUDIO) return { text: "" };
  const prev = (url.searchParams.get("prev") ?? "").slice(-200);
  return { text: await transcribe(env, pcm, prev || "A conversation between two or more people.") };
}

// ---------- the key-moment check ----------

export type Kind = "question" | "objection" | "term" | "number" | "topic" | "none";
const KINDS: Kind[] = ["question", "objection", "term", "number", "topic", "none"];

const gateSystem = (env: Env) => `You watch a live conversation transcript for a heads-up coach worn by ${ownerName(env)}.
Decide whether the NEWEST words are a key moment worth a fresh coaching screen. Kinds:
question = a real question to ${ownerName(env)} about their work, views, plans or numbers (not small talk)
objection = pushback, doubt, a concern, a no, a hard condition
term = jargon, a concept, a company, product or person a smart outsider may not know
number = a price, metric, valuation, date or figure worth decoding
topic = the conversation clearly moved to a new subject
none = small talk (even polite questions like "have you tried the coffee?"), filler, repetition, or nothing new
Also say whether it is the SAME subject as the current screen's topic or a NEW one.
Reply with exactly two words: <kind> <same|new>`;

/** One cheap call: what kind of moment the newest words are. */
async function gate(client: Anthropic, env: Env, recent: string, latest: string, topic: string, model: string): Promise<{ kind: Kind; same: boolean; cost: number }> {
  const r = await client.messages.create({
    model,
    max_tokens: 20,
    // Haiku can run without thinking; Opus 5.5 can't, so it runs at low effort.
    ...(model === GATE_MODEL ? { thinking: { type: "disabled" as const } } : {}),
    output_config: { effort: "low" },
    system: gateSystem(env),
    messages: [{ role: "user", content: `Current screen topic: ${topic || "(none yet)"}\n\nRecent transcript:\n${recent.slice(-3000)}\n\nNEWEST words:\n${latest}` }],
  });
  const out = textOf(r.content).toLowerCase();
  const kind = KINDS.find((k) => out.includes(k)) ?? "none";
  return { kind, same: !/\bnew\b/.test(out), cost: costOf(model, r.usage) };
}

// ---------- one coaching screen ----------

const screenSystem = (env: Env) => `${ownerIntro(env)} is wearing smart glasses during a live conversation and is coached in real time.
You get a rough speech-to-text transcript of the last couple of minutes (no speaker labels, may have errors; work out
who is who from context, ${ownerName(env)} is the one wearing the glasses). Write ONE screen for a small heads-up display.
${ownerName(env)} already follows the conversation, so never summarize it: give what can't be picked up by just listening.

Reply in exactly this plain-text format, nothing else:
TOPIC: <2 to 4 words naming the specific subject>
LEARN: <the technical fact, mechanism, norm or number behind what was just said, that a smart outsider wouldn't know, at most 90 characters>
ASK: <one question to ask them now, written exactly as ${ownerName(env)} would say it out loud, at most 50 characters, or NONE when asking now would be awkward or premature>
SAY: <a line ${ownerName(env)} can say back right now, in their own speaking voice, at most 55 characters, no quotes>
SEARCH: <a short web search query when a named company, person or product, or recent figures, would sharpen LEARN; otherwise NONE>

Rules: blunt and specific, no hedging, no generic advice ("build rapport", "ask open questions"). Work in any field:
decode whatever industry they're in. Prefer concrete numbers, named mechanisms and industry norms. ASK only when the
timing is right (they finished a point, something was vague, a number begs a follow-up). If the newest words were a
question or pushback aimed at ${ownerName(env)}, SAY must answer it well.
ASK and SAY are read at a glance mid-conversation and spoken straight away, so write them the way a person talks:
first person, plain everyday words, contractions, one short sentence, easy to say in one breath. No jargon or
acronyms they'd have to decode, no symbols like "~", "/", "→" or "x", numbers written the way you'd say them
("about twelve months", "20 percent"). Example SAY: That's a strong number, what's driving it? No markdown, no emoji.`;

const enrichSystem = `Search the web once, then improve one coaching screen for a live conversation. Reply with exactly
these two lines, nothing else:
LEARN: > <a sharper, specific fact from the search, at most 86 characters, with a number or date if possible>
ASK: <a better question informed by what you found, written the way a person says it out loud, plain words, at most 50 characters>
Write KEEP instead of a line's text when the existing line is as good. Use the most recent figures as of "Now" and
name the period. Plain text, no links, no markdown.`;

/**
 * Form fields: recent (last ~2 min of text), latest (the newest chunk), session (brief context),
 * topic and shownFor (seconds the current screen has been up; -1 = blank), force=1 (you asked for
 * one now), search=1 (a web search is allowed), gate=haiku|opus (for measuring), now, timeZone.
 * Streams plain text: "KIND: <kind> <same|new>", then (if it's time for a screen) the TOPIC / LEARN /
 * ASK / SAY / SEARCH lines, then maybe "LEARN: > ..." / "ASK: ..." from the search, and last
 * "COST: <dollars>". KIND: wait = a moment, but the current screen is too new to replace.
 */
export async function coachTick(req: Request, env: Env): Promise<Response> {
  const form = await req.formData();
  const recent = String(form.get("recent") ?? "").trim();
  const latest = String(form.get("latest") ?? "").trim() || recent.slice(-400);
  const session = String(form.get("session") ?? "");
  const topic = String(form.get("topic") ?? "");
  const shownFor = Number(form.get("shownFor") ?? -1);
  const force = form.get("force") === "1";
  const allowSearch = form.get("search") === "1";
  // Measured Dec 6: the Haiku gate answers in ~0.5 s for ~$0.0003; Opus takes ~0.6-1.5 s for ~$0.002.
  const gateModel = form.get("gate") === "opus" ? MODEL : GATE_MODEL;
  const screenModel = form.get("screenModel") === "haiku" ? GATE_MODEL : MODEL;
  // Search with Haiku: as good here, and ~$0.01 a search instead of ~$0.09 (search results are long).
  const enrichModel = form.get("enrichModel") === "opus" ? MODEL : GATE_MODEL;
  // Ali chose Opus only (Dec 6): the Haiku draft was faster but sometimes wrong for a few seconds.
  const draft = form.get("draft") === "1";
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });

  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const enc = new TextEncoder();
  const write = (s: string) => writer.write(enc.encode(s));
  let cost = 0;

  (async () => {
    try {
      if (recent.split(/\s+/).length < 4) { await write("KIND: none new\n"); return; }
      let kind: Kind = "topic";
      let same = false;
      if (!force) {
        const g = await gate(client, env, recent, latest, topic, gateModel);
        cost += g.cost;
        ({ kind, same } = g);
        await write(`KIND: ${kind} ${same ? "same" : "new"}\n`);
        if (kind === "none") return;
        // Questions and pushback switch at once; a new topic waits until the screen has been up 12 s;
        // the same topic updates in place at most every 25 s.
        const urgent = kind === "question" || kind === "objection";
        const blank = shownFor < 0 || !topic;
        if (!urgent && !blank && shownFor < (same ? 25 : 12)) { await write("KIND: wait\n"); return; }
      } else await write("KIND: tap new\n");

      const why = force ? `${ownerName(env)} tapped for a screen now.` : `Key moment: ${kind}${same && topic ? ` (same subject as "${topic}": keep TOPIC, refresh the lines with the newest info)` : ""}.`;
      // The saved context is big (~20k tokens) and the same every time, so it sits in the cached part.
      // 1 h cache: the first screen pays ~$0.16 to write it, later ones ~$0.01 even with long gaps.
      const saved = await savedContext(env);
      const system = [
        { type: "text" as const, text: screenSystem(env) + (saved ? `\n\n${saved}` : ""), cache_control: { type: "ephemeral" as const, ttl: "1h" as const } },
        ...(session.trim() ? [{ type: "text" as const, text: contextBlock("", env, session) }] : []),
      ];
      const messages = [{ role: "user" as const, content: `${nowLine(form)}\n${why}\n\nTranscript (last ~2 minutes):\n${recent.slice(-6000)}\n\nNewest words:\n${latest}` }];
      // Opus writes the screen (~4-8 s after the chunk). draft=1 adds a Haiku draft that shows ~1-2 s in and
      // is then replaced (measured Dec 6; off by default because it was sometimes wrong for those seconds).
      const final = client.beta.messages.stream({
        model: screenModel,
        max_tokens: 2000,
        output_config: { effort: "low" },
        ...(screenModel === MODEL ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const } : { thinking: { type: "disabled" as const } }),
        system,
        messages,
      }).finalMessage();
      final.catch(() => {}); // awaited below
      let answer = "";
      if (draft && screenModel === MODEL) {
        try {
          const quick = client.beta.messages.stream({ model: GATE_MODEL, max_tokens: 600, thinking: { type: "disabled" }, output_config: { effort: "low" }, system, messages });
          for await (const ev of quick) {
            if (ev.type === "content_block_delta" && ev.delta.type === "text_delta") {
              answer += ev.delta.text;
              await write(ev.delta.text.replace(/^SEARCH:.*$/gm, ""));
            }
          }
          cost += costOf(GATE_MODEL, (await quick.finalMessage()).usage as Usage);
          await write("\n");
        } catch (e) {
          console.error("coach draft", e);
        }
      }
      try {
        const msg = await final;
        cost += costOf(screenModel, msg.usage as Usage);
        const text = textOf(msg.content).trim();
        if (/^TOPIC:/m.test(text)) { answer = text; await write(`${text}\n`); }
      } catch (e) {
        if (!answer) throw e;
        console.error("coach screen", e); // keep the draft
      }

      const query = /^SEARCH:\s*(.+)$/im.exec(answer)?.[1]?.trim() ?? "";
      if (allowSearch && query && !/^none$/i.test(query)) {
        const res = await client.beta.messages.create({
          model: enrichModel,
          max_tokens: 1500,
          output_config: { effort: "low" },
          ...(enrichModel === MODEL ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const } : {}),
          system: enrichSystem,
          tools: [enrichModel === MODEL
            ? { type: "web_search_20260209" as const, name: "web_search" as const, max_uses: 1 }
            : { type: "web_search_20250305" as const, name: "web_search" as const, max_uses: 1 }],
          messages: [{ role: "user", content: `${nowLine(form)}\nSearch for: ${query}\nThe screen now:\n${answer.replace(/^SEARCH:.*$/im, "").trim()}\n\nNewest words:\n${latest}` }],
        });
        cost += costOf(enrichModel, res.usage as Usage);
        const out = textOf(res.content);
        const learn = /^LEARN:\s*(.+)$/im.exec(out)?.[1]?.trim() ?? "";
        const ask = /^ASK:\s*(.+)$/im.exec(out)?.[1]?.trim() ?? "";
        if (learn && !/KEEP/i.test(learn)) await write(`LEARN: ${learn.startsWith(">") ? learn : `> ${learn}`}\n`);
        if (ask && !/KEEP/i.test(ask)) await write(`ASK: ${ask}\n`);
      }
    } catch (e) {
      await write(`\nERROR: ${e instanceof Error ? e.message : "Claude error"}\n`).catch(() => {});
    } finally {
      await write(`COST: ${cost.toFixed(5)}\n`).catch(() => {});
      await writer.close().catch(() => {});
    }
  })();
  // identity: compressing would hold the text back until the end instead of streaming it
  return new Response(readable, { headers: { "Content-Type": "text/plain; charset=utf-8", "Access-Control-Allow-Origin": "*", "Cache-Control": "no-cache", "Content-Encoding": "identity" } });
}

// ---------- the brief (before a meeting, or the calendar event at start) ----------

const briefSystem = (env: Env) => `${ownerIntro(env)} is about to have a conversation and gave a quick spoken brief.
Combine it with the calendar event (if any). Look up the person or company they named on the web (at most 2 searches)
when it would help. Reply in exactly this plain-text format, nothing else:
TITLE: <BRIEFED · NAME, ORG (or what the meeting is), at most 30 characters>
CAL: <the calendar event and time, at most 45 characters, or NONE>
WEB: <the most useful fact about the person or company, at most 45 characters, or NONE>
GOAL: <what ${ownerName(env)} wants out of it, at most 45 characters, or NONE>
ASK: <a strong opening question, at most 45 characters>
CONTEXT: <one paragraph, at most 600 characters: who they are, their company, what ${ownerName(env)} wants, anything a coach should know>
Plain text, no markdown, no links.`;

/** Form: audio (raw PCM of the spoken brief, optional), text (typed brief, optional), now, timeZone. */
export async function coachBrief(req: Request, env: Env): Promise<Record<string, unknown>> {
  const form = await req.formData();
  let brief = String(form.get("text") ?? "").trim();
  const audio = form.get("audio");
  if (audio && typeof audio !== "string") {
    const pcm = new Uint8Array(await audio.arrayBuffer());
    if (pcm.length >= MIN_AUDIO) brief = `${brief} ${await transcribe(env, pcm, "A quick brief before a meeting: who it's with, their company, and my goal.")}`.trim();
  }
  const ev = await eventNow(env).catch(() => null);
  const cal = ev
    ? `${ev.title}, ${ev.when}${ev.attendees.length ? `, with ${ev.attendees.join(", ")}` : ""}${ev.description ? `. Notes: ${ev.description}` : ""}`
    : "";
  // "Remember ..." saves a fact for every future conversation instead of briefing this one.
  const fact = /^\s*remember\b[\s,:.-]*(?:that\s+)?(.+)$/is.exec(brief)?.[1]?.trim();
  if (fact) {
    await remember(env, fact);
    return { title: "REMEMBERED", rows: [["SAVED", fact], ["", "Used in every conversation from now on."]], context: cal ? `Calendar: ${cal}` : "", heard: brief, cost: 0 };
  }
  // Starting in person (no brief): just carry the calendar event, no Claude call.
  if (!brief) return { context: cal ? `Calendar: ${cal}` : "", heard: "", cost: 0 };

  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  const r = await client.beta.messages.create({
    model: MODEL,
    max_tokens: 4000,
    output_config: { effort: "low" },
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    system: [{ type: "text", text: briefSystem(env) + (await savedContext(env).then((c) => (c ? `\n\n${c}` : ""))), cache_control: { type: "ephemeral" } }],
    tools: [{ type: "web_search_20260209", name: "web_search", max_uses: 2 }],
    messages: [{ role: "user", content: `${nowLine(form)}\nSpoken brief: ${brief}\nCalendar event: ${cal || "none"}` }],
  });
  const out = textOf(r.content);
  const field = (k: string) => {
    const v = new RegExp(`^${k}:\\s*(.+)$`, "im").exec(out)?.[1]?.trim() ?? "";
    return /^none$/i.test(v) ? "" : v;
  };
  const rows = (["CAL", "WEB", "GOAL", "ASK"] as const).map((k) => [k, field(k)]).filter(([, v]) => v);
  const context = [field("CONTEXT") || brief, cal ? `Calendar: ${cal}` : ""].filter(Boolean).join("\n");
  return { title: field("TITLE") || "BRIEFED", rows, context, heard: brief, cost: costOf(MODEL, r.usage as Usage) };
}

// ---------- the recap when you stop ----------

const recapSystem = (env: Env) => `${ownerIntro(env)} just finished a conversation while wearing smart glasses. You get the
rough speech-to-text transcript (no speaker labels, may have errors). Write the recap. Reply in exactly this format:
TITLE: <2 to 4 words naming the conversation, e.g. "Northside sync call">
WHO: <who they were, at most 45 characters>
LEARN: <the single most useful thing learned, at most 45 characters>
YOU: <what ${ownerName(env)} promised to do, at most 45 characters, or NONE>
NEXT: <the follow-up to do next, at most 45 characters, or NONE>
---
<the full recap in Markdown with these sections: "## Who and what", "## What you learned" (bullets with the
specific facts, numbers and terms), "## What you promised", "## Follow-ups". Write to ${ownerName(env)} as "you".
No transcript, no filler.>`;

/** Markdown (## headings, - bullets, paragraphs) to simple HTML, for the Google Doc. */
function mdToHtml(md: string): string {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\*\*(.+?)\*\*/g, "<b>$1</b>");
  const out: string[] = [];
  let list = false;
  for (const raw of md.split("\n")) {
    const l = raw.trim();
    const bullet = /^[-*•]\s+(.*)$/.exec(l);
    if (!bullet && list) { out.push("</ul>"); list = false; }
    if (!l) continue;
    if (bullet) { if (!list) { out.push("<ul>"); list = true; } out.push(`<li>${esc(bullet[1])}</li>`); }
    else if (/^#{1,3}\s/.test(l)) out.push(`<h2>${esc(l.replace(/^#+\s*/, ""))}</h2>`);
    else out.push(`<p>${esc(l)}</p>`);
  }
  if (list) out.push("</ul>");
  return out.join("\n");
}

/** Form: transcript (the whole conversation), session (brief context), minutes, now, timeZone. */
export async function coachRecap(req: Request, env: Env, ctx?: ExecutionContext): Promise<Record<string, unknown>> {
  const form = await req.formData();
  const transcript = String(form.get("transcript") ?? "").trim();
  const minutes = Math.max(1, Math.round(Number(form.get("minutes") ?? 0)));
  if (transcript.split(/\s+/).length < 15) return { title: "", rows: [], saved: "none", cost: 0 };
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  const stream = client.beta.messages.stream({
    model: MODEL,
    max_tokens: 8000,
    output_config: { effort: "medium" },
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    system: recapSystem(env) + ((c) => (c ? `\n\n${c}` : ""))(contextBlock(await savedContext(env), env, String(form.get("session") ?? ""))),
    messages: [{ role: "user", content: `${nowLine(form)}\nLength: about ${minutes} min\n\nTranscript:\n${transcript.slice(-150_000)}` }],
  });
  const msg = await stream.finalMessage();
  const out = textOf(msg.content);
  const [head, ...body] = out.split(/^---\s*$/m);
  const field = (k: string) => {
    const v = new RegExp(`^${k}:\\s*(.+)$`, "im").exec(head)?.[1]?.trim() ?? "";
    return /^none$/i.test(v) ? "" : v;
  };
  const title = field("TITLE") || "Conversation";
  const rows = (["WHO", "LEARN", "YOU", "NEXT"] as const).map((k) => [k, field(k)]).filter(([, v]) => v);
  const md = body.join("---").trim();
  const day = new Date().toLocaleDateString("en-CA", { timeZone: String(form.get("timeZone") || "America/New_York") });
  const name = `${day} ${title}`;
  // Always keep a copy here (it's only the recap, never the transcript), and put it in Drive when allowed.
  await env.TOKENS.put(`recap:${Date.now()}`, JSON.stringify({ name, minutes, md }));
  const link = await saveDoc(env, name, `<h1>${name}</h1><p>About ${minutes} min</p>\n${mdToHtml(md)}`).catch((e) => {
    console.error("recap drive", e);
    return null;
  });
  // Learn from it in the background so the recap shows right away.
  const learning = learnFrom(env, md || out, day).catch((e) => console.error("coach learn", e));
  if (ctx) ctx.waitUntil(learning); else await learning;
  return { title, minutes, rows, saved: link ? "drive" : "server", link: link ?? "", cost: costOf(MODEL, msg.usage as Usage) };
}

/** The saved recaps, newest first (for the setup page). */
export async function recapList(env: Env): Promise<{ key: string; name: string; md: string }[]> {
  const list = await env.TOKENS.list({ prefix: "recap:" });
  const keys = list.keys.map((k) => k.name).sort().reverse().slice(0, 30);
  return Promise.all(keys.map(async (key) => ({ key, ...(JSON.parse((await env.TOKENS.get(key)) ?? "{}") as { name: string; md: string }) })));
}
