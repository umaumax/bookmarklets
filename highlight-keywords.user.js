// ==UserScript==
// @name         Highlight and Unhighlight Selected Text with Custom Highlight API
// @namespace    http://tampermonkey.net/
// @version      2024-08-15
// @description  Highlight and unhighlight selected text using the Custom Highlight API
// @author       Your Name
// @match        *://*/*
// @exclude      *://localhost:*/*
// @grant        GM_registerMenuCommand
// @grant        GM_unregisterMenuCommand
// @grant        GM_getValue
// @grant        GM_setValue
// @noframes
// ==/UserScript==

function getAllIndexes(arr, val) {
    let indexes = [];
    let i = -1;
    while ((i = arr.indexOf(val, i + 1)) != -1) {
        indexes.push(i);
    }
    return indexes;
}

function add_css(datas) {
    var head = document.getElementsByTagName('head')[0];

    datas.forEach(function(data) {
        var style;
        if (data.startsWith('http')) {
            style = document.createElement('link');
            var url = data;
            style.href = url;
            style.rel = 'stylesheet';
        } else {
            style = document.createElement('style');
            var raw_text = data;
            style.insertAdjacentHTML('beforeend', raw_text);
        }
        style.type = 'text/css';
        head.append(style);
    });
}

// [javascript - Find all text nodes in HTML page - Stack Overflow]( https://stackoverflow.com/questions/10730309/find-all-text-nodes-in-html-page )
/**
 * Retrieves an array of all text nodes under a given element.
 *
 * @param { Node } el - The element under which to search for text nodes.
 * @returns { Node[] } An array of text nodes found under the given element.
 */
function textNodesUnder(el) {
    const children = [] // Type: Node[]
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
    while (walker.nextNode()) {
        children.push(walker.currentNode)
    }
    return children
}

/**
 * Converts a hex color string to an RGB object.
 * @param {string} hex - The hex color string (e.g., "#123456").
 * @returns {object} - An object with properties r, g, and b.
 */
function hexToRGB(hex) {
    // Remove the hash at the start if it's there
    hex = hex.replace(/^#/, '');

    // Parse the hex string into RGB components
    let r, g, b;
    if (hex.length === 6) {
        // 6 digits (e.g., "RRGGBB")
        r = parseInt(hex.substring(0, 2), 16);
        g = parseInt(hex.substring(2, 4), 16);
        b = parseInt(hex.substring(4, 6), 16);
    } else if (hex.length === 3) {
        // 3 digits (e.g., "RGB")
        r = parseInt(hex.charAt(0) + hex.charAt(0), 16);
        g = parseInt(hex.charAt(1) + hex.charAt(1), 16);
        b = parseInt(hex.charAt(2) + hex.charAt(2), 16);
    } else {
        throw new Error('Invalid hex color format');
    }

    return {
        r,
        g,
        b
    };
}

let color_index = 0;
// NOTE: 20 colors x 1 = 20
const colors = Array(1).fill([
    '#bbdefb', // Light blue
    '#e1bee7', // Light purple
    '#ffcdd2', // Light red
    '#d3d3d3', // Light gray
    '#f8bbd0', // Light pink
    '#d1c4e9', // Light indigo
    '#e5e5e5', // Light white
    '#ffccbc', // Light orange
    '#ffe0b2', // Light amber
    '#e6e6fa', // Light lavender
    '#fce4ec', // Light pinkish
    '#cfd8dc', // Light blue-grey
    '#e8f5e9', // Light greenish
    '#fff9c4', // Light yellow
    '#ffecb3', // Light yellow-orange
    '#fff3e0', // Light peach
    '#e1f5fe', // Light azure
    '#f0f4c3', // Light yellow
    '#dcedc8', // Light lime
    '#c8e6c9', // Light green
]).flatMap(x => x);
let color_list = []
let color_index_stack = []
for (let i = 0; i < colors.length; i++) {
    color_index_stack.push(i);
}
const custom_css_content = colors.map((hex_color, i) => {
    const c = hexToRGB(hex_color);
    color_list.push(c);
    return `
::highlight(c${i}) {
    color: rgb(0 0 0 / 1.0);
    text-decoration: underline overline;
    text-decoration-color: rgb(${c.r*0.7} ${c.g*0.7} ${c.b*0.7} / 1.0);
    background-color: rgb(${c.r*1.0} ${c.g*1.0} ${c.b*1.0} / 1.0);
    -webkit-text-stroke-color: #ffffff; */
}
`
}).join('\n');
const highlight_map = new Map();
let prev_selected_color = null;

// Selection preview and floating action button
const PREVIEW_HIGHLIGHT_NAME = 'selection-preview';
const PREVIEW_ACTIVE_HIGHLIGHT_NAME = 'selection-preview-active';
const PREVIEW_DURATION = 1500;
const ICON_DISPLAY_DURATION = 3000;
let preview_timer = null;
let icon_timer = null;
let pending_selection = null;
let hover_preview_range = null;
let shift_sentence_mode = false;
let remove_button_timer = null;
let last_hover_x = 0;
let last_hover_y = 0;
const translation_enabled_initialized = GM_getValue('translation_enabled_initialized', false);
let translation_enabled = translation_enabled_initialized
    ? GM_getValue('translation_enabled', true)
    : true;
let translation_position = GM_getValue('translation_position', 'top');

GM_setValue('translation_enabled', translation_enabled);
GM_setValue('translation_enabled_initialized', true);
let translation_timer = null;
let translation_request_id = 0;
let active_translation_text = null;
const translator_map = new Map();
let translator_initializing = false;

(function() {
    'use strict';
    add_css([custom_css_content, `
        ::highlight(${PREVIEW_HIGHLIGHT_NAME}) {
            /* 直接文字をホバーしておらず、要素の大枠内にいるときの下線表示が煩わしいため、一時的にOFF */
            /*
            text-decoration: underline 2px dashed #2196f3;
            text-underline-offset: 3px;
            background-color: rgb(33 150 243 / 10%);
            */
        }

        ::highlight(${PREVIEW_ACTIVE_HIGHLIGHT_NAME}) {
            text-decoration: underline 2px solid #2196f3;
            text-underline-offset: 3px;
            background-color: rgb(33 150 243 / 10%);
        }

        #highlight-action-button {
            position: fixed;
            z-index: 2147483647;
            display: none;
            align-items: center;
            justify-content: center;
            width: 30px;
            height: 30px;
            padding: 0;
            border: 1px solid rgb(255 255 255 / 20%);
            border-radius: 50%;
            background: #fff;
            color: #fff;
            font: 14px/1 sans-serif;
            cursor: pointer;
            box-shadow: 0 2px 8px rgb(0 0 0 / 30%);
        }

        #highlight-action-button:hover {
            background: #555;
        }

        #highlight-remove-button {
            position: fixed;
            z-index: 2147483647;
            display: none;
            align-items: center;
            justify-content: center;
            width: 34px;
            height: 34px;
            padding: 5px;
            border: 1px solid #d32f2f;
            border-radius: 50%;
            background: #fff;
            color: #d32f2f;
            cursor: pointer;
            box-shadow: 0 2px 8px rgb(0 0 0 / 25%);
        }

        #highlight-remove-button:hover {
            background: #ffebee;
        }

        #highlight-translation-popup {
            position: fixed;
            z-index: 2147483647;
            display: none;
            max-width: min(640px, calc(100vw - 24px));
            max-height: 320px;
            overflow: auto;
            padding: 9px 12px;
            border: 1px solid #90caf9;
            border-radius: 7px;
            background: #fff;
            color: #222;
            font: 13px/1.55 sans-serif;
            white-space: pre-wrap;
            overflow-wrap: anywhere;
            box-shadow: 0 3px 14px rgb(0 0 0 / 22%);
        }

        #highlight-translation-popup .translation-label {
            display: block;
            margin-bottom: 3px;
            color: #1976d2;
            font-size: 11px;
            font-weight: 600;
        }
    `]);

    // Floating highlight button
    const highlight_button = document.createElement('button');
    highlight_button.id = 'highlight-action-button';
    highlight_button.type = 'button';
    highlight_button.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="21" height="21" aria-hidden="true"><path d="m4 17.5 11.8-11.8a2.1 2.1 0 0 1 3 3L7 20H4z" fill="#ffca28" stroke="#8d5a00" stroke-width="1.2" stroke-linejoin="round"/><path d="m14.7 6.8 3 3" stroke="#fff3cd" stroke-width="2"/><path d="m4 17.5 3 2.5-3 0z" fill="#ef8c00"/><path d="m18.2 4.9 1.1-1.1 2 2-1.1 1.1z" fill="#78909c"/></svg>';
    highlight_button.title = '選択した文字をハイライト';
    highlight_button.setAttribute('aria-label', '選択した文字をハイライト');
    document.body.appendChild(highlight_button);

    const highlight_remove_button = document.createElement('button');
    highlight_remove_button.id = 'highlight-remove-button';
    highlight_remove_button.type = 'button';
    highlight_remove_button.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="23" height="23" aria-hidden="true"><path d="m3.2 14.2 8.8-9a2 2 0 0 1 2.9 0l5.9 5.9-9.1 9.1H7.2z" fill="#ef5350" stroke="#9b2525" stroke-width="1.2" stroke-linejoin="round"/><path d="m10.1 7.2 7.1 7.1" stroke="#fff" stroke-width="2"/><path d="m7.2 20.2 4.5-4.5" stroke="#9b2525" stroke-width="1.2"/></svg>';
    document.body.appendChild(highlight_remove_button);

    const translation_popup = document.createElement('div');
    translation_popup.id = 'highlight-translation-popup';
    document.body.appendChild(translation_popup);

    let translation_menu_ids = [];
    function updateTranslationMenu() {
        translation_menu_ids.forEach(id => GM_unregisterMenuCommand(id));
        translation_menu_ids = [];
        translation_menu_ids.push(GM_registerMenuCommand(
            `✏️翻訳プレビュー: ${translation_enabled ? 'ON' : 'OFF'}（クリックで切替）`,
            () => {
                translation_enabled = !translation_enabled;
                GM_setValue('translation_enabled', translation_enabled);
                updateTranslationMenu();
                if (!translation_enabled) {
                    clearTimeout(translation_timer);
                    translation_request_id++;
                    translation_popup.style.display = 'none';
                } else {
                    initializeTranslators();
                    if (hover_preview_range) showHoverTranslation(hover_preview_range);
                }
            }
        ));
        translation_menu_ids.push(GM_registerMenuCommand(
            `⏹️翻訳結果の表示位置: ${translation_position === 'top' ? '⬆️上部' : '⬇️下部'}（クリックで切替）`,
            () => {
                translation_position = translation_position === 'top' ? 'bottom' : 'top';
                GM_setValue('translation_position', translation_position);
                updateTranslationMenu();
                if (translation_popup.style.display !== 'none' && hover_preview_range) {
                    showTranslationPopup(translation_popup.textContent, hover_preview_range.getBoundingClientRect());
                }
            }
        ));
    }
    updateTranslationMenu();
    if (translation_enabled) initializeTranslators();

    async function initializeTranslators() {
        if (translator_initializing || !('Translator' in self)) return;
        translator_initializing = true;
        try {
            for (const [sourceLanguage, targetLanguage] of [['ja', 'en'], ['en', 'ja']]) {
                const pair = `${sourceLanguage}-${targetLanguage}`;
                if (translator_map.has(pair)) continue;

                const availability = await Translator.availability({ sourceLanguage, targetLanguage });
                if (availability === 'unavailable') {
                    throw new Error(`${pair} の翻訳は利用できません。`);
                }

                const translator = await Translator.create({
                    sourceLanguage,
                    targetLanguage,
                    monitor(m) {
                        m.addEventListener('downloadprogress', event => {
                            if (translation_enabled && hover_preview_range) {
                                showTranslationPopup(
                                    `翻訳モデルをダウンロード中… ${Math.round(event.loaded * 100)}%`,
                                    hover_preview_range.getBoundingClientRect()
                                );
                            }
                        });
                    }
                });
                translator_map.set(pair, translator);
            }
            if (translation_enabled && hover_preview_range) showHoverTranslation(hover_preview_range);
        } catch (error) {
            console.warn('Translator APIの初期化に失敗しました。', error);
            if (translation_enabled && hover_preview_range) {
                showTranslationPopup(
                    `翻訳モデルを準備できませんでした: ${error.message || error}`,
                    hover_preview_range.getBoundingClientRect()
                );
            }
        } finally {
            translator_initializing = false;
        }
    }

    function hideTranslationPopup() {
        translation_popup.style.display = 'none';
        active_translation_text = null;
    }

    function showTranslationPopup(text, rect) {
        translation_popup.replaceChildren();
        /*
        const label = document.createElement('span');
        label.className = 'translation-label';
        label.textContent = '⭐️翻訳';
        translation_popup.append(label);
        */
        const content = document.createElement('span');
        content.textContent = text;
        translation_popup.append(content);
        const width = Math.min(440, window.innerWidth - 16);
        translation_popup.style.left = `${Math.min(Math.max(8, rect.left), window.innerWidth - width - 8)}px`;
        translation_popup.style.display = 'block';
        const popupHeight = translation_popup.getBoundingClientRect().height;
        const top = translation_position === 'top'
            ? rect.top - popupHeight - 8
            : rect.bottom + 8;
        translation_popup.style.top = `${Math.max(8, Math.min(top, window.innerHeight - popupHeight - 8))}px`;
    }

    function detectJapanese(text) {
        return /[\\u3040-\\u30ff\\u3400-\\u9fff]/.test(text);
    }

    async function translateHoverText(text, requestId) {
        if (!translation_enabled || !text.trim()) return;

        if (!('Translator' in self)) {
            if (requestId === translation_request_id && hover_preview_range) {
                showTranslationPopup('このブラウザはTranslator APIに対応していません。Chrome 138以降をご利用ください。', hover_preview_range.getBoundingClientRect());
            }
            return;
        }

        let sourceLanguage = null;
        try {
            if ('LanguageDetector' in self) {
                const detector = await LanguageDetector.create();
                const detections = await detector.detect(text);
                const detected = detections?.[0]?.detectedLanguage;
                if (detected?.startsWith('ja')) sourceLanguage = 'ja';
                else if (detected?.startsWith('en')) sourceLanguage = 'en';
            }
        } catch (error) {
            console.debug('Language detection unavailable:', error);
        }

        if (!sourceLanguage) sourceLanguage = detectJapanese(text) ? 'ja' : 'en';
        const targetLanguage = sourceLanguage === 'ja' ? 'en' : 'ja';

        try {
            const pair = `${sourceLanguage}-${targetLanguage}`;
            const translator = translator_map.get(pair);
            if (!translator) throw new Error('Tampermonkeyメニューから翻訳プレビューをONにして、翻訳モデルを準備してください。');

            const translated = await translator.translate(text);
            if (requestId !== translation_request_id || !translation_enabled || !hover_preview_range) return;
            showTranslationPopup(translated, hover_preview_range.getBoundingClientRect());
        } catch (error) {
            if (requestId === translation_request_id && hover_preview_range) {
                showTranslationPopup(`翻訳できませんでした: ${error.message || error}`, hover_preview_range.getBoundingClientRect());
            }
        }
    }

    function showHoverTranslation(range) {
        if (!translation_enabled || !range) return;
        const text = range.toString().trim();
        if (!text) {
            hideTranslationPopup();
            return;
        }

        // 同じプレビュー範囲内の移動では翻訳を再実行せず、表示位置だけ更新する。
        if (text === active_translation_text) {
            if (translation_popup.style.display !== 'none') {
                const label = translation_popup.querySelector('.translation-label');
                const content = translation_popup.querySelector('span:last-child');
                const popupText = content?.textContent || '';
                if (popupText) showTranslationPopup(popupText, range.getBoundingClientRect());
            }
            return;
        }

        clearTimeout(translation_timer);
        const requestId = ++translation_request_id;
        active_translation_text = text;
        hideTranslationPopup();
        active_translation_text = text;
        translation_timer = setTimeout(() => translateHoverText(text, requestId), 450);
    }

    function hideHighlightRemoveButton() {
        clearTimeout(remove_button_timer);
        highlight_remove_button.style.display = 'none';
        hovered_highlight_text = null;
    }

    function scheduleHideHighlightRemoveButton() {
        clearTimeout(remove_button_timer);
        remove_button_timer = setTimeout(() => {
            if (!highlight_remove_button.matches(':hover')) {
                highlight_remove_button.style.display = 'none';
                hovered_highlight_text = null;
            }
        }, 650);
    }

    function showHighlightRemoveButton(text, rect) {
        clearTimeout(remove_button_timer);
        hovered_highlight_text = text;
        highlight_remove_button.style.left = `${Math.min(Math.max(4, rect.right - 8), window.innerWidth - 38)}px`;
        highlight_remove_button.style.top = `${Math.max(4, rect.top + (rect.height - 34) / 2)}px`;
        highlight_remove_button.style.display = 'flex';
    }

    let hovered_highlight_text = null;

    highlight_remove_button.addEventListener('mouseenter', () => {
        clearTimeout(remove_button_timer);
    });

    highlight_remove_button.addEventListener('mouseleave', scheduleHideHighlightRemoveButton);

    highlight_remove_button.addEventListener('mousedown', event => {
        event.preventDefault();
        clearTimeout(remove_button_timer);
    });

    highlight_remove_button.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        if (hovered_highlight_text && highlight_map.has(hovered_highlight_text)) {
            unhighlightText(hovered_highlight_text);
        }
        hideHighlightRemoveButton();
    });

    function hideHighlightIcon() {
        highlight_button.style.display = 'none';
        pending_selection = null;
        clearTimeout(icon_timer);
    }

    function showHighlightIcon(selection, background_color) {
        if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
            hideHighlightIcon();
            return;
        }

        const text = selection.toString().trim();
        if (!text) {
            hideHighlightIcon();
            return;
        }

        const rect = selection.getRangeAt(0).getBoundingClientRect();
        if (!rect || (!rect.width && !rect.height)) {
            hideHighlightIcon();
            return;
        }

        pending_selection = { text, background_color };

        highlight_button.style.left = `${Math.min(Math.max(4, rect.right + 2), window.innerWidth - 36)}px`;
        highlight_button.style.top = `${Math.max(4, rect.top - 38)}px`;
        highlight_button.style.display = 'flex';

        clearTimeout(icon_timer);
        icon_timer = setTimeout(hideHighlightIcon, ICON_DISPLAY_DURATION);
    }

    function getRangeAtPoint(x, y) {
        let range = null;
        if (document.caretPositionFromPoint) {
            const position = document.caretPositionFromPoint(x, y);
            if (position) {
                range = document.createRange();
                range.setStart(position.offsetNode, position.offset);
                range.collapse(true);
            }
        } else if (document.caretRangeFromPoint) {
            range = document.caretRangeFromPoint(x, y);
        }
        return range;
    }

    function getWordRangeAtPoint(x, y, expandToSentence = false) {
        const caret = getRangeAtPoint(x, y);
        if (!caret || !caret.startContainer || caret.startContainer.nodeType !== Node.TEXT_NODE) return null;

        // Gather text from the nearest block so sentence segmentation can cross inline elements.
        let root = caret.startContainer.parentElement;
        while (root && root !== document.body && !/^(P|DIV|LI|BLOCKQUOTE|TD|TH|SECTION|ARTICLE|H[1-6])$/.test(root.tagName)) {
            root = root.parentElement;
        }
        if (!root) root = caret.startContainer.parentElement;

        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        const nodes = [];
        let fullText = '';
        let caretOffset = 0;
        let node;
        while ((node = walker.nextNode())) {
            const start = fullText.length;
            nodes.push({ node, start, end: start + node.textContent.length });
            if (node === caret.startContainer) caretOffset = start + caret.startOffset;
            fullText += node.textContent;
        }

        if (!fullText.trim() || !nodes.length) return null;

        let segment;
        if (expandToSentence) {
            const segmenter = new Intl.Segmenter('ja', { granularity: 'sentence' });
            segment = [...segmenter.segment(fullText)].find(item =>
                caretOffset >= item.index && caretOffset <= item.index + item.segment.length
            );
        } else {
            const locale = detectJapanese(fullText) ? 'ja' : 'en';
            const segmenter = new Intl.Segmenter(locale, { granularity: 'word' });
            segment = [...segmenter.segment(fullText)].find(item =>
                item.isWordLike && caretOffset >= item.index && caretOffset <= item.index + item.segment.length
            );
        }

        if (!segment) return null;
        const rangeStart = segment.index;
        const rangeEnd = segment.index + segment.segment.length;
        const startEntry = nodes.find(entry => rangeStart >= entry.start && rangeStart <= entry.end);
        const endEntry = [...nodes].reverse().find(entry => rangeEnd >= entry.start && rangeEnd <= entry.end);
        if (!startEntry || !endEntry) return null;

        const range = document.createRange();
        range.setStart(startEntry.node, rangeStart - startEntry.start);
        range.setEnd(endEntry.node, rangeEnd - endEntry.start);
        return range;
    }

    function findHighlightedTextAtPoint(x, y) {
        for (const [text, [highlight]] of highlight_map) {
            for (const range of highlight) {
                for (const rect of range.getClientRects()) {
                    if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
                        return { text, rect };
                    }
                }
            }
        }
        return null;
    }

    function isPointInsideRange(range, x, y) {
        return [...range.getClientRects()].some(rect =>
            x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom
        );
    }

    function updateHoverPreview(event) {
        if (event.type === 'mousemove') {
            last_hover_x = event.clientX;
            last_hover_y = event.clientY;
        }
        if (highlight_button.contains(event.target) || translation_popup.contains(event.target)) return;
        if (highlight_remove_button.contains(event.target)) {
            clearTimeout(remove_button_timer);
            return;
        }

        const highlighted = findHighlightedTextAtPoint(last_hover_x, last_hover_y);
        if (highlighted) {
            hideHighlightIcon();
            showHighlightRemoveButton(highlighted.text, highlighted.rect);
        } else if (highlight_remove_button.style.display === 'flex') {
            scheduleHideHighlightRemoveButton();
        }

        const range = getWordRangeAtPoint(last_hover_x, last_hover_y, shift_sentence_mode);
        if (!range || !range.toString().trim()) {
            hover_preview_range = null;
            CSS.highlights.delete(PREVIEW_HIGHLIGHT_NAME);
            CSS.highlights.delete(PREVIEW_ACTIVE_HIGHLIGHT_NAME);
            clearTimeout(translation_timer);
            translation_request_id++;
            hideTranslationPopup();
            return;
        }

        hover_preview_range = range.cloneRange();

        if (isPointInsideRange(hover_preview_range, last_hover_x, last_hover_y)) {
            CSS.highlights.delete(PREVIEW_HIGHLIGHT_NAME);
            CSS.highlights.set(PREVIEW_ACTIVE_HIGHLIGHT_NAME, new Highlight(hover_preview_range));
            showHoverTranslation(hover_preview_range);
        } else {
            CSS.highlights.delete(PREVIEW_ACTIVE_HIGHLIGHT_NAME);
            CSS.highlights.set(PREVIEW_HIGHLIGHT_NAME, new Highlight(hover_preview_range));
            clearTimeout(translation_timer);
            translation_request_id++;
            hideTranslationPopup();
        }
    }

    // Keep the selected text when the button is clicked.
    highlight_button.addEventListener('mousedown', event => {
        event.preventDefault();
    });

    highlight_button.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();

        if (!pending_selection) return;

        const { text, background_color } = pending_selection;
        if (highlight_map.has(text)) {
            unhighlightText(text);
        } else {
            highlightText(text, background_color);
        }

        // ハイライト適用後にブラウザの文字選択状態を解除する。
        window.getSelection()?.removeAllRanges();

        CSS.highlights.delete(PREVIEW_HIGHLIGHT_NAME);
        CSS.highlights.delete(PREVIEW_ACTIVE_HIGHLIGHT_NAME);
        clearTimeout(preview_timer);
        hideHighlightIcon();
    });

    function addKeywordHighlight(h, textNode, keyword) {
        var indexes = getAllIndexes(textNode.textContent, keyword);
        let length = keyword.length;
        indexes.forEach((index) => {
            const r = new Range();
            r.setStart(textNode, index);
            r.setEnd(textNode, index + length);
            h.add(r);
        });
    }

    function highlightText(text, background_color = null) {
        console.log("🟨🖊highlightText", text);

        const h = new Highlight();
        let elements = textNodesUnder(document.body);
        elements.forEach((element) => {
            addKeywordHighlight(h, element, text);
        });
        if (color_index_stack.length == 0) {
            console.error("There is no color left to hightlight!");
            return;
        }
        let color_index = null;
        if (background_color) {
            let base_colors = [background_color];
            if (prev_selected_color) base_colors.push(prev_selected_color);
            let ret = getFurthestColor(base_colors, color_index_stack.map((x) => color_list[x]));
            color_index = color_index_stack.splice(ret.index, 1)[0];
            prev_selected_color = color_list[color_index];
        } else {
            color_index = color_index_stack.pop();
        }
        CSS.highlights.set(`c${color_index}`, h);
        highlight_map.set(text, [h, color_index])
    }

    function unhighlightText(text) {
        console.log("🟨🧹unhighlightText", text);
        let [h, color_index] = highlight_map.get(text)
        highlight_map.delete(text)
        color_index_stack.push(color_index);
        CSS.highlights.delete(`c${color_index}`);
    }

    function rerunHighLighting() {
        if (highlight_map.length == 0) {
            return;
        }
        let elements = textNodesUnder(document.body);
        highlight_map.forEach(([h, color_index], keyword) => {
            h.clear();
            elements.forEach((element) => {
                addKeywordHighlight(h, element, keyword);
            });
        })
    }

    function parse_css_rgb_text(css_rgb_text) {
        const rgbRegex = /^rgba?\((\d+),\s*(\d+),\s*(\d+)(,\s*([0-9.]+))?\)$/;
        const match = css_rgb_text.match(rgbRegex);
        if (!match) {
            return null;
        }
        const r = parseInt(match[1], 10);
        const g = parseInt(match[2], 10);
        const b = parseInt(match[3], 10);
        const a = match[5] ? parseFloat(match[5]) : 255;
        return {
            r,
            g,
            b,
            a
        };
    }

    function calculateDistance(color1, color2) {
        return Math.sqrt(
            Math.pow(color1.r - color2.r, 2) +
            Math.pow(color1.g - color2.g, 2) +
            Math.pow(color1.b - color2.b, 2)
        );
    }

    function getFurthestColor(targetColors, colorArray) {
        let maxValue = -1;
        let furthestColor = null;
        let index = -1;
        let i = 0;

        for (const color of colorArray) {
            let v = 0.0;
            for (const targetColor of targetColors) {
                let distance = calculateDistance(targetColor, color);
                v += distance * distance;
            }
            if (v > maxValue) {
                maxValue = v;
                furthestColor = color;
                index = i;
            }
            i += 1;
        }

        return {
            index: index,
            value: furthestColor
        };
    }

    function toggleHighlight(event) {
        const selection = window.getSelection();

        if (!selection || selection.isCollapsed) {
            hideHighlightIcon();
            return;
        }

        const selectedText = selection.toString().trim();
        if (!selectedText) {
            hideHighlightIcon();
            return;
        }

        // Find the background color from the event target and its ancestors.
        let element = event.target;
        const ancestors = [element]; // with a self element
        while (element.parentNode && element.parentNode != document) {
            element = element.parentNode;
            ancestors.push(element);
        }

        let background_color = null;
        for (let i = 0; i < ancestors.length; i++) {
            let e = ancestors[i];
            let background_color_text = window.getComputedStyle(e, null).getPropertyValue('background-color');
            let c = parse_css_rgb_text(background_color_text);
            if (c && c.a != 0) {
                background_color = c;
                break;
            }
        }

        // Selection alone does not highlight. It only displays the action icon.
        showHighlightIcon(selection, background_color);
    }

    // Shiftを押すたびに単語／文章プレビューを切り替え、文章モードでダブルクリックすると文章全体を選択してコピーする。
    async function previewSelectedText(event) {
        let range = hover_preview_range;
        if (shift_sentence_mode) {
            range = getWordRangeAtPoint(event.clientX, event.clientY, true) || range;
            if (range) {
                const selection = window.getSelection();
                selection.removeAllRanges();
                selection.addRange(range);
            }
        }
        if (!range) return;
        const text = range.toString().trim();
        if (!text) return;

        try {
            await navigator.clipboard.writeText(text);
        } catch (error) {
            console.warn('クリップボードへのコピーに失敗しました。', error);
        }
    }

    // NOTE: 選択後はアイコンを表示し、クリックされた場合のみハイライトする。
    document.addEventListener('mouseup', toggleHighlight);
    document.addEventListener('mousemove', updateHoverPreview, { passive: true });
    document.addEventListener('dblclick', previewSelectedText);
    document.addEventListener('keydown', event => {
        if (event.key === 'Shift' && !event.repeat) {
            shift_sentence_mode = !shift_sentence_mode;
            updateHoverPreview(event);
        }
    });
    document.addEventListener('keyup', event => {
        if (event.key === 'Shift') updateHoverPreview(event);
    });

    // Hide the icon when clicking elsewhere.
    document.addEventListener('mousedown', event => {
        if (!highlight_button.contains(event.target)) {
            hideHighlightIcon();
        }
        if (!highlight_remove_button.contains(event.target) && !findHighlightedTextAtPoint(event.clientX, event.clientY)) {
            scheduleHideHighlightRemoveButton();
        }
    });

    // Keyboard-based text selection (e.g. Shift + Arrow keys).
    document.addEventListener('keyup', event => {
        if (event.shiftKey || event.key.startsWith('Arrow')) {
            toggleHighlight(event);
        }
    });

    const callback = function(mutationsList, observer) {
        for (let mutation of mutationsList) {
            if (mutation.type === 'characterData') {
                let node = mutation.target;
                console.log("🟨🖊update highlightText", node.data);
                highlight_map.forEach((keyword, [h, color_index]) => {
                    addKeywordHighlight(h, node, keyword);
                })
            }
            if (mutation.addedNodes.length > 0) {
                mutation.addedNodes.forEach(node => {
                    if (node.nodeType === Node.TEXT_NODE) {
                        if (!node.textContent.trim()) {
                            return;
                        }
                        console.log("🟨🖊update highlightText", node.textContent);
                        highlight_map.forEach(([h, color_index], keyword) => {
                            addKeywordHighlight(h, node, keyword);
                        })
                    }
                });
            }
        }
    };

    // NOTE: GitHubのPRでexpandした範囲を正しく検知できないので、コメントアウトしている(空のクリック実行時に単純にページ全体をハイライトし直す処理とした)
    // const observer = new MutationObserver(callback);
    // observer.observe(document.body, { childList: true, subtree: true });
})();