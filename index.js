/*
 * Copyright (c) 2026 Mana Nekoha
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { createClientLogger, getSafeErrorContext } from './src/client-logger.js';
import { AI_STUDIO_SOURCE, CACHE_CONTROL, CLIENT_VERSION, PROTOCOL_VERSION, VERTEX_SOURCE } from './src/constants.js';
import { createNeutralHostBridgeTransport, detectNeutralHostBridge } from './src/host-bridge-adapter.js';
import { createLocalUsageStore, createNeutralClient, observeGoogleUsageResponse } from './src/local-usage-store.js';
import { createLocalizer } from './src/i18n.js';
import {
    MODEL_POLICY_REFRESH_INTERVAL_MS,
    refreshModelPolicyFromGitHub,
    restoreCachedModelPolicy,
} from './src/model-policy-updater.js';
import { installRequestTransport } from './src/request-transport.js';
import { createServerClient } from './src/server-client.js';
import { createPayGoUi } from './src/ui.js';
import { createOpenAiBridgeUi } from './src/openai-bridge-ui.js';
import { createCostContext } from './src/cost-context.js';
import { createCostUi } from './src/cost-ui.js';
import { createMessageCosts, getMessageCost } from './src/message-costs.js';
import { createMessageCostUi } from './src/message-cost-ui.js';
import { isTauriTavern, showTauriTavernNotice } from './src/tauritavern.js';
import { installGemini4HostCompatibility } from './src/gemini4-host.js';
import { createPublicApi, installPublicApi } from './src/public-api.js';

let initialized = false;
let controller = null;
let modelPolicyRefreshTimer = null;
let clientLogger = null;
let costUi = null;
let costContext = null;
let messageCosts = null;
let messageCostUi = null;
let openAiBridgeUi = null;
let gemini4Host = null;
let publicApi = null;
let uninstallPublicApi = null;
let neutralBridgeRuntime = null;

globalThis.vertexPayGoGemini4GenerateInterceptor = chat => gemini4Host?.captureMessages(chat);

function notify(kind, message) {
    const toaster = globalThis.toastr?.[kind];
    if (typeof toaster === 'function') {
        toaster.call(globalThis.toastr, message, 'Vertex AI PayGo', { preventDuplicates: true, timeOut: 10_000 });
    } else {
        console[kind === 'error' ? 'error' : 'warn'](`[Vertex PayGo] ${message}`);
    }
}

async function waitForVertexControls(timeoutMs = 10_000, localize = createLocalizer()) {
    if (document.getElementById('vertexai_region') && document.getElementById('model_vertexai_select')) {
        return;
    }

    await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
            observer.disconnect();
            reject(new Error(localize('vertex_paygo.error.controls_timeout')));
        }, timeoutMs);
        const observer = new MutationObserver(() => {
            if (document.getElementById('vertexai_region') && document.getElementById('model_vertexai_select')) {
                clearTimeout(timeout);
                observer.disconnect();
                resolve();
            }
        });
        observer.observe(document.documentElement, { childList: true, subtree: true });
    });
}

function resolveGoogleEndpointSource(url) {
    const host = String(url?.hostname || '').toLowerCase();
    if (host === 'aiplatform.googleapis.com' || host.endsWith('-aiplatform.googleapis.com') || host.endsWith('.aiplatform.googleapis.com')) {
        return VERTEX_SOURCE;
    }
    if (host === 'generativelanguage.googleapis.com') {
        return AI_STUDIO_SOURCE;
    }
    return null;
}

export async function resolveRuntimeTransportFallback({
    serverClient,
    host = globalThis,
    logger = null,
    createTransport = createNeutralHostBridgeTransport,
} = {}) {
    try {
        const health = await serverClient.checkHealth();
        return {
            mode: 'server',
            health,
            healthError: null,
            bridgeProbe: null,
            neutralTransport: null,
        };
    } catch (healthError) {
        const bridgeProbe = detectNeutralHostBridge(host);
        if (bridgeProbe.available) {
            const neutralTransport = createTransport({ bridge: bridgeProbe.bridge });
            logger?.event?.('info', 'transport.neutral_host_bridge_fallback', {
                phase: 'ready',
                reason: 'server_health_unavailable',
                capabilities: bridgeProbe.capabilities,
            });
            return {
                mode: 'neutral-host-bridge',
                health: null,
                healthError,
                bridgeProbe,
                neutralTransport,
            };
        }
        logger?.event?.('warn', 'transport.neutral_host_bridge_unavailable', {
            phase: 'unavailable',
            reason: bridgeProbe.reason,
            ...getSafeErrorContext(healthError),
        });
        return {
            mode: 'server',
            health: null,
            healthError,
            bridgeProbe,
            neutralTransport: null,
        };
    }
}

export function createNeutralBridgeFetchWrapper({
    baseFetch,
    neutralTransport,
    stateProvider,
    localUsageStore = null,
    captureUsageContext = () => null,
    getUsagePrice = () => null,
    onPrepared = null,
    onUsageRecorded = null,
    origin = globalThis.location?.origin ?? 'http://localhost',
} = {}) {
    if (typeof baseFetch !== 'function') {
        throw new TypeError('baseFetch is required.');
    }
    if (!neutralTransport || typeof neutralTransport.send !== 'function') {
        throw new TypeError('neutralTransport.send is required.');
    }
    return async function neutralBridgeFetch(input, init) {
        const rawUrl = typeof input === 'string' || input instanceof URL ? input : input?.url;
        let parsedUrl;
        try {
            parsedUrl = new URL(rawUrl, origin);
        } catch {
            return baseFetch.call(this, input, init);
        }
        const source = resolveGoogleEndpointSource(parsedUrl);
        const method = String(init?.method ?? input?.method ?? 'GET').toUpperCase();
        if (!source || method !== 'POST') {
            return baseFetch.call(this, input, init);
        }
        const rawBody = init?.body ?? (typeof input?.clone === 'function' ? await input.clone().text() : undefined);
        if (typeof rawBody !== 'string') {
            return baseFetch.call(this, input, init);
        }
        let parsedBody;
        try {
            parsedBody = JSON.parse(rawBody);
        } catch {
            return baseFetch.call(this, input, init);
        }
        const state = typeof stateProvider === 'function' ? (stateProvider() || {}) : {};
        const modelMatch = parsedUrl.pathname.match(/\/models\/([^:/]+)/);
        const model = String(parsedBody?.model || (modelMatch ? decodeURIComponent(modelMatch[1]) : '') || '');
        const isStream = /streamGenerateContent/i.test(parsedUrl.pathname)
            || parsedUrl.searchParams.get('alt') === 'sse'
            || Boolean(parsedBody?.stream);
        const usageChatId = captureUsageContext?.() ?? null;
        const usagePrice = getUsagePrice?.({ chat_completion_source: source, model }, state, {}) ?? null;
        const cacheControl = state.cacheControl === CACHE_CONTROL.OFF ? CACHE_CONTROL.OFF : CACHE_CONTROL.DEFAULT;
        const preparedRecord = localUsageStore?.recordPrepared?.({
            chatId: usageChatId,
            source,
            model,
            tier: state.tier || 'standard',
            stream: isStream,
            price: usagePrice,
            cacheControl,
        }) ?? null;
        if (preparedRecord) {
            try {
                onPrepared?.(Object.freeze({
                    usageId: preparedRecord.id,
                    usageChatId,
                    source,
                    model,
                    tier: state.tier || 'standard',
                    paygoOnly: source === VERTEX_SOURCE && Boolean(state.paygoOnly),
                    cacheControl,
                    stream: isStream,
                    nativeGemini4: false,
                    nativeGeminiApiVersion: null,
                    background: !usageChatId,
                }));
            } catch (err) {
                console.warn('[Vertex PayGo] Prepare observer failed.', err);
            }
        }
        let response;
        try {
            response = await neutralTransport.send({
                url: parsedUrl.toString(),
                method,
                headers: init?.headers ?? input?.headers ?? {},
                body: parsedBody,
                policy: {
                    source,
                    tier: state.tier || 'standard',
                    payGoOnly: source === VERTEX_SOURCE && Boolean(state.paygoOnly),
                    disableCacheWrite: state.cacheControl === CACHE_CONTROL.OFF,
                },
                signal: init?.signal ?? input?.signal,
            });
        } catch (error) {
            if (preparedRecord) {
                localUsageStore?.recordCompleted?.(preparedRecord.id, { status: 'failed', errorCode: 'NETWORK_ERROR' });
                onUsageRecorded?.();
            }
            throw error;
        }
        if (!preparedRecord || !localUsageStore) return response;
        return observeGoogleUsageResponse(response, {
            isStream,
            onUsage: usage => {
                localUsageStore.recordCompleted(preparedRecord.id, {
                    status: usage ? 'completed' : 'incomplete',
                    usage,
                    ...(usage ? {} : { errorCode: 'USAGE_METADATA_MISSING' }),
                });
                onUsageRecorded?.();
            },
            onError: errorCode => {
                localUsageStore.recordCompleted(preparedRecord.id, { status: 'failed', errorCode });
                onUsageRecorded?.();
            },
        });
    };
}

export async function init() {
    if (initialized) return;
    initialized = true;

    let resetFetchBridge = null;
    try {
        if (isTauriTavern()) {
            try {
                const { initTauriTavern } = await import('./src/tauri-runtime.js');
                controller = await initTauriTavern({
                    notifyError: message => notify('error', message),
                    notifyWarning: message => notify('warning', message),
                });
            } catch (error) {
                if (error?.code !== 'TAURI_CAPABILITIES_UNAVAILABLE') throw error;
                let context;
                try { context = globalThis.SillyTavern?.getContext?.(); } catch { /* Use native fallback dialog. */ }
                void showTauriTavernNotice({ context }).catch(error =>
                    console.error('[Vertex PayGo] Could not display the compatibility notice.', error));
            }
            return;
        }
        const baseFetch = typeof globalThis.fetch === 'function'
            ? globalThis.fetch.bind(globalThis)
            : null;
        let activeFetch = baseFetch;
        if (baseFetch) {
            globalThis.fetch = function vertexPayGoFetchBridge(input, init) {
                return activeFetch.call(this, input, init);
            };
            resetFetchBridge = () => {
                activeFetch = baseFetch;
            };
        }
        const context = globalThis.SillyTavern?.getContext?.();
        const localize = createLocalizer(
            typeof context?.translate === 'function'
                ? (fallback, key) => context.translate(fallback, key)
                : undefined,
        );
        if (!context) {
            throw new Error(localize('vertex_paygo.error.context_unavailable'));
        }
        const serverClient = createServerClient({
            fetchImpl: baseFetch ?? globalThis.fetch?.bind(globalThis),
            getRequestHeaders: context.getRequestHeaders,
        });
        clientLogger = createClientLogger({
            sendEntry: entry => serverClient.writeClientLog(entry),
            clientVersion: CLIENT_VERSION,
            protocolVersion: PROTOCOL_VERSION,
            deliveryEnabled: false,
        });
        clientLogger.event('info', 'extension.init_started', { phase: 'started' });
        const runtimeFallbackPromise = resolveRuntimeTransportFallback({
            serverClient,
            host: globalThis,
            logger: clientLogger,
        });

        const restoredPolicy = restoreCachedModelPolicy({ logger: clientLogger });
        clientLogger.event('info', 'policy.restore_completed', {
            phase: restoredPolicy.applied
                ? (restoredPolicy.changed ? 'cache_changed' : 'cache_unchanged')
                : 'bundled',
            ...getSafeErrorContext(restoredPolicy.error),
        });
        await waitForVertexControls(10_000, localize);
        const runtimeFallback = await runtimeFallbackPromise;
        neutralBridgeRuntime = runtimeFallback.mode === 'neutral-host-bridge' ? runtimeFallback : null;
        const localUsageStore = neutralBridgeRuntime ? createLocalUsageStore() : null;
        const activeClient = neutralBridgeRuntime
            ? createNeutralClient({
                store: localUsageStore,
                bridgeTransport: neutralBridgeRuntime.bridgeProbe?.capabilities?.transport || 'neutral-host-bridge',
            })
            : serverClient;
        if (neutralBridgeRuntime) {
            neutralBridgeRuntime.localUsageStore = localUsageStore;
            neutralBridgeRuntime.client = activeClient;
        }
        gemini4Host = await installGemini4HostCompatibility({ context });

        costContext = createCostContext({ getContext: () => globalThis.SillyTavern.getContext() });
        controller = createPayGoUi({
            context,
            serverClient: activeClient,
            notifyError: message => notify('error', message),
            notifyWarning: message => notify('warning', message),
            logger: clientLogger,
            localize,
            getMessageCostRecentCount: costContext.getMessageCostRecentCount,
            setMessageCostRecentCount(value) {
                costContext.setMessageCostRecentCount(value);
                messageCostUi?.render();
            },
            getMessageCostPlacement: costContext.getMessageCostPlacement,
            setMessageCostPlacement(value) {
                costContext.setMessageCostPlacement(value);
                messageCostUi?.render();
            },
        });
        openAiBridgeUi = neutralBridgeRuntime ? null : createOpenAiBridgeUi({ context, serverClient, localize });

        messageCostUi = createMessageCostUi({
            getContext: () => globalThis.SillyTavern.getContext(),
            getMessageCost,
            getPrices: costContext.getPrices,
            getPlacement: costContext.getMessageCostPlacement,
            getRecentCount: costContext.getMessageCostRecentCount,
            localize,
            onOpen: () => void messageCosts?.refresh({ retry: true }),
        });
        messageCosts = createMessageCosts({
            getContext: () => globalThis.SillyTavern.getContext(),
            getChatId: costContext.getChatId,
            serverClient: activeClient,
            onChange: () => messageCostUi.render(),
        });
        messageCostUi.render();
        costUi = createCostUi({
            context,
            serverClient: activeClient,
            getChatId: costContext.getChatId,
            listConversations: costContext.listConversations,
            getPrices: costContext.getPrices,
            getPriceInfo: costContext.getPriceInfo,
            setPrice: costContext.setPrice,
            resetPrice: costContext.resetPrice,
            refreshCatalog: () => refreshModelPolicy(),
            getCurrentPricingKey: () => {
                const current = globalThis.SillyTavern.getContext();
                return {
                    source: current.chatCompletionSettings?.chat_completion_source,
                    model: current.getChatCompletionModel?.(),
                    tier: controller.getState().tier,
                };
            },
        });

        publicApi = createPublicApi({
            mode: neutralBridgeRuntime ? 'neutral-host-bridge' : 'server',
            getState: controller.getState,
            serverClient: activeClient,
            usageReader: activeClient,
            messageCosts,
            getVertexDefaults: () => globalThis.SillyTavern?.getContext?.()?.chatCompletionSettings ?? context.chatCompletionSettings,
            captureUsageContext: costContext.captureUsageContext,
            getUsagePrice: costContext.getUsagePrice,
            localize,
        });

        if (neutralBridgeRuntime?.neutralTransport && baseFetch) {
            // Pure-frontend neutral-host-bridge mode: bypass server-plugin /prepare hook completely
            // and enforce PayGo policy + local usage ledger directly around the neutral bridge fetch.
            activeFetch = createNeutralBridgeFetchWrapper({
                baseFetch,
                neutralTransport: neutralBridgeRuntime.neutralTransport,
                stateProvider: controller.getState,
                localUsageStore,
                captureUsageContext: costContext.captureUsageContext,
                getUsagePrice: costContext.getUsagePrice,
                onPrepared: publicApi.emitPrepared,
                onUsageRecorded: () => void messageCosts?.refresh({ retry: true }),
                origin: globalThis.location.origin,
            });
        } else {
            const transportTarget = baseFetch
                ? { location: globalThis.location, fetch: baseFetch, SillyTavern: globalThis.SillyTavern }
                : globalThis;
            const requestHook = installRequestTransport({
                context,
                stateProvider: controller.getState,
                serverClient,
                origin: globalThis.location.origin,
                target: transportTarget,
                notifyError: message => notify('error', message),
                notifyWarning: message => notify('warning', message),
                logger: clientLogger,
                localize,
                captureUsageContext: costContext.captureUsageContext,
                getUsagePrice: costContext.getUsagePrice,
                messageCosts,
                onPrepared: publicApi.emitPrepared,
            });
            if (baseFetch) {
                activeFetch = transportTarget.fetch;
            }

            const eventName = context.eventTypes.CHAT_COMPLETION_SETTINGS_READY;
            if (typeof context.eventSource.makeLast === 'function') {
                context.eventSource.makeLast(eventName, requestHook);
            } else {
                context.eventSource.on(eventName, requestHook);
            }
        }

        uninstallPublicApi = installPublicApi(globalThis, publicApi.api);

        const refreshModelPolicy = async () => {
            clientLogger?.event('info', 'policy.refresh_started', { phase: 'started' });
            try {
                const result = await refreshModelPolicyFromGitHub({ logger: clientLogger });
                if (result.changed) controller?.onModelPolicyChanged();
                clientLogger?.event(result.applied ? 'info' : 'warn', result.applied
                    ? 'policy.refresh_completed'
                    : 'policy.refresh_failed', {
                    phase: result.applied ? (result.changed ? 'changed' : 'unchanged') : 'failed',
                    ...getSafeErrorContext(result.error),
                });
                return result;
            } catch (error) {
                clientLogger?.event('error', 'policy.refresh_failed', {
                    phase: 'failed',
                    ...getSafeErrorContext(error),
                });
                console.warn('[Vertex PayGo] Could not apply the refreshed model policy.', error);
                return { applied: false, error };
            }
        };
        void refreshModelPolicy();
        modelPolicyRefreshTimer ??= setInterval(refreshModelPolicy, MODEL_POLICY_REFRESH_INTERVAL_MS);
        clientLogger.event('info', 'extension.init_ready', { phase: 'ready' });
    } catch (error) {
        resetFetchBridge?.();
        uninstallPublicApi?.();
        uninstallPublicApi = null;
        neutralBridgeRuntime = null;
        publicApi?.destroy();
        publicApi = null;
        gemini4Host?.cleanup();
        gemini4Host = null;
        messageCosts?.destroy();
        openAiBridgeUi?.destroy();
        openAiBridgeUi = null;
        messageCostUi?.destroy();
        costUi?.destroy();
        costContext?.destroy();
        initialized = false;
        if (modelPolicyRefreshTimer !== null) {
            clearInterval(modelPolicyRefreshTimer);
            modelPolicyRefreshTimer = null;
        }
        clientLogger?.event('error', 'extension.init_failed', {
            phase: 'failed',
            ...getSafeErrorContext(error),
        });
        console.error('[Vertex PayGo] Extension initialization failed.', error);
        notify('error', error instanceof Error ? error.message : String(error));
    }
}

export function getControllerForDebug() {
    return controller;
}

export function getNeutralBridgeRuntimeForDebug() {
    return neutralBridgeRuntime;
}

export function bootstrapExtension({
    documentRef = globalThis.document,
    activate = init,
    logger = console,
} = {}) {
    if (!documentRef || typeof activate !== 'function') return false;

    const run = () => {
        Promise.resolve()
            .then(activate)
            .catch(error => logger.error('[Vertex PayGo] Extension bootstrap failed.', error));
    };

    if (documentRef.readyState === 'loading') {
        documentRef.addEventListener('DOMContentLoaded', run, { once: true });
    } else {
        run();
    }
    return true;
}

bootstrapExtension();
