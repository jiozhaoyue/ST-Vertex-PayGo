import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FORBIDDEN_PATTERNS = [
  { name: 'cross-repo symbol/name coupling', re: /\b(?:PureLuker|PureTavern|AIStudioBridge|Tavern-CORS-Bridge|ST-pack-transfer|__PURELUKER|__ASB|__TCB)\b/ },
  { name: 'removed legacy fallback symbol', re: /\b(?:installLegacyActivationFallback|LEGACY_SERVER_MODELS|stripLegacyPrice|hasExtendedPriceFields|isLegacyUsagePriceFieldUnsupported)\b/ },
  { name: 'legacy placeholder domain', re: /https?:\/\/(?:bridge|asb)\.local\b/i },
];

const BARE_IMPORT_RE = /\b(?:import|export)\s+(?:[^'"`]*?\s+from\s+)?['"]([^./'"][^'"`]*)['"]/g;
const failures = [];

const filesToScan = [path.join(ROOT, 'index.js')];
const srcDir = path.join(ROOT, 'src');
for (const entry of fs.readdirSync(srcDir)) {
  if (entry.endsWith('.js') || entry.endsWith('.mjs')) {
    filesToScan.push(path.join(srcDir, entry));
  }
}

for (const file of filesToScan) {
  const rel = path.relative(ROOT, file);
  const content = fs.readFileSync(file, 'utf8');
  for (const pat of FORBIDDEN_PATTERNS) {
    if (pat.re.test(content)) {
      failures.push(`Forbidden pattern (${pat.name}) detected in ${rel}`);
    }
  }
  let m;
  BARE_IMPORT_RE.lastIndex = 0;
  while ((m = BARE_IMPORT_RE.exec(content)) !== null) {
    const spec = m[1];
    if (!spec.startsWith('http://') && !spec.startsWith('https://')) {
      failures.push(`Bare module specifier "${spec}" in bundler-free runtime file ${rel}`);
    }
  }
}

const manifestPath = path.join(ROOT, 'manifest.json');
if (!fs.existsSync(manifestPath)) {
  failures.push('Missing manifest.json');
} else {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (!manifest.js || !fs.existsSync(path.join(ROOT, manifest.js))) {
    failures.push(`manifest.json entry missing: ${manifest.js}`);
  }
}

if (failures.length > 0) {
  console.error('[gate] FAILED:\n - ' + failures.join('\n - '));
  process.exit(1);
}
console.log(`[gate] PASSED: ST-Vertex-PayGo (${filesToScan.length} files) zero cross-repo coupling, zero removed legacy fallbacks, and bundler-free imports verified.`);
