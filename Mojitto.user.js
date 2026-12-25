// ==UserScript==
// @name         Input Extension Layer
// @namespace    local.input-extension-layer
// @version      0.3.0
// @description  Webページ上の入力欄を検出し、共通ツールバーと拡張機能を追加する。
// @match        *://*/*
// @run-at       document-idle
// @grant        none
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

        return async function translate(text) {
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
            const prefix = `[InputExtension][${level.toUpperCase()}]`;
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

            this.bus.on("input:focus", ({
                adapter
            }) => this.show(adapter));
            this.bus.on("input:blur", () => this.scheduleHide());
            this.bus.on("input:change", ({
                adapter
            }) => {
                if (this.currentAdapter === adapter) {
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
            this.host.id = "iel-toolbar-host";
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
                    }
                    .popup-frame.is-translating {
                        border-color: #2563eb;
                        animation: iel-dash-pulse .75s ease-in-out infinite;
                    }
                    @keyframes iel-dash-pulse {
                        0%, 100% { border-color: #2563eb; opacity: 1; }
                        50% { border-color: #8b5cf6; opacity: .45; }
                    }
                    @media (prefers-reduced-motion: reduce) {
                        .popup-frame.is-translating { animation: none; }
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
                    .preview-actions {
                        display: none;
                        gap: 6px;
                        flex-wrap: wrap;
                        margin-top: 9px;
                    }
                    .preview-actions.is-visible { display: flex; }
                    .preview-actions button {
                        padding: 6px 9px;
                        background: #eaf1ff;
                        color: #1e40af;
                        font-size: 12px;
                    }
                    .preview-actions button:hover { background: #dbeafe; }
                    .muted { color: #64748b; }
                </style>
                <div class="popup-frame">
                    <div class="toolbar" role="toolbar" aria-label="Input Extension Layer">
                        <span class="brand" title="検出した言語">🌐 --</span>
                        <button type="button" data-action="translate">翻訳</button>
                        <button type="button" data-action="debug">状態</button>
                        <span class="status" aria-live="polite">待機中</span>
                    </div>
                    <div class="preview" aria-live="polite">
                        <div class="preview-title"></div>
                        <div class="preview-body"></div>
                        <div class="preview-actions">
                            <button type="button" data-action="replace">入力欄に反映</button>
                            <button type="button" data-action="copy">翻訳結果をコピー</button>
                        </div>
                    </div>
                </div>
            `;

            this.popupFrame = this.shadow.querySelector(".popup-frame");
            this.toolbar = this.shadow.querySelector(".toolbar");
            this.status = this.shadow.querySelector(".status");
            this.brand = this.shadow.querySelector(".brand");
            this.preview = this.shadow.querySelector(".preview");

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
            this.host.style.display = "block";
            this.updateStatus(adapter);
            this.updatePosition();
        }

        scheduleHide() {
            clearTimeout(this.hideTimer);
            this.hideTimer = setTimeout(() => {
                // ツールバー内を操作中なら表示を維持する。
                if (this.host ? .matches(":hover")) return;
                this.hide();
            }, 180);
        }

        hide() {
            if (this.host) this.host.style.display = "none";
            this.currentAdapter = null;
            this.hidePreview();
        }

        updateStatus(adapter) {
            if (!this.status || !adapter) return;
            const valueLength = adapter.getValue().length;
            this.status.textContent = `${adapter.kind} / ${valueLength}文字`;
        }

        setDetectedLanguage(sourceLanguage) {
            if (!this.brand) return;
            const source = String(sourceLanguage || "").toLowerCase().split("-")[0];
            const shortCode = source === "ja" ? "Ja" : source === "en" ? "En" : "--";
            this.brand.textContent = `🌐 ${shortCode}(自動検出)`;
        }

        setTranslating(isTranslating) {
            this.popupFrame ? .classList.toggle("is-translating", Boolean(isTranslating));
            if (this.status && isTranslating) {
                this.status.textContent = "翻訳中…";
            } else if (this.status && this.currentAdapter) {
                this.updateStatus(this.currentAdapter);
            }
        }

        scheduleLiveTranslation(adapter) {
            if (!CONFIG.liveTranslation.enabled || !CONFIG.plugins.translation) return;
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
        }

        showPreview(title, body) {
            if (!this.preview) return;
            this.lastTranslation = null;
            this.preview.querySelector(".preview-title").textContent = title;
            this.preview.querySelector(".preview-body").textContent = body;
            this.preview.querySelector(".preview-actions") ? .classList.remove("is-visible");
            this.preview.style.display = "block";
            this.updatePosition();
        }

        showTranslationResult(title, body, sourceText, translatedText) {
            this.showPreview(title, body);
            this.lastTranslation = {
                sourceText: String(sourceText),
                translatedText: String(translatedText)
            };
            this.preview.querySelector(".preview-actions") ? .classList.add("is-visible");
            this.updatePosition();
        }

        hidePreview() {
            if (this.preview) {
                this.preview.style.display = "none";
                this.preview.querySelector(".preview-actions") ? .classList.remove("is-visible");
            }
            this.lastTranslation = null;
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
        Logger.info("Input Extension Layerを起動します。");

        toolbarManager.create();

        if (CONFIG.plugins.translation) {
            pluginManager.register(TranslationPlugin);
        }

        discovery.start();

        Logger.info("起動完了。", {
            plugins: pluginManager.list().map(plugin => plugin.id),
            toolbarEnabled: CONFIG.toolbar.enabled
        });

        // 開発者がConsoleから状態を確認できるようにする。
        // ページ側の既存変数との衝突を避けるため、専用の名前空間を使う。
        window.__INPUT_EXTENSION_LAYER__ = {
            version: "0.3.0",
            config: CONFIG,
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
