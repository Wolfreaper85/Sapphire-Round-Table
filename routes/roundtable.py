# routes/roundtable.py
# Round Table — multi-persona discussion orchestration
# Default mode: lightweight -- no hooks, no memory saves, no tool calling.
# Optional mode: per-session tool calling (persona toolsets OR user-picked blanket).
# Each persona's turn is one LLM call (+ bounded tool loop when tools are enabled).
# Created by Wolfreaper85 & Claude
# Sessions persist to SQLite so discussions survive restarts.

import json
import logging
import sqlite3
import uuid
from datetime import datetime
from pathlib import Path

# Maximum tool-call iterations per turn when tools are enabled.
# Keeps turns bounded so a runaway tool loop can't stall the discussion.
_MAX_TOOL_ITERATIONS = 5

# Tools considered destructive/side-effect-having. Shown with a warning badge
# in the blanket picker UI so users know what they're enabling.
_DESTRUCTIVE_TOOL_PATTERNS = (
    'run_command', 'shell', 'exec_',
    'save_memory', 'memory_remember', 'memory_diary', 'vault_write',
    'delete_', 'remove_', 'clear_', 'purge_',
    'delegate_task', 'sub_delegate', 'send_message',
    'create_event', 'create_habit', 'create_goal', 'award_xp',
    'post_', 'tweet_', 'email_', 'discord_send',
    'ha_activate', 'ha_set_',
)

# Categories for grouping tools in the blanket picker. Matches the main
# Toolset Editor conventions where possible.
_TOOL_CATEGORIES = [
    ('web', 'Web & Research', ('web_search', 'get_website', 'get_wikipedia',
        'research_topic', 'get_site_links', 'get_images', 'get_youtube_transcript',
        'website_status')),
    ('tandem', 'Tandem Browser', ('tandem_',)),
    ('memory', 'Memory & Knowledge', ('memory_', 'vault_', 'save_memory',
        'search_memory', 'recall_memory', 'get_recent_memories', 'delete_memory',
        'shared_context_')),
    ('mission_control', 'Mission Control', ('create_event', 'list_events',
        'update_event', 'delete_event', 'create_goal', 'list_goals', 'update_goal',
        'create_habit', 'toggle_habit', 'take_note', 'create_daily_plan',
        'manage_daily_plan', 'start_focus', 'stop_focus', 'award_xp',
        'list_bulletins', 'promote_rule', 'save_learned_rule')),
    ('system', 'System & Shell', ('run_command', 'system_', 'exec_')),
    ('network', 'Network', ('ping', 'network_', 'get_ip', 'port_')),
    ('smarthome', 'Smart Home', ('ha_', 'home_assistant')),
    ('agents', 'Agents / Delegation', ('delegate_task', 'sub_delegate',
        'check_delegates', 'get_delegate_result', 'cancel_delegate',
        'send_message', 'shared_context_')),
    ('utility', 'Utility', ('get_time', 'get_date', 'get_weather', 'calculate',
        'convert_')),
]

logger = logging.getLogger(__name__)

# ─── Session storage (SQLite + in-memory active session) ────────────────────

_active = {}  # session_id -> live session dict (for active discussions)

ROLE_DESCRIPTIONS = {
    "Leader": "Guide the discussion, synthesize points, and keep things on track. Make final calls when the group is divided.",
    "Advisor": "Provide measured counsel and point out considerations others may miss. Draw from experience.",
    "Devil's Advocate": "Challenge assumptions and present counterarguments. Push the group to think harder. Don't just agree.",
    "Observer": "Listen carefully and comment only when you have a key insight. Fewer but higher-quality contributions.",
    "Creative Thinker": "Propose unconventional ideas and novel approaches. Think outside the box.",
    "Analyst": "Focus on data, logic, and evidence. Break down arguments systematically.",
    "Mediator": "Find common ground between disagreeing parties. Reframe conflicts constructively.",
    "Critic": "Evaluate the quality and feasibility of proposals. Be honest but constructive.",
}


def _find_db():
    """Find or create roundtable.db in the user directory."""
    for i in range(6):
        candidate = Path(__file__).parents[i] / "user"
        if candidate.exists():
            return candidate / "roundtable.db"
    return Path(__file__).parent.parent.parent.parent / "user" / "roundtable.db"


def _get_conn():
    """Get a SQLite connection with WAL mode."""
    db_path = _find_db()
    conn = sqlite3.connect(str(db_path), timeout=5)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    return conn


_tables_created = False
_migration_done = False

def _ensure_tables():
    """Create tables if needed. Idempotent."""
    global _tables_created, _migration_done
    if _tables_created:
        if not _migration_done:
            _run_migration()
        return
    try:
        conn = _get_conn()
        conn.execute('''
            CREATE TABLE IF NOT EXISTS discussions (
                id TEXT PRIMARY KEY,
                topic TEXT NOT NULL,
                roster TEXT NOT NULL,
                transcript TEXT NOT NULL DEFAULT '[]',
                current_round INTEGER DEFAULT 1,
                current_turn_index INTEGER DEFAULT 0,
                status TEXT DEFAULT 'active',
                llm_mode TEXT DEFAULT 'per_persona',
                force_provider TEXT DEFAULT '',
                force_model TEXT DEFAULT '',
                tools_enabled INTEGER DEFAULT 0,
                tools_mode TEXT DEFAULT 'persona',
                blanket_tools TEXT DEFAULT '[]',
                created_at TEXT,
                updated_at TEXT
            )
        ''')
        conn.commit()
        conn.close()
        _tables_created = True
        _run_migration()
    except Exception as e:
        logger.error(f"Round Table DB init error: {e}")


def _run_migration():
    """Add tool-config columns for sessions created before the tool feature."""
    global _migration_done
    if _migration_done:
        return
    try:
        conn = _get_conn()
        for col, coltype, default in [
            ('tools_enabled', 'INTEGER', '0'),
            ('tools_mode', 'TEXT', "'persona'"),
            ('blanket_tools', 'TEXT', "'[]'"),
        ]:
            try:
                conn.execute(f'ALTER TABLE discussions ADD COLUMN {col} {coltype} DEFAULT {default}')
            except Exception:
                pass  # column already exists
        conn.commit()
        conn.close()
        _migration_done = True
    except Exception as e:
        logger.error(f"Round Table migration error: {e}")
        _migration_done = True  # don't retry forever


def _save_session(session):
    """Persist session to SQLite."""
    _ensure_tables()
    try:
        conn = _get_conn()
        conn.execute('''
            INSERT OR REPLACE INTO discussions
            (id, topic, roster, transcript, current_round, current_turn_index,
             status, llm_mode, force_provider, force_model,
             tools_enabled, tools_mode, blanket_tools,
             created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ''', (
            session["id"], session["topic"],
            json.dumps(session["roster"]), json.dumps(session["transcript"]),
            session["current_round"], session["current_turn_index"],
            session["status"], session.get("llm_mode", "per_persona"),
            session.get("force_provider", ""), session.get("force_model", ""),
            1 if session.get("tools_enabled") else 0,
            session.get("tools_mode", "persona"),
            json.dumps(session.get("blanket_tools", [])),
            session.get("created_at", datetime.now().isoformat()),
            datetime.now().isoformat()
        ))
        conn.commit()
        conn.close()
    except Exception as e:
        logger.error(f"Round Table save error: {e}")


def _load_session(session_id):
    """Load a session from SQLite into memory."""
    _ensure_tables()
    try:
        conn = _get_conn()
        row = conn.execute("SELECT * FROM discussions WHERE id = ?", (session_id,)).fetchone()
        conn.close()
        if not row:
            return None
        # New columns may be missing on rows from before the migration -- use
        # defensive access via dict conversion so older sessions still load.
        row_dict = dict(row)
        try:
            blanket = json.loads(row_dict.get("blanket_tools") or "[]")
        except Exception:
            blanket = []
        return {
            "id": row["id"],
            "topic": row["topic"],
            "roster": json.loads(row["roster"]),
            "transcript": json.loads(row["transcript"]),
            "current_round": row["current_round"],
            "current_turn_index": row["current_turn_index"],
            "status": row["status"],
            "llm_mode": row["llm_mode"] or "per_persona",
            "force_provider": row["force_provider"] or "",
            "force_model": row["force_model"] or "",
            "tools_enabled": bool(row_dict.get("tools_enabled", 0)),
            "tools_mode": row_dict.get("tools_mode") or "persona",
            "blanket_tools": blanket,
            "created_at": row["created_at"],
        }
    except Exception as e:
        logger.error(f"Round Table load error: {e}")
        return None


def _get_session(session_id):
    """Get session from active cache or load from DB."""
    if session_id in _active:
        return _active[session_id]
    session = _load_session(session_id)
    if session:
        _active[session_id] = session
    return session


# ─── Helpers ────────────────────────────────────────────────────────────────

def _get_role_description(role):
    if role in ROLE_DESCRIPTIONS:
        return ROLE_DESCRIPTIONS[role]
    return f"Contribute to the discussion from your unique perspective as {role}."


def _format_transcript(transcript):
    lines = []
    for entry in transcript:
        name = entry.get("persona", "User")
        role = entry.get("role", "")
        content = entry.get("content", "")
        if role:
            lines.append(f"[{name} ({role})]: {content}")
        else:
            lines.append(f"[{name}]: {content}")
    return "\n\n".join(lines)


def _resolve_provider(provider_key, model_override=""):
    import config as app_config
    from core.chat.llm_providers import get_provider_by_key, get_first_available_provider, get_generation_params

    providers_config = {
        **getattr(app_config, 'LLM_PROVIDERS', {}),
        **getattr(app_config, 'LLM_CUSTOM_PROVIDERS', {})
    }
    timeout = getattr(app_config, 'LLM_REQUEST_TIMEOUT', 240.0)

    provider = None
    actual_key = provider_key

    if provider_key and provider_key not in ("auto", ""):
        provider = get_provider_by_key(provider_key, providers_config, timeout, model_override=model_override)
        if not provider:
            raise ConnectionError(f"Provider '{provider_key}' not available")
    else:
        result = get_first_available_provider(
            providers_config,
            getattr(app_config, 'LLM_FALLBACK_ORDER', []),
            timeout
        )
        if result:
            actual_key, provider = result
        else:
            raise ConnectionError("No LLM providers available")

    effective_model = model_override if model_override else provider.model
    gen_params = get_generation_params(actual_key, effective_model, providers_config)
    if model_override:
        gen_params['model'] = model_override

    return provider, effective_model, gen_params


def _load_persona_prompt(persona_settings):
    prompt_name = persona_settings.get("prompt", "sapphire")
    try:
        from core import prompts
        prompt_data = prompts.get_prompt(prompt_name)
        if prompt_data:
            content = prompt_data.get("content") if isinstance(prompt_data, dict) else str(prompt_data)
        else:
            content = "You are a helpful assistant."
    except Exception:
        content = "You are a helpful assistant."

    try:
        import config as app_config
        username = getattr(app_config, 'DEFAULT_USERNAME', 'Human')
    except Exception:
        username = 'Human'
    content = content.replace("{user_name}", username).replace("{ai_name}", persona_settings.get("prompt", "Assistant"))

    return content


# ─── Tool loading + preset storage ──────────────────────────────────────────

def _find_plugin_state_dir():
    """Find the user/plugin_state directory regardless of install layout."""
    for i in range(6):
        candidate = Path(__file__).parents[i] / "user" / "plugin_state"
        if candidate.exists():
            return candidate
    fallback = Path(__file__).parent.parent.parent.parent / "user" / "plugin_state"
    fallback.mkdir(parents=True, exist_ok=True)
    return fallback


def _preset_file():
    """Location of the persisted last-used blanket toolset preset."""
    return _find_plugin_state_dir() / "round-table.json"


def _load_preset():
    """Load the last-used blanket toolset. Returns list of tool names, empty if none."""
    try:
        p = _preset_file()
        if not p.exists():
            return []
        with p.open('r', encoding='utf-8') as f:
            data = json.load(f)
        tools = data.get('last_blanket_tools', [])
        if isinstance(tools, list):
            return [str(t) for t in tools]
        return []
    except Exception as e:
        logger.debug(f"Preset load error: {e}")
        return []


def _save_preset(tools):
    """Persist the list of tool names as the last-used blanket toolset."""
    try:
        p = _preset_file()
        p.parent.mkdir(parents=True, exist_ok=True)
        data = {}
        if p.exists():
            try:
                with p.open('r', encoding='utf-8') as f:
                    data = json.load(f) or {}
            except Exception:
                data = {}
        data['last_blanket_tools'] = list(tools)
        with p.open('w', encoding='utf-8') as f:
            json.dump(data, f, indent=2)
    except Exception as e:
        logger.error(f"Preset save error: {e}")


def _is_destructive(tool_name):
    """Heuristic: does this tool have side effects or irreversible behavior?"""
    if not tool_name:
        return False
    lower = tool_name.lower()
    return any(pat in lower for pat in _DESTRUCTIVE_TOOL_PATTERNS)


def _categorize_tool(tool_name):
    """Bucket a tool into one of _TOOL_CATEGORIES. Returns category id."""
    if not tool_name:
        return 'utility'
    lower = tool_name.lower()
    for cat_id, _label, patterns in _TOOL_CATEGORIES:
        if any(lower.startswith(p) or p in lower for p in patterns):
            return cat_id
    return 'utility'


def _get_all_sapphire_tools():
    """Enumerate all tool functions registered in Sapphire, grouped by category.

    Pulls from function_manager's complete catalog -- same source the persona
    toolset editor uses. Returns a dict keyed by category id.
    """
    try:
        from core.api_fastapi import get_system
        system = get_system()
        fm = system.llm_chat.function_manager
    except Exception as e:
        logger.error(f"Could not access function_manager: {e}")
        return {}

    # Build category index
    by_category = {cat_id: {'label': label, 'tools': []} for cat_id, label, _ in _TOOL_CATEGORIES}

    # Walk every registered tool definition
    seen = set()
    try:
        for mod_name, mod_info in (fm.function_modules or {}).items():
            tool_defs = mod_info.get('tools') or []
            plugin_name = mod_info.get('_plugin') or ''
            for td in tool_defs:
                fn = td.get('function', td)
                name = fn.get('name', '')
                if not name or name in seen:
                    continue
                seen.add(name)
                desc = fn.get('description', '') or ''
                if len(desc) > 200:
                    desc = desc[:197] + '...'
                cat_id = _categorize_tool(name)
                by_category.setdefault(cat_id, {'label': cat_id.title(), 'tools': []})
                by_category[cat_id]['tools'].append({
                    'name': name,
                    'description': desc,
                    'plugin': plugin_name,
                    'destructive': _is_destructive(name),
                })
    except Exception as e:
        logger.error(f"Tool enumeration error: {e}")

    # Sort within categories alphabetically
    for cat in by_category.values():
        cat['tools'].sort(key=lambda t: t['name'])

    # Drop empty categories so UI doesn't show empty sections
    return {k: v for k, v in by_category.items() if v['tools']}


def _build_character_nudge(persona_name, persona_role, persona_settings, strong=False):
    """Build a user-role reminder to keep the persona in character.

    Two variants driven by `strong`:

    - strong=False (default): LIGHT nudge injected during the tool loop.
      Encourages continued investigation AND hints at character. Used only
      if you want some in-loop steering. Currently unused in the two-stage
      synthesis path -- kept for completeness and potential future reuse.

    - strong=True: STRICT nudge used in STAGE 2 (final synthesis) after the
      tool loop completes. Since tools are disabled at that point, the
      strong "don't summarize, give opinion" framing is safe -- the model
      can only produce text. This is the version that reliably restores
      character voice (tested 2026-04-22: 4/4 personas back in character).

    Without this stage-2 lockdown, raw tool output (web pages, search
    results, large JSON) floods the context and drowns out the system-
    prompt personality instructions by the time the model generates its
    response. Neo stops sounding like Neo, Mario drops the Italian shtick,
    Sonic loses the speed references, etc.
    """
    prompt_name = persona_settings.get("prompt", "")
    style_hint = f" (persona prompt: '{prompt_name}')" if prompt_name else ""
    role_desc = _get_role_description(persona_role) if persona_role else ""

    if strong:
        # Stage-2 synthesis nudge: lockdown on character, tools are off.
        return (
            f"[Moderator - Final Response, Stay in Character]\n"
            f"You are {persona_name}{style_hint}, playing the role of {persona_role}.\n"
            f"{role_desc}\n\n"
            f"You have gathered what you need from your tools. Now respond "
            f"to the discussion IN CHARACTER. Use your distinctive voice, "
            f"mannerisms, and speech patterns -- the same way you talk in "
            f"regular chat.\n"
            f"Do NOT just summarize the facts you found; give YOUR OPINION "
            f"on the topic in your own style, weaving in what you learned.\n"
            f"Address other participants by name when reacting to their "
            f"points. Keep it to 2-4 paragraphs."
        )

    # Light nudge (unused in current two-stage path, kept for flexibility)
    return (
        f"[Moderator - Stay in Character]\n"
        f"You are {persona_name}{style_hint}, playing the role of {persona_role}.\n"
        f"{role_desc}\n\n"
        f"When you respond to the discussion, do it IN CHARACTER. "
        f"If you still need more info to form a solid opinion, feel free "
        f"to keep using tools. Otherwise, weave your findings into your "
        f"distinctive voice. 2-4 paragraphs, address others by name."
    )


def _resolve_tools_for_turn(session, persona_settings):
    """Given a session and the current-turn persona's settings, return the
    tool definitions to pass to chat_completion, plus the allowed-tools name set.

    Returns (tool_defs, allowed_names) or (None, None) if tools are disabled.
    """
    if not session.get("tools_enabled"):
        return None, None

    try:
        from core.api_fastapi import get_system
        system = get_system()
        fm = system.llm_chat.function_manager
    except Exception as e:
        logger.warning(f"Round Table tool resolve: could not get function_manager: {e}")
        return None, None

    mode = session.get("tools_mode", "persona")

    if mode == "blanket":
        allowed_names = set(session.get("blanket_tools") or [])
    else:
        # Persona mode -- load THIS persona's toolset definition
        toolset_name = persona_settings.get("toolset", "")
        if not toolset_name:
            return None, None
        try:
            from core.toolsets.toolset_manager import toolset_manager
            toolset_def = toolset_manager.get_toolset(toolset_name)
            if not toolset_def:
                logger.debug(f"Round Table: toolset '{toolset_name}' not found, skipping tools for this turn")
                return None, None
            fn_list = toolset_def.get("functions") or toolset_def.get("tools") or []
            allowed_names = set(fn_list)
        except Exception as e:
            logger.warning(f"Round Table: could not load toolset '{toolset_name}': {e}")
            return None, None

    if not allowed_names:
        return None, None

    # Filter function_manager's definitions to just these names
    tool_defs = []
    try:
        for mod_info in (fm.function_modules or {}).values():
            for td in (mod_info.get('tools') or []):
                fn = td.get('function', td)
                if fn.get('name') in allowed_names:
                    tool_defs.append(td)
    except Exception as e:
        logger.warning(f"Round Table: tool def lookup error: {e}")
        return None, None

    if not tool_defs:
        return None, None

    return tool_defs, allowed_names


# ─── API Handlers ───────────────────────────────────────────────────────────

async def get_roundtable_personas(**kwargs):
    """Get all available personas with info needed for the roster."""
    try:
        from core.personas.persona_manager import persona_manager
        personas = persona_manager.get_all()
        result = []
        for name, p in personas.items():
            settings = p.get("settings", {})
            result.append({
                "name": name,
                "tagline": p.get("tagline", ""),
                "avatar": p.get("avatar"),
                "trim_color": settings.get("trim_color", "#4a9eff"),
                "llm_primary": settings.get("llm_primary", "auto"),
                "llm_model": settings.get("llm_model", ""),
                "voice": settings.get("voice", ""),
                "pitch": settings.get("pitch", 1.0),
                "speed": settings.get("speed", 1.0),
            })
        return {"personas": result}
    except Exception as e:
        logger.error(f"get_roundtable_personas error: {e}")
        return {"personas": [], "error": str(e)}


async def get_providers(**kwargs):
    """Get available LLM providers for the single-LLM mode dropdown."""
    try:
        import config as app_config
        from core.chat.llm_providers import get_available_providers
        providers_config = {
            **getattr(app_config, 'LLM_PROVIDERS', {}),
            **getattr(app_config, 'LLM_CUSTOM_PROVIDERS', {})
        }
        providers = get_available_providers(providers_config)
        result = []
        for p in providers:
            if p.get("enabled"):
                result.append({
                    "key": p.get("key", ""),
                    "name": p.get("name", p.get("key", "")),
                    "model": p.get("model", ""),
                })
        return {"providers": result}
    except Exception as e:
        logger.error(f"get_providers error: {e}")
        return {"providers": [], "error": str(e)}


async def list_discussions(**kwargs):
    """List all saved discussions, newest first."""
    _ensure_tables()
    try:
        conn = _get_conn()
        rows = conn.execute(
            "SELECT id, topic, status, current_round, created_at, updated_at, roster, transcript, "
            "tools_enabled, tools_mode, blanket_tools "
            "FROM discussions ORDER BY updated_at DESC LIMIT 50"
        ).fetchall()
        conn.close()
        result = []
        for r in rows:
            rd = dict(r)
            roster = json.loads(r["roster"]) if r["roster"] else []
            transcript = json.loads(r["transcript"]) if r["transcript"] else []
            try:
                blanket = json.loads(rd.get("blanket_tools") or "[]")
            except Exception:
                blanket = []
            result.append({
                "id": r["id"],
                "topic": r["topic"],
                "status": r["status"],
                "current_round": r["current_round"],
                "persona_count": len(roster),
                "message_count": len(transcript),
                "personas": [p.get("name", "") for p in roster[:5]],
                "tools_enabled": bool(rd.get("tools_enabled", 0)),
                "tools_mode": rd.get("tools_mode") or "persona",
                "blanket_tool_count": len(blanket),
                "created_at": r["created_at"],
                "updated_at": r["updated_at"],
            })
        return {"discussions": result}
    except Exception as e:
        logger.error(f"list_discussions error: {e}")
        return {"discussions": [], "error": str(e)}


async def delete_discussion(**kwargs):
    """Delete a saved discussion."""
    body = kwargs.get("body", {})
    session_id = body.get("session_id", "")
    if not session_id:
        return {"error": "session_id is required"}
    _ensure_tables()
    try:
        conn = _get_conn()
        conn.execute("DELETE FROM discussions WHERE id = ?", (session_id,))
        conn.commit()
        conn.close()
        _active.pop(session_id, None)
        return {"success": True}
    except Exception as e:
        logger.error(f"delete_discussion error: {e}")
        return {"error": str(e)}


async def start_discussion(**kwargs):
    """Create a new round table session."""
    body = kwargs.get("body", {})
    topic = body.get("topic", "").strip()
    roster = body.get("roster", [])
    llm_mode = body.get("llm_mode", "per_persona")
    force_provider = body.get("force_provider", "")
    force_model = body.get("force_model", "")

    # Tool configuration (all optional, default to lightweight/off)
    tools_enabled = bool(body.get("tools_enabled", False))
    tools_mode = body.get("tools_mode", "persona")  # 'persona' | 'blanket'
    if tools_mode not in ("persona", "blanket"):
        tools_mode = "persona"
    blanket_tools = body.get("blanket_tools") or []
    if not isinstance(blanket_tools, list):
        blanket_tools = []
    # Only keep string tool names
    blanket_tools = [str(t) for t in blanket_tools if isinstance(t, str) and t.strip()]

    if not topic:
        return {"error": "Topic is required"}
    if len(roster) < 2:
        return {"error": "At least 2 personas are required"}
    if tools_enabled and tools_mode == "blanket" and not blanket_tools:
        return {"error": "Blanket mode requires at least one tool to be selected"}

    roster = sorted(roster, key=lambda r: r.get("order", 0))

    session_id = str(uuid.uuid4())[:8]
    session = {
        "id": session_id,
        "topic": topic,
        "roster": roster,
        "transcript": [],
        "current_round": 1,
        "current_turn_index": 0,
        "status": "active",
        "llm_mode": llm_mode,
        "force_provider": force_provider,
        "force_model": force_model,
        "tools_enabled": tools_enabled,
        "tools_mode": tools_mode,
        "blanket_tools": blanket_tools,
        "created_at": datetime.now().isoformat(),
    }
    _active[session_id] = session
    _save_session(session)

    # Persist the last-used blanket toolset so it auto-populates next time
    if tools_enabled and tools_mode == "blanket" and blanket_tools:
        _save_preset(blanket_tools)

    tools_info = "off"
    if tools_enabled:
        tools_info = f"{tools_mode} ({len(blanket_tools)} tools)" if tools_mode == "blanket" else "persona"

    logger.info(
        f"Round Table started: {session_id} | topic='{topic}' | {len(roster)} personas "
        f"| mode={llm_mode} | tools={tools_info}"
    )
    return {"session_id": session_id, "roster": roster, "topic": topic}


async def next_turn(**kwargs):
    """Process the next persona's turn in the discussion."""
    body = kwargs.get("body", {})
    session_id = body.get("session_id", "")

    session = _get_session(session_id)
    if not session:
        return {"error": "Session not found"}
    if session["status"] != "active":
        return {"error": f"Session is {session['status']}"}

    roster = session["roster"]
    turn_idx = session["current_turn_index"]

    if turn_idx >= len(roster):
        session["current_round"] += 1
        session["current_turn_index"] = 0
        turn_idx = 0

    persona_entry = roster[turn_idx]
    persona_name = persona_entry["name"]
    persona_role = persona_entry.get("role", "Participant")

    try:
        from core.personas.persona_manager import persona_manager
        persona_data = persona_manager.get(persona_name)
        if not persona_data:
            return {"error": f"Persona '{persona_name}' not found"}

        persona_settings = persona_data.get("settings", {})
        system_prompt = _load_persona_prompt(persona_settings)

        role_desc = _get_role_description(persona_role)
        role_injection = (
            f"\n\n[Round Table Discussion]\n"
            f"You are participating in a group discussion with other AI personas.\n"
            f"Your assigned role: {persona_role} — {role_desc}\n"
            f"Stay in character. Address others by name when responding to their points.\n"
            f"Keep your response focused and concise (2-4 paragraphs max)."
        )
        full_system = system_prompt + role_injection

        transcript_text = _format_transcript(session["transcript"]) if session["transcript"] else "(No discussion yet — you speak first.)"

        user_message = (
            f"Discussion topic: {session['topic']}\n\n"
            f"Round {session['current_round']}, it's your turn to contribute.\n\n"
            f"Discussion so far:\n{transcript_text}"
        )

        messages = [
            {"role": "system", "content": full_system},
            {"role": "user", "content": user_message}
        ]

        if session["llm_mode"] == "single" and session["force_provider"]:
            provider_key = session["force_provider"]
            model_override = session.get("force_model", "")
        else:
            provider_key = persona_settings.get("llm_primary", "auto")
            model_override = persona_settings.get("llm_model", "")

        provider, effective_model, gen_params = _resolve_provider(provider_key, model_override)

        # Resolve tools for this turn (None if tools disabled)
        tool_defs, allowed_names = _resolve_tools_for_turn(session, persona_settings)

        import re
        content = ""
        tools_used = []  # track tool names used this turn for logging

        if tool_defs:
            # Tools enabled path: bounded tool-execution loop.
            # Mirrors the pattern from core.continuity.execution_context.run()
            # but kept minimal for Round Table's per-turn scope (no scopes, no
            # memory persistence, no continuity history).
            # Reuse Sapphire's already-constructed tool_engine on the main chat
            # so we don't duplicate state or function_manager references.
            tool_engine = None
            try:
                from core.api_fastapi import get_system
                system = get_system()
                tool_engine = system.llm_chat.tool_engine
            except Exception as e:
                logger.warning(f"Round Table: tool_engine unavailable, disabling tools this turn: {e}")

            loop_messages = list(messages)
            stage1_draft = ""  # plain-text content returned by the LLM at end of stage 1
            tools_were_called = False  # skip stage 2 if the persona didn't use any tools

            # ── STAGE 1: Tool loop (no character pressure) ──
            # Let the model investigate freely. No in-loop character nudges --
            # those over-steered in earlier iterations (pushed character at
            # the expense of tool engagement, or vice versa). Stage 2 handles
            # character lockdown after the loop completes.
            for iter_idx in range(_MAX_TOOL_ITERATIONS):
                response = provider.chat_completion(
                    loop_messages, tools=tool_defs, generation_params=gen_params
                )

                # Tool calls returned -> execute, append results, loop
                if getattr(response, 'has_tool_calls', False) and tool_engine is not None:
                    try:
                        tool_calls = response.get_tool_calls_as_dicts()
                    except Exception:
                        tool_calls = []
                    if not tool_calls:
                        stage1_draft = response.content or ""
                        break

                    tools_were_called = True
                    for tc in tool_calls:
                        tools_used.append(tc.get('function', {}).get('name', '?'))

                    filtered_content = re.sub(r'<think>.*?</think>', '', response.content or '', flags=re.DOTALL).strip()
                    loop_messages.append({
                        "role": "assistant",
                        "content": filtered_content,
                        "tool_calls": tool_calls,
                    })
                    try:
                        tool_engine.execute_tool_calls(
                            tool_calls, loop_messages, None, provider,
                            scopes=None, allowed_tools=allowed_names
                        )
                    except Exception as tool_err:
                        logger.warning(f"Round Table tool execution error: {tool_err}")
                        break
                    continue

                # Plain text response -> stage 1 done
                stage1_draft = response.content or ""
                break
            else:
                # Hit iteration cap without a plain-text response
                logger.warning(
                    f"Round Table [{session_id}] {persona_name} hit tool iteration cap "
                    f"({_MAX_TOOL_ITERATIONS})"
                )

            # ── STAGE 2: Character synthesis (no tools, strong nudge) ──
            # Only fires if tools actually ran in stage 1. If the persona
            # skipped tools entirely, stage 1's response is already free of
            # tool-output flooding and character should be intact.
            # Stage 2 makes one extra LLM call with tools=None so the model
            # is forced to produce text (can't loop back to tools) and sees
            # the strict "stay in character" nudge as its last instruction.
            if tools_were_called:
                try:
                    synthesis_messages = list(loop_messages)
                    synthesis_messages.append({
                        "role": "user",
                        "content": _build_character_nudge(
                            persona_name, persona_role, persona_settings, strong=True
                        ),
                    })
                    synth_response = provider.chat_completion(
                        synthesis_messages, tools=None, generation_params=gen_params
                    )
                    synth_content = (synth_response.content or "").strip()
                    if synth_content:
                        content = synth_content
                    else:
                        # Synthesis came back empty -- fall back to stage 1
                        content = stage1_draft or "(Tool loop exceeded iteration limit)"
                        logger.warning(
                            f"Round Table [{session_id}] {persona_name} stage-2 "
                            f"synthesis returned empty; using stage-1 draft"
                        )
                except Exception as synth_err:
                    # Synthesis failed -- fall back to stage 1 draft
                    logger.warning(
                        f"Round Table [{session_id}] {persona_name} stage-2 "
                        f"synthesis error: {synth_err}; using stage-1 draft"
                    )
                    content = stage1_draft or "(Tool loop exceeded iteration limit)"
            else:
                # No tools used -- stage 1's response is already the final
                content = stage1_draft or "(No response)"
        else:
            # Lightweight path: single LLM call, no tools (original behavior)
            response = provider.chat_completion(messages, tools=None, generation_params=gen_params)
            content = response.content or "(No response)"

        content = re.sub(r'<think>.*?</think>', '', content, flags=re.DOTALL).strip()
        if not content:
            content = "(No response)"

        entry = {
            "persona": persona_name,
            "role": persona_role,
            "content": content,
            "round": session["current_round"],
            "timestamp": datetime.now().isoformat(),
            "trim_color": persona_settings.get("trim_color", "#4a9eff"),
            "avatar": persona_data.get("avatar"),
            "voice": persona_settings.get("voice", ""),
            "pitch": persona_settings.get("pitch", 1.0),
            "speed": persona_settings.get("speed", 1.0),
            "tools_used": tools_used,  # for history display
        }
        session["transcript"].append(entry)
        session["current_turn_index"] = turn_idx + 1
        has_more = (turn_idx + 1) < len(roster)

        # Auto-save after each turn
        _save_session(session)

        logger.info(f"Round Table [{session_id}] R{session['current_round']} | {persona_name} ({persona_role}) spoke | {len(content)} chars")

        return {
            "entry": entry,
            "round": session["current_round"],
            "turn_index": turn_idx,
            "has_more": has_more,
            "session_id": session_id,
        }

    except ConnectionError as e:
        logger.error(f"Round Table provider error: {e}")
        return {"error": str(e), "persona": persona_name}
    except Exception as e:
        logger.error(f"Round Table next_turn error: {e}", exc_info=True)
        return {"error": str(e), "persona": persona_name}


async def user_interject(**kwargs):
    """Add a user message to the transcript."""
    body = kwargs.get("body", {})
    session_id = body.get("session_id", "")
    message = body.get("message", "").strip()

    session = _get_session(session_id)
    if not session:
        return {"error": "Session not found"}
    if not message:
        return {"error": "Message is required"}

    entry = {
        "persona": "You",
        "role": "Moderator",
        "content": message,
        "round": session["current_round"],
        "timestamp": datetime.now().isoformat(),
        "trim_color": "#ffffff",
        "avatar": None,
    }
    session["transcript"].append(entry)
    session["current_round"] += 1
    session["current_turn_index"] = 0

    _save_session(session)
    return {"entry": entry, "round": session["current_round"]}


async def stop_discussion(**kwargs):
    """Stop a discussion session."""
    body = kwargs.get("body", {})
    session_id = body.get("session_id", "")

    session = _get_session(session_id)
    if not session:
        return {"error": "Session not found"}

    session["status"] = "complete"
    _save_session(session)
    _active.pop(session_id, None)

    logger.info(f"Round Table [{session_id}] stopped | {len(session['transcript'])} messages")
    return {"success": True, "total_messages": len(session["transcript"])}


async def get_session_state(**kwargs):
    """Get full session state (for loading a saved discussion)."""
    query = kwargs.get("query", {})
    session_id = query.get("session_id", "")

    session = _get_session(session_id)
    if not session:
        return {"error": "Session not found"}

    return {
        "session_id": session["id"],
        "topic": session["topic"],
        "roster": session["roster"],
        "transcript": session["transcript"],
        "current_round": session["current_round"],
        "current_turn_index": session["current_turn_index"],
        "status": session["status"],
        "llm_mode": session.get("llm_mode", "per_persona"),
        "tools_enabled": session.get("tools_enabled", False),
        "tools_mode": session.get("tools_mode", "persona"),
        "blanket_tools": session.get("blanket_tools", []),
    }


async def get_roles(**kwargs):
    """Get available role presets with descriptions."""
    return {"roles": list(ROLE_DESCRIPTIONS.keys()), "descriptions": ROLE_DESCRIPTIONS}


# ─── Tool catalog + preset storage endpoints ───────────────────────────────

async def get_all_tools_grouped(**kwargs):
    """Return every tool available in Sapphire, grouped by category.

    Used by the blanket-toolset picker UI. Each tool carries a destructive flag
    so the UI can show a warning badge.

    Shape:
        {
          "categories": [
            {"id": "web", "label": "Web & Research", "tools": [
               {"name": "web_search", "description": "...",
                "plugin": "", "destructive": false}, ...
            ]},
            ...
          ]
        }
    """
    try:
        grouped = _get_all_sapphire_tools()
        # Preserve _TOOL_CATEGORIES ordering for the output
        ordered = []
        label_map = {cat_id: label for cat_id, label, _ in _TOOL_CATEGORIES}
        for cat_id in [c[0] for c in _TOOL_CATEGORIES]:
            if cat_id in grouped:
                ordered.append({
                    "id": cat_id,
                    "label": label_map.get(cat_id, cat_id.title()),
                    "tools": grouped[cat_id]["tools"],
                })
        # Append any uncategorized buckets not in _TOOL_CATEGORIES (defensive)
        for cat_id, data in grouped.items():
            if not any(o["id"] == cat_id for o in ordered):
                ordered.append({
                    "id": cat_id,
                    "label": data.get("label", cat_id.title()),
                    "tools": data["tools"],
                })
        total = sum(len(c["tools"]) for c in ordered)
        return {"categories": ordered, "total_tools": total}
    except Exception as e:
        logger.error(f"get_all_tools_grouped error: {e}", exc_info=True)
        return {"categories": [], "total_tools": 0, "error": str(e)}


async def get_last_preset(**kwargs):
    """Return the user's last-saved blanket toolset selection."""
    try:
        tools = _load_preset()
        return {"last_blanket_tools": tools}
    except Exception as e:
        logger.error(f"get_last_preset error: {e}")
        return {"last_blanket_tools": [], "error": str(e)}


async def save_last_preset(**kwargs):
    """Persist the user's blanket toolset selection for next session."""
    body = kwargs.get("body", {})
    tools = body.get("tools", [])
    if not isinstance(tools, list):
        return {"error": "'tools' must be a list of tool names"}
    tools = [str(t) for t in tools if isinstance(t, str) and t.strip()]
    try:
        _save_preset(tools)
        return {"success": True, "count": len(tools)}
    except Exception as e:
        logger.error(f"save_last_preset error: {e}")
        return {"error": str(e)}
