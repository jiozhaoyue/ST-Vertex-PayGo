/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

/**
 * Neutral `window.__HOST_BRIDGE__` capability adapter.
 *
 * Strictly host-agnostic: probes only generic capability flags on
 * `globalThis.__HOST_BRIDGE__` (`crossOriginHttp`, `customHeaders`, `streaming`).
 * Never requires `webview` because official Vertex AI / AI Studio APIs are
 * pure HTTP REST + SSE endpoints, and service account OAuth tokens are signed
 * locally using standard WebCrypto (`RSASSA-PKCS1-v1_5` / SHA-256).
 */

import { AI_STUDIO_SOURCE, VERTEX_SOURCE } from './constants.js';

export const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const VERTEX_OAUTH_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
const DEFAULT_TOKEN_BUFFER_SEC = 300;
const FLEX_SERVER_TIMEOUT_HEADER = '1800';

/**
 * Detect whether the current runtime exposes a neutral cross-origin HTTP bridge
 * capable of sending custom request headers.
 *
 * @param {object} [host=globalThis]
 */
export function detectNeutralHostBridge(host = globalThis) {
    const bridge = host?.__HOST_BRIDGE__;
    if (!bridge || typeof bridge !== 'object') {
        return { available: false, bridge: null, capabilities: null, reason: 'bridge-missing' };
    }
    if (typeof bridge.fetch !== 'function') {
        return { available: false, bridge: null, capabilities: null, reason: 'fetch-missing' };
    }
    let capabilities = null;
    try {
        capabilities = typeof bridge.capabilities === 'function' ? bridge.capabilities() : null;
    } catch {
        return { available: false, bridge: null, capabilities: null, reason: 'capabilities-error' };
    }
    if (!capabilities || capabilities.crossOriginHttp !== true) {
        return { available: false, bridge, capabilities, reason: 'cross-origin-http-unavailable' };
    }
    if (capabilities.customHeaders !== true) {
        return { available: false, bridge, capabilities, reason: 'custom-headers-unavailable' };
    }
    return { available: true, bridge, capabilities, reason: 'ok' };
}

/**
 * Apply PayGo headers and body policies without altering unrelated user fields.
 *
 * @param {Record<string, string>|Headers} [headers]
 * @param {Record<string, unknown>} [body]
 * @param {{ source?: string, tier?: string, payGoOnly?: boolean, disableCacheWrite?: boolean }} [policy]
 */
export function applyPayGoHeadersAndBody(headers = {}, body = {}, policy = {}) {
    const nextHeaders = {};
    if (headers && typeof headers.entries === 'function') {
        for (const [k, v] of headers.entries()) nextHeaders[k] = v;
    } else if (headers && typeof headers === 'object') {
        Object.assign(nextHeaders, headers);
    }

    const nextBody = body && typeof body === 'object' && !Array.isArray(body) ? { ...body } : {};
    const source = String(policy.source || '').trim().toLowerCase();
    const tier = String(policy.tier || 'standard').trim().toLowerCase();

    if (source === VERTEX_SOURCE) {
        if (policy.payGoOnly) {
            nextHeaders['X-Vertex-AI-LLM-Request-Type'] = 'shared';
        }
        if (tier === 'flex') {
            nextHeaders['X-Vertex-AI-LLM-Shared-Request-Type'] = 'flex';
            nextHeaders['X-Server-Timeout'] = FLEX_SERVER_TIMEOUT_HEADER;
        } else if (tier === 'priority') {
            nextHeaders['X-Vertex-AI-LLM-Shared-Request-Type'] = 'priority';
        }
    } else if (source === AI_STUDIO_SOURCE) {
        delete nextBody.serviceTier;
        if (tier === 'flex') {
            nextBody.service_tier = 'flex';
        }
    }

    if (policy.disableCacheWrite) {
        delete nextBody.cacheControl;
        nextBody.cache_control = { mode: 'off' };
    }

    return { headers: nextHeaders, body: nextBody };
}

function base64UrlEncode(input) {
    const bytes = input instanceof Uint8Array
        ? input
        : new TextEncoder().encode(String(input));
    let binary = '';
    for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function pemToArrayBuffer(pem) {
    const cleaned = String(pem || '')
        .replace(/-----BEGIN [A-Z ]+-----/g, '')
        .replace(/-----END [A-Z ]+-----/g, '')
        .replace(/\s+/g, '');
    const binary = atob(cleaned);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes.buffer;
}

/**
 * Sign a Google Cloud service account OAuth2 JWT assertion using native WebCrypto.
 *
 * @param {{ client_email: string, private_key: string, token_uri?: string }} serviceAccount
 * @param {{ scope?: string, cryptoImpl?: Crypto, nowSec?: number }} [options]
 */
export async function signServiceAccountJwt(serviceAccount, options = {}) {
    if (!serviceAccount?.client_email || !serviceAccount?.private_key) {
        throw new TypeError('Service account client_email and private_key are required.');
    }
    const cryptoImpl = options.cryptoImpl || globalThis.crypto;
    if (!cryptoImpl?.subtle) {
        throw new Error('WebCrypto SubtleCrypto is unavailable in this environment.');
    }
    const nowSec = typeof options.nowSec === 'number' ? options.nowSec : Math.floor(Date.now() / 1000);
    const scope = options.scope || VERTEX_OAUTH_SCOPE;
    const aud = serviceAccount.token_uri || OAUTH_TOKEN_URL;

    const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = base64UrlEncode(JSON.stringify({
        iss: serviceAccount.client_email,
        scope,
        aud,
        iat: nowSec,
        exp: nowSec + 3600,
    }));
    const signingInput = `${header}.${claims}`;

    const keyData = pemToArrayBuffer(serviceAccount.private_key);
    const privateKey = await cryptoImpl.subtle.importKey(
        'pkcs8',
        keyData,
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['sign'],
    );
    const signature = await cryptoImpl.subtle.sign(
        'RSASSA-PKCS1-v1_5',
        privateKey,
        new TextEncoder().encode(signingInput),
    );
    return `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;
}

/**
 * Exchange a signed service account JWT for an OAuth access token via neutral bridge.
 */
export async function exchangeVertexAccessToken(serviceAccount, options = {}) {
    const bridge = options.bridge;
    if (!bridge || typeof bridge.fetch !== 'function') {
        throw new TypeError('A neutral bridge fetch implementation is required.');
    }
    const tokenUrl = serviceAccount?.token_uri || OAUTH_TOKEN_URL;
    const assertion = await signServiceAccountJwt(serviceAccount, options);
    const formBody = new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
    }).toString();

    const response = await bridge.fetch(tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: formBody,
        signal: options.signal,
    });
    if (!response?.ok) {
        const text = await response?.text?.().catch(() => '');
        throw new Error(`OAuth token exchange failed (${response?.status ?? 0}): ${text.slice(0, 200)}`);
    }
    const data = await response.json();
    if (!data?.access_token) {
        throw new Error('OAuth token response did not include access_token.');
    }
    const nowSec = typeof options.nowSec === 'number' ? options.nowSec : Math.floor(Date.now() / 1000);
    return {
        accessToken: data.access_token,
        expiresAtSec: nowSec + (Number(data.expires_in) || 3600),
    };
}

/**
 * Create a pure-frontend transport backed strictly by the neutral host bridge.
 */
export function createNeutralHostBridgeTransport({
    bridge,
    cryptoImpl = globalThis.crypto,
    nowSecFn = () => Math.floor(Date.now() / 1000),
} = {}) {
    if (!bridge || typeof bridge.fetch !== 'function') {
        throw new TypeError('Neutral host bridge with fetch() is required.');
    }
    const tokenCache = new Map();

    async function getAccessToken(serviceAccount, { signal } = {}) {
        const cacheKey = `${serviceAccount?.client_email || ''}|${serviceAccount?.token_uri || OAUTH_TOKEN_URL}`;
        const cached = tokenCache.get(cacheKey);
        const nowSec = nowSecFn();
        if (cached && cached.expiresAtSec - DEFAULT_TOKEN_BUFFER_SEC > nowSec) {
            return cached.accessToken;
        }
        const exchanged = await exchangeVertexAccessToken(serviceAccount, {
            bridge,
            cryptoImpl,
            nowSec,
            signal,
        });
        tokenCache.set(cacheKey, exchanged);
        return exchanged.accessToken;
    }

    async function send({ url, method = 'POST', headers = {}, body = {}, policy = {}, serviceAccount = null, signal } = {}) {
        const applied = applyPayGoHeadersAndBody(headers, body, policy);
        if (serviceAccount) {
            const accessToken = await getAccessToken(serviceAccount, { signal });
            applied.headers.Authorization = `Bearer ${accessToken}`;
        }
        if (!applied.headers['Content-Type'] && !applied.headers['content-type']) {
            applied.headers['Content-Type'] = 'application/json';
        }
        return bridge.fetch(url, {
            method,
            headers: applied.headers,
            body: method.toUpperCase() === 'GET' ? undefined : JSON.stringify(applied.body),
            signal,
        });
    }

    return {
        getAccessToken,
        send,
        clearTokenCache: () => tokenCache.clear(),
    };
}
