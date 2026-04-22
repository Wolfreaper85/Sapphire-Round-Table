// Round Table — main.js
// Standalone plugin: multi-persona group discussions
// Auto-loaded by Sapphire. Injects nav item + registers view.
// Created by Wolfreaper85 & Claude

import { registerView, switchView } from '/static/core/router.js';

const CSRF = () => document.querySelector('meta[name="csrf-token"]')?.content || '';
const API = '/api/plugin/round-table';

// ─── Plugin entry point ─────────────────────────────────────────────────────

export default {
    init() {
        _injectNav();
        _createViewContainer();
        registerView('round-table', {
            init: (el) => _initRoundTable(el),
            show: () => {},
            hide: () => {},
        });
    }
};

// ─── Navigation ─────────────────────────────────────────────────────────────

function _injectNav() {
    const rail = document.getElementById('nav-rail');
    if (!rail) return;
    const spacer = rail.querySelector('.nav-spacer');

    const btn = document.createElement('button');
    btn.className = 'nav-item';
    btn.dataset.view = 'round-table';
    btn.innerHTML = '<span class="nav-icon">\u2694\uFE0F</span><span class="nav-label">Round Table</span>';
    if (spacer) rail.insertBefore(btn, spacer);
    else rail.appendChild(btn);
}

function _createViewContainer() {
    const app = document.getElementById('app-content');
    if (!app) return;
    const div = document.createElement('div');
    div.id = 'view-round-table';
    div.className = 'view';
    div.style.display = 'none';
    app.appendChild(div);
}

// ─── State ──────────────────────────────────────────────────────────────────

let _container = null;
let _session = null;
let _roster = [];
let _allPersonas = [];
let _running = false;
let _paused = false;
let _roleDescriptions = {};
let _ttsPlayer = null;
let _ttsBlobUrl = null;
let _personaHasAvatar = {};  // persona_name → bool — prevents 404 spam for missing avatars

// Tools state
let _toolsEnabled = false;
let _toolsMode = 'persona';          // 'persona' | 'blanket'
let _blanketTools = [];              // list of tool names currently selected
let _toolCategories = [];            // cached response from /tools
let _pickerTempSelection = null;     // staged selection inside the picker modal

// ─── Init ───────────────────────────────────────────────────────────────────

function _initRoundTable(el) {
    _container = el;
    _injectStyles();
    el.innerHTML = `<div class="rt-root">${_buildLayout()}</div>`;
    _bindEvents(el);
    _loadPersonas();
    _loadProviders();
    _loadRoles();
    _loadPreset();  // restore last-used blanket toolset for quick reuse
}

function _buildLayout() {
    return `
        <header class="rt-header">
            <h1 class="rt-title">\u{2694}\u{FE0F} Round Table</h1>
            <div class="rt-history-group">
                <button class="rt-btn rt-btn-dict" id="rt-dict-btn" title="Role dictionary">\u{1F4D6} Roles</button>
                <button class="rt-btn rt-btn-howto" id="rt-howto-btn" title="How Round Table works">\u{2753} How to Use</button>
                <button class="rt-btn rt-btn-history" id="rt-history-btn" title="Past discussions">\u{1F4DA} History</button>
                <button class="rt-btn rt-btn-new" id="rt-new-btn" title="New discussion">\u{2795} New</button>
            </div>
            <div class="rt-llm-mode">
                <label class="rt-mode-label">
                    <input type="radio" name="rt-llm-mode" value="per_persona" checked> Per-Persona LLM
                </label>
                <label class="rt-mode-label">
                    <input type="radio" name="rt-llm-mode" value="single"> Single LLM
                </label>
                <div class="rt-single-options" id="rt-single-options" style="display:none">
                    <select id="rt-provider-select"><option value="auto">Auto</option></select>
                </div>
            </div>
        </header>

        <!-- Tools configuration row -->
        <div class="rt-tools-bar">
            <label class="rt-tools-toggle">
                <span class="rt-tools-label">\u{1F527} Tools:</span>
                <button type="button" class="rt-tools-switch" id="rt-tools-switch" data-on="0" aria-label="Toggle tools">
                    <span class="rt-tools-switch-track"><span class="rt-tools-switch-thumb"></span></span>
                    <span class="rt-tools-switch-text">OFF</span>
                </button>
            </label>
            <div class="rt-tools-options" id="rt-tools-options" style="display:none">
                <label class="rt-tools-radio">
                    <input type="radio" name="rt-tools-mode" value="persona" checked>
                    <span>Persona toolsets</span>
                    <span class="rt-tools-hint">(each persona uses their own)</span>
                </label>
                <label class="rt-tools-radio">
                    <input type="radio" name="rt-tools-mode" value="blanket">
                    <span>Blanket toolset</span>
                    <span class="rt-blanket-status" id="rt-blanket-status" style="display:none">
                        <span class="rt-blanket-count" id="rt-blanket-count">0 tools selected</span>
                        <span class="rt-blanket-sep">\u{00B7}</span>
                        <a href="#" class="rt-blanket-edit" id="rt-blanket-edit">edit</a>
                    </span>
                </label>
            </div>
        </div>

        <div class="rt-topic-bar">
            <input type="text" class="rt-topic-input" id="rt-topic" placeholder="Enter a discussion topic..." maxlength="500">
            <button class="rt-btn rt-btn-start" id="rt-start">\u{25B6} Start</button>
            <button class="rt-btn rt-btn-pause" id="rt-pause" style="display:none">\u{23F8} Pause</button>
            <button class="rt-btn rt-btn-resume" id="rt-resume" style="display:none">\u{25B6} Resume</button>
            <button class="rt-btn rt-btn-next" id="rt-next-round" style="display:none">\u{27A1}\u{FE0F} Next Round</button>
            <button class="rt-btn rt-btn-stop" id="rt-stop" style="display:none">\u{23F9} End</button>
        </div>

        <div class="rt-body">
            <div class="rt-roster-panel">
                <h3 class="rt-roster-title">\u{1F465} Roster <span class="rt-roster-count" id="rt-roster-count">0</span></h3>
                <div class="rt-roster-list" id="rt-roster-list">
                    <div class="rt-empty-roster">Drag personas here or click to add</div>
                </div>
                <div class="rt-persona-pool-title">\u{1F4CB} Available Personas</div>
                <div class="rt-persona-pool" id="rt-persona-pool"></div>
            </div>
            <div class="rt-transcript-panel">
                <div class="rt-transcript" id="rt-transcript">
                    <div class="rt-transcript-empty">\u{2694}\u{FE0F} Set a topic, add personas to the roster, and start the discussion.</div>
                </div>
                <div class="rt-interject-bar">
                    <button class="rt-btn rt-btn-tts-stop" id="rt-tts-stop" title="Stop voice" style="display:none">\u{23F9} Stop Voice</button>
                    <textarea class="rt-interject-input" id="rt-interject-input" placeholder="Interject in the discussion..." rows="1"></textarea>
                    <button class="rt-btn rt-btn-send" id="rt-interject-send" title="Send">\u{27A4}</button>
                </div>
            </div>
        </div>

        <!-- History Panel -->
        <div class="rt-history-panel" id="rt-history-panel" style="display:none">
            <div class="rt-history-header">
                <h3>\u{1F4DA} Discussion History</h3>
                <button class="rt-history-close-btn" id="rt-history-close">\u{2715}</button>
            </div>
            <div class="rt-history-list" id="rt-history-list"></div>
        </div>

        <!-- Role Dictionary Overlay -->
        <div class="rt-dict-overlay" id="rt-dict-overlay" style="display:none">
            <div class="rt-dict-panel">
                <div class="rt-dict-header">
                    <h3>\u{1F4D6} Role Dictionary</h3>
                    <button class="rt-dict-close-btn" id="rt-dict-close">\u{2715}</button>
                </div>
                <div class="rt-dict-body" id="rt-dict-body">
                    <div class="rt-loading">Loading roles...</div>
                </div>
            </div>
        </div>

        <!-- Tool Picker Overlay -->
        <div class="rt-picker-overlay" id="rt-picker-overlay" style="display:none">
            <div class="rt-picker-panel">
                <div class="rt-picker-header">
                    <h3>\u{1F527} Select Tools for This Session</h3>
                    <button class="rt-picker-close-btn" id="rt-picker-close">\u{2715}</button>
                </div>
                <div class="rt-picker-toolbar">
                    <button class="rt-btn rt-btn-sm" id="rt-picker-select-all">Select all</button>
                    <button class="rt-btn rt-btn-sm" id="rt-picker-clear-all">Clear all</button>
                    <span class="rt-picker-count-global" id="rt-picker-count-global">0 selected</span>
                </div>
                <div class="rt-picker-body" id="rt-picker-body">
                    <div class="rt-loading">Loading tools...</div>
                </div>
                <div class="rt-picker-footer">
                    <button class="rt-btn" id="rt-picker-cancel">Cancel</button>
                    <button class="rt-btn rt-btn-start" id="rt-picker-save">Save Selection</button>
                </div>
            </div>
        </div>

        <!-- How to Use Overlay -->
        <div class="rt-howto-overlay" id="rt-howto-overlay" style="display:none">
            <div class="rt-howto-panel">
                <div class="rt-howto-header">
                    <h3>\u{2753} How Round Table Works</h3>
                    <button class="rt-howto-close-btn" id="rt-howto-close">\u{2715}</button>
                </div>
                <div class="rt-howto-body">
                    <h4>Basics</h4>
                    <p>Round Table is a group discussion between your AI personas. Add at least 2 personas to the roster, give them roles, set a topic, and start. Each persona takes a turn responding to the discussion so far.</p>

                    <h4>\u{1F4D6} Roles</h4>
                    <p>Each persona gets a role (Leader, Advisor, Devil's Advocate, etc.) that shapes how they contribute. Click the <strong>Roles</strong> button to see what each role does. Pick a role mix that makes for a good debate.</p>

                    <h4>LLM Mode</h4>
                    <ul>
                        <li><strong>Per-Persona LLM</strong> &mdash; each persona uses their own configured LLM provider.</li>
                        <li><strong>Single LLM</strong> &mdash; all personas use the same chosen provider (faster, uniform style).</li>
                    </ul>

                    <h4>\u{1F527} Tools</h4>
                    <p>By default, Round Table runs in <em>lightweight mode</em> &mdash; no tool calling, no memory saves. Just conversation. Turn on Tools when you want personas to actually search the web, look things up, or take action during the discussion.</p>
                    <p><strong>Persona toolsets</strong>: each persona uses whatever toolset is configured in their persona settings. Good when your personas already have appropriate tools.</p>
                    <p><strong>Blanket toolset</strong>: pick a specific list of tools that everyone in the discussion gets access to for this session. Use this when you want focused capabilities (e.g., only web search and Wikipedia). Your last picked list is remembered for next time.</p>
                    <p><strong>Tip</strong>: clicking the "Blanket" radio opens the tool picker. Click "edit" next to the count to re-open it and adjust.</p>

                    <h4>\u{26A0}\u{FE0F} Side Effects</h4>
                    <p>Some tools have side effects (shell commands, memory writes, calendar creates, sending messages). They're marked with a <span class="rt-warn-badge">\u{26A0}\u{FE0F}</span> badge in the picker. Think before enabling them in a free-form discussion.</p>

                    <h4>Interject</h4>
                    <p>Any time, type into the bottom bar to interject. This starts a new round and the personas respond to your message.</p>

                    <h4>Speed Note</h4>
                    <p>Tool calls add latency &mdash; a turn with web searches can take 20-60 seconds instead of 3-5. Keep the tool list tight if you want the discussion to flow.</p>
                </div>
            </div>
        </div>
    `;
}

// ─── Events ─────────────────────────────────────────────────────────────────

function _bindEvents(el) {
    // LLM mode toggle
    el.querySelectorAll('input[name="rt-llm-mode"]').forEach(radio => {
        radio.addEventListener('change', () => {
            const single = el.querySelector('#rt-single-options');
            single.style.display = radio.value === 'single' && radio.checked ? '' : 'none';
        });
    });

    // Dictionary
    el.querySelector('#rt-dict-btn').addEventListener('click', () => _toggleDict());
    el.querySelector('#rt-dict-close').addEventListener('click', () => {
        document.getElementById('rt-dict-overlay').style.display = 'none';
    });
    el.querySelector('#rt-dict-overlay').addEventListener('click', e => {
        if (e.target.classList.contains('rt-dict-overlay')) e.target.style.display = 'none';
    });

    // How to Use
    el.querySelector('#rt-howto-btn').addEventListener('click', () => {
        document.getElementById('rt-howto-overlay').style.display = '';
    });
    el.querySelector('#rt-howto-close').addEventListener('click', () => {
        document.getElementById('rt-howto-overlay').style.display = 'none';
    });
    el.querySelector('#rt-howto-overlay').addEventListener('click', e => {
        if (e.target.classList.contains('rt-howto-overlay')) e.target.style.display = 'none';
    });

    // Tools master toggle
    el.querySelector('#rt-tools-switch').addEventListener('click', () => _toggleToolsOnOff());

    // Tools mode radios
    el.querySelectorAll('input[name="rt-tools-mode"]').forEach(radio => {
        radio.addEventListener('change', () => {
            _toolsMode = radio.value;
            if (radio.value === 'blanket' && radio.checked) {
                // Selecting Blanket radio opens the picker (Option C from design)
                _openToolPicker();
            }
            _updateBlanketStatus();
        });
    });

    // "edit" link next to the blanket count
    el.querySelector('#rt-blanket-edit').addEventListener('click', e => {
        e.preventDefault();
        _openToolPicker();
    });

    // Tool picker modal
    el.querySelector('#rt-picker-close').addEventListener('click', () => _closeToolPicker(false));
    el.querySelector('#rt-picker-cancel').addEventListener('click', () => _closeToolPicker(false));
    el.querySelector('#rt-picker-save').addEventListener('click', () => _closeToolPicker(true));
    el.querySelector('#rt-picker-overlay').addEventListener('click', e => {
        if (e.target.classList.contains('rt-picker-overlay')) _closeToolPicker(false);
    });
    el.querySelector('#rt-picker-select-all').addEventListener('click', () => _pickerSelectAll(true));
    el.querySelector('#rt-picker-clear-all').addEventListener('click', () => _pickerSelectAll(false));

    // History & New
    el.querySelector('#rt-history-btn').addEventListener('click', () => _toggleHistory());
    el.querySelector('#rt-history-close').addEventListener('click', () => {
        document.getElementById('rt-history-panel').style.display = 'none';
    });
    el.querySelector('#rt-new-btn').addEventListener('click', () => _newDiscussion());

    // Discussion controls
    el.querySelector('#rt-start').addEventListener('click', () => _startDiscussion());
    el.querySelector('#rt-pause').addEventListener('click', () => { _paused = true; _running = false; _updateControls(); });
    el.querySelector('#rt-resume').addEventListener('click', () => { _paused = false; _running = true; _updateControls(); _advanceLoop(); });
    el.querySelector('#rt-next-round').addEventListener('click', () => { _running = true; _paused = false; _updateControls(); _advanceLoop(); });
    el.querySelector('#rt-stop').addEventListener('click', () => _stopDiscussion());

    // TTS stop
    el.querySelector('#rt-tts-stop').addEventListener('click', () => _stopTts());

    // Interject
    el.querySelector('#rt-interject-send').addEventListener('click', () => _interject());
    el.querySelector('#rt-interject-input').addEventListener('keydown', e => {
        if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); _interject(); }
    });

    // Roster drop zone — handles both new adds (from pool) AND reorder drops in empty space
    const rosterList = el.querySelector('#rt-roster-list');
    rosterList.addEventListener('dragover', e => { e.preventDefault(); rosterList.classList.add('rt-drop-hover'); });
    rosterList.addEventListener('dragleave', () => rosterList.classList.remove('rt-drop-hover'));
    rosterList.addEventListener('drop', e => {
        e.preventDefault();
        rosterList.classList.remove('rt-drop-hover');

        // Reorder drop in empty area = move to end of roster
        const reorderIdxStr = e.dataTransfer.getData('text/roster-idx');
        if (reorderIdxStr !== '') {
            const fromIdx = parseInt(reorderIdxStr);
            if (!isNaN(fromIdx) && fromIdx !== _roster.length - 1) {
                const [moved] = _roster.splice(fromIdx, 1);
                _roster.push(moved);
                _roster.forEach((r, i) => r.order = i);
                _renderRoster();
            }
            return;
        }

        // New add from persona pool
        const name = e.dataTransfer.getData('text/plain');
        if (name && !_roster.find(r => r.name === name)) {
            const p = _allPersonas.find(pp => pp.name === name);
            if (p) {
                _roster.push({ name: p.name, role: 'Participant', order: _roster.length, trim_color: p.trim_color, avatar: p.avatar });
                _renderRoster();
                _renderPool();
            }
        }
    });
}

// ─── Data loading ───────────────────────────────────────────────────────────

async function _loadPersonas() {
    try {
        const resp = await fetch(`${API}/personas`, { headers: { 'X-CSRF-Token': CSRF() } });
        const data = await resp.json();
        _allPersonas = data.personas || [];
        _allPersonas.forEach(p => { _personaHasAvatar[p.name] = !!p.avatar; });
        _renderPool();
    } catch (e) { console.error('[RT] Failed to load personas:', e); }
}

async function _loadProviders() {
    try {
        const resp = await fetch(`${API}/providers`, { headers: { 'X-CSRF-Token': CSRF() } });
        const data = await resp.json();
        const select = document.getElementById('rt-provider-select');
        if (!select) return;
        select.innerHTML = '<option value="auto">Auto (first available)</option>';
        for (const p of (data.providers || [])) {
            const opt = document.createElement('option');
            opt.value = p.key;
            opt.textContent = `${p.name} \u2014 ${p.model || 'default'}`;
            select.appendChild(opt);
        }
    } catch (e) { console.error('[RT] Failed to load providers:', e); }
}

async function _loadRoles() {
    try {
        const resp = await fetch(`${API}/roles`, { headers: { 'X-CSRF-Token': CSRF() } });
        const data = await resp.json();
        _roleDescriptions = data.descriptions || {};
        _renderDict();
    } catch (e) { console.error('[RT] Failed to load roles:', e); }
}

function _toggleDict() {
    const overlay = document.getElementById('rt-dict-overlay');
    if (!overlay) return;
    overlay.style.display = overlay.style.display === 'none' ? '' : 'none';
}

function _renderDict() {
    const body = document.getElementById('rt-dict-body');
    if (!body) return;
    const roles = Object.entries(_roleDescriptions);
    if (roles.length === 0) {
        body.innerHTML = '<div class="rt-pool-empty">No roles loaded.</div>';
        return;
    }
    const icons = {
        'Leader': '\u{1F451}', 'Advisor': '\u{1F9D9}', "Devil's Advocate": '\u{1F608}',
        'Observer': '\u{1F441}\u{FE0F}', 'Creative Thinker': '\u{1F4A1}', 'Analyst': '\u{1F4CA}',
        'Mediator': '\u{1F91D}', 'Critic': '\u{1F9D0}',
    };
    body.innerHTML = roles.map(([name, desc]) => `
        <div class="rt-dict-card">
            <div class="rt-dict-role-header">
                <span class="rt-dict-icon">${icons[name] || '\u{1F3AD}'}</span>
                <span class="rt-dict-role-name">${name}</span>
            </div>
            <div class="rt-dict-role-desc">${_escHtml(desc)}</div>
        </div>
    `).join('');
}

// ─── TTS ────────────────────────────────────────────────────────────────────

function _stopTts() {
    if (_ttsPlayer) {
        _ttsPlayer.pause();
        _ttsPlayer = null;
    }
    if (_ttsBlobUrl) {
        URL.revokeObjectURL(_ttsBlobUrl);
        _ttsBlobUrl = null;
    }
    document.querySelectorAll('.rt-tts-btn.rt-tts-playing, .rt-tts-btn.rt-tts-loading').forEach(b => {
        b.classList.remove('rt-tts-playing', 'rt-tts-loading');
    });
    const stopBtn = document.getElementById('rt-tts-stop');
    if (stopBtn) stopBtn.style.display = 'none';
}

function _playTts(text, voiceOpts = {}, btnEl = null) {
    _stopTts();

    // Clean text: remove think tags if any
    let clean = text.replace(/<(?:seed:)?think>.*?<\/(?:seed:think|think)>\s*/gs, '').trim();
    if (!clean) return;

    // Show loading state
    if (btnEl) btnEl.classList.add('rt-tts-loading');

    // Use /api/tts/preview with persona voice settings for per-persona voices
    const payload = { text: clean };
    if (voiceOpts.voice) payload.voice = voiceOpts.voice;
    if (voiceOpts.pitch != null) payload.pitch = voiceOpts.pitch;
    if (voiceOpts.speed != null) payload.speed = voiceOpts.speed;

    fetch('/api/tts/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
    })
    .then(resp => {
        if (!resp.ok) throw new Error('TTS request failed');
        return resp.blob();
    })
    .then(blob => {
        if (btnEl) { btnEl.classList.remove('rt-tts-loading'); btnEl.classList.add('rt-tts-playing'); }
        _ttsBlobUrl = URL.createObjectURL(blob);
        _ttsPlayer = new Audio(_ttsBlobUrl);
        _ttsPlayer.onended = () => _stopTts();
        _ttsPlayer.play();
        const stopBtn = document.getElementById('rt-tts-stop');
        if (stopBtn) stopBtn.style.display = '';
    })
    .catch(e => {
        if (btnEl) btnEl.classList.remove('rt-tts-loading', 'rt-tts-playing');
        console.error('[RT] TTS error:', e);
    });
}

// ─── Roster ─────────────────────────────────────────────────────────────────

function _renderPool() {
    const pool = document.getElementById('rt-persona-pool');
    if (!pool) return;
    const inRoster = new Set(_roster.map(r => r.name));
    const available = _allPersonas.filter(p => !inRoster.has(p.name));
    if (available.length === 0) {
        pool.innerHTML = '<div class="rt-pool-empty">All personas added</div>';
        return;
    }
    pool.innerHTML = available.map(p => `
        <div class="rt-persona-chip" draggable="true" data-name="${p.name}"
             style="border-color:${p.trim_color || '#4a9eff'}">
            ${_avatarHTML(p.name, 'rt-chip-avatar', p.trim_color || '#4a9eff')}
            <span class="rt-chip-name">${p.name}</span>
        </div>
    `).join('');
    pool.querySelectorAll('.rt-persona-chip').forEach(chip => {
        chip.addEventListener('dragstart', e => {
            e.dataTransfer.setData('text/plain', chip.dataset.name);
            chip.classList.add('rt-dragging');
        });
        chip.addEventListener('dragend', () => chip.classList.remove('rt-dragging'));
        chip.addEventListener('click', () => {
            const name = chip.dataset.name;
            if (!_roster.find(r => r.name === name)) {
                const p = _allPersonas.find(pp => pp.name === name);
                if (p) {
                    _roster.push({ name: p.name, role: 'Participant', order: _roster.length, trim_color: p.trim_color, avatar: p.avatar });
                    _renderRoster();
                    _renderPool();
                }
            }
        });
    });
}

function _renderRoster() {
    const list = document.getElementById('rt-roster-list');
    const countEl = document.getElementById('rt-roster-count');
    if (!list) return;
    if (countEl) countEl.textContent = _roster.length;

    if (_roster.length === 0) {
        list.innerHTML = '<div class="rt-empty-roster">Drag personas here or click to add</div>';
        return;
    }

    const roles = ['Leader', 'Advisor', "Devil's Advocate", 'Observer', 'Creative Thinker', 'Analyst', 'Mediator', 'Critic', 'Participant'];
    list.innerHTML = _roster.map((r, i) => `
        <div class="rt-roster-card" data-idx="${i}" draggable="true" style="border-left: 3px solid ${r.trim_color || '#4a9eff'}">
            <span class="rt-roster-rank">#${i + 1}</span>
            ${_avatarHTML(r.name, 'rt-roster-avatar', r.trim_color || '#4a9eff')}
            <span class="rt-roster-name">${r.name}</span>
            <select class="rt-role-select" data-idx="${i}">
                ${roles.map(role => `<option value="${role}" ${r.role === role ? 'selected' : ''}>${role}</option>`).join('')}
            </select>
            <button class="rt-roster-remove" data-idx="${i}" title="Remove">\u{2715}</button>
        </div>
    `).join('');

    list.querySelectorAll('.rt-role-select').forEach(sel => {
        sel.addEventListener('change', () => { _roster[parseInt(sel.dataset.idx)].role = sel.value; });
    });
    list.querySelectorAll('.rt-roster-remove').forEach(btn => {
        btn.addEventListener('click', () => {
            _roster.splice(parseInt(btn.dataset.idx), 1);
            _roster.forEach((r, i) => r.order = i);
            _renderRoster();
            _renderPool();
        });
    });
    list.querySelectorAll('.rt-roster-card').forEach(card => {
        card.addEventListener('dragstart', e => {
            e.dataTransfer.setData('text/roster-idx', card.dataset.idx);
            card.classList.add('rt-dragging');
        });
        card.addEventListener('dragend', () => {
            card.classList.remove('rt-dragging');
            // Clean any stray indicators
            list.querySelectorAll('.rt-roster-card').forEach(c =>
                c.classList.remove('rt-reorder-before', 'rt-reorder-after'));
        });
        // Show an insert indicator above or below based on mouse Y
        card.addEventListener('dragover', e => {
            // Only show reorder indicator if we're dragging a roster card (not a pool chip)
            if (!e.dataTransfer.types.includes('text/roster-idx')) return;
            // Don't indicate a drop position on the source card itself
            if (card.classList.contains('rt-dragging')) return;
            e.preventDefault();
            e.stopPropagation();
            const rect = card.getBoundingClientRect();
            const dropBefore = e.clientY < rect.top + rect.height / 2;
            card.classList.toggle('rt-reorder-before', dropBefore);
            card.classList.toggle('rt-reorder-after', !dropBefore);
        });
        card.addEventListener('dragleave', () => {
            card.classList.remove('rt-reorder-before', 'rt-reorder-after');
        });
        card.addEventListener('drop', e => {
            const reorderIdxStr = e.dataTransfer.getData('text/roster-idx');
            if (reorderIdxStr === '') return;  // pool chip drop — let it bubble to rosterList

            e.preventDefault();
            e.stopPropagation();
            const dropBefore = card.classList.contains('rt-reorder-before');
            card.classList.remove('rt-reorder-before', 'rt-reorder-after');

            const fromIdx = parseInt(reorderIdxStr);
            const cardIdx = parseInt(card.dataset.idx);
            if (isNaN(fromIdx) || isNaN(cardIdx)) return;

            // Target slot: above this card or below it
            let targetIdx = dropBefore ? cardIdx : cardIdx + 1;
            // Dropping on self (either side) = no-op
            if (fromIdx === cardIdx || targetIdx === fromIdx || targetIdx === fromIdx + 1) return;

            const [moved] = _roster.splice(fromIdx, 1);
            // Adjust target if we removed from before it
            if (fromIdx < targetIdx) targetIdx -= 1;
            _roster.splice(targetIdx, 0, moved);
            _roster.forEach((r, i) => r.order = i);
            _renderRoster();
        });
    });
}

// ─── Discussion control ─────────────────────────────────────────────────────

async function _startDiscussion() {
    const topic = document.getElementById('rt-topic')?.value.trim();
    if (!topic) { alert('Enter a topic first.'); return; }
    if (_roster.length < 2) { alert('Add at least 2 personas to the roster.'); return; }

    const mode = document.querySelector('input[name="rt-llm-mode"]:checked')?.value || 'per_persona';
    const provider = document.getElementById('rt-provider-select')?.value || 'auto';

    // Guard: if blanket mode enabled but no tools picked, prompt user
    if (_toolsEnabled && _toolsMode === 'blanket' && _blanketTools.length === 0) {
        alert('You chose Blanket toolset but haven\'t selected any tools. Click the Blanket radio or "edit" to pick tools, or switch to Persona toolsets.');
        return;
    }

    try {
        const resp = await fetch(`${API}/start`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': CSRF() },
            body: JSON.stringify({
                topic,
                roster: _roster.map((r, i) => ({ name: r.name, role: r.role, order: i })),
                llm_mode: mode,
                force_provider: mode === 'single' ? provider : '',
                force_model: '',
                tools_enabled: _toolsEnabled,
                tools_mode: _toolsMode,
                blanket_tools: _toolsMode === 'blanket' ? _blanketTools : [],
            })
        });
        const data = await resp.json();
        if (data.error) { alert(data.error); return; }

        _session = data.session_id;
        _running = true;
        _paused = false;
        _updateControls();

        const transcript = document.getElementById('rt-transcript');
        if (transcript) transcript.innerHTML = '';

        _advanceLoop();
    } catch (e) {
        console.error('[RT] Start error:', e);
        alert('Failed to start discussion.');
    }
}

async function _advanceLoop() {
    while (_running && !_paused && _session) {
        _showTyping();

        try {
            const resp = await fetch(`${API}/next-turn`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': CSRF() },
                body: JSON.stringify({ session_id: _session })
            });
            const data = await resp.json();
            _hideTyping();

            if (data.error) {
                _appendSystem(`Error: ${data.error}` + (data.persona ? ` (${data.persona}'s turn)` : ''));
                break;
            }

            _appendMessage(data.entry);

            if (!data.has_more) {
                _running = false;
                _updateControls();
                _appendSystem(`Round ${data.round} complete. Send a message or click Next Round.`);
                break;
            }

            await new Promise(r => setTimeout(r, 800));
        } catch (e) {
            _hideTyping();
            console.error('[RT] Advance error:', e);
            _appendSystem('Connection error \u2014 try resuming.');
            _running = false;
            _updateControls();
            break;
        }
    }
}

async function _interject() {
    const input = document.getElementById('rt-interject-input');
    if (!input) return;
    const msg = input.value.trim();
    if (!msg || !_session) return;

    try {
        const resp = await fetch(`${API}/interject`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': CSRF() },
            body: JSON.stringify({ session_id: _session, message: msg })
        });
        const data = await resp.json();
        if (data.error) { console.error('[RT] Interject error:', data.error); return; }

        input.value = '';
        _appendMessage(data.entry);

        _running = true;
        _paused = false;
        _updateControls();
        _advanceLoop();
    } catch (e) {
        console.error('[RT] Interject error:', e);
    }
}

async function _stopDiscussion() {
    _running = false;
    _paused = false;
    if (_session) {
        try {
            await fetch(`${API}/stop`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': CSRF() },
                body: JSON.stringify({ session_id: _session })
            });
        } catch (e) { /* ignore */ }
    }
    _session = null;
    _updateControls();
    _appendSystem('Discussion ended.');
}

function _updateControls() {
    const start = document.getElementById('rt-start');
    const pause = document.getElementById('rt-pause');
    const resume = document.getElementById('rt-resume');
    const next = document.getElementById('rt-next-round');
    const stop = document.getElementById('rt-stop');
    const topic = document.getElementById('rt-topic');

    const active = !!_session;
    const running = _running;

    if (start) start.style.display = active ? 'none' : '';
    if (pause) pause.style.display = active && running ? '' : 'none';
    if (resume) resume.style.display = active && !running && _paused ? '' : 'none';
    if (next) next.style.display = active && !running && !_paused ? '' : 'none';
    if (stop) stop.style.display = active ? '' : 'none';
    if (topic) topic.disabled = active;
}

// ─── Transcript rendering ───────────────────────────────────────────────────

// ─── Tool chip rendering (UI indicator for tool usage per turn) ────────────

// Map a tool name to a category for color/icon assignment. Order matters —
// more-specific patterns first so "memory_remember" hits 'memory' not 'utility'.
function _toolCategory(toolName) {
    if (!toolName) return 'utility';
    const n = toolName.toLowerCase();
    // Destructive first -- these get warning color regardless of other category
    if (/run_command|shell|exec_|delete_|remove_|clear_|purge_|ha_activate|ha_set_|post_|tweet_|email_|discord_send|delegate_task|sub_delegate|send_message/.test(n)) {
        return 'destructive';
    }
    if (/web_search|research_topic|get_site_links|website_status/.test(n)) return 'web-search';
    if (/get_website|get_wikipedia|tandem_/.test(n)) return 'web-fetch';
    if (/get_images|get_youtube|image_/.test(n)) return 'media';
    if (/memory_|vault_|save_memory|search_memory|recall_memory|shared_context/.test(n)) return 'memory';
    if (/create_event|list_events|create_goal|create_habit|take_note|award_xp|focus_|daily_plan/.test(n)) return 'mission-control';
    if (/get_time|get_date|get_weather|calculate|convert_/.test(n)) return 'utility';
    return 'utility';
}

const _TOOL_CAT_ICON = {
    'web-search': '\u{1F50D}',
    'web-fetch': '\u{1F4C4}',
    'media': '\u{1F3AC}',
    'memory': '\u{1F9E0}',
    'mission-control': '\u{1F5D3}\u{FE0F}',
    'utility': '\u{1F527}',
    'destructive': '\u{26A0}\u{FE0F}',
};

// Count duplicates and render chips like "web_search ×2"
function _renderToolChips(toolsUsed) {
    if (!Array.isArray(toolsUsed) || toolsUsed.length === 0) return '';
    const counts = {};
    const order = [];
    for (const t of toolsUsed) {
        if (!counts[t]) { counts[t] = 0; order.push(t); }
        counts[t]++;
    }
    const chips = order.map(name => {
        const cat = _toolCategory(name);
        const icon = _TOOL_CAT_ICON[cat] || _TOOL_CAT_ICON.utility;
        const count = counts[name];
        const countBadge = count > 1 ? ` \u{00D7}${count}` : '';
        const destructiveTag = cat === 'destructive' ? ' rt-chip-destructive' : '';
        return `<span class="rt-tool-chip rt-chip-${cat}${destructiveTag}" title="${_escAttr(name)}${cat === 'destructive' ? ' (has side effects)' : ''}">${icon} ${_escHtml(name)}${countBadge}</span>`;
    }).join('');
    return `<div class="rt-tool-chips"><span class="rt-tool-chips-label">\u{1F527} Used:</span>${chips}</div>`;
}

function _escHtml(s) {
    const d = document.createElement('div');
    d.textContent = s;
    return d.innerHTML;
}

/** Return avatar <img> if persona has one, otherwise a colored initials circle.
 *  Prevents 404 spam for personas without avatar files. */
function _avatarHTML(name, cssClass, color) {
    if (_personaHasAvatar[name]) {
        return `<img class="${cssClass}" src="/api/personas/${_escHtml(name)}/avatar"
                     onerror="this.style.display='none'" style="border-color:${color}">`;
    }
    const display = name || '?';
    const initial = display.charAt(0).toUpperCase();
    return `<span class="${cssClass} rt-avatar-initial" style="border-color:${color}; background:${color}22; color:${color}">${initial}</span>`;
}

function _appendMessage(entry) {
    const transcript = document.getElementById('rt-transcript');
    if (!transcript) return;
    const color = entry.trim_color || '#4a9eff';
    const isUser = entry.persona === 'You';
    const div = document.createElement('div');
    div.className = `rt-message ${isUser ? 'rt-message-user' : ''}`;
    div.style.borderLeftColor = color;
    const toolChipsHTML = _renderToolChips(entry.tools_used);
    div.innerHTML = `
        <div class="rt-msg-header">
            ${!isUser ? _avatarHTML(entry.persona, 'rt-msg-avatar', color) : ''}
            <span class="rt-msg-name" style="color:${color}">${entry.persona}</span>
            <span class="rt-msg-role">${entry.role}</span>
            <button class="rt-tts-btn" title="Play TTS">\u{1F50A}</button>
        </div>
        ${toolChipsHTML}
        <div class="rt-msg-content">${_escHtml(entry.content).replace(/\n/g, '<br>')}</div>
    `;
    // Bind TTS button — always prefer the persona's CURRENT voice settings so
    // changing a voice in persona config updates playback for old entries too.
    const ttsBtn = div.querySelector('.rt-tts-btn');
    let voice = entry.voice, pitch = entry.pitch, speed = entry.speed;
    if (!isUser) {
        const p = _allPersonas.find(pp => pp.name === entry.persona);
        if (p && p.voice) { voice = p.voice; pitch = p.pitch; speed = p.speed; }
    }
    const voiceOpts = {};
    if (voice) voiceOpts.voice = voice;
    if (pitch != null) voiceOpts.pitch = pitch;
    if (speed != null) voiceOpts.speed = speed;
    ttsBtn.addEventListener('click', () => {
        if (ttsBtn.classList.contains('rt-tts-playing') || ttsBtn.classList.contains('rt-tts-loading')) {
            // Stop if this one is playing or loading
            if (_ttsPlayer) { _ttsPlayer.pause(); _ttsPlayer = null; }
            ttsBtn.classList.remove('rt-tts-playing', 'rt-tts-loading');
            return;
        }
        _playTts(entry.content, voiceOpts, ttsBtn);
    });
    transcript.appendChild(div);
    transcript.scrollTop = transcript.scrollHeight;
}

function _appendSystem(text) {
    const transcript = document.getElementById('rt-transcript');
    if (!transcript) return;
    const div = document.createElement('div');
    div.className = 'rt-system-msg';
    div.textContent = text;
    transcript.appendChild(div);
    transcript.scrollTop = transcript.scrollHeight;
}

function _showTyping() {
    const transcript = document.getElementById('rt-transcript');
    if (!transcript) return;
    let el = document.getElementById('rt-typing');
    if (!el) {
        el = document.createElement('div');
        el.id = 'rt-typing';
        el.className = 'rt-typing';
        el.innerHTML = '<span class="rt-typing-dots"><span>.</span><span>.</span><span>.</span></span> Thinking...';
        transcript.appendChild(el);
    }
    transcript.scrollTop = transcript.scrollHeight;
}

function _hideTyping() {
    const el = document.getElementById('rt-typing');
    if (el) el.remove();
}

// ─── History ────────────────────────────────────────────────────────────────

async function _toggleHistory() {
    const panel = document.getElementById('rt-history-panel');
    if (!panel) return;
    if (panel.style.display !== 'none') { panel.style.display = 'none'; return; }
    panel.style.display = '';
    await _loadHistory();
}

async function _loadHistory() {
    const list = document.getElementById('rt-history-list');
    if (!list) return;
    list.innerHTML = '<div class="rt-loading">Loading...</div>';
    try {
        const resp = await fetch(`${API}/discussions`, { headers: { 'X-CSRF-Token': CSRF() } });
        const data = await resp.json();
        const discussions = data.discussions || [];
        if (discussions.length === 0) {
            list.innerHTML = '<div class="rt-pool-empty">No saved discussions yet.</div>';
            return;
        }
        list.innerHTML = discussions.map(d => {
            const date = d.updated_at ? new Date(d.updated_at).toLocaleDateString() : '';
            const statusIcon = d.status === 'active' ? '\u{1F7E2}' : '\u{26AA}';
            // Tool mode badge — only shown if tools were enabled for this session
            let toolBadge = '';
            if (d.tools_enabled) {
                if (d.tools_mode === 'blanket') {
                    toolBadge = `<span class="rt-history-tool-badge rt-history-tool-blanket" title="${d.blanket_tool_count} tools available this session">\u{1F3DB}\u{FE0F} Blanket (${d.blanket_tool_count})</span>`;
                } else {
                    toolBadge = `<span class="rt-history-tool-badge rt-history-tool-persona" title="Each persona uses their own toolset">\u{1F527} Persona</span>`;
                }
            }
            // Total tool-call count across all turns this session
            const callCount = d.total_tool_calls || 0;
            const callBadge = (d.tools_enabled && callCount > 0)
                ? `<span class="rt-history-tool-count" title="Total tool calls across all turns">\u{1F527} ${callCount} call${callCount === 1 ? '' : 's'}</span>`
                : '';
            return `
                <div class="rt-history-card" data-id="${d.id}">
                    <div class="rt-history-info">
                        <span class="rt-history-status">${statusIcon}</span>
                        <div class="rt-history-details">
                            <div class="rt-history-topic">${_escHtml(d.topic)}${toolBadge}${callBadge}</div>
                            <div class="rt-history-meta">${d.personas.join(', ')} \u{2022} ${d.message_count} msgs \u{2022} R${d.current_round} \u{2022} ${date}</div>
                        </div>
                    </div>
                    <div class="rt-history-actions">
                        <button class="rt-btn rt-history-load" data-id="${d.id}" title="Load">\u{1F4C2}</button>
                        <button class="rt-btn rt-history-del" data-id="${d.id}" title="Delete">\u{1F5D1}\u{FE0F}</button>
                    </div>
                </div>
            `;
        }).join('');

        list.querySelectorAll('.rt-history-load').forEach(btn => {
            btn.addEventListener('click', () => _loadDiscussion(btn.dataset.id));
        });
        list.querySelectorAll('.rt-history-del').forEach(btn => {
            btn.addEventListener('click', async () => {
                if (!confirm('Delete this discussion?')) return;
                await fetch(`${API}/discussions/delete`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': CSRF() },
                    body: JSON.stringify({ session_id: btn.dataset.id })
                });
                _loadHistory();
            });
        });
    } catch (e) {
        list.innerHTML = '<div class="rt-pool-empty">Failed to load history.</div>';
        console.error('[RT] History error:', e);
    }
}

async function _loadDiscussion(sessionId) {
    try {
        const resp = await fetch(`${API}/session?session_id=${sessionId}`, {
            headers: { 'X-CSRF-Token': CSRF() }
        });
        const data = await resp.json();
        if (data.error) { alert(data.error); return; }

        _session = data.session_id;
        _running = false;
        _paused = false;

        const topicEl = document.getElementById('rt-topic');
        if (topicEl) topicEl.value = data.topic;

        _roster = (data.roster || []).map((r, i) => {
            const p = _allPersonas.find(pp => pp.name === r.name);
            return {
                name: r.name, role: r.role || 'Participant', order: i,
                trim_color: p ? p.trim_color : '#4a9eff',
                avatar: p ? p.avatar : null,
            };
        });
        _renderRoster();
        _renderPool();

        const transcript = document.getElementById('rt-transcript');
        if (transcript) {
            transcript.innerHTML = '';
            for (const entry of (data.transcript || [])) {
                _appendMessage(entry);
            }
        }

        const modeRadio = document.querySelector(`input[name="rt-llm-mode"][value="${data.llm_mode || 'per_persona'}"]`);
        if (modeRadio) { modeRadio.checked = true; modeRadio.dispatchEvent(new Event('change')); }

        _updateControls();
        document.getElementById('rt-history-panel').style.display = 'none';
        _appendSystem(`Loaded discussion: "${data.topic}" (Round ${data.current_round})`);
    } catch (e) {
        console.error('[RT] Load discussion error:', e);
        alert('Failed to load discussion.');
    }
}

function _newDiscussion() {
    if (_session && _running) {
        if (!confirm('End current discussion and start fresh?')) return;
        _stopDiscussion();
    }
    _session = null;
    _running = false;
    _paused = false;
    _roster = [];

    const topicEl = document.getElementById('rt-topic');
    if (topicEl) { topicEl.value = ''; topicEl.disabled = false; }

    const transcript = document.getElementById('rt-transcript');
    if (transcript) transcript.innerHTML = '<div class="rt-transcript-empty">\u{2694}\u{FE0F} Set a topic, add personas to the roster, and start the discussion.</div>';

    _renderRoster();
    _renderPool();
    _updateControls();
}

// ─── Tools: toggle, preset, picker ──────────────────────────────────────────

async function _loadPreset() {
    try {
        const resp = await fetch(`${API}/preset`, {
            headers: { 'X-CSRF-Token': CSRF() }
        });
        if (!resp.ok) return;
        const data = await resp.json();
        if (Array.isArray(data.last_blanket_tools)) {
            _blanketTools = data.last_blanket_tools;
            _updateBlanketStatus();
        }
    } catch (e) {
        console.debug('[RT] Preset load skipped:', e);
    }
}

function _toggleToolsOnOff() {
    _toolsEnabled = !_toolsEnabled;
    const sw = document.getElementById('rt-tools-switch');
    const opts = document.getElementById('rt-tools-options');
    if (sw) {
        sw.dataset.on = _toolsEnabled ? '1' : '0';
        const txt = sw.querySelector('.rt-tools-switch-text');
        if (txt) txt.textContent = _toolsEnabled ? 'ON' : 'OFF';
    }
    if (opts) opts.style.display = _toolsEnabled ? '' : 'none';
    _updateBlanketStatus();
}

function _updateBlanketStatus() {
    const status = document.getElementById('rt-blanket-status');
    const count = document.getElementById('rt-blanket-count');
    if (!status || !count) return;
    const show = _toolsEnabled && _toolsMode === 'blanket' && _blanketTools.length > 0;
    status.style.display = show ? '' : 'none';
    count.textContent = `\u{2713} ${_blanketTools.length} tool${_blanketTools.length === 1 ? '' : 's'} selected`;
}

async function _openToolPicker() {
    // Ensure Tools master is ON and mode=blanket when picker opens
    if (!_toolsEnabled) {
        _toggleToolsOnOff();
    }
    _toolsMode = 'blanket';
    const blanketRadio = document.querySelector('input[name="rt-tools-mode"][value="blanket"]');
    if (blanketRadio && !blanketRadio.checked) blanketRadio.checked = true;

    const overlay = document.getElementById('rt-picker-overlay');
    const body = document.getElementById('rt-picker-body');
    if (!overlay || !body) return;

    overlay.style.display = '';
    // Stage a working copy of the current selection
    _pickerTempSelection = new Set(_blanketTools);

    // Load tool catalog if not cached
    if (_toolCategories.length === 0) {
        body.innerHTML = '<div class="rt-loading">Loading tools...</div>';
        try {
            const resp = await fetch(`${API}/tools`, {
                headers: { 'X-CSRF-Token': CSRF() }
            });
            const data = await resp.json();
            _toolCategories = data.categories || [];
        } catch (e) {
            console.error('[RT] Tool list load failed:', e);
            body.innerHTML = '<div class="rt-empty">Failed to load tools.</div>';
            return;
        }
    }

    _renderPicker();
    _updatePickerCount();
}

function _closeToolPicker(save) {
    const overlay = document.getElementById('rt-picker-overlay');
    if (!overlay) return;
    if (save && _pickerTempSelection) {
        _blanketTools = Array.from(_pickerTempSelection).sort();
        // Persist selection to backend so it auto-restores next session
        fetch(`${API}/preset`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': CSRF() },
            body: JSON.stringify({ tools: _blanketTools })
        }).catch(e => console.debug('[RT] preset save error:', e));
    }
    _pickerTempSelection = null;
    overlay.style.display = 'none';
    _updateBlanketStatus();
}

function _renderPicker() {
    const body = document.getElementById('rt-picker-body');
    if (!body) return;

    if (_toolCategories.length === 0) {
        body.innerHTML = '<div class="rt-empty">No tools found.</div>';
        return;
    }

    const html = _toolCategories.map((cat, i) => {
        const rows = cat.tools.map(t => {
            const checked = _pickerTempSelection.has(t.name) ? 'checked' : '';
            const badge = t.destructive
                ? `<span class="rt-warn-badge" title="This tool has side effects or is irreversible">\u{26A0}\u{FE0F}</span>`
                : '';
            const desc = t.description ? `<div class="rt-tool-desc" title="${_escAttr(t.description)}">${_escText(t.description)}</div>` : '';
            return `<label class="rt-tool-row" data-tool-name="${_escAttr(t.name)}">
                <input type="checkbox" ${checked} data-tool-check="${_escAttr(t.name)}">
                <div class="rt-tool-info">
                    <div class="rt-tool-name">${_escText(t.name)} ${badge}</div>
                    ${desc}
                </div>
            </label>`;
        }).join('');

        return `<div class="rt-picker-cat" data-cat-id="${_escAttr(cat.id)}">
            <div class="rt-picker-cat-head">
                <span class="rt-picker-cat-title">${_escText(cat.label)}</span>
                <span class="rt-picker-cat-count" id="rt-cat-count-${i}">0 / ${cat.tools.length}</span>
                <span class="rt-picker-cat-actions">
                    <button type="button" class="rt-cat-mini-btn" data-cat-select="${_escAttr(cat.id)}">all</button>
                    <button type="button" class="rt-cat-mini-btn" data-cat-clear="${_escAttr(cat.id)}">none</button>
                </span>
            </div>
            <div class="rt-picker-cat-body">${rows}</div>
        </div>`;
    }).join('');

    body.innerHTML = html;

    // Bind checkbox events
    body.querySelectorAll('input[data-tool-check]').forEach(cb => {
        cb.addEventListener('change', e => {
            e.stopPropagation();
            const name = cb.dataset.toolCheck;
            if (cb.checked) _pickerTempSelection.add(name);
            else _pickerTempSelection.delete(name);
            _updatePickerCount();
        });
    });

    // Bind category "all" / "none" buttons
    body.querySelectorAll('[data-cat-select]').forEach(btn => {
        btn.addEventListener('click', e => {
            e.stopPropagation();
            const catId = btn.dataset.catSelect;
            _pickerCatToggle(catId, true);
        });
    });
    body.querySelectorAll('[data-cat-clear]').forEach(btn => {
        btn.addEventListener('click', e => {
            e.stopPropagation();
            const catId = btn.dataset.catClear;
            _pickerCatToggle(catId, false);
        });
    });
}

function _pickerCatToggle(catId, select) {
    const cat = _toolCategories.find(c => c.id === catId);
    if (!cat) return;
    for (const t of cat.tools) {
        if (select) _pickerTempSelection.add(t.name);
        else _pickerTempSelection.delete(t.name);
    }
    _renderPicker();
    _updatePickerCount();
}

function _pickerSelectAll(select) {
    for (const cat of _toolCategories) {
        for (const t of cat.tools) {
            if (select) _pickerTempSelection.add(t.name);
            else _pickerTempSelection.delete(t.name);
        }
    }
    _renderPicker();
    _updatePickerCount();
}

function _updatePickerCount() {
    const globalEl = document.getElementById('rt-picker-count-global');
    if (globalEl) {
        globalEl.textContent = `${_pickerTempSelection.size} selected`;
    }
    _toolCategories.forEach((cat, i) => {
        const el = document.getElementById(`rt-cat-count-${i}`);
        if (el) {
            const n = cat.tools.filter(t => _pickerTempSelection.has(t.name)).length;
            el.textContent = `${n} / ${cat.tools.length}`;
        }
    });
}

// Small HTML-escape helpers for the picker (avoid XSS from tool names/descriptions)
function _escText(s) {
    return String(s).replace(/[&<>]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]));
}
function _escAttr(s) {
    return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

// ─── Styles ─────────────────────────────────────────────────────────────────

function _injectStyles() {
    if (document.getElementById('rt-styles')) return;
    const style = document.createElement('style');
    style.id = 'rt-styles';
    style.textContent = `
.rt-root {
    display: flex; flex-direction: column; height: 100vh;
    background: #06060a; color: #e0e0e0; font-family: inherit;
    position: relative;
}
.rt-header {
    display: flex; align-items: center; gap: 16px;
    padding: 16px 24px; border-bottom: 1px solid #1a1a24;
    flex-wrap: wrap;
}
.rt-title { margin: 0; font-size: 1.3rem; font-weight: 700; color: #fff; flex: 1; }
.rt-history-group { display: flex; gap: 6px; }
.rt-llm-mode { display: flex; align-items: center; gap: 12px; font-size: 0.8rem; }
.rt-mode-label { display: flex; align-items: center; gap: 4px; color: #aaa; cursor: pointer; }
.rt-mode-label input { accent-color: #4a9eff; }
.rt-single-options { display: flex; align-items: center; gap: 6px; }
#rt-provider-select {
    background: #111118; border: 1px solid #222; color: #ccc; border-radius: 6px;
    padding: 4px 8px; font-size: 0.78rem;
}

.rt-topic-bar {
    display: flex; gap: 8px; padding: 12px 24px; border-bottom: 1px solid #1a1a24;
    align-items: center;
}
.rt-topic-input {
    flex: 1; background: #111118; border: 1px solid #222; color: #e0e0e0;
    border-radius: 8px; padding: 10px 14px; font-size: 0.9rem; outline: none;
}
.rt-topic-input:focus { border-color: #4a9eff; }
.rt-topic-input:disabled { opacity: 0.5; }
.rt-btn {
    background: #111118; border: 1px solid #333; color: #ccc; border-radius: 8px;
    padding: 8px 16px; font-size: 0.82rem; cursor: pointer; transition: all 0.15s;
    white-space: nowrap;
}
.rt-btn:hover { background: #1a1a28; border-color: #4a9eff; color: #fff; }
.rt-btn-start { border-color: #4caf50; color: #4caf50; }
.rt-btn-start:hover { background: rgba(76,175,80,0.1); }
.rt-btn-pause { border-color: #ff9800; color: #ff9800; }
.rt-btn-stop { border-color: #f44336; color: #f44336; }
.rt-btn-stop:hover { background: rgba(244,67,54,0.1); }
.rt-btn-next { border-color: #4a9eff; color: #4a9eff; }
.rt-btn-send { padding: 8px 12px; font-size: 1rem; }

.rt-body { display: flex; flex: 1; overflow: hidden; }

/* Roster panel */
.rt-roster-panel {
    width: 280px; min-width: 240px; border-right: 1px solid #1a1a24;
    display: flex; flex-direction: column; overflow: hidden;
    background: #08080e;
}
.rt-roster-title {
    margin: 0; padding: 12px 16px 8px; font-size: 0.9rem; color: #ccc;
    display: flex; align-items: center; gap: 8px;
}
.rt-roster-count {
    background: #1a1a2e; color: #888; font-size: 0.65rem; padding: 2px 8px;
    border-radius: 10px;
}
.rt-roster-list {
    padding: 8px 12px; min-height: 100px;
    flex: 1 1 0; overflow-y: auto;
    border-bottom: 1px solid #1a1a24;
    transition: background 0.2s;
}
.rt-drop-hover { background: rgba(74,158,255,0.06); }
.rt-empty-roster { color: #555; font-size: 0.78rem; text-align: center; padding: 20px 0; }

.rt-roster-card {
    display: flex; align-items: center; gap: 8px; padding: 8px 10px;
    background: #0d0d14; border-radius: 8px; margin-bottom: 6px;
    border-left: 3px solid #4a9eff; cursor: grab; transition: all 0.15s;
}
.rt-roster-card:hover { background: #15151f; }
.rt-roster-card.rt-dragging { opacity: 0.4; }
/* Insert indicator lines during reorder drag */
.rt-roster-card.rt-reorder-before { box-shadow: 0 -3px 0 #4a9eff; }
.rt-roster-card.rt-reorder-after { box-shadow: 0 3px 0 #4a9eff; }
.rt-roster-rank { font-size: 0.7rem; color: #666; font-weight: 700; min-width: 20px; }
.rt-roster-avatar {
    width: 28px; height: 28px; border-radius: 50%; border: 2px solid #4a9eff;
    object-fit: cover; flex-shrink: 0;
}
/* Initials fallback for personas without avatar files */
.rt-avatar-initial {
    display: inline-flex; align-items: center; justify-content: center;
    border-radius: 50%; border: 2px solid #4a9eff; flex-shrink: 0;
    font-weight: 700; text-transform: uppercase; box-sizing: border-box;
}
.rt-roster-avatar.rt-avatar-initial { width: 28px; height: 28px; font-size: 0.7rem; }
.rt-chip-avatar.rt-avatar-initial { width: 20px; height: 20px; font-size: 0.6rem; border-width: 1.5px; }
.rt-msg-avatar.rt-avatar-initial { width: 28px; height: 28px; font-size: 0.7rem; }
.rt-roster-name { flex: 1; font-size: 0.82rem; font-weight: 600; color: #ddd; text-transform: capitalize; }
.rt-role-select {
    background: #111118; border: 1px solid #222; color: #aaa; border-radius: 4px;
    padding: 2px 4px; font-size: 0.7rem; max-width: 100px;
}
.rt-roster-remove {
    background: none; border: none; color: #555; cursor: pointer; font-size: 0.8rem;
    padding: 2px 4px; border-radius: 4px;
}
.rt-roster-remove:hover { color: #f44336; background: rgba(244,67,54,0.1); }

/* Persona pool */
.rt-persona-pool-title {
    padding: 10px 16px 6px; font-size: 0.78rem; color: #888; font-weight: 600;
    text-transform: uppercase; letter-spacing: 0.05em;
}
.rt-persona-pool {
    padding: 6px 12px; flex: 1; overflow-y: auto;
    display: flex; flex-wrap: wrap; gap: 6px; align-content: flex-start;
}
.rt-pool-empty { color: #555; font-size: 0.75rem; padding: 8px; }
.rt-persona-chip {
    display: flex; align-items: center; gap: 6px; padding: 5px 10px;
    background: #0d0d14; border: 1px solid #222; border-radius: 20px;
    cursor: grab; transition: all 0.15s; font-size: 0.75rem;
}
.rt-persona-chip:hover { background: #15151f; border-color: #4a9eff; }
.rt-persona-chip.rt-dragging { opacity: 0.4; }
.rt-chip-avatar {
    width: 20px; height: 20px; border-radius: 50%; border: 1.5px solid #4a9eff;
    object-fit: cover;
}
.rt-chip-name { color: #ccc; text-transform: capitalize; }

/* Transcript */
.rt-transcript-panel {
    flex: 1; display: flex; flex-direction: column; overflow: hidden;
}
.rt-transcript {
    flex: 1; overflow-y: auto; padding: 16px 24px;
    display: flex; flex-direction: column; gap: 12px;
}
.rt-transcript-empty { color: #555; text-align: center; padding: 60px 20px; font-size: 0.9rem; }

.rt-message {
    border-left: 3px solid #4a9eff; padding: 10px 14px; background: #0a0a12;
    border-radius: 0 8px 8px 0; animation: rt-fade-in 0.3s ease;
}
.rt-message-user { background: #0d1117; border-left-color: #fff; }
.rt-msg-header { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; }
.rt-msg-avatar {
    width: 28px; height: 28px; border-radius: 50%; border: 2px solid #4a9eff;
    object-fit: cover; flex-shrink: 0;
}
.rt-msg-name { font-weight: 700; font-size: 0.85rem; text-transform: capitalize; }
.rt-msg-role { font-size: 0.72rem; color: #888; flex: 1; }
.rt-msg-content { font-size: 0.85rem; line-height: 1.6; color: #ccc; }

/* ── Tool chip indicators (per-turn tool usage) ── */
.rt-tool-chips {
    display: flex; flex-wrap: wrap; align-items: center; gap: 5px;
    margin: 4px 0 8px 38px;  /* align roughly with content after avatar */
    font-size: 0.72rem;
}
.rt-tool-chips-label {
    color: #666; margin-right: 2px; user-select: none;
}
.rt-tool-chip {
    display: inline-flex; align-items: center; gap: 3px;
    padding: 2px 7px; border-radius: 10px;
    font-size: 0.7rem; font-weight: 500;
    border: 1px solid; cursor: default;
    transition: filter 0.15s;
}
.rt-tool-chip:hover { filter: brightness(1.25); }

/* Color-coded by category */
.rt-chip-web-search {
    background: rgba(79,195,247,0.08); border-color: rgba(79,195,247,0.35); color: #4fc3f7;
}
.rt-chip-web-fetch {
    background: rgba(129,199,132,0.08); border-color: rgba(129,199,132,0.35); color: #81c784;
}
.rt-chip-media {
    background: rgba(186,104,200,0.08); border-color: rgba(186,104,200,0.35); color: #ba68c8;
}
.rt-chip-memory {
    background: rgba(255,213,79,0.08); border-color: rgba(255,213,79,0.35); color: #ffd54f;
}
.rt-chip-mission-control {
    background: rgba(255,112,67,0.08); border-color: rgba(255,112,67,0.35); color: #ff8a65;
}
.rt-chip-utility {
    background: rgba(158,158,158,0.08); border-color: rgba(158,158,158,0.35); color: #bdbdbd;
}
.rt-chip-destructive {
    background: rgba(239,83,80,0.12); border-color: rgba(239,83,80,0.5); color: #ef5350;
    font-weight: 600;
}

/* History card — tool call summary */
.rt-history-tool-count {
    display: inline-block; margin-left: 6px;
    font-size: 0.7rem; color: #888;
    padding: 1px 6px; border-radius: 4px;
    background: rgba(128,128,128,0.1);
}
.rt-tts-btn {
    background: none; border: 1px solid transparent; color: #555; cursor: pointer;
    font-size: 0.82rem; padding: 2px 6px; border-radius: 4px; transition: all 0.15s;
    margin-left: auto; flex-shrink: 0;
}
.rt-tts-btn:hover { color: #4a9eff; border-color: rgba(74,158,255,0.3); background: rgba(74,158,255,0.06); }
.rt-tts-btn.rt-tts-loading { color: #ff9800; border-color: rgba(255,152,0,0.3); animation: rt-tts-spin 1s linear infinite; }
.rt-tts-btn.rt-tts-playing { color: #4a9eff; border-color: #4a9eff; animation: rt-tts-pulse 1.2s ease-in-out infinite; }
@keyframes rt-tts-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.5; } }
@keyframes rt-tts-spin { 0% { transform: rotate(0deg); } 100% { transform: rotate(360deg); } }

.rt-system-msg {
    text-align: center; color: #666; font-size: 0.78rem; padding: 8px;
    border-top: 1px solid #1a1a24; border-bottom: 1px solid #1a1a24;
}

.rt-typing {
    color: #888; font-size: 0.8rem; padding: 8px 14px;
    animation: rt-fade-in 0.3s ease;
}
.rt-typing-dots span {
    animation: rt-dot-bounce 1.4s infinite ease-in-out both;
    font-size: 1.2rem;
}
.rt-typing-dots span:nth-child(1) { animation-delay: 0s; }
.rt-typing-dots span:nth-child(2) { animation-delay: 0.2s; }
.rt-typing-dots span:nth-child(3) { animation-delay: 0.4s; }
@keyframes rt-dot-bounce {
    0%, 80%, 100% { opacity: 0.3; } 40% { opacity: 1; }
}
@keyframes rt-fade-in { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: translateY(0); } }

/* Interject bar */
.rt-interject-bar {
    display: flex; gap: 8px; padding: 12px 16px;
    border-top: 1px solid #1a1a24; background: #08080e;
}
.rt-interject-input {
    flex: 1; background: #111118; border: 1px solid #222; color: #e0e0e0;
    border-radius: 8px; padding: 10px 14px; font-size: 0.85rem; outline: none;
    resize: none; font-family: inherit;
}
.rt-interject-input:focus { border-color: #4a9eff; }
.rt-btn-tts-stop { border-color: #f44336; color: #f44336; padding: 8px 12px; font-size: 0.8rem; flex-shrink: 0; }
.rt-btn-tts-stop:hover { background: rgba(244,67,54,0.1); }

/* History panel */
.rt-history-panel {
    position: absolute; top: 60px; right: 24px; z-index: 100;
    width: 420px; max-height: 70vh; background: #0a0a12;
    border: 1px solid #1e1e2e; border-radius: 12px;
    box-shadow: 0 16px 48px rgba(0,0,0,0.6); overflow: hidden;
    display: flex; flex-direction: column;
    animation: rt-fade-in 0.2s ease;
}
.rt-history-header {
    display: flex; align-items: center; justify-content: space-between;
    padding: 12px 16px; border-bottom: 1px solid #1a1a24;
}
.rt-history-header h3 { margin: 0; font-size: 0.95rem; color: #e0e0e0; }
.rt-history-close-btn {
    background: none; border: none; color: #666; font-size: 1.1rem;
    cursor: pointer; padding: 4px 8px; border-radius: 6px; transition: all 0.15s;
}
.rt-history-close-btn:hover { color: #fff; background: rgba(255,255,255,0.08); }
.rt-history-list { overflow-y: auto; padding: 8px; flex: 1; }
.rt-history-card {
    display: flex; align-items: center; justify-content: space-between;
    padding: 10px 12px; border-radius: 8px; margin-bottom: 4px;
    background: #0d0d14; transition: background 0.15s;
}
.rt-history-card:hover { background: #15151f; }
.rt-history-info { display: flex; align-items: center; gap: 10px; flex: 1; min-width: 0; }
.rt-history-status { font-size: 0.7rem; flex-shrink: 0; }
.rt-history-details { min-width: 0; }
.rt-history-topic { font-size: 0.82rem; font-weight: 600; color: #ddd; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.rt-history-meta { font-size: 0.7rem; color: #888; margin-top: 2px; }
.rt-history-actions { display: flex; gap: 4px; flex-shrink: 0; }
.rt-history-actions .rt-btn { padding: 4px 8px; font-size: 0.8rem; }
.rt-loading { color: #888; text-align: center; padding: 20px; font-size: 0.85rem; }

/* Responsive */
@media (max-width: 800px) {
    .rt-body { flex-direction: column; }
    .rt-roster-panel { width: 100%; max-width: none; max-height: 250px; border-right: none; border-bottom: 1px solid #1a1a24; }
    .rt-header { padding: 12px 16px; }
    .rt-topic-bar { padding: 8px 16px; }
    .rt-history-panel { width: calc(100% - 32px); right: 16px; }
}

/* Dictionary overlay */
.rt-dict-overlay {
    position: absolute; inset: 0; z-index: 100;
    background: rgba(0,0,0,0.6); display: flex; align-items: center; justify-content: center;
    backdrop-filter: blur(4px);
}
.rt-dict-panel {
    background: #0d0d14; border: 1px solid #1a1a24; border-radius: 12px;
    width: 520px; max-width: 90vw; max-height: 80vh; display: flex; flex-direction: column;
    box-shadow: 0 12px 40px rgba(0,0,0,0.5);
}
.rt-dict-header {
    display: flex; align-items: center; justify-content: space-between;
    padding: 16px 20px; border-bottom: 1px solid #1a1a24;
}
.rt-dict-header h3 { margin: 0; font-size: 1.1rem; color: #fff; }
.rt-dict-close-btn {
    background: none; border: none; color: #888; font-size: 1.2rem; cursor: pointer;
    padding: 4px 8px; border-radius: 4px;
}
.rt-dict-close-btn:hover { color: #fff; background: rgba(255,255,255,0.06); }
.rt-dict-body { padding: 16px 20px; overflow-y: auto; display: flex; flex-direction: column; gap: 10px; }
.rt-dict-card {
    background: #111118; border: 1px solid #1a1a24; border-radius: 10px;
    padding: 14px 16px; transition: border-color 0.15s;
}
.rt-dict-card:hover { border-color: #333; }
.rt-dict-role-header { display: flex; align-items: center; gap: 10px; margin-bottom: 6px; }
.rt-dict-icon { font-size: 1.3rem; }
.rt-dict-role-name { font-weight: 700; font-size: 0.95rem; color: #e0e0e0; }
.rt-dict-role-desc { font-size: 0.82rem; color: #999; line-height: 1.5; }

/* Dictionary button style */
.rt-btn-dict { border-color: rgba(156,39,176,0.4); color: #ce93d8; }
.rt-btn-dict:hover { background: rgba(156,39,176,0.1); border-color: rgba(156,39,176,0.6); }

/* How to Use button */
.rt-btn-howto { border-color: rgba(100,181,246,0.4); color: #90caf9; }
.rt-btn-howto:hover { background: rgba(100,181,246,0.1); border-color: rgba(100,181,246,0.6); }

/* ── Tools config bar ── */
.rt-tools-bar {
    display: flex; align-items: center; gap: 14px;
    padding: 8px 14px; background: #0a0a10;
    border-top: 1px solid #1a1a24; border-bottom: 1px solid #1a1a24;
    flex-wrap: wrap;
}
.rt-tools-toggle { display: flex; align-items: center; gap: 8px; }
.rt-tools-label { color: #999; font-size: 0.85rem; font-weight: 600; }
.rt-tools-switch {
    background: transparent; border: none; cursor: pointer;
    display: flex; align-items: center; gap: 8px; padding: 2px 6px;
}
.rt-tools-switch-track {
    position: relative; width: 36px; height: 18px;
    background: #2a2a3a; border-radius: 10px; transition: background 0.2s;
    display: inline-block;
}
.rt-tools-switch-thumb {
    position: absolute; top: 2px; left: 2px;
    width: 14px; height: 14px; border-radius: 50%;
    background: #888; transition: all 0.2s;
}
.rt-tools-switch[data-on="1"] .rt-tools-switch-track { background: rgba(0,240,255,0.3); }
.rt-tools-switch[data-on="1"] .rt-tools-switch-thumb { left: 20px; background: #00f0ff; }
.rt-tools-switch-text {
    font-size: 0.75rem; color: #888; font-weight: 600; min-width: 28px;
}
.rt-tools-switch[data-on="1"] .rt-tools-switch-text { color: #00f0ff; }

.rt-tools-options { display: flex; align-items: center; gap: 18px; flex-wrap: wrap; }
.rt-tools-radio {
    display: flex; align-items: center; gap: 6px; color: #ccc; font-size: 0.85rem;
    cursor: pointer;
}
.rt-tools-radio input { cursor: pointer; }
.rt-tools-hint { color: #666; font-size: 0.75rem; }
.rt-blanket-status {
    display: inline-flex; align-items: center; gap: 6px;
    color: #00f0ff; font-size: 0.8rem;
}
.rt-blanket-count { color: #4caf50; font-weight: 600; }
.rt-blanket-sep { color: #666; }
.rt-blanket-edit { color: #00f0ff; text-decoration: underline; cursor: pointer; }
.rt-blanket-edit:hover { color: #7dffff; }

/* ── Tool Picker modal ── */
.rt-picker-overlay {
    position: fixed; inset: 0; background: rgba(0,0,0,0.6);
    display: flex; align-items: center; justify-content: center;
    z-index: 100;
}
.rt-picker-panel {
    background: #0f0f16; border: 1px solid #2a2a3a; border-radius: 12px;
    width: 90%; max-width: 820px; max-height: 85vh;
    display: flex; flex-direction: column;
    box-shadow: 0 10px 40px rgba(0,240,255,0.15);
}
.rt-picker-header {
    display: flex; justify-content: space-between; align-items: center;
    padding: 14px 18px; border-bottom: 1px solid #1a1a24;
}
.rt-picker-header h3 { margin: 0; color: #e0e0e0; font-size: 1.05rem; }
.rt-picker-close-btn {
    background: none; border: none; color: #888; font-size: 1.4rem;
    cursor: pointer; padding: 0 6px;
}
.rt-picker-close-btn:hover { color: #e0e0e0; }
.rt-picker-toolbar {
    display: flex; align-items: center; gap: 10px;
    padding: 10px 18px; border-bottom: 1px solid #1a1a24;
}
.rt-picker-count-global {
    margin-left: auto; color: #4caf50; font-weight: 600; font-size: 0.85rem;
}
.rt-picker-body {
    flex: 1; overflow-y: auto; padding: 10px 18px;
}
.rt-picker-footer {
    display: flex; justify-content: flex-end; gap: 10px;
    padding: 12px 18px; border-top: 1px solid #1a1a24;
}
.rt-picker-cat {
    margin-bottom: 14px; border: 1px solid #1a1a24; border-radius: 8px;
    overflow: hidden;
}
.rt-picker-cat-head {
    display: flex; align-items: center; justify-content: space-between;
    padding: 8px 12px; background: #14141c; cursor: pointer;
    user-select: none;
}
.rt-picker-cat-head:hover { background: #1a1a24; }
.rt-picker-cat-title { font-weight: 600; color: #ccc; font-size: 0.9rem; }
.rt-picker-cat-count { color: #888; font-size: 0.75rem; margin-left: auto; margin-right: 10px; }
.rt-picker-cat-actions {
    display: flex; gap: 6px;
}
.rt-cat-mini-btn {
    background: transparent; color: #888; border: 1px solid #2a2a3a;
    font-size: 0.7rem; padding: 2px 8px; border-radius: 4px; cursor: pointer;
}
.rt-cat-mini-btn:hover { color: #e0e0e0; border-color: #444; }
.rt-picker-cat-body {
    display: grid; grid-template-columns: 1fr 1fr; gap: 4px 12px;
    padding: 8px 12px; background: #0a0a10;
}
.rt-tool-row {
    display: flex; align-items: flex-start; gap: 8px;
    padding: 6px 0; cursor: pointer;
    border-bottom: 1px solid transparent;
}
.rt-tool-row:hover { background: rgba(255,255,255,0.02); }
.rt-tool-row input { margin-top: 3px; cursor: pointer; }
.rt-tool-info { flex: 1; min-width: 0; }
.rt-tool-name {
    font-size: 0.82rem; color: #e0e0e0; font-weight: 500;
    display: flex; align-items: center; gap: 6px;
}
.rt-tool-desc {
    font-size: 0.72rem; color: #888; margin-top: 2px;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.rt-warn-badge {
    display: inline-block; font-size: 0.7rem;
    padding: 1px 5px; border-radius: 3px;
    background: rgba(255,152,0,0.15); color: #ffb74d;
    border: 1px solid rgba(255,152,0,0.35);
}
@media (max-width: 640px) {
    .rt-picker-cat-body { grid-template-columns: 1fr; }
}

/* ── How to Use modal ── */
.rt-howto-overlay {
    position: fixed; inset: 0; background: rgba(0,0,0,0.6);
    display: flex; align-items: center; justify-content: center;
    z-index: 100;
}
.rt-howto-panel {
    background: #0f0f16; border: 1px solid #2a2a3a; border-radius: 12px;
    width: 90%; max-width: 640px; max-height: 85vh;
    display: flex; flex-direction: column;
    box-shadow: 0 10px 40px rgba(100,181,246,0.15);
}
.rt-howto-header {
    display: flex; justify-content: space-between; align-items: center;
    padding: 14px 18px; border-bottom: 1px solid #1a1a24;
}
.rt-howto-header h3 { margin: 0; color: #e0e0e0; font-size: 1.05rem; }
.rt-howto-close-btn {
    background: none; border: none; color: #888; font-size: 1.4rem;
    cursor: pointer; padding: 0 6px;
}
.rt-howto-close-btn:hover { color: #e0e0e0; }
.rt-howto-body {
    padding: 16px 22px; overflow-y: auto; color: #ccc;
    font-size: 0.88rem; line-height: 1.6;
}
.rt-howto-body h4 {
    color: #90caf9; margin: 16px 0 6px 0; font-size: 0.95rem;
}
.rt-howto-body h4:first-child { margin-top: 0; }
.rt-howto-body p { margin: 4px 0 8px 0; }
.rt-howto-body ul { margin: 4px 0 8px 20px; padding: 0; }
.rt-howto-body li { margin: 3px 0; }
.rt-howto-body strong { color: #e0e0e0; }
.rt-howto-body em { color: #a0a0a0; }

/* ── History card tool mode badge ── */
.rt-history-tool-badge {
    display: inline-block; font-size: 0.7rem; padding: 1px 6px;
    border-radius: 4px; margin-left: 6px;
}
.rt-history-tool-persona {
    background: rgba(76,175,80,0.15); color: #81c784;
    border: 1px solid rgba(76,175,80,0.35);
}
.rt-history-tool-blanket {
    background: rgba(0,240,255,0.15); color: #00f0ff;
    border: 1px solid rgba(0,240,255,0.35);
}
`;
    document.head.appendChild(style);
}
