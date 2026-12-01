// ==UserScript==
// @name           Tiberium Alliances Chat & Message Translator
// @version        1.9.9
// @namespace      https://alliances.commandandconquer.com/
// @description    Faction-themed (GDI/Nod) movable custom chat overlay with Paste Coords bridge, All/Whisper/Alliances/Global tabs, inline Auto-TR toggle in header, clickable player names & coordinates, mail box Tr, highlight-to-translate & outbound !tr
// @match          https://*.alliances.commandandconquer.com/*/index.aspx*
// @grant          none
// ==/UserScript==

(function () {
    'use strict';

    const main = function () {
        'use strict';

        const CONFIG = {
            targetLang: (navigator.language || 'en').split('-')[0],
            autoTranslate: true,
            customChatEnabled: true,
            buttonColor: '#1a73e8',
            inlineColor: '#7be0ff',
            popupBg: '#141c26',
            popupText: '#e8f5e9',
            popupBorder: '#4da6ff'
        };

        const CUSTOM_CHAT_POS_KEY = 'cd_custom_chat_pos_v1';
        const translationCache = new Map();
        const pendingChatKeys = new Set();
        const optimisticMessages = [];

        let activeChannel = 'all'; // 'all' | 'whisper' | 'alliances' | 'global'
        let nativeHidden = false;
        let lastNativeTarget = null;
        let customChatDragging = false;
        let customChatManualPos = null;
        let lastSeenNativeCoordsToken = '';
        let syncTimerId = null;
        let activePopup = null;
        let selectionBtn = null;

        try {
            const savedPos = JSON.parse(localStorage.getItem(CUSTOM_CHAT_POS_KEY) || 'null');
            if (savedPos && typeof savedPos.left === 'number' && typeof savedPos.top === 'number') {
                customChatManualPos = { left: savedPos.left, top: savedPos.top };
            }
        } catch (_) { }

        function removeActivePopup() {
            if (activePopup && activePopup.parentNode) {
                activePopup.parentNode.removeChild(activePopup);
            }
            activePopup = null;
        }

        function removeSelectionBtn() {
            if (selectionBtn && selectionBtn.parentNode) {
                selectionBtn.parentNode.removeChild(selectionBtn);
            }
            selectionBtn = null;
        }

        function escapeHtml(s) {
            return String(s).replace(/[<>&"]/g, c => ({
                '<': '&lt;',
                '>': '&gt;',
                '&': '&amp;',
                '"': '&quot;'
            }[c]));
        }

        function nowTime() {
            const d = new Date();
            return [d.getHours(), d.getMinutes(), d.getSeconds()]
                .map(n => String(n).padStart(2, '0'))
                .join(':');
        }

        function detectPlayerFaction() {
            try {
                const mainData = typeof ClientLib !== 'undefined' && ClientLib.Data && ClientLib.Data.MainData
                    ? ClientLib.Data.MainData.GetInstance()
                    : null;
                const player = mainData && typeof mainData.get_Player === 'function'
                    ? mainData.get_Player()
                    : null;

                const candidates = [
                    player && typeof player.get_Faction === 'function' ? player.get_Faction() : null,
                    player && typeof player.get_FactionType === 'function' ? player.get_FactionType() : null,
                    mainData && typeof mainData.get_Alliance === 'function' && mainData.get_Alliance() && typeof mainData.get_Alliance().get_Faction === 'function'
                        ? mainData.get_Alliance().get_Faction()
                        : null
                ];

                for (const val of candidates) {
                    if (val === null || val === undefined) continue;
                    const s = String(val).toLowerCase();
                    if (s === '2' || s.includes('nod')) return 'nod';
                    if (s === '1' || s.includes('gdi')) return 'gdi';
                }
            } catch (_) { }
            return 'gdi';
        }

        function applyFactionTheme(panel) {
            if (!panel) return 'gdi';
            const faction = detectPlayerFaction();
            if (panel.dataset.faction !== faction) {
                panel.dataset.faction = faction;
            }
            return faction;
        }

        function showFloatingTranslation(x, y, headerLabel, translatedText) {
            removeActivePopup();

            const popup = document.createElement('div');
            popup.className = 'ta-tr-popup';
            popup.innerHTML = `
                <div class="ta-tr-popup-header">
                    <span>${escapeHtml(headerLabel)}</span>
                    <span class="ta-tr-popup-close" title="Close">✕</span>
                </div>
                <div class="ta-tr-popup-body"></div>
            `;
            popup.querySelector('.ta-tr-popup-body').textContent = translatedText;
            popup.querySelector('.ta-tr-popup-close').addEventListener('click', (e) => {
                e.stopPropagation();
                removeActivePopup();
            });

            document.body.appendChild(popup);
            activePopup = popup;

            const pRect = popup.getBoundingClientRect();
            let top = y - pRect.height - 10;
            if (top < 10) top = y + 24;
            top = Math.min(window.innerHeight - pRect.height - 10, Math.max(10, top));

            let left = x - pRect.width / 2;
            left = Math.min(window.innerWidth - pRect.width - 12, Math.max(12, left));

            popup.style.top = `${Math.round(top)}px`;
            popup.style.left = `${Math.round(left)}px`;
        }

        async function translateText(text, targetLang = CONFIG.targetLang) {
            const cleanText = String(text || '').trim();
            if (!cleanText) return null;

            const cacheKey = `${targetLang}::${cleanText}`;
            if (translationCache.has(cacheKey)) {
                return translationCache.get(cacheKey);
            }

            const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(targetLang)}&dt=t&q=${encodeURIComponent(cleanText)}`;
            const response = await fetch(url);
            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }

            const data = await response.json();
            const translated = (data[0] || []).map(part => part[0]).join('');
            const detectedLang = data[2] || '?';

            const result = { text: translated, sourceLang: detectedLang };
            translationCache.set(cacheKey, result);
            return result;
        }

        async function translateAndPopup(text, x, y, btnEl) {
            const clean = (text || '').trim();
            if (!clean || clean.length < 2) return;

            if (btnEl) btnEl.textContent = '...';

            try {
                const res = await translateText(clean, CONFIG.targetLang);
                if (!res || !res.text) {
                    if (btnEl) btnEl.textContent = 'Tr';
                    return;
                }

                const header = `[${String(res.sourceLang).toUpperCase()}→${CONFIG.targetLang.toUpperCase()}]`;
                if (btnEl) {
                    btnEl.textContent = `${String(res.sourceLang).toUpperCase()}→${CONFIG.targetLang.toUpperCase()}`;
                    btnEl.classList.add('ta-tr-done');
                }
                showFloatingTranslation(x, y, header, res.text);
            } catch (err) {
                console.warn('[TA Translator] Error:', err);
                if (btnEl) btnEl.textContent = 'Err';
            }
        }

        function injectStyles() {
            if (document.getElementById('ta-chat-tr-styles')) return;
            const style = document.createElement('style');
            style.id = 'ta-chat-tr-styles';
            style.textContent = `
                .ta-tr-msg-end {
                    display: inline-block;
                    margin-left: 6px;
                    padding: 1px 6px;
                    font-size: 10px;
                    font-weight: bold;
                    font-family: sans-serif;
                    color: #ffffff;
                    background: ${CONFIG.buttonColor};
                    border: 1px solid #90caf9;
                    border-radius: 3px;
                    cursor: pointer;
                    user-select: none;
                    vertical-align: middle;
                    z-index: 2147483647;
                }
                .ta-tr-msg-end:hover {
                    filter: brightness(1.15);
                }
                .ta-tr-msg-end.ta-tr-done {
                    background: #1b5e20;
                    border-color: #66bb6a;
                }
                .ta-tr-sel-btn {
                    position: fixed;
                    z-index: 2147483647;
                    padding: 4px 9px;
                    font-size: 11px;
                    font-weight: bold;
                    font-family: sans-serif;
                    color: #ffffff;
                    background: #1a73e8;
                    border: 1px solid #90caf9;
                    border-radius: 4px;
                    box-shadow: 0 4px 12px rgba(0,0,0,0.5);
                    cursor: pointer;
                }
                .ta-tr-popup {
                    position: fixed;
                    z-index: 2147483647;
                    max-width: 480px;
                    min-width: 240px;
                    max-height: 60vh;
                    overflow-y: auto;
                    background: ${CONFIG.popupBg};
                    color: ${CONFIG.popupText};
                    border: 1px solid ${CONFIG.popupBorder};
                    border-radius: 6px;
                    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.65);
                    font-family: sans-serif;
                    font-size: 12px;
                    line-height: 1.45;
                }
                .ta-tr-popup-header {
                    display: flex;
                    justify-content: space-between;
                    align-items: center;
                    padding: 5px 10px;
                    background: rgba(77, 166, 255, 0.16);
                    border-bottom: 1px solid rgba(77, 166, 255, 0.3);
                    font-size: 11px;
                    font-weight: bold;
                    color: #90caf9;
                }
                .ta-tr-popup-close {
                    cursor: pointer;
                    padding: 0 4px;
                    color: #cfd8dc;
                }
                .ta-tr-popup-close:hover {
                    color: #ffffff;
                }
                .ta-tr-popup-body {
                    padding: 8px 10px;
                    white-space: pre-wrap;
                    word-break: break-word;
                }
                /* Commented out floating Auto-TR bar & external dock/line overlays while using custom chat box
                #ta-auto-tr-box { ... }
                #ta-chat-tr-overlay { ... }
                #ta-chat-tr-strip { ... }
                */
                #cd-custom-chat-box,
                #cd-custom-chat-box[data-faction="gdi"] {
                    position: fixed;
                    z-index: 2147483646;
                    display: none;
                    flex-direction: column;
                    background: rgba(12, 20, 31, 0.96);
                    border: 1px solid #38bdf8;
                    border-radius: 6px;
                    box-shadow: 0 8px 24px rgba(0, 12, 28, 0.72), inset 0 0 0 1px rgba(125, 211, 252, 0.14);
                    color: #e2f1ff;
                    font: 12px/1.35 "Segoe UI", Arial, sans-serif;
                    overflow: hidden;
                }
                #cd-custom-chat-box[data-faction="nod"] {
                    background: rgba(20, 11, 14, 0.96);
                    border: 1px solid #ef4444;
                    box-shadow: 0 8px 24px rgba(28, 0, 4, 0.75), inset 0 0 0 1px rgba(248, 113, 113, 0.16);
                    color: #fde8e8;
                }
                #cd-cchat-header {
                    display: flex;
                    justify-content: space-between;
                    align-items: center;
                    padding: 4px 8px;
                    background: linear-gradient(180deg, #17283d 0%, #101b29 100%);
                    border-bottom: 1px solid #2b4c70;
                    font-weight: 600;
                    font-size: 11px;
                    gap: 6px;
                    cursor: grab;
                    user-select: none;
                }
                #cd-custom-chat-box[data-faction="nod"] #cd-cchat-header {
                    background: linear-gradient(180deg, #2d1218 0%, #1b0b0f 100%);
                    border-bottom-color: #5c1d28;
                }
                #cd-cchat-header:active {
                    cursor: grabbing;
                }
                #cd-cchat-auto-tr-btn {
                    border-radius: 3px;
                    padding: 1px 6px;
                    font-size: 10px;
                    font-weight: 700;
                    cursor: pointer;
                    border: 1px solid #4da6ff;
                    background: #1e293b;
                    color: #ffffff;
                }
                #cd-cchat-auto-tr-btn.is-on {
                    background: #15803d;
                    border-color: #4ade80;
                    color: #ffffff;
                }
                #cd-cchat-snap-btn,
                #cd-cchat-toggle-native {
                    background: rgba(15, 23, 42, 0.78);
                    color: #dbeafe;
                    border: 1px solid rgba(125, 211, 252, 0.35);
                    border-radius: 3px;
                    padding: 1px 6px;
                    font-size: 10px;
                    cursor: pointer;
                }
                #cd-custom-chat-box[data-faction="nod"] #cd-cchat-snap-btn,
                #cd-custom-chat-box[data-faction="nod"] #cd-cchat-toggle-native {
                    background: rgba(38, 14, 20, 0.85);
                    color: #fecaca;
                    border-color: rgba(248, 113, 113, 0.38);
                }
                #cd-cchat-snap-btn:hover,
                #cd-cchat-toggle-native:hover {
                    filter: brightness(1.18);
                }
                #cd-cchat-tabs {
                    display: flex;
                    gap: 3px;
                    padding: 4px 6px;
                    background: #0b131e;
                    border-bottom: 1px solid #1e354f;
                }
                #cd-custom-chat-box[data-faction="nod"] #cd-cchat-tabs {
                    background: #12080b;
                    border-bottom-color: #3d141c;
                }
                #cd-cchat-tabs button {
                    flex: 1;
                    padding: 2px 6px;
                    font-size: 11px;
                    background: rgba(255, 255, 255, 0.04);
                    color: #94a3b8;
                    border: 1px solid rgba(148, 163, 184, 0.25);
                    border-radius: 3px;
                    cursor: pointer;
                }
                #cd-custom-chat-box[data-faction="gdi"] #cd-cchat-tabs button.is-active {
                    background: #0284c7;
                    color: #ffffff;
                    border-color: #7dd3fc;
                    font-weight: 600;
                }
                #cd-custom-chat-box[data-faction="nod"] #cd-cchat-tabs button.is-active {
                    background: #b91c1c;
                    color: #ffffff;
                    border-color: #f87171;
                    font-weight: 600;
                }
                #cd-cchat-feed {
                    flex: 1;
                    overflow-y: auto;
                    padding: 6px 8px;
                    display: flex;
                    flex-direction: column;
                    gap: 4px;
                }
                .cd-cchat-channel {
                    color: #7dd3fc;
                }
                #cd-custom-chat-box[data-faction="nod"] .cd-cchat-channel {
                    color: #fca5a5;
                }
                .cd-cchat-player {
                    color: #93c5fd;
                    cursor: pointer;
                    text-decoration: underline;
                    text-decoration-style: dotted;
                }
                #cd-custom-chat-box[data-faction="nod"] .cd-cchat-player {
                    color: #f87171;
                }
                .cd-cchat-player:hover {
                    filter: brightness(1.2);
                    text-decoration-style: solid;
                }
                .cd-cchat-coord {
                    color: #34d399;
                    font-weight: 600;
                    cursor: pointer;
                    text-decoration: underline;
                }
                .cd-cchat-coord:hover {
                    color: #6ee7b7;
                }
                #cd-cchat-form {
                    display: flex;
                    gap: 4px;
                    padding: 5px;
                    background: linear-gradient(180deg, #101b29 0%, #0b131e 100%);
                    border-top: 1px solid #2b4c70;
                }
                #cd-custom-chat-box[data-faction="nod"] #cd-cchat-form {
                    background: linear-gradient(180deg, #1b0b0f 0%, #12080b 100%);
                    border-top-color: #5c1d28;
                }
                #cd-cchat-input {
                    flex: 1;
                    background: rgba(5, 10, 18, 0.88);
                    color: #f8fafc;
                    border: 1px solid rgba(125, 211, 252, 0.32);
                    border-radius: 4px;
                    padding: 4px 7px;
                    font-size: 12px;
                    outline: none;
                }
                #cd-custom-chat-box[data-faction="nod"] #cd-cchat-input {
                    background: rgba(14, 5, 8, 0.9);
                    border-color: rgba(248, 113, 113, 0.35);
                }
                #cd-cchat-send {
                    background: #0284c7;
                    color: #fff;
                    border: 1px solid #38bdf8;
                    border-radius: 4px;
                    padding: 4px 10px;
                    font-size: 11px;
                    font-weight: 600;
                    cursor: pointer;
                }
                #cd-custom-chat-box[data-faction="nod"] #cd-cchat-send {
                    background: #b91c1c;
                    border-color: #ef4444;
                }
            `;
            document.head.appendChild(style);

            document.addEventListener('click', (e) => {
                if (activePopup && !activePopup.contains(e.target) && !e.target.classList.contains('ta-tr-msg-end') && !e.target.classList.contains('ta-tr-sel-btn')) {
                    removeActivePopup();
                }
            });
        }

        function setAutoTranslateEnabled(enabled) {
            CONFIG.autoTranslate = Boolean(enabled);
            const btn = document.getElementById('cd-cchat-auto-tr-btn');
            if (btn) {
                btn.classList.toggle('is-on', CONFIG.autoTranslate);
                btn.textContent = `Auto-TR (${CONFIG.targetLang.toUpperCase()}): ${CONFIG.autoTranslate ? 'ON' : 'OFF'}`;
            }
            syncChatViews();
        }

        function setupSelectionTranslate() {
            document.addEventListener('mouseup', (e) => {
                if (e.target && (e.target.classList.contains('ta-tr-sel-btn') || e.target.closest('.ta-tr-popup, #cd-custom-chat-box'))) return;

                setTimeout(() => {
                    const sel = window.getSelection();
                    const text = sel ? sel.toString().trim() : '';
                    removeSelectionBtn();

                    if (!text || text.length < 2) return;

                    const range = sel.getRangeAt(0);
                    const rect = range.getBoundingClientRect();
                    if (!rect || (rect.width === 0 && rect.height === 0)) return;

                    const btn = document.createElement('button');
                    btn.className = 'ta-tr-sel-btn';
                    btn.textContent = `Translate → ${CONFIG.targetLang.toUpperCase()}`;
                    btn.style.top = `${Math.max(8, Math.round(rect.top - 30))}px`;
                    btn.style.left = `${Math.max(8, Math.round(rect.left))}px`;

                    btn.addEventListener('click', (ev) => {
                        ev.stopPropagation();
                        removeSelectionBtn();
                        translateAndPopup(text, rect.left + rect.width / 2, rect.top, null);
                    });

                    document.body.appendChild(btn);
                    selectionBtn = btn;
                }, 20);
            });

            document.addEventListener('keydown', (e) => {
                if (e.altKey && e.key.toLowerCase() === 't') {
                    const sel = window.getSelection();
                    const text = sel ? sel.toString().trim() : '';
                    if (!text) return;
                    e.preventDefault();
                    removeSelectionBtn();
                    const rect = sel.getRangeAt(0).getBoundingClientRect();
                    translateAndPopup(text, rect.left + rect.width / 2, rect.top, null);
                }
            });
        }

        function extractCleanText(el) {
            const clone = el.cloneNode(true);
            clone.querySelectorAll('.ta-tr-msg-end').forEach(node => node.remove());
            return (clone.innerText || clone.textContent || '').trim();
        }

        function classifyChannel(rawChannel, fullLine) {
            const ch = String(rawChannel || '').trim().toLowerCase();
            const line = String(fullLine || '').toLowerCase();
            if (ch.includes('whisper') || line.includes('whisper to ') || line.includes('whispers to you')) {
                return 'whisper';
            }
            if (ch.includes('alliance')) {
                return 'alliances';
            }
            return 'global';
        }

        function parseChatLine(line) {
            let m = line.match(/^(\d{1,2}:\d{2}(?::\d{2})?)\s*\[([^\]]+)\]\s*\[([^\]]+)\]:\s*(.+)$/);
            if (m) {
                return {
                    time: m[1],
                    channel: classifyChannel(m[2], line),
                    channelLabel: m[2].trim(),
                    sender: m[3].trim(),
                    body: m[4].trim()
                };
            }
            m = line.match(/^(?:(\d{1,2}:\d{2}(?::\d{2})?)\s+)?whisper\s+to\s+\[([^\]]+)\]:\s*(.+)$/i);
            if (m) {
                return {
                    time: m[1] || nowTime(),
                    channel: 'whisper',
                    channelLabel: 'Whisper →',
                    sender: m[2].trim(),
                    body: m[3].trim()
                };
            }
            m = line.match(/^(?:(\d{1,2}:\d{2}(?::\d{2})?)\s+)?\[([^\]]+)\]\s+whispers\s+to\s+you:\s*(.+)$/i);
            if (m) {
                return {
                    time: m[1] || nowTime(),
                    channel: 'whisper',
                    channelLabel: 'Whisper ←',
                    sender: m[2].trim(),
                    body: m[3].trim()
                };
            }
            return null;
        }

        function formatBodyWithCoords(bodyText) {
            return escapeHtml(bodyText).replace(/\b(\d{1,4}):(\d{1,4})\b/g, (full, x, y) => {
                return `<span class="cd-cchat-coord" data-x="${escapeHtml(x)}" data-y="${escapeHtml(y)}" title="Center map on ${escapeHtml(x)}:${escapeHtml(y)}">${escapeHtml(full)}</span>`;
            });
        }

        function jumpToCoords(x, y) {
            const coordX = Number(x);
            const coordY = Number(y);
            if (!Number.isFinite(coordX) || !Number.isFinite(coordY)) return false;

            try {
                const vis = typeof ClientLib !== 'undefined' && ClientLib.Vis && ClientLib.Vis.VisMain
                    ? ClientLib.Vis.VisMain.GetInstance()
                    : null;

                if (vis && typeof vis.CenterGridPosition === 'function') {
                    vis.CenterGridPosition(coordX, coordY);
                    return true;
                }

                const world = vis && typeof vis.get_World === 'function' ? vis.get_World() : null;
                if (world) {
                    if (typeof world.CenterRegionCoordinates === 'function') {
                        world.CenterRegionCoordinates(coordX, coordY);
                        return true;
                    }
                    if (typeof world.CenterView === 'function') {
                        world.CenterView(coordX, coordY);
                        return true;
                    }
                }
            } catch (err) {
                console.warn('[TA Translator] Coordinate jump error:', err);
            }

            return false;
        }

        function startWhisperTo(playerName) {
            const name = String(playerName || '').trim();
            if (!name) return;
            const inputEl = document.getElementById('cd-cchat-input');
            if (!inputEl) return;
            const cur = inputEl.value.trim();
            if (/^\/w(?:hisper)?\s+\S+\s*/i.test(cur)) {
                inputEl.value = cur.replace(/^\/w(?:hisper)?\s+\S+\s*/i, `/w ${name} `);
            } else {
                inputEl.value = `/w ${name} ${cur}`.trimEnd() + (cur ? '' : ' ');
            }
            inputEl.focus();
        }

        function insertTextIntoCustomChatInput(snippet) {
            const customInput = document.getElementById('cd-cchat-input');
            if (!customInput || !snippet) return;

            const start = typeof customInput.selectionStart === 'number' ? customInput.selectionStart : customInput.value.length;
            const end = typeof customInput.selectionEnd === 'number' ? customInput.selectionEnd : customInput.value.length;
            const before = customInput.value.slice(0, start);
            const after = customInput.value.slice(end);
            const spacerBefore = before && !/\s$/.test(before) ? ' ' : '';
            const spacerAfter = after && !/^\s/.test(after) ? ' ' : '';
            const inserted = `${spacerBefore}${snippet}${spacerAfter}`;

            customInput.value = `${before}${inserted}${after}`;
            const caret = before.length + inserted.length;
            customInput.focus();
            if (typeof customInput.setSelectionRange === 'function') {
                customInput.setSelectionRange(caret, caret);
            }
            customInput.dispatchEvent(new Event('input', { bubbles: true }));
        }

        function syncPasteCoordsToCustomInput(nativeInput) {
            if (!nativeInput) return;
            const customPanel = document.getElementById('cd-custom-chat-box');
            if (!customPanel || customPanel.style.display === 'none') return;

            const raw = String(nativeInput.value || '');
            const match = raw.match(/\[coords\]\d+:\d+\[\/coords\]/i);
            if (!match) return;

            const token = match[0];
            if (token === lastSeenNativeCoordsToken) return;
            lastSeenNativeCoordsToken = token;

            nativeInput.value = raw.replace(token, '').trim();
            nativeInput.dispatchEvent(new Event('input', { bubbles: true }));

            insertTextIntoCustomChatInput(token);
            setTimeout(() => {
                lastSeenNativeCoordsToken = '';
            }, 600);
        }

        function setupPasteCoordsBridge() {
            document.addEventListener('click', (e) => {
                const btn = e.target && e.target.closest ? e.target.closest('button, div, span, a') : null;
                if (!btn) return;
                const label = (btn.textContent || '').trim();
                if (!/^paste\s*coords$/i.test(label)) return;

                const native = findNativeChat();
                if (!native || !native.input) return;

                setTimeout(() => syncPasteCoordsToCustomInput(native.input), 25);
                setTimeout(() => syncPasteCoordsToCustomInput(native.input), 120);
            }, true);
        }

        function findNativeChat() {
            const input = Array.from(document.querySelectorAll('input')).find(i => {
                const r = i.getBoundingClientRect();
                return r.width >= 200 && r.height >= 15 && r.height <= 45 && r.top >= window.innerHeight * 0.5 && !i.closest('#cd-custom-chat-box');
            });
            if (!input) return null;

            let box = input.parentElement;
            for (let d = 0; box && d < 14; d++, box = box.parentElement) {
                const r = box.getBoundingClientRect();
                if (r.height > 150 && r.width > 240 && r.width < window.innerWidth * 0.6) {
                    const next = box.parentElement;
                    if (next) {
                        const nr = next.getBoundingClientRect();
                        if (nr.width > r.width && nr.width < window.innerWidth * 0.55 && nr.height >= r.height) {
                            box = next;
                            continue;
                        }
                    }
                    break;
                }
            }
            if (!box) return null;
            return { box, input, rect: box.getBoundingClientRect() };
        }

        function applyNativeVisibility(target) {
            if (!target) return;
            target.style.visibility = nativeHidden ? 'hidden' : '';
            target.style.opacity = nativeHidden ? '0' : '';
            target.style.pointerEvents = nativeHidden ? 'none' : '';
        }

        /* Commented out dock box & line overlays:
        function ensureLineOverlay() { ... }
        function ensureDockedBox() { ... }
        */

        function queueChatBodyTranslation(body) {
            const key = `${CONFIG.targetLang}::${body}`;
            if (translationCache.has(key) || pendingChatKeys.has(key)) return;
            pendingChatKeys.add(key);
            translateText(body, CONFIG.targetLang)
                .then(() => {
                    pendingChatKeys.delete(key);
                    syncChatViews();
                })
                .catch(() => {
                    pendingChatKeys.delete(key);
                });
        }

        function sendViaNativeInput(nativeInput, text) {
            if (!nativeInput || !text.trim()) return;
            const trimmed = text.trim();
            const whisperMatch = trimmed.match(/^\/w(?:hisper)?\s+(\S+)\s+(.+)$/i);
            const displayChannel = whisperMatch
                ? 'whisper'
                : (activeChannel === 'alliances' ? 'alliances' : 'global');
            const displaySender = whisperMatch ? whisperMatch[1] : 'You';
            const displayLabel = whisperMatch ? 'Whisper →' : 'Sent';
            const displayBody = whisperMatch ? whisperMatch[2].trim() : trimmed;

            optimisticMessages.push({
                time: nowTime(),
                channel: displayChannel,
                channelLabel: displayLabel,
                sender: displaySender,
                body: displayBody,
                createdAt: Date.now(),
                optimistic: true
            });

            nativeInput.focus();
            nativeInput.value = trimmed;
            nativeInput.dispatchEvent(new Event('input', { bubbles: true }));
            for (const type of ['keydown', 'keypress', 'keyup']) {
                nativeInput.dispatchEvent(new KeyboardEvent(type, {
                    key: 'Enter',
                    code: 'Enter',
                    keyCode: 13,
                    which: 13,
                    bubbles: true
                }));
            }
            syncChatViews();
        }

        function applyCustomChatPosition(panel, nativeRect) {
            if (!panel) return;
            if (nativeRect) {
                panel.style.width = `${Math.round(nativeRect.width)}px`;
                panel.style.height = `${Math.round(nativeRect.height)}px`;
            }

            if (customChatDragging) return;

            const maxLeft = Math.max(4, window.innerWidth - panel.offsetWidth - 4);
            const maxTop = Math.max(4, window.innerHeight - panel.offsetHeight - 4);

            if (customChatManualPos && typeof customChatManualPos.left === 'number' && typeof customChatManualPos.top === 'number') {
                const left = Math.min(maxLeft, Math.max(4, Math.round(customChatManualPos.left)));
                const top = Math.min(maxTop, Math.max(4, Math.round(customChatManualPos.top)));
                panel.style.left = `${left}px`;
                panel.style.top = `${top}px`;
            } else if (nativeRect) {
                panel.style.left = `${Math.min(maxLeft, Math.max(6, Math.round(nativeRect.left)))}px`;
                panel.style.top = `${Math.min(maxTop, Math.max(6, Math.round(nativeRect.top)))}px`;
            }
        }

        function createCustomChatBox() {
            if (document.getElementById('cd-custom-chat-box')) return;

            const panel = document.createElement('div');
            panel.id = 'cd-custom-chat-box';
            applyFactionTheme(panel);
            panel.innerHTML = `
                <div id="cd-cchat-header">
                    <span id="cd-cchat-title">CD Chat</span>
                    <span style="display:inline-flex;gap:4px;align-items:center;">
                        <button id="cd-cchat-auto-tr-btn" type="button" title="Toggle automatic translation in chat">Auto-TR (${CONFIG.targetLang.toUpperCase()}): ${CONFIG.autoTranslate ? 'ON' : 'OFF'}</button>
                        <button id="cd-cchat-snap-btn" type="button" title="Snap back over native chat window">Snap</button>
                        <button id="cd-cchat-toggle-native" type="button">Hide Native</button>
                    </span>
                </div>
                <div id="cd-cchat-tabs">
                    <button type="button" data-ch="all" class="is-active">All</button>
                    <button type="button" data-ch="whisper">Whisper</button>
                    <button type="button" data-ch="alliances">Alliances</button>
                    <button type="button" data-ch="global">Global</button>
                </div>
                <div id="cd-cchat-feed"></div>
                <form id="cd-cchat-form">
                    <input id="cd-cchat-input" type="text" placeholder="Type message or /w Name msg..." />
                    <button id="cd-cchat-send" type="submit">Send</button>
                </form>
            `;
            document.body.appendChild(panel);

            const autoTrBtn = panel.querySelector('#cd-cchat-auto-tr-btn');
            autoTrBtn.classList.toggle('is-on', CONFIG.autoTranslate);
            autoTrBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                setAutoTranslateEnabled(!CONFIG.autoTranslate);
            });

            panel.querySelectorAll('#cd-cchat-tabs button').forEach(btn => {
                btn.addEventListener('click', () => {
                    activeChannel = btn.dataset.ch;
                    panel.querySelectorAll('#cd-cchat-tabs button').forEach(b => {
                        b.classList.toggle('is-active', b.dataset.ch === activeChannel);
                    });
                    syncChatViews();
                });
            });

            const snapBtn = panel.querySelector('#cd-cchat-snap-btn');
            snapBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                customChatManualPos = null;
                try {
                    localStorage.removeItem(CUSTOM_CHAT_POS_KEY);
                } catch (_) { }
                syncChatViews();
            });

            const toggleNativeBtn = panel.querySelector('#cd-cchat-toggle-native');
            toggleNativeBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                nativeHidden = !nativeHidden;
                const native = findNativeChat();
                const target = (native && native.box) || lastNativeTarget;
                if (target) {
                    lastNativeTarget = target;
                    applyNativeVisibility(target);
                }
                toggleNativeBtn.textContent = nativeHidden ? 'Show Native' : 'Hide Native';
                syncChatViews();
            });

            const feedEl = panel.querySelector('#cd-cchat-feed');
            feedEl.addEventListener('click', (e) => {
                const playerEl = e.target.closest('.cd-cchat-player');
                if (playerEl && playerEl.dataset.player) {
                    e.stopPropagation();
                    startWhisperTo(playerEl.dataset.player);
                    return;
                }
                const coordEl = e.target.closest('.cd-cchat-coord');
                if (coordEl && coordEl.dataset.x && coordEl.dataset.y) {
                    e.stopPropagation();
                    jumpToCoords(coordEl.dataset.x, coordEl.dataset.y);
                }
            });

            const headerEl = panel.querySelector('#cd-cchat-header');
            let dragOffsetX = 0;
            let dragOffsetY = 0;

            headerEl.addEventListener('mousedown', (e) => {
                if (e.button !== 0 || e.target.closest('button')) return;
                const rect = panel.getBoundingClientRect();
                customChatDragging = true;
                dragOffsetX = e.clientX - rect.left;
                dragOffsetY = e.clientY - rect.top;
                panel.style.left = `${rect.left}px`;
                panel.style.top = `${rect.top}px`;
                e.preventDefault();
            }, true);

            document.addEventListener('mousemove', (e) => {
                if (!customChatDragging) return;
                const maxLeft = Math.max(4, window.innerWidth - panel.offsetWidth - 4);
                const maxTop = Math.max(4, window.innerHeight - panel.offsetHeight - 4);
                const left = Math.min(maxLeft, Math.max(4, Math.round(e.clientX - dragOffsetX)));
                const top = Math.min(maxTop, Math.max(4, Math.round(e.clientY - dragOffsetY)));
                customChatManualPos = { left, top };
                panel.style.left = `${left}px`;
                panel.style.top = `${top}px`;
            }, true);

            document.addEventListener('mouseup', () => {
                if (!customChatDragging) return;
                customChatDragging = false;
                if (customChatManualPos) {
                    try {
                        localStorage.setItem(CUSTOM_CHAT_POS_KEY, JSON.stringify(customChatManualPos));
                    } catch (_) { }
                }
            }, true);

            const formEl = panel.querySelector('#cd-cchat-form');
            const inputEl = panel.querySelector('#cd-cchat-input');
            formEl.addEventListener('submit', (e) => {
                e.preventDefault();
                const native = findNativeChat();
                if (!native) return;
                const val = inputEl.value;
                if (!val.trim()) return;
                sendViaNativeInput(native.input, val);
                inputEl.value = '';
            });
        }

        function syncChatViews() {
            const panel = document.getElementById('cd-custom-chat-box');
            const native = findNativeChat();

            if (native && native.box) {
                lastNativeTarget = native.box;
                if (nativeHidden) {
                    applyNativeVisibility(native.box);
                }
                syncPasteCoordsToCustomInput(native.input);
            }

            if (!CONFIG.customChatEnabled || !native) {
                if (panel) panel.style.display = 'none';
                return;
            }

            if (panel) {
                panel.style.display = 'flex';
                const faction = applyFactionTheme(panel);
                applyCustomChatPosition(panel, native.rect);

                const titleEl = document.getElementById('cd-cchat-title');
                if (titleEl) {
                    titleEl.textContent = `CD Chat · ${faction.toUpperCase()}${nativeHidden ? ' · Native Hidden' : ''}`;
                }

                const feedEl = document.getElementById('cd-cchat-feed');
                if (feedEl) {
                    const wasNearBottom = (feedEl.scrollHeight - feedEl.scrollTop - feedEl.clientHeight) < 36;
                    const rawLines = (native.box.innerText || '').split('\n').map(s => s.trim()).filter(Boolean);
                    const parsed = rawLines.map(parseChatLine).filter(Boolean);

                    const cutoff = Date.now() - 8000;
                    while (optimisticMessages.length && optimisticMessages[0].createdAt < cutoff) {
                        optimisticMessages.shift();
                    }

                    const activeOpt = optimisticMessages.filter(
                        opt => !parsed.some(p => p.body === opt.body)
                    );

                    const combined = [...parsed, ...activeOpt].filter(item => {
                        if (activeChannel === 'all') return true;
                        return item.channel === activeChannel;
                    });

                    feedEl.innerHTML = combined.map(item => {
                        let trHtml = '';
                        if (CONFIG.autoTranslate && item.body.length >= 2) {
                            const cached = translationCache.get(`${CONFIG.targetLang}::${item.body}`);
                            if (!cached) {
                                queueChatBodyTranslation(item.body);
                            } else if (cached.text && cached.text.trim().toLowerCase() !== item.body.toLowerCase()) {
                                const src = String(cached.sourceLang || '').toUpperCase();
                                trHtml = `<div style="color:${CONFIG.inlineColor};font-style:italic;margin-top:1px;">[${escapeHtml(src)}→${escapeHtml(CONFIG.targetLang.toUpperCase())}] ${formatBodyWithCoords(cached.text.trim())}</div>`;
                            }
                        }
                        const optBadge = item.optimistic
                            ? `<span style="color:#8b949e;font-size:10px;margin-left:4px;">(sent)</span>`
                            : '';
                        const playerHtml = item.optimistic && item.sender === 'You'
                            ? `<span>[You]</span>`
                            : `<span class="cd-cchat-player" data-player="${escapeHtml(item.sender)}" title="Whisper ${escapeHtml(item.sender)}">[${escapeHtml(item.sender)}]</span>`;

                        return `<div style="padding:2px 4px;border-radius:3px;background:rgba(255,255,255,0.03);word-break:break-word;">
                            <span style="color:#8b949e;">${escapeHtml(item.time)}</span>
                            <span class="cd-cchat-channel">[${escapeHtml(item.channelLabel)}]</span>
                            ${playerHtml}:
                            <span>${formatBodyWithCoords(item.body)}</span>${optBadge}
                            ${trHtml}
                        </div>`;
                    }).join('');

                    if (wasNearBottom) {
                        feedEl.scrollTop = feedEl.scrollHeight;
                    }
                }
            }

            /* Commented out dock box (#ta-chat-tr-strip) and line overlay (#ta-chat-tr-overlay) rendering:
            const overlay = ensureLineOverlay();
            const strip = ensureDockedBox();
            ...
            */
        }

        function attachMessageBoxButton(el) {
            if (!el || el.dataset.taTrAttached) return;
            if (el.closest('#cd-custom-chat-box, .ta-tr-popup, .ta-tr-msg-end, .ta-tr-sel-btn, #cd-script-launcher-panel, #cd-script-launcher-toggle, .qx-mail-item-read, [class*="mail-item"]')) return;
            if (el.querySelector('input, textarea, select, button')) return;
            if (el.querySelector('.ta-tr-msg-end')) return;

            const messageText = extractCleanText(el);
            if (!messageText || messageText.length < 25 || messageText.length > 4000) return;

            if (/\b(Back|Delete message|Report message|Forward|Reply to all|Reply)\b/i.test(messageText)) return;
            if (el.children.length >= 5 && !/\.\.\./.test(messageText)) return;

            let container = el.parentElement;
            let inVisibleOpenedMessage = false;
            for (let depth = 0; container && depth < 12; depth++, container = container.parentElement) {
                const cRect = container.getBoundingClientRect ? container.getBoundingClientRect() : null;
                if (!cRect || cRect.width === 0 || cRect.height === 0) continue;
                const cText = container.innerText || container.textContent || '';
                if (/\bDelete message\b/i.test(cText) && /\bReport message\b/i.test(cText)) {
                    inVisibleOpenedMessage = true;
                    break;
                }
            }
            if (!inVisibleOpenedMessage) return;

            if (/\d{1,2}:\d{2}(?::\d{2})?\s*\[[^\]]+\]/.test(messageText)) return;
            if (/\b(Yesterday|\d{1,2}\/\d{1,2}\/\d{2,4},\s*\d{1,2}:\d{2}|show only unread messages|Mark as read|Select all)\b/i.test(messageText)) return;
            if (/\b(MESSAGES|Inbox|Sent)\b/i.test(messageText)) return;

            const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
            if (!rect || rect.width < 200 || rect.height < 40) return;
            if (rect.top > window.innerHeight - 130) return;

            const hasTextChild = Array.from(el.children).some(child => {
                if (child.classList && child.classList.contains('ta-tr-msg-end')) return false;
                return (child.innerText || child.textContent || '').trim().length >= 8;
            });
            if (hasTextChild) return;

            el.dataset.taTrAttached = '1';

            const btn = document.createElement('span');
            btn.className = 'ta-tr-msg-end';
            btn.textContent = 'Tr';
            btn.title = `Translate message to ${CONFIG.targetLang.toUpperCase()}`;

            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const bRect = btn.getBoundingClientRect();
                translateAndPopup(messageText, bRect.left, bRect.top, btn);
            });

            el.appendChild(btn);
        }

        function scanNode(node) {
            if (!node || node.nodeType !== Node.ELEMENT_NODE) return;
            if (node.id === 'cd-custom-chat-box' || node.classList.contains('ta-tr-popup') || node.classList.contains('ta-tr-sel-btn')) return;

            if (/^(DIV|P|SPAN|FONT)$/.test(node.tagName)) {
                attachMessageBoxButton(node);
            }
            node.querySelectorAll('div, p, span, font').forEach(el => {
                attachMessageBoxButton(el);
            });
        }

        function setupObserver() {
            const observer = new MutationObserver((mutations) => {
                for (const mutation of mutations) {
                    for (const node of mutation.addedNodes) {
                        scanNode(node);
                    }
                }
            });

            observer.observe(document.body, { childList: true, subtree: true });
        }

        function setupOutboundTranslation() {
            document.addEventListener('keydown', async (e) => {
                if (e.key !== 'Enter') return;
                const el = e.target;
                if (!el || (el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA')) return;
                if (el.id === 'cd-cchat-input') return;

                const val = el.value.trim();
                const match = val.match(/^!tr\s+([a-z]{2}(?:-[A-Z]{2})?)\s+(.+)$/i);
                if (!match) return;

                e.preventDefault();
                e.stopImmediatePropagation();

                const targetLang = match[1].toLowerCase();
                const textToSend = match[2];
                el.disabled = true;

                try {
                    const res = await translateText(textToSend, targetLang);
                    el.disabled = false;
                    if (res && res.text) {
                        el.value = res.text;
                        el.dispatchEvent(new Event('input', { bubbles: true }));
                    }
                    el.focus();
                } catch (err) {
                    console.warn('[TA Translator] Outbound translation failed:', err);
                    el.disabled = false;
                    el.focus();
                }
            }, true);
        }

        function init() {
            if (typeof qx !== 'undefined' && qx.core.Init.getApplication() && qx.core.Init.getApplication().initDone) {
                injectStyles();
                // createAutoToggle(); // Moved into #cd-cchat-header
                createCustomChatBox();
                setupPasteCoordsBridge();
                setupSelectionTranslate();
                scanNode(document.body);
                setupObserver();
                setupOutboundTranslation();
                syncChatViews();
                if (syncTimerId) clearInterval(syncTimerId);
                syncTimerId = setInterval(syncChatViews, 400);
                console.log(`[TA Translator] v1.9.9 Loaded (Faction-themed custom chat + Paste Coords bridge + header Auto-TR + clickable players/coords, target: ${CONFIG.targetLang})`);
            } else {
                setTimeout(init, 1000);
            }
        }

        setTimeout(init, 1000);
    };

    const script = document.createElement('script');
    script.textContent = `(${main.toString()})();`;
    script.type = 'text/javascript';
    document.head.appendChild(script);
})();