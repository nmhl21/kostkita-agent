/* KostKita runtime — original implementation for the Open Agentic Web Challenge.
 * MVP Profile 0.3 (Cognizant AI Lab, 18 Nov 2026) behaviour, implemented from
 * the spec text — NOT copied from any reference runtime.
 *
 * What it does:
 *  - loads agent-manifest.json + the resolved .network.json + links.json
 *  - validates them (missing/duplicate agents, bad front_man, dangling refs)
 *  - runs the agent loop in the browser: front agent -> specialists / site
 *    actions / peer networks, with bounded hops, calls and wall time
 *  - BYOK inference: visitor picks an OpenAI-compatible router + model + key.
 *    The key lives only in this origin's localStorage and is sent ONLY to the
 *    selected router. It never goes into URLs, manifests, prompts, peer
 *    requests, logs or analytics.
 *  - without a key the site runs in clearly-labelled DEMO mode: a local
 *    rule-based simulator grounded in live site state, zero LLM calls.
 *  - peer networks load only after a consent card naming origin + purpose;
 *    approval lasts the session only; the peer inherits the caller's router
 *    and never receives the key.
 *  - write actions (booking) always show a review dialog first; the runtime
 *    owns confirmation, never the model. Unknown outcomes are reported as
 *    unknown, never retried silently.
 */
'use strict';

const MAX_HOPS = 3;
const MAX_TOOL_CALLS = 10;
const WALL_BUDGET_MS = 120_000;
const BYOK_STORE_KEY = 'kostkita.byok.v1';

const PRESETS = {
  otari: { label: 'Otari (Mozilla)', baseUrl: 'https://api.otari.ai/api/v1', model: 'alibaba/qwen3.8-flash' },
  openrouter: { label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', model: 'openai/gpt-oss-20b:free' },
  gemini: { label: 'Gemini (OpenAI-compatible)', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-3-flash-preview' },
  custom: { label: 'Custom OpenAI-compatible', baseUrl: '', model: '' },
};

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined && text !== null) n.textContent = text;
  return n;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* ---- minimal JSON-Schema validation for action arguments (spec §3.1) ---- */
export function validateArgs(schema, args) {
  const errors = [];
  if (!schema || typeof schema !== 'object') return errors;
  if (schema.type === 'object') {
    if (!args || typeof args !== 'object' || Array.isArray(args)) return ['arguments must be an object'];
    for (const req of schema.required || []) {
      if (!(req in args)) errors.push(`missing required field: ${req}`);
    }
    for (const [key, prop] of Object.entries(schema.properties || {})) {
      if (!(key in args) || args[key] === undefined) continue;
      const v = args[key];
      if (prop.type === 'string' && typeof v !== 'string') errors.push(`${key} must be a string`);
      if (prop.type === 'number' && typeof v !== 'number') errors.push(`${key} must be a number`);
      if (prop.type === 'integer' && !Number.isInteger(v)) errors.push(`${key} must be an integer`);
      if (prop.type === 'boolean' && typeof v !== 'boolean') errors.push(`${key} must be a boolean`);
      if (prop.enum && !prop.enum.includes(v)) errors.push(`${key} must be one of: ${prop.enum.join(', ')}`);
      if (prop.type === 'string' && prop.pattern) {
        try { if (!new RegExp(prop.pattern).test(v)) errors.push(`${key} does not match ${prop.pattern}`); } catch { /* bad pattern in data: ignore */ }
      }
    }
  }
  return errors;
}

/* ---- network validation (spec §3.1: reject before any model call) ---- */
export function validateNetwork(manifest, network, links) {
  const errors = [];
  if (!manifest || typeof manifest !== 'object') return ['manifest is not an object'];
  if (!Array.isArray(manifest.networks) || manifest.networks.length === 0) errors.push('manifest.networks must be a non-empty array');
  for (const n of manifest.networks || []) {
    if (!n.name) errors.push('manifest network missing name');
    if (!n.front_man) errors.push(`manifest network ${n.name || '?'} missing front_man`);
    if (!n.hocon) errors.push(`manifest network ${n.name || '?'} missing hocon`);
  }
  if (!network || typeof network !== 'object') return [...errors, 'network definition is not an object'];
  if (!Array.isArray(network.tools) || network.tools.length === 0) errors.push('network.tools must be a non-empty array of agents');
  const names = new Set();
  for (const a of network.tools || []) {
    if (!a.name) { errors.push('agent missing name'); continue; }
    if (names.has(a.name)) errors.push(`duplicate agent name: ${a.name}`);
    names.add(a.name);
    if (!a.function || typeof a.function.description !== 'string') errors.push(`agent ${a.name} missing function.description`);
    const params = a.function && a.function.parameters;
    if (!params || params.type !== 'object' || typeof params.properties !== 'object') {
      errors.push(`agent ${a.name} missing valid function.parameters JSON Schema (type object)`);
    }
    if (a.instructions !== undefined && typeof a.instructions !== 'string') errors.push(`agent ${a.name} instructions must be a string`);
    if (!Array.isArray(a.tools)) errors.push(`agent ${a.name} tools must be an array`);
  }
  const front = (manifest.networks || [])[0];
  if (front && front.front_man && !names.has(front.front_man)) {
    errors.push(`front_man "${front.front_man}" is not an agent in the network`);
  }
  // every local tool reference must resolve; symbolic peer refs need a links.json binding
  const peerBindings = (links && links.networks && links.networks[(manifest.networks || [])[0]?.name]) || {};
  for (const a of network.tools || []) {
    for (const t of a.tools || []) {
      if (typeof t !== 'string') { errors.push(`agent ${a.name} has a non-string tool entry`); continue; }
      if (t.startsWith('http://') || t.startsWith('https://') || t.startsWith('./') || t.startsWith('/')) continue; // URL peer ref
      if (names.has(t)) continue; // local agent
      if (t in peerBindings) continue; // symbolic peer ref with a binding
      errors.push(`agent ${a.name} references unknown tool/peer "${t}" (no local agent, no links.json binding)`);
    }
  }
  return errors;
}

function loadByok() {
  try {
    const raw = localStorage.getItem(BYOK_STORE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}
function saveByok(profile) {
  if (!profile) localStorage.removeItem(BYOK_STORE_KEY);
  else localStorage.setItem(BYOK_STORE_KEY, JSON.stringify(profile));
}

export async function boot(mount, opts) {
  const { getSiteState, actions, onLog } = opts;
  const log = (kind, msg) => {
    if (onLog) onLog(kind, msg);
    const list = mount.querySelector('.kk-activity');
    if (list) {
      const li = el('li', `kk-log-${kind}`, `[${new Date().toLocaleTimeString('id-ID')}] ${msg}`);
      list.prepend(li);
      while (list.children.length > 40) list.lastChild.remove();
    }
  };

  // ---------- load + validate public artifacts ----------
  const manifest = await (await fetch('./agent-manifest.json')).json();
  const networkUrl = manifest.networks[0].hocon.replace(/^\.\//, './');
  const network = await (await fetch(networkUrl)).json();
  const links = await (await fetch('./links.json')).json();
  const problems = validateNetwork(manifest, network, links);
  if (problems.length) {
    mount.innerHTML = '';
    const box = el('div', 'kk-error');
    box.innerHTML = `<strong>Agent network tidak valid — tidak ada model call yang dilakukan.</strong><ul>${problems.map((p) => `<li>${escapeHtml(p)}</li>`).join('')}</ul>`;
    mount.append(box);
    log('error', `network validation failed: ${problems.join('; ')}`);
    return null;
  }
  const frontName = manifest.networks[0].front_man;
  const agents = new Map(network.tools.map((a) => [a.name, a]));
  const peerBindings = (links.networks && links.networks[manifest.networks[0].name]) || {};
  log('ok', `network "${manifest.networks[0].name}" loaded: ${agents.size} agents, front agent ${frontName}.`);
  log('ok', `peer bindings: ${Object.keys(peerBindings).join(', ') || '(none)'}.`);

  // ---------- UI ----------
  mount.innerHTML = '';
  const chat = el('div', 'kk-chat');
  const msgs = el('div', 'kk-messages');
  const form = el('form', 'kk-form');
  const input = el('input', 'kk-input');
  input.type = 'text';
  input.placeholder = 'Tanya tentang kost… contoh: kost putri di bawah 900 ribu?';
  input.setAttribute('aria-label', 'Pesan untuk agen');
  const send = el('button', 'kk-send', 'Kirim (Send)');
  send.type = 'submit';
  form.append(input, send);
  const chips = el('div', 'kk-chips');
  for (const q of manifest.networks[0].sample_queries || []) {
    const b = el('button', 'kk-chip', q);
    b.type = 'button';
    b.addEventListener('click', () => { input.value = q; form.requestSubmit(); });
    chips.append(b);
  }
  const settings = el('details', 'kk-settings');
  const settingsSummary = el('summary', '', '⚙ Pengaturan model (BYOK — kunci Anda, di browser Anda)');
  settings.append(settingsSummary);
  const settingsBody = el('div', 'kk-settings-body');
  settings.append(settingsBody);
  const activity = el('details', 'kk-activity-box');
  activity.append(el('summary', '', 'Aktivitas agen (router, origin, panggilan, izin)'));
  const activityList = el('ul', 'kk-activity');
  activity.append(activityList);
  chat.append(msgs, chips, form, settings, activity);
  mount.append(chat);

  // ---------- BYOK settings ----------
  let byok = loadByok();
  const demoToggle = el('label', 'kk-demo-toggle');
  const demoBox = el('input');
  demoBox.type = 'checkbox';
  demoToggle.append(demoBox, document.createTextNode(' Mode demo (simulasi lokal, tanpa panggilan LLM — untuk mencoba tanpa kunci)'));
  const presetSel = el('select', 'kk-preset');
  for (const [key, p] of Object.entries(PRESETS)) {
    const o = el('option', '', p.label);
    o.value = key;
    presetSel.append(o);
  }
  const baseInput = el('input', 'kk-field');
  baseInput.placeholder = 'Router base URL (mis. https://api.otari.ai/api/v1)';
  const modelInput = el('input', 'kk-field');
  modelInput.placeholder = 'Model (mis. alibaba/qwen3.8-flash)';
  const keyInput = el('input', 'kk-field');
  keyInput.type = 'password';
  keyInput.placeholder = 'API key (disimpan hanya di localStorage browser ini)';
  keyInput.autocomplete = 'off';
  const saveBtn = el('button', 'kk-btn', 'Save and start (Simpan & mulai)');
  saveBtn.type = 'button';
  const clearBtn = el('button', 'kk-btn kk-btn-ghost', 'Clear saved key (Hapus kunci)');
  clearBtn.type = 'button';
  const statusLine = el('p', 'kk-status');
  const privacyNote = el('p', 'kk-note', 'Kunci Anda tidak pernah dikirim ke situs ini, ke peer, atau ke log. Kunci hanya dikirim ke router yang Anda pilih, sebagai header Authorization. Hapus kapan saja dengan tombol di atas.');
  settingsBody.append(
    demoToggle,
    el('label', 'kk-label', 'Provider:'),
    presetSel, el('label', 'kk-label', 'Router base URL:'), baseInput,
    el('label', 'kk-label', 'Model:'), modelInput,
    el('label', 'kk-label', 'API key:'), keyInput,
    saveBtn, clearBtn, statusLine, privacyNote,
  );

  function refreshSettingsUI() {
    const demo = new URLSearchParams(location.search).get('demo') === '1';
    demoBox.checked = demo || !byok;
    if (byok) {
      presetSel.value = byok.preset || 'custom';
      baseInput.value = byok.baseUrl || '';
      modelInput.value = byok.model || '';
      statusLine.textContent = byok.key
        ? `Aktif: ${PRESETS[byok.preset]?.label || 'Custom'} · ${byok.baseUrl} · model ${byok.model} · kunci tersimpan di browser ini.`
        : 'Kunci belum diisi — isi kunci lalu Simpan, atau aktifkan mode demo.';
    } else {
      // Pre-fill the selected preset's router + model so a visitor only has
      // to type a key and press Save (or just send a message).
      const p = PRESETS[presetSel.value];
      if (p && p.baseUrl && !baseInput.value) baseInput.value = p.baseUrl;
      if (p && p.model && !modelInput.value) modelInput.value = p.model;
      statusLine.textContent = 'Belum ada kunci — mode demo aktif. Isi API key lalu Save and start untuk beralih ke model sungguhan.';
    }
  }
  presetSel.addEventListener('change', () => {
    const p = PRESETS[presetSel.value];
    if (p && p.baseUrl) baseInput.value = p.baseUrl;
    if (p && p.model) modelInput.value = p.model;
  });
  // Typing a key means the visitor wants the real model: leave demo mode.
  keyInput.addEventListener('input', () => {
    if (keyInput.value.trim()) demoBox.checked = false;
  });
  saveBtn.addEventListener('click', () => {
    if (keyInput.value.trim()) demoBox.checked = false;
    if (demoBox.checked) {
      saveByok(null);
      byok = null;
      log('info', 'demo mode enabled by visitor (no LLM calls).');
    } else {
      const p = PRESETS[presetSel.value];
      byok = {
        preset: presetSel.value,
        baseUrl: (baseInput.value.trim() || (p && p.baseUrl) || '').replace(/\/$/, ''),
        model: modelInput.value.trim() || (p && p.model) || '',
        key: keyInput.value.trim() || (byok && byok.key) || '',
      };
      if (!byok.baseUrl || !byok.model || !byok.key) {
        statusLine.textContent = 'Lengkapi router, model, dan kunci — atau aktifkan mode demo.';
        return;
      }
      saveByok(byok);
      keyInput.value = '';
      log('info', `BYOK saved: router ${byok.baseUrl}, model ${byok.model}. Key stored in this origin's localStorage only.`);
    }
    refreshSettingsUI();
    addMsg('assistant', demoBox.checked
      ? 'Mode demo aktif: jawaban disimulasikan lokal dari data situs, tanpa panggilan LLM.'
      : `Model aktif: ${byok.model} via ${byok.baseUrl}. Silakan bertanya.`);
  });
  clearBtn.addEventListener('click', () => {
    saveByok(null);
    byok = null;
    keyInput.value = '';
    refreshSettingsUI();
    log('info', 'stored BYOK profile deleted by visitor.');
    statusLine.textContent = 'Kunci dihapus. Mode demo aktif.';
  });
  refreshSettingsUI();

  // ---------- chat helpers ----------
  function addMsg(role, text) {
    const m = el('div', `kk-msg kk-${role}`);
    m.innerHTML = `<strong>${role === 'user' ? 'Anda' : 'KostKita Agent'}</strong><div>${escapeHtml(text).replace(/\n/g, '<br>')}</div>`;
    msgs.append(m);
    msgs.scrollTop = msgs.scrollHeight;
    return m;
  }

  // ---------- site actions available to the model ----------
  const actionDefs = actions; // [{name, description, parameters, effect, handler}]
  function toolsForModel() {
    const fns = [];
    for (const [name, agent] of agents) {
      fns.push({
        type: 'function',
        function: { name: `agent_${name}`, description: agent.function.description, parameters: agent.function.parameters },
      });
    }
    // Symbolic peer networks (links.json bindings) are model-callable too:
    // the runtime loads the peer after visitor consent and runs it locally.
    for (const peerName of Object.keys(peerBindings)) {
      fns.push({
        type: 'function',
        function: {
          name: `agent_${peerName}`,
          description: `Ask the peer agent network "${peerName}" (loaded from another agentic website after your approval; it runs in this browser on the current router).`,
          parameters: { type: 'object', properties: { inquiry: { type: 'string', description: 'The question for the peer network' } }, required: ['inquiry'] },
        },
      });
    }
    for (const a of actionDefs) {
      fns.push({
        type: 'function',
        function: { name: `website_${a.name}`, description: a.description, parameters: a.parameters },
      });
    }
    return fns;
  }

  // ---------- confirmation dialog (runtime owns confirmation, §5) ----------
  function confirmWrite(title, lines) {
    return new Promise((resolve) => {
      const overlay = el('div', 'kk-overlay');
      const dlg = el('div', 'kk-dialog');
      dlg.append(el('h3', '', title));
      const ul = el('ul');
      for (const [k, v] of lines) ul.append(el('li', '', `${k}: ${v}`));
      dlg.append(ul);
      dlg.append(el('p', 'kk-note', 'Periksa dulu — aksi ini mengubah data di situs ini. Model tidak bisa mengonfirmasi sendiri.'));
      const ok = el('button', 'kk-btn', 'Ya, jalankan (Confirm)');
      const no = el('button', 'kk-btn kk-btn-ghost kk-cancel', 'Cancel (Batal)');
      no.dataset.d = 'cancel';
      ok.addEventListener('click', () => { overlay.remove(); resolve(true); });
      no.addEventListener('click', () => { overlay.remove(); resolve(false); });
      dlg.append(ok, no);
      overlay.append(dlg);
      document.body.append(overlay);
      ok.focus();
    });
  }

  // ---------- peer loading (spec §3.2: consent before contact) ----------
  const peerCache = new Map();
  const sessionConsents = new Set();
  async function loadPeer(symbolicName) {
    const binding = peerBindings[symbolicName];
    if (!binding) throw new Error(`no links.json binding for peer "${symbolicName}"`);
    const peerUrl = new URL(binding, location.href);
    const networkName = peerUrl.pathname.split('/').filter(Boolean).pop();
    const siteBase = peerUrl.href.slice(0, peerUrl.href.lastIndexOf(`/${networkName}`));
    const origin = new URL(siteBase).origin;
    if (peerCache.has(symbolicName)) return peerCache.get(symbolicName);
    if (!sessionConsents.has(origin)) {
      log('info', `consent requested for peer origin ${origin} (network ${networkName}).`);
      const ok = await confirmWrite('Izinkan menghubungi situs peer?', [
        ['Origin', origin],
        ['Network', networkName],
        ['Tujuan', 'Menjalankan agen peer di browser Anda, memakai router & kunci Anda. Peer TIDAK menerima kunci Anda.'],
      ]);
      if (!ok) { log('info', `visitor denied peer contact to ${origin}.`); throw new Error(`visitor declined contact with peer origin ${origin}`); }
      sessionConsents.add(origin);
      log('ok', `consent granted for ${origin} (session only).`);
    }
    log('info', `fetching peer manifest ${siteBase}/agent-manifest.json …`);
    const peerManifest = await (await fetch(`${siteBase}/agent-manifest.json`)).json();
    const entry = (peerManifest.networks || []).find((n) => n.name === networkName);
    if (!entry) throw new Error(`peer manifest at ${siteBase} has no network named "${networkName}" (exact match required)`);
    const peerNetwork = await (await fetch(new URL(entry.hocon.replace(/^\.\//, ''), `${siteBase}/`).href)).json();
    const peerProblems = validateNetwork(peerManifest, peerNetwork, { networks: {} });
    if (peerProblems.length) throw new Error(`peer network invalid: ${peerProblems.join('; ')}`);
    const peer = { manifest: peerManifest, network: peerNetwork, entry, siteBase };
    peerCache.set(symbolicName, peer);
    log('ok', `peer network "${networkName}" loaded from ${origin}; runs locally on the caller's router.`);
    return peer;
  }

  // ---------- LLM call (OpenAI-compatible; key only to the chosen router) ----------
  async function callModel(messages, tools) {
    const profile = byok;
    if (!profile || !profile.key) throw new Error('no API key configured — enable demo mode or save a BYOK key in settings');
    const res = await fetch(`${profile.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${profile.key}` },
      body: JSON.stringify({ model: profile.model, messages, tools, tool_choice: 'auto', temperature: 0.2 }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`router error ${res.status}: ${text.slice(0, 200) || res.statusText}`);
    }
    const data = await res.json();
    return data.choices?.[0]?.message || null;
  }

  // ---------- demo-mode simulator (honest, grounded, zero LLM calls) ----------
  function demoAnswer(question) {
    const q = question.toLowerCase();
    const state = getSiteState();
    const rooms = state.rooms;
    const money = (n) => `Rp ${n.toLocaleString('id-ID')}`;
    if (/laundry|cuci|setrika/.test(q)) {
      return 'Laundry partner kami (harga per kg): Cuci kering Rp 7.000, Cuci + setrika Rp 10.000, Express 6 jam Rp 15.000, Setrika saja Rp 5.000. Antar-jemput gratis radius 2 km. Buka 07:00–21:00 WITA setiap hari.\n[Mode demo — simulasi lokal, tanpa panggilan LLM]';
    }
    if (/booking|book|lihat|jadwal|survey/.test(q)) {
      const room = rooms.find((r) => q.includes(r.name.toLowerCase().split(' ')[1]));
      if (room) {
        return `Untuk booking lihat ${room.name} (${money(room.price)}/bulan, ${room.available ? 'tersedia' : 'penuh'}), silakan isi form "Booking lihat kost" di bawah daftar kamar. Setelah Anda konfirmasi di dialog, Anda menerima nomor referensi booking.\n[Mode demo — simulasi lokal, tanpa panggilan LLM]`;
      }
      return 'Untuk booking, pilih kamar di daftar lalu isi form "Booking lihat kost" (nama + tanggal). Kamar yang tersedia: ' + rooms.filter((r) => r.available).map((r) => r.name).join(', ') + '.\n[Mode demo — simulasi lokal, tanpa panggilan LLM]';
    }
    let list = rooms;
    const maxMatch = q.match(/bawah\s*([\d.,]+)\s*(ribu|rb|jt|juta)?/);
    if (maxMatch) {
      let cap = parseFloat(maxMatch[1].replace(',', '.'));
      if (maxMatch[2] && /jt|juta/.test(maxMatch[2])) cap *= 1_000_000; else cap *= 1000;
      list = list.filter((r) => r.price <= cap);
    }
    if (/putri|cewek|perempuan/.test(q)) list = list.filter((r) => r.type === 'Putri');
    if (/putra|cowok|laki/.test(q)) list = list.filter((r) => r.type === 'Putra');
    if (/\bac\b/.test(q)) list = list.filter((r) => r.facilities.includes('AC'));
    if (/kamar mandi dalam|kmd/.test(q)) list = list.filter((r) => r.facilities.includes('Kamar mandi dalam'));
    if (!list.length) return 'Tidak ada kamar yang cocok dengan kriteria itu di data situs saat ini. Coba longgarkan batas harga atau fasilitasnya.\n[Mode demo — simulasi lokal, tanpa panggilan LLM]';
    const lines = list.map((r) => `• ${r.name} — ${r.type} — ${money(r.price)}/bln — ${r.size} — ${r.facilities.join(', ')} — ${r.available ? 'Tersedia' : 'Penuh'} — ${r.distance}`);
    return `Berdasarkan data situs saat ini:\n${lines.join('\n')}\n[Mode demo — simulasi lokal, tanpa panggilan LLM]`;
  }

  // ---------- agent loop ----------
  async function runAgent(agentName, inquiry, depth, state) {
    if (depth > MAX_HOPS) throw new Error(`delegation depth exceeded (max ${MAX_HOPS})`);
    if (state.calls >= MAX_TOOL_CALLS) throw new Error(`tool-call budget exceeded (max ${MAX_TOOL_CALLS})`);
    if (Date.now() - state.startedAt > WALL_BUDGET_MS) throw new Error('execution time budget exceeded');
    const agent = agents.get(agentName);
    if (!agent) throw new Error(`unknown agent ${agentName}`);
    const sys = `${network.instructions_prefix || ''}\n\nAgent: ${agent.name}\n${agent.instructions}\n\nLive website state (source of truth):\n${JSON.stringify(getSiteState(), null, 1)}`;
    const messages = [
      { role: 'system', content: sys },
      { role: 'user', content: inquiry },
    ];
    // Proper agent loop: tool results go back to the model, which then
    // answers (or calls another tool), until it replies with plain text.
    for (let round = 0; round < 6; round += 1) {
      if (Date.now() - state.startedAt > WALL_BUDGET_MS) throw new Error('execution time budget exceeded');
      const msg = await callModel(messages, toolsForModel());
      if (!msg) throw new Error('empty response from router');
      const toolCalls = msg.tool_calls || [];
      if (!toolCalls.length) return msg.content || '(agen tidak memberikan jawaban teks)';
      messages.push({ role: 'assistant', content: msg.content || null, tool_calls: toolCalls });
      for (const tc of toolCalls) {
        state.calls += 1;
        if (state.calls > MAX_TOOL_CALLS) throw new Error(`tool-call budget exceeded (max ${MAX_TOOL_CALLS})`);
        const fn = tc.function?.name || '';
        let args = {};
        try { args = JSON.parse(tc.function?.arguments || '{}'); } catch { throw new Error(`invalid tool arguments JSON for ${fn}`); }
        let resultText;
        if (fn.startsWith('agent_')) {
          const target = fn.slice('agent_'.length);
          if (target in peerBindings) {
            log('info', `${agentName} \u2192 peer network ${target} (consent-gated)`);
            resultText = await runPeerAgent(target, args.inquiry || inquiry, state);
          } else {
            log('info', `${agentName} \u2192 agent ${target}`);
            resultText = await runAgent(target, args.inquiry || inquiry, depth + 1, state);
          }
        } else if (fn.startsWith('website_')) {
          const actionName = fn.slice('website_'.length);
          const action = actionDefs.find((a) => a.name === actionName);
          if (!action) throw new Error(`unknown site action ${actionName}`);
          const errs = validateArgs(action.parameters, args);
          if (errs.length) throw new Error(`invalid arguments for ${actionName}: ${errs.join('; ')}`);
          log('info', `${agentName} \u2192 site action ${actionName} ${JSON.stringify(args)}`);
          if (action.effect === 'write') {
            const ok = await confirmWrite(`Jalankan aksi: ${actionName}?`, Object.entries(args).map(([k, v]) => [k, String(v)]));
            if (!ok) { log('info', `visitor cancelled action ${actionName}.`); return 'Aksi dibatalkan oleh Anda \u2014 tidak ada perubahan.'; }
          }
          let result;
          try {
            result = await action.handler(args);
          } catch (e) {
            throw new Error(`site action ${actionName} failed: ${e.message}`);
          }
          log('ok', `action ${actionName} receipt: ${JSON.stringify(result).slice(0, 200)}`);
          resultText = typeof result === 'string' ? result : JSON.stringify(result);
        } else {
          throw new Error(`unknown tool ${fn}`);
        }
        messages.push({ role: 'tool', tool_call_id: tc.id || fn, name: fn, content: String(resultText) });
      }
    }
    throw new Error('agent loop did not finish within 6 model rounds');
  }

  async function runPeerAgent(symbolicName, inquiry, state) {
    const peer = await loadPeer(symbolicName);
    const peerAgent = peer.network.tools.find((a) => a.name === peer.entry.front_man);
    const sys = `${peer.network.instructions_prefix || ''}\n\nAgent: ${peerAgent.name}\n${peerAgent.instructions}`;
    const msg = await callModel([
      { role: 'system', content: sys },
      { role: 'user', content: inquiry },
    ], []);
    return msg?.content || '(peer tidak memberikan jawaban teks)';
  }

  // ---------- submit ----------
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    addMsg('user', text);
    const thinking = addMsg('assistant', '…');
    const state = { calls: 0, startedAt: Date.now() };
    try {
      let answer;
      // A key typed in settings activates BYOK on send, even without Save.
      if (keyInput.value.trim()) {
        const p = PRESETS[presetSel.value];
        const profile = {
          preset: presetSel.value,
          baseUrl: (baseInput.value.trim() || (p && p.baseUrl) || '').replace(/\/$/, ''),
          model: modelInput.value.trim() || (p && p.model) || '',
          key: keyInput.value.trim(),
        };
        if (profile.baseUrl && profile.model) {
          byok = profile;
          demoBox.checked = false;
          saveByok(byok);
          keyInput.value = '';
          refreshSettingsUI();
          log('info', `BYOK activated on send: router ${byok.baseUrl}, model ${byok.model}.`);
        }
      }
      const isDemo = demoBox.checked || !byok || !byok.key;
      if (isDemo) {
        log('info', 'demo mode: answering locally, no LLM call.');
        answer = demoAnswer(text);
      } else {
        log('info', `front desk (${frontName}) handling inquiry via ${byok.model} @ ${byok.baseUrl}`);
        answer = await runAgent(frontName, text, 0, state);
      }
      thinking.querySelector('div').innerHTML = escapeHtml(answer).replace(/\n/g, '<br>');
      log('ok', `answered in ${Date.now() - state.startedAt} ms, ${state.calls} tool calls.`);
    } catch (err) {
      thinking.querySelector('div').innerHTML = escapeHtml(`Maaf, gagal: ${err.message}`);
      log('error', err.message);
    }
  });

  addMsg('assistant', demoBox.checked || !byok
    ? 'Halo! Saya agen KostKita (mode demo — jawaban disimulasikan lokal dari data situs, tanpa panggilan LLM). Tanya soal kamar, harga, atau laundry. Untuk jawaban AI sungguhan, isi kunci di ⚙ Pengaturan model.'
    : 'Halo! Saya agen KostKita. Tanya soal kamar, harga, fasilitas, atau booking lihat kost.');
  log('ok', 'runtime ready.');
  return { manifest, network, links, agents, refreshSettingsUI };
}
