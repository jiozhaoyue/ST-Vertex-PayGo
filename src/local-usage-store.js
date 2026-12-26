/*
 * Copyright (c) 2026 Mana Nekoha
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

/**
 * Pure-frontend local usage ledger and client adapter for `neutral-host-bridge` mode.
 * Stores usage records strictly in browser storage so cost inspection, message cost
 * badges, and public API `readUsage()` work end-to-end with zero server plugin.
 */

import { CLIENT_VERSION, EXTENSION_ID, PROTOCOL_VERSION } from './constants.js';

export const LOCAL_USAGE_STORAGE_KEY = 'st-vertex-paygo:local-usage:v1';
const MAX_LOCAL_RECORDS = 1000;
const MAX_LOCAL_LOGS = 200;

function safeLoadRecords(storage, key) {
    try {
        const raw = storage?.getItem?.(key);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed.filter(r => r && typeof r === 'object' && typeof r.id === 'string') : [];
    } catch {
        return [];
    }
}

function safeSaveRecords(storage, key, records) {
    try {
        storage?.setItem?.(key, JSON.stringify(records));
    } catch {
        // Ignore quota / disabled storage errors; keep in-memory ledger live.
    }
}

function parseTimeMs(value) {
    if (value === undefined || value === null || value === '') return null;
    if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    const trimmed = String(value).trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) {
        const n = Number(trimmed);
        return Number.isFinite(n) ? n : null;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
}

export function extractGoogleUsageMetadata(payload) {
    const raw = payload?.usageMetadata ?? payload?.usage_metadata ?? null;
    if (!raw || typeof raw !== 'object') return null;
    const pick = (...keys) => {
        for (const k of keys) {
            const v = raw[k];
            if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return v;
        }
        return undefined;
    };
    const promptTokenCount = pick('promptTokenCount', 'prompt_token_count');
    const candidatesTokenCount = pick('candidatesTokenCount', 'candidates_token_count');
    const cachedContentTokenCount = pick('cachedContentTokenCount', 'cached_content_token_count');
    const thoughtsTokenCount = pick('thoughtsTokenCount', 'thoughts_token_count');
    const totalTokenCount = pick('totalTokenCount', 'total_token_count');
    if (
        promptTokenCount === undefined
        && candidatesTokenCount === undefined
        && cachedContentTokenCount === undefined
        && thoughtsTokenCount === undefined
        && totalTokenCount === undefined
    ) {
        return null;
    }
    return {
        ...(promptTokenCount !== undefined ? { promptTokenCount } : {}),
        ...(candidatesTokenCount !== undefined ? { candidatesTokenCount } : {}),
        ...(cachedContentTokenCount !== undefined ? { cachedContentTokenCount } : {}),
        ...(thoughtsTokenCount !== undefined ? { thoughtsTokenCount } : {}),
        ...(totalTokenCount !== undefined ? { totalTokenCount } : {}),
    };
}

export function createLocalUsageStore({
    storage = globalThis.localStorage ?? null,
    storageKey = LOCAL_USAGE_STORAGE_KEY,
    maxRecords = MAX_LOCAL_RECORDS,
    now = () => new Date().toISOString(),
} = {}) {
    let records = safeLoadRecords(storage, storageKey);
    const logs = [];
    let seq = 0;

    function persist() {
        if (records.length > maxRecords) {
            records = records.slice(records.length - maxRecords);
        }
        safeSaveRecords(storage, storageKey, records);
    }

    function nextId() {
        seq += 1;
        return `local-${Date.now().toString(36)}-${seq}`;
    }

    function recordPrepared(entry = {}) {
        const id = typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : nextId();
        const record = {
            id,
            chatId: entry.chatId ?? null,
            credentialId: entry.credentialId ?? 'bridge:neutral-host',
            credentialLabel: entry.credentialLabel ?? 'Neutral Host Bridge',
            requestOrigin: entry.requestOrigin ?? (entry.chatId ? 'chat' : 'background'),
            source: entry.source ?? null,
            model: String(entry.model ?? '').trim(),
            tier: entry.tier ?? 'standard',
            stream: Boolean(entry.stream),
            price: entry.price ?? null,
            ...(entry.cacheControl ? { cacheControl: entry.cacheControl } : {}),
            status: 'pending',
            usage: null,
            errorCode: null,
            createdAt: entry.createdAt ?? now(),
        };
        records.push(record);
        persist();
        return structuredClone(record);
    }

    function recordCompleted(id, patch = {}) {
        const idx = records.findIndex(r => r.id === id);
        if (idx === -1) return null;
        const current = records[idx];
        const next = {
            ...current,
            ...patch,
            id: current.id,
            status: patch.status ?? (patch.usage ? 'completed' : current.status),
            updatedAt: now(),
        };
        records[idx] = next;
        persist();
        return structuredClone(next);
    }

    function readUsage(chatIdOrOptions, options = {}) {
        const query = chatIdOrOptions && typeof chatIdOrOptions === 'object'
            ? { ...options, ...chatIdOrOptions }
            : { ...options, scope: 'chat', chatId: chatIdOrOptions };
        const scope = query.scope ?? 'chat';
        const fromMs = parseTimeMs(query.from);
        const toMs = parseTimeMs(query.to);
        const idSet = Array.isArray(query.ids) ? new Set(query.ids) : null;

        const filtered = records.filter(record => {
            if (scope === 'chat' && record.chatId !== query.chatId) return false;
            if (scope === 'credential' && query.credentialId && record.credentialId !== query.credentialId) return false;
            if (idSet && !idSet.has(record.id)) return false;
            const ts = parseTimeMs(record.createdAt);
            if (fromMs !== null && (ts === null || ts < fromMs)) return false;
            if (toMs !== null && (ts === null || ts > toMs)) return false;
            return true;
        });

        return { ok: true, records: filtered.map(r => structuredClone(r)), truncated: false };
    }

    function readUsageCatalog({ from, to } = {}) {
        const fromMs = parseTimeMs(from);
        const toMs = parseTimeMs(to);
        const convMap = new Map();
        const credMap = new Map();
        for (const record of records) {
            const ts = parseTimeMs(record.createdAt);
            if (fromMs !== null && (ts === null || ts < fromMs)) continue;
            if (toMs !== null && (ts === null || ts > toMs)) continue;
            if (record.chatId && !convMap.has(record.chatId)) {
                convMap.set(record.chatId, { chatId: record.chatId, lastUsedAt: record.createdAt });
            }
            const credId = record.credentialId || 'bridge:neutral-host';
            if (!credMap.has(credId)) {
                credMap.set(credId, {
                    credentialId: credId,
                    credentialLabel: record.credentialLabel || 'Neutral Host Bridge',
                    source: record.source,
                });
            }
        }
        return {
            ok: true,
            conversations: [...convMap.values()],
            credentials: [...credMap.values()],
        };
    }

    function writeLog(entry) {
        logs.push({ ts: now(), ...entry });
        if (logs.length > MAX_LOCAL_LOGS) logs.splice(0, logs.length - MAX_LOCAL_LOGS);
    }

    function readLogs() {
        return logs.map(l => JSON.stringify(l)).join('\n');
    }

    function clear() {
        records = [];
        persist();
    }

    return {
        recordPrepared,
        recordCompleted,
        readUsage,
        readUsageCatalog,
        writeLog,
        readLogs,
        clear,
    };
}

export function createNeutralClient({ store, bridgeTransport = 'neutral-host-bridge' } = {}) {
    if (!store) throw new TypeError('Local usage store is required.');
    return {
        mode: 'neutral-host-bridge',
        async checkHealth() {
            return {
                ok: true,
                pluginId: EXTENSION_ID,
                pluginVersion: `${CLIENT_VERSION} (bridge)`,
                protocolVersion: PROTOCOL_VERSION,
                transport: bridgeTransport,
                capabilities: {
                    clientLogging: true,
                    logs: true,
                    updater: false,
                    dataBackups: false,
                },
            };
        },
        async readUsage(chatIdOrOptions, options) {
            return store.readUsage(chatIdOrOptions, options);
        },
        async readUsageCatalog(options) {
            return store.readUsageCatalog(options);
        },
        async readSecretCatalog() {
            return { ok: true, legacy: false, entries: [] };
        },
        async writeClientLog(entry) {
            store.writeLog(entry);
        },
        async readLogs() {
            return store.readLogs();
        },
        async listDataBackups() {
            return { ok: true, entries: [], pending: null, nextCursor: null };
        },
    };
}

export function observeGoogleUsageResponse(response, { isStream = false, onUsage = () => {}, onError = () => {} } = {}) {
    if (!response) return response;
    if (!response.ok) {
        onError(`HTTP_${response.status || 0}`);
        return response;
    }
    if (!isStream) {
        if (typeof response.clone === 'function') {
            response.clone().json()
                .then(data => onUsage(extractGoogleUsageMetadata(data)))
                .catch(() => onUsage(null));
        }
        return response;
    }
    const body = response.body;
    if (!body || typeof body.tee !== 'function') {
        onUsage(null);
        return response;
    }
    const [clientStream, spyStream] = body.tee();
    const decoder = new TextDecoder();
    (async () => {
        const reader = spyStream.getReader();
        let buffer = '';
        let latestUsage = null;
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });
                const lines = buffer.split(/\r?\n/);
                buffer = lines.pop() || '';
                for (const line of lines) {
                    const trimmed = line.trim();
                    if (!trimmed.startsWith('data:')) continue;
                    const dataStr = trimmed.slice(5).trim();
                    if (!dataStr || dataStr === '[DONE]') continue;
                    try {
                        const parsed = JSON.parse(dataStr);
                        const usage = extractGoogleUsageMetadata(parsed);
                        if (usage) latestUsage = usage;
                    } catch { /* Ignore partial/non-JSON SSE frames. */ }
                }
            }
            onUsage(latestUsage);
        } catch {
            onError('UPSTREAM_RESPONSE_STREAM_FAILED');
        } finally {
            try { reader.releaseLock(); } catch { /* Already released. */ }
        }
    })();
    return new Response(clientStream, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
    });
}
