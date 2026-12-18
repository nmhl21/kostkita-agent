/* Conformance validator for KostKita vs Open Agentic Web MVP Profile 0.3.
 * Reuses the SAME validateNetwork() the browser runtime runs, plus file-level
 * checks the runtime cannot do (manifest fields, links resolution, no secrets).
 * Usage: node scripts/validate.mjs [site-root]  — exit 0 = conformant.
 */
import { readFileSync, existsSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateNetwork } from '../runtime/runtime.js';

const root = resolve(process.argv[2] || join(dirname(fileURLToPath(import.meta.url)), '..'));
let failures = 0;
let passes = 0;
function check(ok, label, detail = '') {
  if (ok) { passes++; console.log(`  PASS  ${label}`); }
  else { failures++; console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`); }
}
const load = (p) => JSON.parse(readFileSync(join(root, p), 'utf8'));

console.log(`Validating ${root}\n`);

console.log('— agent-manifest.json —');
const manifest = load('agent-manifest.json');
check(Array.isArray(manifest.networks) && manifest.networks.length > 0, 'manifest lists >= 1 network');
check(typeof manifest.llm_router === 'object', 'manifest has llm_router metadata');
check(typeof manifest.peer_policy === 'object' && typeof manifest.peer_policy.mode === 'string', 'manifest has peer_policy with mode');
check(Array.isArray(manifest.allowed_peers), 'manifest has allowed_peers');
check(typeof manifest.networks[0]?.front_man === 'string', 'network entry has front_man');
check(typeof manifest.networks[0]?.hocon === 'string', 'network entry has hocon path');
const hoconPath = manifest.networks[0].hocon.replace(/^\.\//, '');
check(existsSync(join(root, hoconPath)), `hocon file exists: ${hoconPath}`);
check(manifest.llm_router.byok_router, 'manifest declares a BYOK router (no publisher key)');

console.log('— kost_finder.network.json —');
const network = load(hoconPath);
const links = load('links.json');
const problems = validateNetwork(manifest, network, links);
check(problems.length === 0, 'network passes runtime validator', problems.join('; '));
check(network.tools.length >= 2, 'network has >= 2 agents (two-agent minimum, spec §6)');
check(new Set(network.tools.map((a) => a.name)).size === network.tools.length, 'agent names unique');
check(typeof network.llm_config?.model_name === 'string', 'network declares llm_config.model_name hint');
check(typeof network.max_execution_seconds === 'number', 'network declares max_execution_seconds');
check(!JSON.stringify(network).match(/sk-[A-Za-z0-9]|api[_-]?key\s*[:=]\s*["'][^"']{8,}/i), 'network contains no API key material');

console.log('— links.json —');
check(links.version === 1, 'links.json version 1');
const bindings = links.networks?.[manifest.networks[0].name] || {};
for (const [symbol, target] of Object.entries(bindings)) {
  // Full https peer URLs on this site map back to the local folder.
  const targetPath = target
    .replace(/^https:\/\/nmhl21\.github\.io\/kostkita-agent\//, '')
    .replace(/^\.\//, '');
  const netName = targetPath.split('/').pop();
  const base = targetPath.slice(0, targetPath.lastIndexOf('/'));
  check(existsSync(join(root, base, 'agent-manifest.json')), `peer manifest exists for "${symbol}" (${base}/agent-manifest.json)`);
  if (existsSync(join(root, base, 'agent-manifest.json'))) {
    const pm = load(join(base, 'agent-manifest.json'));
    const entry = (pm.networks || []).find((n) => n.name === netName);
    check(!!entry, `peer manifest has exact network "${netName}"`);
    if (entry) {
      check(existsSync(join(root, base, entry.hocon.replace(/^\.\//, ''))), `peer network file exists: ${base}/${entry.hocon}`);
      const pn = load(join(base, entry.hocon.replace(/^\.\//, '')));
      const pp = validateNetwork(pm, pn, { networks: {} });
      check(pp.length === 0, `peer network "${netName}" passes runtime validator`, pp.join('; '));
    }
  }
}

console.log('— runtime + site files —');
for (const f of ['index.html', 'app.js', 'styles.css', 'runtime/runtime.js', 'runtime/site-actions.js']) {
  check(existsSync(join(root, f)), `file exists: ${f}`);
}
const html = readFileSync(join(root, 'index.html'), 'utf8');
check(html.includes('agent-mount'), 'index.html has agent mount point');
check(html.includes('agent-manifest.json') && html.includes('kost_finder.network.json'), 'index.html links public artifacts');
const runtimeSrc = readFileSync(join(root, 'runtime/runtime.js'), 'utf8');
for (const feature of ['localStorage', 'chat/completions', 'Authorization', 'confirmWrite', 'MAX_TOOL_CALLS', 'sessionConsents', 'demo mode']) {
  check(runtimeSrc.includes(feature), `runtime implements: ${feature}`);
}
check(!runtimeSrc.match(/sk-[A-Za-z0-9]{8,}/), 'runtime contains no hard-coded key');

console.log(`\n${passes} passed, ${failures} failed.`);
process.exit(failures ? 1 : 0);
