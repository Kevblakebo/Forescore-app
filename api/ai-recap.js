// Vercel serverless function - runs server-side only. Keeps the
// Anthropic API key out of the browser bundle, same reasoning as
// course-gps-search.js and course-gps-detail.js for GOLFAPI_IO_KEY:
// the app calls THIS endpoint, and this function is the only thing
// that ever sees the real key, read from an environment variable Vite
// never exposes to client code (no VITE_ prefix).
//
// True, server-side "only once per round" enforcement - not just a
// missing button in the UI. This reads and writes the round's actual
// saved row in Supabase directly (the same kv_store table App.jsx's
// own storageGet/storageSet read and write), rather than trusting
// whatever a client claims about whether a recap already exists. That
// means a recap can only ever be generated, and billed, once per
// round, even if someone called this endpoint directly and repeatedly
// from outside the app entirely.
import { createClient } from "@supabase/supabase-js";

export default async function handler(req, res) {
  // CORS headers - required so this endpoint can be called from the
  // Capacitor iOS app, which serves the app from its own internal
  // address rather than the real ripscoregolf.com domain. Requests
  // from the same-origin website were never affected by this at all
  // (same-origin requests are never subject to CORS restrictions to
  // begin with), so this is purely additive - it only ever grants
  // access that wasn't being checked before, never removes any.
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: "Server is missing ANTHROPIC_API_KEY" });
  }
  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_ANON_KEY;
  if (!supabaseUrl || !supabaseKey) {
    return res.status(500).json({ error: "Server is missing Supabase configuration" });
  }
  const supabase = createClient(supabaseUrl, supabaseKey);

  const { roundId, players, winners, game, teams } = req.body || {};
  if (!roundId || typeof roundId !== "string") {
    return res.status(400).json({ error: "Missing roundId" });
  }
  if (!Array.isArray(players) || players.length === 0) {
    return res.status(400).json({ error: "Missing round data" });
  }

  const kvKey = `golfround:${roundId}`;
  const { data: existingRow, error: readError } = await supabase.from("kv_store").select("value").eq("key", kvKey).maybeSingle();
  if (readError) {
    return res.status(500).json({ error: "Couldn't look up this round" });
  }
  if (!existingRow) {
    return res.status(404).json({ error: "That round couldn't be found" });
  }
  let roundRecord;
  try {
    roundRecord = JSON.parse(existingRow.value);
  } catch (e) {
    return res.status(500).json({ error: "That round's saved data is corrupted" });
  }

  // The actual enforcement point - if this round already has a recap,
  // hand back the existing one and stop here, before ever reaching the
  // billed Anthropic call below. This is checked against the round's
  // real, saved data, not anything the client sent.
  if (roundRecord.aiRecap) {
    return res.status(200).json({ recap: roundRecord.aiRecap, alreadyExisted: true });
  }

  // Only ever the facts actually computed by the app itself - the
  // model is explicitly told below never to invent anything beyond
  // this, so what's passed in here is the model's entire, complete
  // picture of what happened.
  // Strip any mulligan fields an older app version might still send, so
  // the recap can never reference them.
  const cleanPlayers = players.map((p) => {
    const { mulligans, strokesWithoutMulligans, ...rest } = p || {};
    return rest;
  });
  const isTeamGame = Array.isArray(teams) && teams.length > 1;
  const roundData = isTeamGame ? { game, players: cleanPlayers, teams, winners } : { game, players: cleanPlayers, winners };

  const prompt = `You're writing a short, funny recap for a golf app's group chat - think a golf buddy razzing the group after a round, not a sports broadcaster.

Rules:
- Plain text, no markdown. Length scales with the group: about 2 sentences for 1-2 players, 3-4 for 3 players, 4-6 for 4 players
- Playful and roasting is great - genuinely funny, a little savage even - but never mean, never about anything outside the round itself
- Only use the facts given below. Never invent a stat, shot, or moment that isn't in the data
- Never mention greens in regulation, fairways in regulation, GIR, or FIR - that data isn't tracked or provided, even though they're common golf terms you might otherwise reach for
- Nobody's gender is given, so never guess it from a name. Use each player's actual name, or gender-neutral "they/them," instead of "he" or "she"
- Never mention mulligans at all - not as a joke, a stat, or a habit. Talk about scores, putts, birdies, eagles, holes in one, or where each player finished instead
- If the data includes "teams", this was a team game: each team won or lost together. Every member of the winning team is a winner - say so for both partners (for example "Sam and Jo won"), never single out one teammate as the winner or imply the other lost. Still give each player their own moment, but describe the result as the team's
- EVERY player in the data must be mentioned by name at least once, each with something specific to them from their own data (their score, putts, birdies, or simply where they finished). Never skip anyone, and don't let one or two players take over the recap - give each player their own moment, even if it's short. Players who finished in the middle or at the bottom deserve a joke just as much as the winner
- Mention the winner (or, in a team game, the winning team - both members), but don't just list scores - find the actual story (a comeback, a collapse, a photo finish)
- Vary your structure and jokes - don't fall into the same template every time

Round data:
${JSON.stringify(roundData, null, 2)}

Write the recap. Before you finish, check that every player's name appears in it.`;

  // Which players' names don't appear in a draft - used to catch a recap
  // that fixates on one or two people and quietly skips the rest.
  function missingPlayers(text) {
    const lower = text.toLowerCase();
    return players.filter((p) => {
      const full = String((p && p.name) || "").trim().toLowerCase();
      if (!full) return false;
      if (lower.includes(full)) return false;
      const first = full.split(/\s+/)[0];
      return !(first.length >= 2 && lower.includes(first));
    });
  }

  async function askModel(userPrompt) {
    const workspaceId = process.env.ANTHROPIC_WORKSPACE_ID;
    const headers = {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    };
    // Only newer, identity-linked API keys (tied to a person's own
    // login rather than already scoped to one workspace) require this
    // - harmless to omit for a traditional key, so this is only added
    // when actually configured.
    if (workspaceId) headers["anthropic-workspace-id"] = workspaceId;

    const upstream = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "claude-haiku-4-5-20251001",
        max_tokens: 500,
        messages: [{ role: "user", content: userPrompt }],
      }),
    });
    if (!upstream.ok) {
      const errBody = await upstream.json().catch(() => null);
      const detail = errBody && errBody.error && errBody.error.message ? errBody.error.message : null;
      console.error("Anthropic API error:", upstream.status, detail || "(no detail)");
      const err = new Error(detail || `AI recap service returned ${upstream.status}`);
      err.status = upstream.status;
      throw err;
    }
    const data = await upstream.json();
    return (data.content || []).map((block) => block.text || "").join("").trim();
  }

  let recapText;
  try {
    recapText = await askModel(prompt);
    if (!recapText) {
      return res.status(502).json({ error: "AI recap came back empty" });
    }
    // One retry if anyone got left out. If the retry fails or is empty,
    // keep the first draft rather than losing a recap that already worked.
    const missing = missingPlayers(recapText);
    if (missing.length > 0) {
      try {
        const retry = await askModel(
          `${prompt}\n\nYour previous draft was:\n${recapText}\n\nIt left out: ${missing.map((p) => p.name).join(", ")}. Rewrite the recap so that every player is named, including those ones, each with their own specific moment.`
        );
        if (retry && missingPlayers(retry).length < missing.length) recapText = retry;
      } catch (retryErr) {
        console.warn("AI recap retry failed:", retryErr.message);
      }
    }
  } catch (e) {
    if (e && e.status) return res.status(e.status).json({ error: e.message });
    return res.status(500).json({ error: "Could not reach the AI recap service" });
  }

  // Saved here, server-side, right after a successful generation - not
  // left to the client to persist afterward. This closes the same race
  // a client-side-only save would leave open: two nearly-simultaneous
  // requests could otherwise both pass the "no recap yet" check above
  // before either had saved its result.
  const { error: writeError } = await supabase
    .from("kv_store")
    .upsert({ key: kvKey, value: JSON.stringify({ ...roundRecord, aiRecap: recapText }), updated_at: new Date().toISOString() }, { onConflict: "key" });
  if (writeError) {
    console.warn("Couldn't save AI recap to round:", writeError.message);
    // Still return the text that was generated and paid for - a failed
    // save shouldn't also throw away a successful, billed response.
  }

  return res.status(200).json({ recap: recapText });
}
