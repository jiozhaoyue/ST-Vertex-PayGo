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
import { AI_STUDIO_SOURCE, VERTEX_SOURCE } from '../src/constants.js';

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
