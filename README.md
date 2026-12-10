# KostKita Agent — Open Agentic Web Challenge

An open agentic website: find a boarding house (*kost*) in Makassar by talking
to an agent that runs in your browser.

Entry for the **Open Agentic Web Challenge** (Cognizant, Devpost) — conforms to
the **Minimum Viable Specification for a Worldwide Agentic Web, MVP Profile
0.3** (18 Nov 2026, Cognizant AI Lab).

## What it is

- **Site:** a small kost listing (6 fictional rooms in Makassar) with a demo
  viewing-booking form.
- **Agent network:** `kost_finder.network.json` — 3 data-only agents
  (`front_desk_coordinator`, `room_specialist`, `booking_specialist`) with
  JSON-Schema invocation schemas.
- **Runtime:** `runtime/runtime.js` — an original, dependency-free browser
  runtime. Loads + validates the manifest and network, runs the agent loop,
  enforces hop / tool-call / time budgets, validates site-action arguments,
  and owns confirmation for write actions.
- **Site actions:** `get_kost_state`, `book_viewing`, `cancel_booking`
  (`runtime/site-actions.js`).
- **Peer network:** `links.json` binds `laundry_partner` to
  `./peer-laundry/laundry_network` — a second agentic website (laundry price
  list) that loads only after visitor consent, runs in the caller's browser
  on the caller's router, and never receives the visitor's key.
- **Inference:** no publisher key. The visitor brings their own key (BYOK):
  Otari, OpenRouter, Gemini (OpenAI-compatible), or any OpenAI-compatible
  router. The key lives only in that origin's `localStorage` and is sent only
  to the chosen router. Without a key the site runs in clearly-labelled
  **demo mode** — a local rule-based simulator grounded in live site state,
  zero LLM calls.

## Try it

```bash
python -m http.server 8080
# open http://127.0.0.1:8080/?demo=1
```

Ask e.g. “Kost putri di bawah 900 ribu, ada yang tersedia?” or
“Berapa harga laundry?”. Add `?demo=1` for demo mode; use ⚙ Pengaturan model
to save a BYOK key for real LLM answers.

## Validate

```bash
node scripts/validate.mjs          # spec-conformance checks (34 checks)
node scripts/test-headless.mjs     # headless browser test (needs playwright-core)
```

## Files

| File | Role (spec §3.3) |
| --- | --- |
| `agent-manifest.json` | Network index: name, `front_man`, `hocon`, router, peer policy |
| `kost_finder.network.json` | Resolved network definition (data-only JSON) |
| `links.json` | Peer-network link map (`laundry_partner`) |
| `runtime/runtime.js` | Browser runtime |
| `runtime/site-actions.js` | Registered site actions |
| `peer-laundry/` | Peer agentic website (own manifest + network) |
| `index.html` / `app.js` / `styles.css` | The website itself |

## License

MIT. Room data is fictional demo data. No server, no tracking, no keys
committed — a visitor's BYOK key never leaves their browser.
