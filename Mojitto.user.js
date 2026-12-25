// ==UserScript==
// @name         Mojitto
// @namespace    local.mojitto
// @version      0.11.0
// @description  入力欄に翻訳候補を表示するMojitto。
// @match        *://*/*
// @run-at       document-idle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_unregisterMenuCommand
// ==/UserScript==

(() => {
    "use strict";

    /**
     * Chrome Local AI Translation Provider
     *
     * WHY:
     * TranslationPluginとChrome固有APIを分離する。
     * 将来、別のAIモデルにも差し替えられるようにする。
     */
    function createChromeLocalTranslatorProvider(options = {}) {
        const config = {
            sourceLanguage: null, // null = 自動判定
            ...options,
        };

        let detector = null;
        const translators = new Map();

        async function detectLanguage(text) {
            if (config.sourceLanguage) return config.sourceLanguage;

            if (!("LanguageDetector" in self)) {
                throw new Error("LanguageDetector API unavailable");
            }

            if (!detector) {
                const availability = await LanguageDetector.availability();
                if (availability === "unavailable") {
                    throw new Error("Language detection unavailable");
                }
                detector = await LanguageDetector.create();
            }

            const results = await detector.detect(text);
            if (!results ? .length) throw new Error("Language detection failed");
            return results[0].detectedLanguage;
        }

        async function getTranslator(source, target) {
            const key = `${source}:${target}`;
            if (translators.has(key)) return translators.get(key);

            const availability = await Translator.availability({
                sourceLanguage: source,
                targetLanguage: target,
            });
            if (availability === "unavailable") {
                throw new Error(`Translation unavailable: ${source} -> ${target}`);
            }

            const translator = await Translator.create({
                sourceLanguage: source,
                targetLanguage: target,
                monitor(monitor) {
                    monitor.addEventListener("downloadprogress", event => {
                        console.info("[LocalAI] Model download:", Math.round(event.loaded * 100) + "%");
                    });
                },
            });

            translators.set(key, translator);
            return translator;
        }

        const translate = async function translate(text) {
            if (!text ? .trim()) {
                return {
                    translated: "",
                    sourceLanguage: null,
                    targetLanguage: null
                };
            }

            const sourceLanguage = await detectLanguage(text);
            const normalizedSource = sourceLanguage.toLowerCase().split("-")[0];

            // 日本語なら英語、英語なら日本語。それ以外は翻訳せず検出言語のみ返す。
            const targetLanguage =
                normalizedSource === "ja" ? "en" :
                normalizedSource === "en" ? "ja" : null;

            if (!targetLanguage) {
                return {
                    translated: text,
                    sourceLanguage,
                    targetLanguage: null
                };
            }

            const translator = await getTranslator(normalizedSource, targetLanguage);
            const translated = await translator.translate(text);
            return {
                translated,
                sourceLanguage,
                targetLanguage
            };
        };

        translate.between = async function between(text, source, target, onChunk = () => {}) {
            const translator = await getTranslator(source, target);
            if (typeof translator.translateStreaming === "function") {
                let output = "";
                const stream = translator.translateStreaming(String(text || ""));
                for await (const chunk of stream) {
                    output += String(chunk ? ? "");
                    onChunk(output);
                }
                return output;
            }
            return await translator.translate(String(text || ""));
        };

        return translate;
    }

    // ============================================================
    // 01. CONFIGURATION
    // ============================================================

    /**
     * WHY:
     * 利用者が変更する値を一か所に集めることで、機能の実装部分を
     * 編集せずに挙動を調整できるようにする。
     *
     * NOTE:
     * debug を false にすると、通常利用時のログ出力を抑制できる。
     */
    const CONFIG = {
        debug: true,

        // 入力中のライブ翻訳を初期状態で有効にする。
        liveTranslation: {
            enabled: true,
            debounceMs: 700
        },

        discovery: {
            // ページ内の一般的なテキスト入力要素を対象にする。
            includeInputTypes: [
                "text", "search", "email", "url", "tel"
            ],

            // パスワードなど機密性が高い入力欄は初期状態では対象外。
            // 必要になった場合も、個別の安全設計を追加してから対応する。
            includePassword: false,

            // open Shadow DOM の内部も探索する。
            scanOpenShadowRoots: true
        },

        toolbar: {
            enabled: true,
            // 入力欄の上側に表示する。上側に十分な空間がなければ下側へ移動。
            offset: 8,
            // 画面端からツールバーがはみ出さないための余白。
            viewportPadding: 8
        },

        plugins: {
            translation: true
        },

        // MVPでは翻訳サービスを内蔵しない。
        // 後からこの関数に翻訳APIやローカル翻訳モデルを接続する。
        //        translationProvider: null
        translationProvider: createChromeLocalTranslatorProvider({
            sourceLanguage: null
        }),
    };


    // ============================================================
    // 01.5 SITE ACTIVATION
    // ============================================================

    // 有効化したサイトのoriginだけを保存。入力本文は保存しない。
    // Tampermonkey storageを使い、サイトごとの設定を複数サイト間で共有する。
    const SITE_STORAGE_KEY = "mojitto.enabledOrigins";

    const SiteActivation = {
        getCurrentOrigin() {
            return window.location.origin;
        },
        getEnabledOrigins() {
            try {
                const value = typeof GM_getValue === "function" ?
                    GM_getValue(SITE_STORAGE_KEY, []) :
                    JSON.parse(localStorage.getItem(SITE_STORAGE_KEY) || "[]");
                return Array.isArray(value) ? value.filter(v => typeof v === "string") : [];
            } catch (error) {
                console.warn("[Mojitto] サイト設定を読み込めませんでした。", error);
                return [];
            }
        },
        isEnabled() {
            return this.getEnabledOrigins().includes(this.getCurrentOrigin());
        },
        setCurrentSiteEnabled(enabled) {
            const origins = new Set(this.getEnabledOrigins());
            if (enabled) origins.add(this.getCurrentOrigin());
            else origins.delete(this.getCurrentOrigin());
            try {
                const value = [...origins];
                if (typeof GM_setValue === "function") GM_setValue(SITE_STORAGE_KEY, value);
                else localStorage.setItem(SITE_STORAGE_KEY, JSON.stringify(value));
                return true;
            } catch (error) {
                console.warn("[Mojitto] サイト設定を保存できませんでした。", error);
                return false;
            }
        },
        enableCurrentSite() {
            return this.setCurrentSiteEnabled(true);
        },
        disableCurrentSite() {
            return this.setCurrentSiteEnabled(false);
        }
    };

    // 02. LOGGER
    // ============================================================

    /**
     * WHY:
     * ログ出力を一元管理すると、デバッグのON/OFFや出力形式の変更を
     * 一か所で行える。入力本文そのものは機密情報を含む可能性があるため、
     * 原則としてログに出さない。
     */
    const Logger = {
        _write(level, message, data) {
            if (!CONFIG.debug && level === "debug") return;
            const prefix = `[Mojitto][${level.toUpperCase()}]`;
            if (data === undefined) {
                console[level === "debug" ? "log" : level](prefix, message);
            } else {
                console[level === "debug" ? "log" : level](prefix, message, data);
            }
        },
        debug(message, data) {
            this._write("debug", message, data);
        },
        info(message, data) {
            this._write("info", message, data);
        },
        warn(message, data) {
            this._write("warn", message, data);
        },
        error(message, data) {
            this._write("error", message, data);
        }
    };

    // ============================================================
    // 03. UTILITIES
    // ============================================================

    const Utils = {
        isElement(value) {
            return value instanceof Element;
        },

        isVisible(element) {
            if (!element || !element.isConnected) return false;
            const style = getComputedStyle(element);
            if (style.display === "none" || style.visibility === "hidden") return false;
            const rect = element.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0;
        },

        isDisabled(element) {
            return Boolean(element.disabled || element.readOnly ||
                element.getAttribute("aria-disabled") === "true");
        },

        /**
         * WHY:
         * contenteditable は属性値が true でも、祖先側の状態や
         * 実際の編集可否によって扱いが変わる場合がある。
         * isContentEditable を利用してブラウザの判定を優先する。
         */
        isContentEditable(element) {
            return element instanceof HTMLElement && element.isContentEditable;
        },

        clamp(value, min, max) {
            return Math.min(Math.max(value, min), max);
        }
    };

    // ============================================================
    // 04. EVENT BUS
    // ============================================================

    /**
     * WHY:
     * Input Manager と各 Plugin が直接依存し合うと、機能追加のたびに
     * 既存コードの変更が必要になりやすい。
     * EventBus を介して通知することで、機能同士を疎結合に保つ。
     */
    class EventBus {
        constructor() {
            this.listeners = new Map();
        }

        on(eventName, callback) {
            if (!this.listeners.has(eventName)) {
                this.listeners.set(eventName, new Set());
            }
            this.listeners.get(eventName).add(callback);

            // 購読解除用関数を返す。Plugin破棄時の後始末に利用する。
            return () => this.off(eventName, callback);
        }

        off(eventName, callback) {
            this.listeners.get(eventName) ? .delete(callback);
        }

        emit(eventName, payload) {
            for (const callback of this.listeners.get(eventName) || []) {
                try {
                    callback(payload);
                } catch (error) {
                    Logger.error(`イベント処理に失敗: ${eventName}`, error);
                }
            }
        }
    }

    const eventBus = new EventBus();

    // ============================================================
    // 05. INPUT ADAPTERS
    // ============================================================

    /**
     * WHY:
     * input / textarea / contenteditable では値の取得・更新方法が異なる。
     * その違いを Adapter に閉じ込めることで、Plugin側は要素の種類を
     * 意識せず共通APIを利用できる。
     */
    class BaseAdapter {
        constructor(element) {
            this.element = element;
            this.kind = "unknown";
        }

        getValue() {
            return "";
        }
        setValue(_value) {
            return false;
        }
        getSelection() {
            return null;
        }
        setSelection(_start, _end) {
            return false;
        }

        focus() {
            this.element.focus();
        }

        isEditable() {
            return this.element.isConnected && !Utils.isDisabled(this.element);
        }

        getInfo() {
            return {
                kind: this.kind,
                tagName: this.element.tagName ? .toLowerCase() || "unknown",
                id: this.element.id || "",
                name: this.element.getAttribute ? .("name") || ""
            };
        }

        destroy() {}
    }

    class NativeInputAdapter extends BaseAdapter {
        constructor(element) {
            super(element);
            this.kind = element.tagName.toLowerCase();
        }

        getValue() {
            return this.element.value ? ? "";
        }

        /**
         * WHY:
         * React等の一部フレームワークは、valueプロパティの変更を独自に
         * 追跡している。可能な場合は要素のprototypeにあるネイティブsetter
         * を呼び、その後 input イベントを発生させる。
         *
         * NOTE:
         * これでも全てのフレームワーク・サイトでの更新を保証できるわけではない。
         * ページ側がプログラムによる変更を拒否する場合は書き換えない。
         */
        setValue(value) {
            if (!this.isEditable()) return false;

            const prototype = Object.getPrototypeOf(this.element);
            const descriptor = Object.getOwnPropertyDescriptor(prototype, "value");

            try {
                if (descriptor ? .set) {
                    descriptor.set.call(this.element, String(value));
                } else {
                    this.element.value = String(value);
                }

                this.element.dispatchEvent(new InputEvent("input", {
                    bubbles: true,
                    composed: true,
                    inputType: "insertText",
                    data: null
                }));
                return true;
            } catch (error) {
                Logger.warn("Native inputの値を変更できませんでした。", error);
                return false;
            }
        }

        getSelection() {
            try {
                return {
                    start: this.element.selectionStart,
                    end: this.element.selectionEnd,
                    direction: this.element.selectionDirection
                };
            } catch {
                return null;
            }
        }

        setSelection(start, end) {
            try {
                this.element.setSelectionRange(start, end);
                return true;
            } catch {
                return false;
            }
        }
    }

    class ContentEditableAdapter extends BaseAdapter {
        constructor(element) {
            super(element);
            this.kind = "contenteditable";
        }

        getValue() {
            return this.element.innerText ? ? this.element.textContent ? ? "";
        }

        /**
         * NOTE:
         * MVPではプレーンテキストとして置き換える。
         * リッチテキストの書式・リンク・埋め込み要素を保持する必要がある場合は、
         * Range / Selection を使った範囲置換などを別途実装する。
         */
        setValue(value) {
            if (!this.isEditable()) return false;
            this.element.textContent = String(value);
            this.element.dispatchEvent(new InputEvent("input", {
                bubbles: true,
                composed: true,
                inputType: "insertText",
                data: null
            }));
            return true;
        }

        getSelection() {
            const selection = this.element.ownerDocument.getSelection();
            if (!selection || !selection.rangeCount) return null;
            const range = selection.getRangeAt(0);
            if (!this.element.contains(range.startContainer) ||
                !this.element.contains(range.endContainer)) return null;

            return {
                text: selection.toString(),
                range
            };
        }
    }

    function createAdapter(element) {
        if (!(element instanceof HTMLElement)) return null;

        if (element instanceof HTMLInputElement ||
            element instanceof HTMLTextAreaElement) {
            const type = (element.getAttribute("type") || "text").toLowerCase();

            if (type === "password" && !CONFIG.discovery.includePassword) return null;
            if (element instanceof HTMLInputElement &&
                !CONFIG.discovery.includeInputTypes.includes(type) &&
                !(type === "password" && CONFIG.discovery.includePassword)) {
                return null;
            }
            return new NativeInputAdapter(element);
        }

        if (Utils.isContentEditable(element)) {
            return new ContentEditableAdapter(element);
        }

        return null;
    }

    // ============================================================
    // 06. INPUT MANAGER
    // ============================================================

    /**
     * WHY:
     * 同じ要素に何度もイベントリスナーを登録すると、イベントが重複して
     * PluginやToolbarが複数回動作する。
     * WeakMapで要素とAdapterの対応を管理し、重複登録を防ぐ。
     *
     * WeakMapは要素を強参照で保持しないため、DOMから削除された要素が
     * 不要にメモリへ残り続けることも避けやすい。
     */
    class InputManager {
        constructor(bus) {
            this.bus = bus;
            this.adapters = new WeakMap();
            this.activeAdapter = null;
            this.registeredCount = 0;
        }

        register(element) {
            if (!element || this.adapters.has(element)) return null;

            const adapter = createAdapter(element);
            if (!adapter) return null;

            this.adapters.set(element, adapter);
            this.registeredCount++;

            element.addEventListener("focus", () => {
                if (!adapter.isEditable() || !Utils.isVisible(element)) return;
                this.activeAdapter = adapter;
                this.bus.emit("input:focus", {
                    adapter
                });
            }, true);

            element.addEventListener("blur", () => {
                this.bus.emit("input:blur", {
                    adapter
                });
                // blur直後に別の入力欄へフォーカスが移る場合があるため、
                // activeAdapterの解除はToolbar側の遅延処理と整合させる。
                queueMicrotask(() => {
                    if (this.activeAdapter === adapter &&
                        !element.matches(":focus")) {
                        this.activeAdapter = null;
                    }
                });
            }, true);

            element.addEventListener("input", (event) => {
                this.bus.emit("input:change", {
                    adapter,
                    event
                });
            }, true);

            Logger.info("入力要素を登録しました。", adapter.getInfo());
            this.bus.emit("input:registered", {
                adapter
            });
            return adapter;
        }

        getActive() {
            const adapter = this.activeAdapter;
            if (!adapter || !adapter.isEditable() ||
                !Utils.isVisible(adapter.element)) return null;
            return adapter;
        }

        getRegisteredCount() {
            return this.registeredCount;
        }
    }

    const inputManager = new InputManager(eventBus);

    // ============================================================
    // 07. INPUT DISCOVERY
    // ============================================================

    /**
     * WHY:
     * SPAでは画面遷移してもdocument自体が再読み込みされず、
     * 入力欄だけが追加・削除されることがある。
     * MutationObserverを使ってDOM変更を監視する。
     *
     * NOTE:
     * closed Shadow DOMの内部は通常のページスクリプトから探索できない。
     * また、iframeは別documentなので、このMVPでは同一document内を対象とする。
     */
    class InputDiscovery {
        constructor(manager) {
            this.manager = manager;
            this.observedRoots = new WeakSet();
            this.observers = new Set();

            this.selector = [
                "textarea",
                "input",
                '[contenteditable=""]',
                '[contenteditable="true"]',
                '[contenteditable="plaintext-only"]',
                '[role="textbox"]'
            ].join(",");
        }

        start() {
            this.scanRoot(document);
            this.observeRoot(document);
            Logger.info("入力要素の監視を開始しました。");
        }

        scanElement(element) {
            if (!(element instanceof Element)) return;

            // 要素自身が入力対象か確認する。
            this.tryRegister(element);

            // 子孫要素を検索する。
            if (element.querySelectorAll) {
                element.querySelectorAll(this.selector).forEach(el => {
                    this.tryRegister(el);
                });

                // open Shadow DOMを持つ要素を探す。
                if (CONFIG.discovery.scanOpenShadowRoots) {
                    element.querySelectorAll("*").forEach(el => {
                        if (el.shadowRoot) {
                            this.scanRoot(el.shadowRoot);
                            this.observeRoot(el.shadowRoot);
                        }
                    });
                }
            }

            if (CONFIG.discovery.scanOpenShadowRoots && element.shadowRoot) {
                this.scanRoot(element.shadowRoot);
                this.observeRoot(element.shadowRoot);
            }
        }

        tryRegister(element) {
            // role=textbox はcontenteditable等の実体が別にある場合もある。
            // 実際にAdapterが作成できる要素だけを登録する。
            this.manager.register(element);
        }

        scanRoot(root) {
            if (root instanceof Document || root instanceof ShadowRoot) {
                root.querySelectorAll(this.selector).forEach(el => {
                    this.tryRegister(el);
                });

                if (CONFIG.discovery.scanOpenShadowRoots) {
                    root.querySelectorAll("*").forEach(el => {
                        if (el.shadowRoot) {
                            this.scanRoot(el.shadowRoot);
                            this.observeRoot(el.shadowRoot);
                        }
                    });
                }
            } else {
                this.scanElement(root);
            }
        }

        observeRoot(root) {
            if (!root || this.observedRoots.has(root)) return;
            this.observedRoots.add(root);

            const observer = new MutationObserver(mutations => {
                for (const mutation of mutations) {
                    for (const node of mutation.addedNodes) {
                        if (node instanceof Element) {
                            this.scanElement(node);
                        }
                    }
                }
            });

            observer.observe(root, {
                childList: true,
                subtree: true
            });

            this.observers.add(observer);
        }
    }

    const discovery = new InputDiscovery(inputManager);

    // ============================================================
    // 08. PLUGIN MANAGER
    // ============================================================

    /**
     * WHY:
     * 各機能を独立したPluginとして管理する。
     * 新しい機能を追加するときにInput ManagerやToolbarの内部実装を
     * 変更しなくて済むようにする。
     */
    class PluginManager {
        constructor(context) {
            this.context = context;
            this.plugins = new Map();
        }

        register(plugin) {
            if (!plugin ? .id || this.plugins.has(plugin.id)) {
                Logger.warn("Pluginの登録をスキップしました。", plugin ? .id);
                return false;
            }

            this.plugins.set(plugin.id, plugin);
            try {
                plugin.initialize ? .(this.context);
                Logger.info(`Pluginを初期化しました: ${plugin.id}`);
                return true;
            } catch (error) {
                this.plugins.delete(plugin.id);
                Logger.error(`Pluginの初期化に失敗: ${plugin.id}`, error);
                return false;
            }
        }

        get(id) {
            return this.plugins.get(id) || null;
        }

        list() {
            return [...this.plugins.values()].map(plugin => ({
                id: plugin.id,
                name: plugin.name
            }));
        }

        destroy() {
            for (const plugin of this.plugins.values()) {
                try {
                    plugin.destroy ? .();
                } catch (error) {
                    Logger.warn(`Pluginの終了処理に失敗: ${plugin.id}`, error);
                }
            }
            this.plugins.clear();
        }
    }

    // ============================================================
    // 09. TOOLBAR UI
    // ============================================================

    /**
     * WHY:
     * 対象ページのCSSが拡張ツールバーに影響したり、逆に拡張ツールバーの
     * CSSがページに影響したりすることを避けるため、Shadow DOM内にUIを作る。
     *
     * ツールバーはページ全体で1つだけ作り、現在フォーカスされている入力欄に
     * 位置を合わせる。入力欄ごとにUIを作るよりDOMとイベント管理が簡単になる。
     */
    class ToolbarManager {
        constructor(bus, manager) {
            this.bus = bus;
            this.inputManager = manager;
            this.host = null;
            this.shadow = null;
            this.toolbar = null;
            this.status = null;
            this.preview = null;
            this.popupFrame = null;
            this.brand = null;
            this.lastTranslation = null;
            this.suppressLiveValue = null;
            this.hideTimer = null;
            this.liveTimer = null;
            this.liveRequestId = 0;
            this.currentAdapter = null;
            this._onViewportChange = () => this.updatePosition();
            this.translatingStartedAt = 0;
            this.translatingExitTimer = null;
            this.minimized = false;
            this.menuCommandId = null;
            this.activationTimer = null;
            this.englishPolishPanel = null;

            this.bus.on("input:focus", ({
                adapter
            }) => {
                clearTimeout(this.activationTimer);
                this.minimized = false;
                if (this.popupFrame) this.popupFrame.classList.remove("is-minimized");
                if (SiteActivation.isEnabled()) {
                    this.show(adapter);
                    this.translateOnFocus(adapter);
                } else {
                    this.activationBadge && (this.activationBadge.style.display = "none");
                    this.popupFrame && (this.popupFrame.style.display = "none");
                    this.currentAdapter = adapter;
                    this.host.style.display = "block";
                    this.activationTimer = setTimeout(() => {
                        const stillFocused = document.activeElement === adapter.element ||
                            adapter.element.contains ? .(document.activeElement);
                        if (stillFocused && adapter.getValue().trim() && !SiteActivation.isEnabled()) {
                            this.showActivationBadge(adapter);
                        }
                    }, 5000);
                }
            });
            this.bus.on("input:blur", () => {
                clearTimeout(this.activationTimer);
                if (!SiteActivation.isEnabled() && this.activationBadge) {
                    this.activationBadge.style.display = "none";
                    if (this.host) this.host.style.display = "none";
                } else {
                    this.keepVisibleAfterBlur();
                }
            });
            this.bus.on("input:change", ({
                adapter
            }) => {
                if (this.currentAdapter === adapter && SiteActivation.isEnabled()) {
                    this.updateStatus(adapter);
                    if (this.suppressLiveValue !== null && adapter.getValue() === this.suppressLiveValue) {
                        this.suppressLiveValue = null;
                        return;
                    }
                    this.scheduleLiveTranslation(adapter);
                }
            });
        }

        create() {
            if (this.host || !CONFIG.toolbar.enabled) return;

            this.host = document.createElement("div");
            this.host.id = "mojitto-ui-host";
            this.host.style.cssText = [
                "position:fixed",
                "left:0",
                "top:0",
                "z-index:2147483647",
                "display:none"
            ].join(";");

            this.shadow = this.host.attachShadow({
                mode: "open"
            });
            this.shadow.innerHTML = `
                <style>
                    :host { all: initial; }
                    .toolbar {
                        position: relative;
                        isolation: isolate;
                        box-sizing: border-box;
                        display: flex;
                        align-items: center;
                        gap: 5px;
                        padding: 6px;
                        border: 1px solid #cbd5e1;
                        border-radius: 10px;
                        background: #ffffff;
                        color: #172033;
                        box-shadow: 0 5px 22px rgba(0,0,0,.18);
                        font: 13px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
                        white-space: nowrap;
                        transition: box-shadow .2s ease, border-color .2s ease;
                    }
                    .popup-frame {
                        display: inline-block;
                        box-sizing: border-box;
                        padding: 3px;
                        border: 2px dashed transparent;
                        border-radius: 13px;
                        opacity: 1;
                        transition: border-color .42s ease, box-shadow .42s ease, opacity .42s ease;
                    }
                    .popup-frame.is-translating {
                        border-color: #4f7cff;
                        box-shadow: 0 0 0 2px rgba(79,124,255,.10), 0 0 14px rgba(139,92,246,.22);
                        animation: mojitto-dash-flow 1.05s linear infinite;
                    }
                    @keyframes mojitto-dash-flow {
                        from { border-color: #4f7cff; }
                        50% { border-color: #a78bfa; }
                        to { border-color: #4f7cff; }
                    }
                    .activation-badge {
                        display: none;
                        align-items: center;
                        gap: 7px;
                        padding: 8px 12px;
                        border: 1px solid #d8def0;
                        border-radius: 999px;
                        background: #fff;
                        color: #26334d;
                        box-shadow: 0 5px 20px rgba(15,23,42,.18);
                        font: 600 12px/1.2 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
                        cursor: pointer;
                        transition: transform .18s ease, box-shadow .18s ease;
                    }
                    .activation-badge:hover { transform: translateY(-2px); box-shadow: 0 8px 24px rgba(15,23,42,.22); }
                    .activation-badge .mark { font-size: 16px; }
                    @media (prefers-reduced-motion: reduce) {
                        .popup-frame.is-translating { animation: none; }
                        .activation-badge { transition: none; }
                    }
                    button {
                        border: 0;
                        border-radius: 6px;
                        padding: 7px 9px;
                        background: #f1f5f9;
                        color: #172033;
                        font: inherit;
                        cursor: pointer;
                    }
                    button:hover { background: #dbeafe; }
                    button:focus-visible { outline: 2px solid #2563eb; outline-offset: 2px; }
                    .brand {
                        padding: 0 5px;
                        font-weight: 700;
                        color: #334155;
                        font-size: 11px;
                    }
                    .status {
                        max-width: 150px;
                        overflow: hidden;
                        text-overflow: ellipsis;
                        color: #64748b;
                        font-size: 11px;
                    }
                    .preview {
                        display: none;
                        position: relative;
                        box-sizing: border-box;
                        width: min(360px, calc(100vw - 16px));
                        margin-top: 6px;
                        padding: 10px;
                        border: 1px solid #cbd5e1;
                        border-radius: 8px;
                        background: #fff;
                        color: #172033;
                        box-shadow: 0 5px 22px rgba(0,0,0,.14);
                        white-space: normal;
                        overflow-wrap: anywhere;
                        font: 13px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
                    }
                    .preview-title { margin-bottom: 5px; font-weight: 700; }
                    .preview-body { color: #334155; white-space: pre-wrap; }
                    .toolbar-left {
                        display: flex;
                        align-items: center;
                        gap: 7px;
                        min-width: 0;
                        flex: 1;
                    }
                    .toolbar-label {
                        min-width: 0;
                        overflow: hidden;
                        text-overflow: ellipsis;
                        white-space: nowrap;
                        font-size: 12px;
                        font-weight: 600;
                        color: #334155;
                    }
                    .toolbar-actions {
                        display: none;
                        align-items: center;
                        gap: 5px;
                        flex: 0 0 auto;
                    }
                    .toolbar-actions.is-visible { display: flex; }
                    .toolbar-actions button {
                        min-width: 28px;
                        min-height: 26px;
                        padding: 3px 5px;
                        border-radius: 6px;
                        background: #eaf1ff;
                        color: #1e40af;
                        font-size: 15px;
                    }
                    .toolbar-actions button:hover { background: #dbeafe; }
                    .toolbar-icon {
                        min-width: 25px; min-height: 25px; padding: 2px 4px;
                        display: inline-flex; align-items: center; justify-content: center;
                        flex: 0 0 auto; background: #f1f5f9; color: #172033; font-size: 15px;
                    }
                    .english-polish {
                        display: none; position: fixed; box-sizing: border-box;
                        width: min(390px, calc(100vw - 16px)); padding: 12px;
                        border: 1px solid #cbd5e1; border-radius: 10px; background: #fff;
                        color: #172033; box-shadow: 0 5px 22px rgba(0,0,0,.16);
                        white-space: normal; overflow-wrap: anywhere;
                        font: 13px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
                    }
                    .english-polish.is-loading { border-color: #8b5cf6; animation: polish-pulse 1s ease-in-out infinite alternate; }
                    @keyframes polish-pulse {
                        from { box-shadow: 0 5px 18px rgba(139,92,246,.12); }
                        to { box-shadow: 0 5px 25px rgba(139,92,246,.38); }
                    }
                    .english-polish-title { font-weight: 700; margin-bottom: 8px; }
                    .english-polish-toolbar { display:flex; align-items:center; gap:8px; margin:0 0 9px; }
                    .english-polish-engine { min-width:0; max-width:100%; padding:5px 7px; border:1px solid #cbd5e1; border-radius:6px; background:#fff; color:#172033; font:inherit; font-size:12px; }
                    .english-polish-suggestion { display:grid; gap:7px; }
                    .diff-legend { color:#64748b; font-size:10px; margin:0 0 1px; }
                    .diff-row { display:grid; grid-template-columns:54px minmax(0,1fr); gap:7px; align-items:start; padding:8px; border:1px solid #dbe3f0; border-radius:7px; background:#f8fafc; }
                    .diff-label { color:#64748b; font-size:11px; font-weight:700; padding-top:1px; }
                    .diff-text { white-space:pre-wrap; overflow-wrap:anywhere; }
                    .diff-removed { background:#fee2e2; color:#991b1b; text-decoration:line-through; border-radius:2px; }
                    .diff-added { background:#dcfce7; color:#166534; border-radius:2px; font-weight:600; }
                    .english-polish-explanation { margin-top: 8px; color: #475569; white-space: pre-wrap; }
                    .english-polish-timing { margin-top: 8px; color: #64748b; font-size: 11px; font-variant-numeric: tabular-nums; }
                    .english-polish-actions { display: flex; gap: 6px; margin-top: 10px; }
                    .english-polish-actions button { padding: 6px 9px; background: #eaf1ff; color: #1e40af; }
                    @media (prefers-reduced-motion: reduce) { .english-polish.is-loading { animation: none; } }
.muted { color: #64748b; }
                </style>
                <button type="button" class="activation-badge" data-action="enable-site" aria-label="このサイトでMojittoを有効にする">
                    <span class="mark">✨</span><span>Mojittoをこのサイトで有効にする</span>
                </button>
                <div class="popup-frame">
                    <div class="toolbar" role="toolbar" aria-label="Mojitto">
                        <div class="toolbar-left">
                            <button type="button" class="toolbar-icon" data-action="hide-ui" title="Mojittoを一時的に隠す" aria-label="Mojittoを一時的に隠す">➖️</button>
                            <span class="toolbar-label" aria-live="polite">🌐 -- → -- (0 words → 0文字)</span>
                        </div>
                        <div class="toolbar-actions is-visible" aria-label="翻訳結果の操作">
                            <button type="button" data-action="replace" title="翻訳結果で入力欄を置き換える" aria-label="翻訳結果で置き換える">✅️</button>
                            <button type="button" data-action="copy" title="翻訳結果をクリップボードにコピー" aria-label="翻訳結果をコピー">📋</button>
                        </div>
                    </div>
                    <div class="preview" aria-live="polite">
                        <div class="preview-title"></div>
                        <div class="preview-body"></div>
                    </div>
                </div>
                <section class="english-polish" aria-live="polite">
                    <div class="english-polish-title">✨ より自然な英語表現</div>
                    <div class="english-polish-toolbar">
                        <label for="polish-engine-select">エンジン</label>
                        <select id="polish-engine-select" class="english-polish-engine" aria-label="英文添削エンジン">
                            <option value="roundtrip">翻訳往復（高速・既定）</option>
                            <option value="gemini">Gemini Nano（AI添削）</option>
                        </select>
                    </div>
                    <div class="english-polish-suggestion">
                        <div class="diff-row"><span class="diff-label">変更前</span><div class="diff-text diff-before"></div></div>
                        <div class="diff-row"><span class="diff-label">変更後</span><div class="diff-text diff-after"></div></div>
                    </div>
                    <div class="english-polish-explanation"></div>
                    <div class="english-polish-timing" aria-live="polite"></div>
                    <div class="english-polish-actions">
                        <button type="button" data-action="apply-polish" title="改善した英文に置き換える">✅️</button>
                        <button type="button" data-action="copy-polish" title="改善した英文をコピー">📋</button>
                    </div>
                </section>
            `;

            this.activationBadge = this.shadow.querySelector(".activation-badge");
            this.popupFrame = this.shadow.querySelector(".popup-frame");
            this.toolbar = this.shadow.querySelector(".toolbar");
            this.toolbarLabel = this.shadow.querySelector(".toolbar-label");
            this.toolbarActions = this.shadow.querySelector(".toolbar-actions");
            this.status = {
                set textContent(value) {
                    this._value = value;
                },
                _value: ""
            };
            this.brand = this.toolbarLabel;
            this.preview = this.shadow.querySelector(".preview");
            this.englishPolishPanel = this.shadow.querySelector(".english-polish");
            this.polishSuggestionNode = this.shadow.querySelector(".english-polish-suggestion");
            this.polishBeforeNode = this.shadow.querySelector(".diff-before");
            this.polishAfterNode = this.shadow.querySelector(".diff-after");
            this.polishEngineSelect = this.shadow.querySelector("#polish-engine-select");
            this.lastPolish = null;
            this.lastPolishOriginal = "";
            try {
                this.polishEngineSelect.value = localStorage.getItem("mojitto.polishEngine") || "roundtrip";
            } catch (_) {
                this.polishEngineSelect.value = "roundtrip";
            }
            this.polishEngineSelect.addEventListener("change", () => {
                try {
                    localStorage.setItem("mojitto.polishEngine", this.polishEngineSelect.value);
                } catch (_) {}
                const adapter = this.inputManager.getActive() || this.currentAdapter;
                const source = this.lastPolishOriginal || adapter ? .getValue ? .() || "";
                if (source.trim() && this.detectedSource === "En") this.runEnglishPolish(source);
            });

            this.shadow.addEventListener("click", event => {
                const button = event.target.closest("button[data-action]");
                if (!button) return;
                this.handleAction(button.dataset.action);
            });

            // ツールバー上へポインターが移動しても、入力欄のblurで消えないようにする。
            this.host.addEventListener("pointerdown", () => clearTimeout(this.hideTimer));

            document.documentElement.appendChild(this.host);
            window.addEventListener("scroll", this._onViewportChange, true);
            window.addEventListener("resize", this._onViewportChange);
        }

        show(adapter) {
            if (!CONFIG.toolbar.enabled || !adapter) return;
            this.create();
            clearTimeout(this.hideTimer);
            this.currentAdapter = adapter;
            this.activationBadge.style.display = "none";
            this.popupFrame.style.display = "inline-block";
            this.host.style.display = "block";
            this.updateStatus(adapter);
            this.updatePosition();
        }

        showActivationBadge(adapter) {
            if (!CONFIG.toolbar.enabled || !adapter) return;
            this.create();
            clearTimeout(this.hideTimer);
            clearTimeout(this.liveTimer);
            this.currentAdapter = adapter;
            this.popupFrame.style.display = "none";
            this.activationBadge.style.display = "inline-flex";
            this.host.style.display = "block";
            this.updatePosition();
        }

        enableCurrentSite() {
            if (!SiteActivation.enableCurrentSite()) {
                this.status.textContent = "保存できませんでした";
                return;
            }
            const adapter = this.currentAdapter;
            this.refreshTampermonkeyMenu();
            this.show(adapter);
            if (adapter) this.translateOnFocus(adapter);
        }

        disableCurrentSite() {
            if (!SiteActivation.disableCurrentSite()) return;
            this.refreshTampermonkeyMenu();
            this.hide();
        }

        refreshTampermonkeyMenu() {
            if (typeof GM_registerMenuCommand !== "function") return;
            if (this.menuCommandId !== null && typeof GM_unregisterMenuCommand === "function") {
                GM_unregisterMenuCommand(this.menuCommandId);
            }
            const label = SiteActivation.isEnabled() ?
                "⛔ Mojittoをこのサイトで無効にする" :
                "✨ Mojittoをこのサイトで有効にする";
            this.menuCommandId = GM_registerMenuCommand(label, () => {
                if (SiteActivation.isEnabled()) {
                    this.disableCurrentSite();
                } else if (SiteActivation.enableCurrentSite()) {
                    this.refreshTampermonkeyMenu();
                    const adapter = this.inputManager.getActive() || this.currentAdapter;
                    if (adapter) {
                        this.show(adapter);
                        this.translateOnFocus(adapter);
                    }
                }
            });
        }

        translateOnFocus(adapter) {
            if (!adapter || !adapter.getValue().trim()) return;
            clearTimeout(this.liveTimer);
            const plugin = pluginManager.get("translate");
            if (plugin ? .runLive) {
                plugin.runLive(adapter, this).catch(error => {
                    Logger.warn("フォーカス時の翻訳に失敗しました。", error);
                    this.setTranslating(false);
                });
            }
        }

        keepVisibleAfterBlur() {
            // 入力欄からフォーカスが外れても候補パネルを表示したままにする。
            clearTimeout(this.hideTimer);
        }

        hideTemporarily() {
            clearTimeout(this.activationTimer);
            if (this.host) this.host.style.display = "none";
        }


        renderEnglishPolishDiff(original, revised) {
            if (!this.polishBeforeNode || !this.polishAfterNode) return;
            const tokenize = value => String(value || "").match(/\s+|[\p{L}\p{N}_’'-]+|[^\s]/gu) || [];
            const a = tokenize(original),
                b = tokenize(revised);
            const n = a.length,
                m = b.length;
            if (n * m > 90000) {
                this.polishBeforeNode.textContent = original;
                this.polishAfterNode.textContent = revised;
                return;
            }
            const dp = Array.from({
                length: n + 1
            }, () => new Uint16Array(m + 1));
            for (let i = n - 1; i >= 0; i--) {
                for (let j = m - 1; j >= 0; j--) {
                    dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
                }
            }
            const ops = [];
            let i = 0,
                j = 0;
            while (i < n && j < m) {
                if (a[i] === b[j]) {
                    ops.push({
                        type: "same",
                        token: a[i]
                    });
                    i++;
                    j++;
                } else if (dp[i + 1][j] >= dp[i][j + 1]) ops.push({
                    type: "removed",
                    token: a[i++]
                });
                else ops.push({
                    type: "added",
                    token: b[j++]
                });
            }
            while (i < n) ops.push({
                type: "removed",
                token: a[i++]
            });
            while (j < m) ops.push({
                type: "added",
                token: b[j++]
            });

            const append = (container, type, token) => {
                if (type === "same" || /^\s+$/u.test(token)) container.appendChild(document.createTextNode(token));
                else {
                    const span = document.createElement("span");
                    span.className = type === "removed" ? "diff-removed" : "diff-added";
                    span.textContent = token;
                    container.appendChild(span);
                }
            };
            this.polishBeforeNode.replaceChildren();
            this.polishAfterNode.replaceChildren();
            for (const op of ops) {
                if (op.type !== "added") append(this.polishBeforeNode, op.type, op.token);
                if (op.type !== "removed") append(this.polishAfterNode, op.type, op.token);
            }
            if (String(original) === String(revised)) {
                this.polishBeforeNode.textContent = original;
                this.polishAfterNode.textContent = revised;
            }
        }

        showEnglishPolish(suggestion, explanation, changes = [], loading = false, elapsedMs = null, engineLabel = null) {
            if (!this.englishPolishPanel) return;
            if (!loading) this.lastPolish = String(suggestion || "");
            this.renderEnglishPolishDiff(this.lastPolishOriginal, loading ? this.lastPolishOriginal : (suggestion || ""));
            this.englishPolishPanel.querySelector(".english-polish-explanation").textContent = explanation || "";
            const timingNode = this.englishPolishPanel.querySelector(".english-polish-timing");
            const engine = engineLabel || (this.polishEngineSelect ? .value === "gemini" ? "Gemini Nano" : "翻訳往復");
            timingNode.textContent = loading ?
                (explanation || "処理中…") :
                (Number.isFinite(elapsedMs) ? `${engine} 応答時間: ${(elapsedMs / 1000).toFixed(2)}秒` : engine);
            this.englishPolishPanel.classList.toggle("is-loading", !!loading);
            this.englishPolishPanel.querySelector(".english-polish-actions").style.display = loading ? "none" : "flex";
            this.englishPolishPanel.style.display = "block";
            this.updatePosition();
        }

        updateEnglishPolishStream(suggestion, explanation) {
            if (!this.englishPolishPanel) return;
            this.renderEnglishPolishDiff(this.lastPolishOriginal, suggestion || "");
            this.englishPolishPanel.querySelector(".english-polish-explanation").textContent = explanation || "";
            this.englishPolishPanel.style.display = "block";
        }

        async runEnglishPolish(sourceText) {
            const input = String(sourceText || "").trim();
            if (!input) return;
            this.lastPolishOriginal = input;
            const requestId = ++this.liveRequestId;
            const startedAt = performance.now();
            const engine = this.polishEngineSelect ? .value || "roundtrip";
            this.lastPolish = null;
            this.showEnglishPolish("", engine === "roundtrip" ? "英語 → 日本語 → 英語に翻訳中…" : "Gemini Nanoで英文を確認しています…", [], true);

            try {
                if (engine === "roundtrip") {
                    const provider = CONFIG.translationProvider;
                    if (typeof provider !== "function" || typeof provider.between !== "function") {
                        throw new Error("Chrome Translator APIが利用できません。対応するChromeでお試しください。");
                    }
                    const japanese = await provider.between(input, "en", "ja");
                    if (requestId !== this.liveRequestId) return;
                    const backToEnglish = await provider.between(japanese, "ja", "en", partial => {
                        if (requestId !== this.liveRequestId) return;
                        this.updateEnglishPolishStream(partial, "日本語を経由して英語に再翻訳中…");
                    });
                    if (requestId !== this.liveRequestId) return;
                    this.showEnglishPolish(backToEnglish, "", [], false, performance.now() - startedAt, "翻訳往復");
                } else {
                    const polish = await improveEnglishWithGeminiNano(input, (suggestion, explanation) => {
                        if (requestId !== this.liveRequestId) return;
                        this.updateEnglishPolishStream(suggestion, explanation);
                    });
                    if (requestId !== this.liveRequestId || !polish) return;
                    this.showEnglishPolish(polish.improved, polish.explanation, [], false, polish.elapsedMs, "Gemini Nano");
                }
            } catch (error) {
                if (requestId !== this.liveRequestId || error ? .name === "AbortError") return;
                this.showEnglishPolish(input, error ? .message || "英文を改善できませんでした。", [], false, performance.now() - startedAt, engine === "roundtrip" ? "翻訳往復" : "Gemini Nano");
            }
        }

        hideEnglishPolish() {
            if (this.englishPolishPanel) this.englishPolishPanel.style.display = "none";
        }

        hide() {
            if (this.host) this.host.style.display = "none";
            this.currentAdapter = null;
            this.hidePreview();
            this.hideEnglishPolish();
            this.activationBadge && (this.activationBadge.style.display = "none");
        }

        updateStatus(adapter) {
            if (!this.toolbarLabel || !adapter) return;
            const value = String(adapter.getValue() || "");
            const hasCurrentTranslation = this.lastTranslation && this.lastTranslation.sourceText === value;
            const sourceText = hasCurrentTranslation ? this.lastTranslation.sourceText : value;
            const targetText = hasCurrentTranslation ? this.lastTranslation.translatedText : null;
            const words = (sourceText.match(/[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/g) || []).length;
            const chars = targetText == null ? value.length : String(targetText).length;
            const source = this.detectedSource || "--";
            const target = source === "Ja" ? "En" : source === "En" ? "Ja" : "--";
            this.toolbarLabel.textContent = `🌐 ${source} → ${target} (${words} words → ${chars}文字)`;
        }

        setDetectedLanguage(sourceLanguage) {
            const source = String(sourceLanguage || "").toLowerCase().split("-")[0];
            this.detectedSource = source === "ja" ? "Ja" : source === "en" ? "En" : "--";
            if (this.currentAdapter) this.updateStatus(this.currentAdapter);
        }

        setTranslating(isTranslating) {
            clearTimeout(this.translatingExitTimer);
            if (isTranslating) {
                this.translatingStartedAt = performance.now();
                this.popupFrame ? .classList.add("is-translating");
                if (this.status) this.status.textContent = "翻訳中…";
                return;
            }

            // 短い翻訳でも枠線の動きが一瞬で消えないよう、最低表示時間を設ける。
            const elapsed = performance.now() - this.translatingStartedAt;
            const remaining = Math.max(0, 420 - elapsed);
            this.translatingExitTimer = setTimeout(() => {
                this.popupFrame ? .classList.remove("is-translating");
                if (this.status && this.currentAdapter) this.updateStatus(this.currentAdapter);
            }, remaining);
        }

        scheduleLiveTranslation(adapter) {
            if (!SiteActivation.isEnabled() || !CONFIG.liveTranslation.enabled || !CONFIG.plugins.translation) return;
            clearTimeout(this.liveTimer);
            const text = adapter.getValue();
            if (!text.trim()) {
                this.liveRequestId++;
                this.setTranslating(false);
                this.hidePreview();
                if (this.brand) this.brand.textContent = "🌐 --";
                return;
            }

            this.liveTimer = setTimeout(() => {
                if (this.currentAdapter !== adapter) return;
                const plugin = pluginManager.get("translate");
                if (plugin ? .runLive) {
                    plugin.runLive(adapter, this).catch(error => {
                        Logger.warn("ライブ翻訳に失敗しました。", error);
                        this.setTranslating(false);
                    });
                }
            }, CONFIG.liveTranslation.debounceMs);
        }

        updatePosition() {
            const adapter = this.currentAdapter;
            if (!adapter || !this.host || this.host.style.display === "none") return;

            const rect = adapter.element.getBoundingClientRect();
            if (!Utils.isVisible(adapter.element)) {
                this.hide();
                return;
            }

            const toolbarRect = this.host.getBoundingClientRect();
            const padding = CONFIG.toolbar.viewportPadding;
            const offset = CONFIG.toolbar.offset;

            let left = rect.left;
            left = Utils.clamp(
                left,
                padding,
                Math.max(padding, window.innerWidth - toolbarRect.width - padding)
            );

            // 入力欄の上側に置けない場合は下側へ置く。
            let top = rect.top - toolbarRect.height - offset;
            if (top < padding) top = rect.bottom + offset;
            top = Utils.clamp(
                top,
                padding,
                Math.max(padding, window.innerHeight - toolbarRect.height - padding)
            );

            this.host.style.left = `${left}px`;
            this.host.style.top = `${top}px`;

            if (this.englishPolishPanel && this.englishPolishPanel.style.display !== "none") {
                const mainRect = this.host.getBoundingClientRect();
                const panelRect = this.englishPolishPanel.getBoundingClientRect();
                let panelLeft = mainRect.right + 10;
                if (panelLeft + panelRect.width > window.innerWidth - padding) {
                    panelLeft = mainRect.left - panelRect.width - 10;
                }
                panelLeft = Utils.clamp(panelLeft, padding, Math.max(padding, window.innerWidth - panelRect.width - padding));
                let panelTop = Utils.clamp(mainRect.top, padding, Math.max(padding, window.innerHeight - panelRect.height - padding));
                this.englishPolishPanel.style.left = `${panelLeft}px`;
                this.englishPolishPanel.style.top = `${panelTop}px`;
            }
        }

        showPreview(title, body) {
            if (!this.preview) return;
            this.lastTranslation = null;
            this.preview.querySelector(".preview-title").textContent = title;
            this.preview.querySelector(".preview-body").textContent = body;
            this.toolbarActions ? .classList.remove("is-visible");
            this.preview.style.display = "block";
            this.updatePosition();
        }

        showTranslationResult(title, body, sourceText, translatedText) {
            this.showPreview("翻訳結果", body);
            const words = (String(sourceText).match(/[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/g) || []).length;
            const source = this.detectedSource || "--";
            const target = source === "Ja" ? "En" : source === "En" ? "Ja" : "--";
            if (this.toolbarLabel) this.toolbarLabel.textContent = `🌐 ${source} → ${target} (${words} words → ${String(translatedText).length}文字)`;
            this.lastTranslation = {
                sourceText: String(sourceText),
                translatedText: String(translatedText)
            };
            this.toolbarActions ? .classList.add("is-visible");
            this.updatePosition();
        }

        hidePreview() {
            if (this.preview) {
                this.preview.style.display = "none";
            }
            this.toolbarActions ? .classList.remove("is-visible");
            this.lastTranslation = null;
            this.toolbarActions ? .classList.remove("is-visible");
        }

        applyPolishedEnglish() {
            if (!this.lastPolish) return;
            const adapter = this.inputManager.getActive() || this.currentAdapter;
            if (!adapter) return;
            clearTimeout(this.liveTimer);
            this.liveRequestId++;
            this.suppressLiveValue = this.lastPolish;
            adapter.setValue(this.lastPolish);
            this.updateStatus(adapter);
        }

        async copyPolishedEnglish() {
            if (!this.lastPolish) return;
            try {
                await navigator.clipboard.writeText(this.lastPolish);
                const button = this.englishPolishPanel ? .querySelector('[data-action="copy-polish"]');
                if (button) {
                    const originalTitle = "改善した英文をコピー";
                    button.title = "コピーしました";
                    setTimeout(() => {
                        if (button.isConnected) button.title = originalTitle;
                    }, 1400);
                }
            } catch (error) {
                Logger.warn("改善英文をコピーできませんでした。", error);
            }
        }

        async copyTranslation() {
            if (!this.lastTranslation) return;
            try {
                await navigator.clipboard.writeText(this.lastTranslation.translatedText);
                this.status.textContent = "コピーしました";
            } catch (error) {
                Logger.warn("クリップボードへコピーできませんでした。", error);
                this.showPreview("コピーできませんでした", "ブラウザのクリップボード権限を確認してください。");
            }
        }

        replaceWithTranslation() {
            const adapter = this.inputManager.getActive() || this.currentAdapter;
            if (!adapter || !this.lastTranslation) return;
            const translatedText = this.lastTranslation.translatedText;
            clearTimeout(this.liveTimer);
            this.liveRequestId++;
            this.suppressLiveValue = translatedText;
            const replaced = adapter.setValue(translatedText);
            if (!replaced) {
                this.suppressLiveValue = null;
                this.status.textContent = "反映できませんでした";
                return;
            }
            this.status.textContent = "翻訳結果を反映しました";
            adapter.focus();
        }

        handleAction(action) {
            if (action === "enable-site") {
                this.enableCurrentSite();
                return;
            }
            if (action === "hide-ui") {
                this.hideTemporarily();
                return;
            }
            if (action === "apply-polish") {
                this.applyPolishedEnglish();
                return;
            }
            if (action === "copy-polish") {
                this.copyPolishedEnglish();
                return;
            }
            if (action === "replace") {
                this.replaceWithTranslation();
                return;
            }
            if (action === "copy") {
                this.copyTranslation();
                return;
            }
            const adapter = this.inputManager.getActive() || this.currentAdapter;
            if (!adapter) {
                this.showPreview("入力欄がありません", "入力欄を選択してから操作してください。");
                return;
            }

            const plugin = pluginManager.get(action);
            if (!plugin || typeof plugin.run !== "function") {
                this.showPreview("機能が利用できません", `Plugin: ${action}`);
                return;
            }

            Promise.resolve(plugin.run(adapter, this))
                .catch(error => {
                    Logger.error(`Plugin実行エラー: ${action}`, error);
                    this.showPreview("エラー", "機能の実行中にエラーが発生しました。詳細はConsoleを確認してください。");
                });
        }

        destroy() {
            clearTimeout(this.hideTimer);
            clearTimeout(this.liveTimer);
            clearTimeout(this.translatingExitTimer);
            window.removeEventListener("scroll", this._onViewportChange, true);
            window.removeEventListener("resize", this._onViewportChange);
            this.host ? .remove();
        }
    }

    const toolbarManager = new ToolbarManager(eventBus, inputManager);

    // ============================================================
    // 10. BUILT-IN PLUGINS
    // ============================================================

    /**
     * Translation Plugin
     *
     * WHY:
     * 翻訳処理は利用するエンジンによって大きく異なるため、
     * UIや入力要素の検出処理に翻訳サービス固有の実装を混ぜない。
     *
     * MVP:
     * 翻訳Providerの接続口とプレビュー表示を実装する。
     * Providerが未設定の場合は、未接続であることを明示する。
     *
     * TODO:
     * ブラウザ内ローカルモデル、WebLLM、任意の翻訳APIなどを
     * translationProvider として接続できるようにする。
     */
    // Gemini Nano: セッションを再利用し、通常テキストを逐次表示する。
    let geminiNanoSessionPromise = null;
    let geminiNanoActiveController = null;
    const englishPolishCache = new Map();

    async function getGeminiNanoSession() {
        if (!("LanguageModel" in self)) {
            throw new Error("このChromeではGemini Nano Prompt API（LanguageModel）が利用できません。");
        }
        if (!geminiNanoSessionPromise) {
            geminiNanoSessionPromise = (async () => {
                const options = {
                    expectedInputs: [{
                        type: "text",
                        languages: ["en", "ja"]
                    }],
                    expectedOutputs: [{
                        type: "text",
                        languages: ["en", "ja"]
                    }]
                };
                const availability = await LanguageModel.availability(options);
                if (availability === "unavailable") {
                    throw new Error("Gemini Nanoを利用できません。Chromeの対応状況、端末性能、モデルの準備状態を確認してください。");
                }
                return LanguageModel.create({
                    ...options,
                    temperature: 0.1,
                    topK: 1,
                    maxOutputTokens: 96,
                    initialPrompts: [{
                        role: "system",
                        content: "Polish English briefly. Preserve meaning and tone. Explain briefly in Japanese."
                    }]
                });
            })().catch(error => {
                geminiNanoSessionPromise = null;
                throw error;
            });
        }
        return geminiNanoSessionPromise;
    }

    function parsePolishText(raw, fallbackInput = "") {
        const text = String(raw || "");
        const englishTag = "ENGLISH:";
        const explanationTag = "EXPLANATION:";
        const englishAt = text.indexOf(englishTag);
        const explanationAt = text.indexOf(explanationTag);
        if (englishAt >= 0) {
            const englishStart = englishAt + englishTag.length;
            const improved = text.slice(englishStart, explanationAt >= englishStart ? explanationAt : undefined).trim();
            const explanation = explanationAt >= 0 ?
                text.slice(explanationAt + explanationTag.length).trim() :
                "";
            return {
                improved: improved || fallbackInput,
                explanation
            };
        }
        return {
            improved: "",
            explanation: ""
        };
    }

    async function improveEnglishWithGeminiNano(text, onStream = () => {}) {
        const input = String(text || "").trim();
        if (!input) return null;

        if (englishPolishCache.has(input)) {
            const cached = { ...englishPolishCache.get(input),
                elapsedMs: 0,
                cached: true
            };
            onStream(cached.improved, cached.explanation);
            return cached;
        }

        geminiNanoActiveController ? .abort();
        const controller = new AbortController();
        geminiNanoActiveController = controller;

        let requestSession = null;
        let ownsRequestSession = false;
        try {
            const baseSession = await getGeminiNanoSession();
            if (typeof baseSession.clone === "function") {
                requestSession = await baseSession.clone();
                ownsRequestSession = true;
            } else {
                requestSession = baseSession;
            }

            const prompt = [
                "Improve the following English only if needed. Keep the same meaning and tone.",
                "Output exactly these two sections, with no preface or Markdown:",
                "ENGLISH:",
                "The complete improved English text.",
                "EXPLANATION:",
                "Simple explanation in Japanese. 最後に動物の絵文字を入れて。",
                "",
                "TEXT:",
                input
            ].join("\n");

            const startedAt = performance.now();
            let raw = "";
            const emitProgress = () => {
                const parsed = parsePolishText(raw, input);
                onStream(parsed.improved, parsed.explanation);
            };

            if (typeof requestSession.promptStreaming === "function") {
                const stream = await requestSession.promptStreaming(prompt, {
                    signal: controller.signal
                });
                const reader = stream.getReader();
                try {
                    while (true) {
                        const {
                            value,
                            done
                        } = await reader.read();
                        if (done) break;
                        if (value != null) {
                            raw += String(value);
                            emitProgress();
                        }
                    }
                } finally {
                    reader.releaseLock ? .();
                }
            } else {
                raw = await requestSession.prompt(prompt, {
                    signal: controller.signal
                });
                emitProgress();
            }

            const elapsedMs = performance.now() - startedAt;
            const parsed = parsePolishText(raw, input);
            if (!parsed.improved) parsed.improved = String(raw || "").trim() || input;
            const result = {
                improved: parsed.improved,
                explanation: parsed.explanation,
                changes: [],
                elapsedMs,
                cached: false
            };
            englishPolishCache.set(input, result);
            if (englishPolishCache.size > 40) {
                englishPolishCache.delete(englishPolishCache.keys().next().value);
            }
            return result;
        } finally {
            if (ownsRequestSession && requestSession && typeof requestSession.destroy === "function") {
                requestSession.destroy();
            }
            if (geminiNanoActiveController === controller) geminiNanoActiveController = null;
        }
    }

    const TranslationPlugin = {
        id: "translate",
        name: "翻訳",

        initialize(context) {
            this.context = context;
        },

        async translateText(sourceText, toolbar, isLive = false) {
            const requestId = ++toolbar.liveRequestId;
            const provider = CONFIG.translationProvider;

            if (typeof provider !== "function") {
                if (!isLive) {
                    toolbar.showPreview(
                        "翻訳エンジン未接続",
                        "ChromeのLanguage Detector / Translator APIが利用できる環境か確認してください。"
                    );
                }
                return;
            }

            toolbar.setTranslating(true);
            if (!isLive) toolbar.showPreview("翻訳中…", "文章を解析して翻訳しています。");

            try {
                const result = await provider(sourceText);
                if (requestId !== toolbar.liveRequestId) return;

                toolbar.setTranslating(false);
                toolbar.setDetectedLanguage(result.sourceLanguage);

                if (String(result.sourceLanguage || "").toLowerCase().startsWith("en")) {
                    toolbar.runEnglishPolish(sourceText);
                } else {
                    toolbar.hideEnglishPolish();
                }

                if (!result.targetLanguage) {
                    if (isLive) {
                        toolbar.showPreview(
                            "検出した言語",
                            `${result.sourceLanguage}（日本語・英語以外のため翻訳対象外です）`
                        );
                    } else {
                        toolbar.showPreview(
                            "翻訳対象外",
                            `検出した言語: ${result.sourceLanguage}\n日本語または英語の文章を入力してください。`
                        );
                    }
                    return;
                }

                const direction = result.targetLanguage === "en" ? "Ja → En" : "En → Ja";
                toolbar.showTranslationResult(
                    isLive ? `ライブ翻訳 · ${direction}` : `翻訳結果 · ${direction}`,
                    String(result.translated),
                    sourceText,
                    result.translated
                );
            } catch (error) {
                if (requestId !== toolbar.liveRequestId) return;
                toolbar.setTranslating(false);
                toolbar.showPreview(
                    "翻訳できませんでした",
                    error ? .message || "言語判定または翻訳に失敗しました。"
                );
                throw error;
            }
        },

        async runLive(adapter, toolbar) {
            const sourceText = adapter.getValue();
            if (!sourceText.trim()) return;
            return this.translateText(sourceText, toolbar, true);
        },

        async run(adapter, toolbar) {
            const sourceText = adapter.getValue();
            if (!sourceText.trim()) {
                toolbar.showPreview("翻訳", "入力欄が空です。翻訳する文章を入力してください。");
                return;
            }
            return this.translateText(sourceText, toolbar, false);
        }
    };

    // ============================================================
    // 11. BOOTSTRAP
    // ============================================================

    /**
     * WHY:
     * 初期化順序を一か所にまとめる。
     * 依存先を先に初期化してから、PluginとDOM監視を開始する。
     */
    const pluginManager = new PluginManager({
        eventBus,
        inputManager,
        toolbarManager,
        logger: Logger,
        settings: CONFIG
    });

    function bootstrap() {
        Logger.info("Mojittoを起動します。");

        toolbarManager.create();
        toolbarManager.refreshTampermonkeyMenu();

        if (CONFIG.plugins.translation) {
            pluginManager.register(TranslationPlugin);
        }

        discovery.start();

        Logger.info("Mojitto起動完了。", {
            plugins: pluginManager.list().map(plugin => plugin.id),
            toolbarEnabled: CONFIG.toolbar.enabled
        });

        // 開発者がConsoleから状態を確認できるようにする。
        // ページ側の既存変数との衝突を避けるため、専用の名前空間を使う。
        window.__MOJITTO__ = {
            version: "0.11.0",
            config: CONFIG,
            siteActivation: SiteActivation,
            inputManager,
            pluginManager,
            toolbarManager,
            logger: Logger,
            getStatus() {
                return {
                    activeInput: inputManager.getActive() ? .getInfo() || null,
                    registeredCount: inputManager.getRegisteredCount(),
                    plugins: pluginManager.list()
                };
            }
        };
    }

    bootstrap();
})();
