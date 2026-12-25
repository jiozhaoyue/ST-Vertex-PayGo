import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import {
    detectNeutralHostBridge,
    applyPayGoHeadersAndBody,
    signServiceAccountJwt,
    exchangeVertexAccessToken,
    createNeutralHostBridgeTransport,
} from '../src/host-bridge-adapter.js';
import { AI_STUDIO_SOURCE, CACHE_CONTROL, VERTEX_SOURCE } from '../src/constants.js';
import { createNeutralBridgeFetchWrapper, resolveRuntimeTransportFallback } from '../index.js';

async function generateTestServiceAccount() {
    const pair = await webcrypto.subtle.generateKey(
        {
            name: 'RSASSA-PKCS1-v1_5',
            modulusLength: 2048,
            publicExponent: new Uint8Array([1, 0, 1]),
            hash: 'SHA-256',
        },
        true,
        ['sign', 'verify'],
    );
    const pkcs8 = new Uint8Array(await webcrypto.subtle.exportKey('pkcs8', pair.privateKey));
    const b64 = Buffer.from(pkcs8).toString('base64').replace(/(.{64})/g, '$1\n');
    return {
        client_email: 'test@example.iam.gserviceaccount.com',
        private_key: `-----BEGIN PRIVATE KEY-----\n${b64}\n-----END PRIVATE KEY-----\n`,
    };
}

test('detectNeutralHostBridge probes generic capabilities without requiring webview', () => {
    assert.equal(detectNeutralHostBridge({}).available, false);
    assert.equal(
        detectNeutralHostBridge({
            __HOST_BRIDGE__: {
                capabilities: () => ({ crossOriginHttp: true, customHeaders: false, streaming: true, webview: false }),
                fetch: async () => new Response('ok'),
            },
        }).reason,
        'custom-headers-unavailable',
    );
    const ok = detectNeutralHostBridge({
        __HOST_BRIDGE__: {
            capabilities: () => ({ crossOriginHttp: true, customHeaders: true, streaming: true, webview: false }),
            fetch: async () => new Response('ok'),
        },
    });
    assert.equal(ok.available, true);
    assert.equal(ok.capabilities.webview, false);
});

test('applyPayGoHeadersAndBody injects Vertex headers and AI Studio body fields cleanly', () => {
    const v = applyPayGoHeadersAndBody(
        { 'X-User': '1' },
        { contents: [] },
        { source: VERTEX_SOURCE, tier: 'flex', payGoOnly: true, disableCacheWrite: true },
    );
    assert.equal(v.headers['X-User'], '1');
    assert.equal(v.headers['X-Vertex-AI-LLM-Request-Type'], 'shared');
    assert.equal(v.headers['X-Vertex-AI-LLM-Shared-Request-Type'], 'flex');
    assert.equal(v.headers['X-Server-Timeout'], '1800');
    assert.deepEqual(v.body.cache_control, { mode: 'off' });

    const a = applyPayGoHeadersAndBody(
        {},
        { serviceTier: 'standard' },
        { source: AI_STUDIO_SOURCE, tier: 'flex' },
    );
    assert.equal(a.body.serviceTier, undefined);
    assert.equal(a.body.service_tier, 'flex');
});

test('signServiceAccountJwt and exchangeVertexAccessToken work purely via WebCrypto + neutral bridge', async () => {
    const sa = await generateTestServiceAccount();
    const jwt = await signServiceAccountJwt(sa, { cryptoImpl: webcrypto, nowSec: 1000 });
    assert.equal(jwt.split('.').length, 3);

    const calls = [];
    const bridge = {
        fetch: async (url, init) => {
            calls.push({ url, init });
            return new Response(JSON.stringify({ access_token: 'tok_123', expires_in: 3600 }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
            });
        },
    };
    const token = await exchangeVertexAccessToken(sa, { bridge, cryptoImpl: webcrypto, nowSec: 1000 });
    assert.equal(token.accessToken, 'tok_123');
    assert.equal(token.expiresAtSec, 4600);
    assert.equal(calls.length, 1);

    const transport = createNeutralHostBridgeTransport({ bridge, cryptoImpl: webcrypto, nowSecFn: () => 1000 });
    await transport.send({
        url: 'https://aiplatform.googleapis.com/v1/test',
        serviceAccount: sa,
        policy: { source: VERTEX_SOURCE, tier: 'priority' },
        body: { contents: [] },
    });
    await transport.send({
        url: 'https://aiplatform.googleapis.com/v1/test',
        serviceAccount: sa,
        policy: { source: VERTEX_SOURCE, tier: 'priority' },
        body: { contents: [] },
    });
    // 1 token exchange (cached for 2nd call) + 2 API requests
    assert.equal(calls.length, 4);
    assert.equal(calls[2].init.headers.Authorization, 'Bearer tok_123');
    assert.equal(calls[2].init.headers['X-Vertex-AI-LLM-Shared-Request-Type'], 'priority');
});

test('resolveRuntimeTransportFallback keeps server mode when /api/plugins/vertex-paygo/health succeeds', async () => {
    const events = [];
    const result = await resolveRuntimeTransportFallback({
        serverClient: {
            checkHealth: async () => ({ ok: true, pluginVersion: '0.6.3' }),
        },
        host: {
            __HOST_BRIDGE__: {
                capabilities: () => ({ crossOriginHttp: true, customHeaders: true }),
                fetch: async () => new Response('ok'),
            },
        },
        logger: { event: (...args) => events.push(args) },
    });
    assert.equal(result.mode, 'server');
    assert.equal(result.health?.ok, true);
    assert.equal(result.neutralTransport, null);
    assert.equal(events.length, 0);
});

test('resolveRuntimeTransportFallback auto-falls back to neutral host bridge when health check fails', async () => {
    const events = [];
    const bridge = {
        capabilities: () => ({ crossOriginHttp: true, customHeaders: true, streaming: true, webview: false }),
        fetch: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    };
    const result = await resolveRuntimeTransportFallback({
        serverClient: {
            checkHealth: async () => {
                throw new Error('404 Not Found');
            },
        },
        host: { __HOST_BRIDGE__: bridge },
        logger: { event: (...args) => events.push(args) },
    });
    assert.equal(result.mode, 'neutral-host-bridge');
    assert.equal(result.bridgeProbe?.available, true);
    assert.equal(typeof result.neutralTransport?.send, 'function');
    assert.equal(events.some(([, name]) => name === 'transport.neutral_host_bridge_fallback'), true);
});

test('resolveRuntimeTransportFallback stays in server mode when health fails and no neutral bridge exists', async () => {
    const events = [];
    const result = await resolveRuntimeTransportFallback({
        serverClient: {
            checkHealth: async () => {
                throw new Error('ECONNREFUSED');
            },
        },
        host: {},
        logger: { event: (...args) => events.push(args) },
    });
    assert.equal(result.mode, 'server');
    assert.equal(result.bridgeProbe?.available, false);
    assert.equal(result.bridgeProbe?.reason, 'bridge-missing');
    assert.equal(result.neutralTransport, null);
    assert.equal(events.some(([, name]) => name === 'transport.neutral_host_bridge_unavailable'), true);
});

test('createNeutralBridgeFetchWrapper routes Google REST POST requests via neutral transport and passes others through', async () => {
    const bridgeCalls = [];
    const baseCalls = [];
    const neutralTransport = createNeutralHostBridgeTransport({
        bridge: {
            fetch: async (url, init) => {
                bridgeCalls.push({ url, init });
                return new Response(JSON.stringify({ ok: true }), { status: 200 });
            },
        },
    });
    const wrapped = createNeutralBridgeFetchWrapper({
        baseFetch: async (input, init) => {
            baseCalls.push({ input, init });
            return new Response('base-ok', { status: 200 });
        },
        neutralTransport,
        stateProvider: () => ({
            tier: 'flex',
            paygoOnly: true,
            cacheControl: CACHE_CONTROL.OFF,
        }),
        origin: 'http://localhost:8000',
    });

    await wrapped('https://us-central1-aiplatform.googleapis.com/v1/projects/p/locations/us-central1/publishers/google/models/gemini-2.5-pro:generateContent', {
        method: 'POST',
        headers: { Authorization: 'Bearer existing' },
        body: JSON.stringify({ contents: [] }),
    });
    assert.equal(bridgeCalls.length, 1);
    assert.equal(bridgeCalls[0].init.headers['X-Vertex-AI-LLM-Request-Type'], 'shared');
    assert.equal(bridgeCalls[0].init.headers['X-Vertex-AI-LLM-Shared-Request-Type'], 'flex');
    assert.equal(bridgeCalls[0].init.headers['X-Server-Timeout'], '1800');
    assert.deepEqual(JSON.parse(bridgeCalls[0].init.body).cache_control, { mode: 'off' });

    await wrapped('/api/settings/get', { method: 'POST', body: '{}' });
    assert.equal(baseCalls.length, 1);
    assert.equal(bridgeCalls.length, 1);
});
