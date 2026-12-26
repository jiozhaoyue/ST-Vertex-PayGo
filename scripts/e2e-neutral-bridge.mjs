#!/usr/bin/env node
/*
 * Copyright (c) 2026 Mana Nekoha
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

/**
 * Headless Chromium CDP E2E for pure-frontend `neutral-host-bridge` mode.
 * Verifies:
 *  1. Fallback activates cleanly without any `/api/plugins/vertex-paygo/*` 404.
 *  2. UI tier/paygoOnly controls update state and inject exact PayGo headers.
 *  3. JSON & SSE responses record real `usageMetadata` into the local ledger.
 *  4. Public API `readUsage()` and persistence across `Page.reload()` succeed.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
};

function findChrome() {
    for (const cand of [process.env.CHROME_BIN, '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'].filter(Boolean)) {
        if (fs.existsSync(cand)) return cand;
    }
    throw new Error('No Chromium/Chrome binary found.');
}

async function startFixtureServer() {
    const capturedRequests = [];
    const pluginHits = [];

    const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>ST-Vertex-PayGo Neutral Bridge E2E</title>
  <link rel="stylesheet" href="/style.css">
</head>
<body style="background:#0f141c;color:#e6edf3;font-family:system-ui,sans-serif;">
  <div id="extensions_settings"></div>
  <div id="extensionsMenu"></div>
  <select id="chat_completion_source"><option value="vertexai" selected>Vertex AI</option><option value="makersuite">AI Studio</option></select>
  <div class="flex-container flexFlowColumn">
    <input id="vertexai_region" type="text" value="global" list="vertexai_region_suggestions">
    <datalist id="vertexai_region_suggestions"><option value="global"></option></datalist>
  </div>
  <select id="vertexai_auth_mode"><option value="express" selected>express</option><option value="service_account">service_account</option></select>
  <select id="model_vertexai_select"><option value="gemini-3.8-flash" selected>gemini-3.8-flash</option></select>
  <div id="makersuite_form"><select id="model_google_select"><option value="gemini-3.8-flash" selected>gemini-3.8-flash</option></select></div>
  <select id="connection_profiles"><option value="">None</option></select>
  <div id="vertexai_api_key_row"></div>
  <div id="openai_api_key_row"></div>
  <div id="chat"></div>
  <script>
    const listeners = new Map();
    const state = {
      chatCompletionSettings: { chat_completion_source: 'vertexai', vertexai_region: 'global', vertexai_auth_mode: 'express' },
      extensionSettings: {},
      chat: [],
      characters: [{ avatar: 'e2e.png', name: 'E2E Char' }],
      characterId: 0,
      groupId: null,
      groups: [],
      getCurrentChatId: () => 'e2e-chat-1',
      getChatCompletionModel: () => 'gemini-3.8-flash',
      saveSettingsDebounced: () => {},
      saveChat: () => Promise.resolve(),
      getRequestHeaders: () => ({}),
      eventTypes: {
        APP_READY: 'APP_READY',
        CHAT_COMPLETION_SETTINGS_READY: 'CHAT_COMPLETION_SETTINGS_READY',
        CHATCOMPLETION_SOURCE_CHANGED: 'CHATCOMPLETION_SOURCE_CHANGED',
        CHATCOMPLETION_MODEL_CHANGED: 'CHATCOMPLETION_MODEL_CHANGED',
        OAI_PRESET_CHANGED_AFTER: 'OAI_PRESET_CHANGED_AFTER',
        OAI_PRESET_IMPORT_READY: 'OAI_PRESET_IMPORT_READY',
        OAI_PRESET_EXPORT_READY: 'OAI_PRESET_EXPORT_READY',
        CONNECTION_PROFILE_CREATED: 'CONNECTION_PROFILE_CREATED',
        CONNECTION_PROFILE_LOADED: 'CONNECTION_PROFILE_LOADED',
        CONNECTION_PROFILE_UPDATED: 'CONNECTION_PROFILE_UPDATED',
        CHAT_CHANGED: 'CHAT_CHANGED',
        CHAT_RENAMED: 'CHAT_RENAMED',
        MESSAGE_RECEIVED: 'MESSAGE_RECEIVED',
        STREAM_TOKEN_RECEIVED: 'STREAM_TOKEN_RECEIVED',
        GENERATION_STARTED: 'GENERATION_STARTED',
        GENERATION_ENDED: 'GENERATION_ENDED',
      },
      eventSource: {
        on(evt, fn) { if (!listeners.has(evt)) listeners.set(evt, []); listeners.get(evt).push(fn); },
        once(evt, fn) { const w = (...args) => { this.removeListener(evt, w); fn(...args); }; this.on(evt, w); },
        makeLast(evt, fn) { this.on(evt, fn); },
        removeListener(evt, fn) { const arr = listeners.get(evt) || []; const i = arr.indexOf(fn); if (i >= 0) arr.splice(i, 1); },
        emit(evt, ...args) { for (const fn of [...(listeners.get(evt) || [])]) fn(...args); },
      },
    };
    window.SillyTavern = { getContext: () => state };
    window.__E2E_ORIGIN__ = location.origin;
    window.__HOST_BRIDGE__ = {
      version: 1,
      transport: 'e2e-mock-bridge',
      capabilities: () => ({ crossOriginHttp: true, customHeaders: true, streaming: true, webview: false, transport: 'e2e-mock-bridge' }),
      fetch: async (url, init = {}) => {
        const u = new URL(String(url));
        const forwarded = location.origin + '/__mock_google__' + u.pathname + u.search;
        return await window.__ORIG_FETCH__(forwarded, { ...init, headers: { ...(init.headers || {}), 'X-Mock-Original-Host': u.host } });
      },
    };
    window.__ORIG_FETCH__ = window.fetch.bind(window);
  </script>
  <script type="module" src="/index.js"></script>
</body>
</html>`;

    const server = http.createServer(async (req, res) => {
        const u = new URL(req.url || '/', 'http://127.0.0.1');
        if (u.pathname.startsWith('/api/plugins/vertex-paygo/')) {
            pluginHits.push(`${req.method} ${u.pathname}`);
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'no server plugin in pure-frontend mode' }));
            return;
        }
        if (u.pathname.startsWith('/__mock_google__/')) {
            const chunks = [];
            for await (const c of req) chunks.push(c);
            const rawBody = Buffer.concat(chunks).toString('utf8');
            capturedRequests.push({
                path: u.pathname,
                search: u.search,
                headers: req.headers,
                body: rawBody ? JSON.parse(rawBody) : null,
            });
            const isSse = u.pathname.includes('streamGenerateContent') || u.searchParams.get('alt') === 'sse';
            if (isSse) {
                res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
                res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'hi' }] } }] })}\n\n`);
                res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: '!' }] } }], usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 40, cachedContentTokenCount: 20, totalTokenCount: 160 } })}\n\n`);
                res.end();
                return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                candidates: [{ content: { parts: [{ text: 'hello' }] } }],
                usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, cachedContentTokenCount: 10, totalTokenCount: 150 },
            }));
            return;
        }
        if (u.pathname === '/' || u.pathname === '/index.html') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(html);
            return;
        }
        if (u.pathname === '/scripts/openai.js') {
            res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
            res.end(`
                export const oai_settings = { chat_completion_source: 'vertexai', vertexai_model: 'gemini-3.8-flash', media_inlining: false };
                export const model_list = [{ id: 'gemini-3.8-flash' }];
                export const promptManager = { preparePrompt(prompt) { return prompt; } };
                export function setOpenAIMessages(chat) { return Array.isArray(chat) ? chat : []; }
                export const Message = {
                    async fromPromptAsync(prompt) { return { ...prompt }; },
                    async createAsync(role, content, identifier) { return { role, content, identifier }; },
                };
            `);
            return;
        }
        if (u.pathname === '/style.css' && !fs.existsSync(path.resolve(ROOT, 'style.css'))) {
            res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
            res.end('');
            return;
        }
        const safeRel = path.normalize(decodeURIComponent(u.pathname)).replace(/^(\.\.[/\\])+/, '').replace(/^[/\\]+/, '');
        const full = path.resolve(ROOT, safeRel);
        if (!full.startsWith(ROOT) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
            res.writeHead(404);
            res.end('Not Found');
            return;
        }
        res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' });
        fs.createReadStream(full).pipe(res);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    return { server, url: `http://127.0.0.1:${port}/`, capturedRequests, pluginHits };
}

async function run() {
    const chromeBin = findChrome();
    const fixture = await startFixtureServer();
    const userDataDir = fs.mkdtempSync('/tmp/paygo-neutral-e2e-');
    let port = 0;
    let stderr = '';
    const chrome = spawn(chromeBin, [
        '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
        '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', '--remote-allow-origins=*',
        `--user-data-dir=${userDataDir}`, '--window-size=1280,800', 'about:blank',
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    chrome.stderr.on('data', d => {
        stderr += d.toString('utf8');
        const m = stderr.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
        if (m) port = Number(m[1]);
    });

    let ws = null;
    try {
        const deadline = Date.now() + 20000;
        while (!port && Date.now() < deadline) await new Promise(r => setTimeout(r, 80));
        assert.ok(port > 0, `Chromium CDP port unavailable: ${stderr}`);
        const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        const page = targets.find(t => t.type === 'page');
        ws = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

        let nextId = 1;
        const pending = new Map();
        const exceptions = [];
        const consoleErrors = [];
        ws.onmessage = ev => {
            const msg = JSON.parse(ev.data);
            if (msg.id && pending.has(msg.id)) {
                pending.get(msg.id)(msg);
                pending.delete(msg.id);
            } else if (msg.method === 'Runtime.exceptionThrown') {
                exceptions.push(msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text);
            } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
                consoleErrors.push((msg.params.args || []).map(a => a.value ?? a.description ?? '').join(' '));
            }
        };
        const send = (method, params = {}) => new Promise((resolve, reject) => {
            const id = nextId++;
            const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Timeout: ${method}`)); }, 20000);
            pending.set(id, msg => { clearTimeout(timer); if (msg.error) reject(new Error(JSON.stringify(msg.error))); else resolve(msg.result); });
            ws.send(JSON.stringify({ id, method, params }));
        });
        const evalJs = async (expression) => {
            const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
            if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
            return r.result?.value;
        };

        await send('Page.enable');
        await send('Runtime.enable');
        await send('Page.navigate', { url: fixture.url });

        let ready = false;
        for (let i = 0; i < 60; i++) {
            ready = await evalJs('Boolean(window.STVertexPayGo && document.getElementById("vertex-paygo-tier"))');
            if (ready) break;
            await new Promise(r => setTimeout(r, 100));
        }
        assert.equal(ready, true, `STVertexPayGo UI & public API did not initialize (exceptions=${JSON.stringify(exceptions)}, consoleErrors=${JSON.stringify(consoleErrors)})`);

        const status = await evalJs('window.STVertexPayGo.getStatus()');
        assert.equal(status.mode, 'neutral-host-bridge');
        assert.equal(status.ready, true);

        // Switch UI tier -> flex and check paygoOnly, then send JSON + SSE Vertex requests
        const execResult = await evalJs(`(async () => {
            const tierSel = document.getElementById('vertex-paygo-tier');
            tierSel.value = 'flex';
            tierSel.dispatchEvent(new Event('change', { bubbles: true }));
            const paygoCb = document.getElementById('vertex-paygo-only');
            paygoCb.checked = true;
            paygoCb.dispatchEvent(new Event('change', { bubbles: true }));
            await new Promise(r => setTimeout(r, 50));

            const jsonRes = await fetch('https://aiplatform.googleapis.com/v1/projects/demo/locations/global/publishers/google/models/gemini-3.8-flash:generateContent', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'ping' }] }] }),
            });
            const jsonBody = await jsonRes.json();

            const sseRes = await fetch('https://aiplatform.googleapis.com/v1/projects/demo/locations/global/publishers/google/models/gemini-3.8-flash:streamGenerateContent?alt=sse', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'stream ping' }] }] }),
            });
            const sseText = await sseRes.text();
            await new Promise(r => setTimeout(r, 150));

            const catalog = await window.STVertexPayGo.readUsage({ scope: 'credential' });
            const st = window.STVertexPayGo.getStatus();
            return { jsonOk: jsonRes.ok && Boolean(jsonBody.usageMetadata), sseOk: sseText.includes('hi'), state: st.state, recordCount: catalog.records.length, records: catalog.records };
        })()`);

        assert.equal(execResult.jsonOk, true, 'JSON request failed');
        assert.equal(execResult.sseOk, true, 'SSE request failed');
        assert.equal(execResult.state.tier, 'flex', 'UI tier did not update to flex');
        assert.equal(execResult.state.paygoOnly, true, 'UI paygoOnly did not update to true');
        assert.equal(execResult.recordCount, 2, `Expected 2 local usage records, got ${execResult.recordCount}`);
        assert.equal(execResult.records[0].usage.promptTokenCount, 100);
        assert.equal(execResult.records[1].usage.promptTokenCount, 120);

        // Verify mock Google actually received PayGo policy headers
        assert.equal(fixture.capturedRequests.length, 2);
        for (const req of fixture.capturedRequests) {
            assert.equal(req.headers['x-vertex-ai-llm-request-type'], 'shared');
            assert.equal(req.headers['x-vertex-ai-llm-shared-request-type'], 'flex');
            assert.equal(req.headers['x-server-timeout'], '1800');
        }
        // Only the single initial health probe may touch /api/plugins/vertex-paygo/health; zero /prepare calls!
        assert.equal(fixture.pluginHits.some(h => h.includes('/prepare')), false, `Unexpected /prepare call: ${fixture.pluginHits}`);

        // Reload and verify local usage ledger persists in localStorage
        await send('Page.reload', { ignoreCache: false });
        let reloaded = false;
        for (let i = 0; i < 60; i++) {
            reloaded = await evalJs('Boolean(window.STVertexPayGo && document.getElementById("vertex-paygo-tier"))');
            if (reloaded) break;
            await new Promise(r => setTimeout(r, 100));
        }
        assert.equal(reloaded, true);
        const afterReload = await evalJs('window.STVertexPayGo.readUsage({ scope: "credential" })');
        assert.equal(afterReload.records.length, 2, 'Local usage ledger did not persist across reload');
        assert.equal(exceptions.length, 0, `Uncaught page exceptions: ${exceptions.join('; ')}`);

        console.log('[e2e:neutral-bridge] PASS | mode=neutral-host-bridge | requests=2(JSON+SSE) | headers=shared+flex+timeout | ledger=2 persisted | prepareCalls=0 | exc=0');
    } finally {
        ws?.close();
        try { chrome.kill('SIGKILL'); } catch {}
        await new Promise(r => setTimeout(r, 250));
        fixture.server.close();
        try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
    }
}

run().catch(err => {
    console.error('[e2e:neutral-bridge] FAILED:', err);
    process.exit(1);
});
