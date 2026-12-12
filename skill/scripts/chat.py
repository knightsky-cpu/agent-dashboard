#!/usr/bin/env python3
"""Read-only feed of one Claude Code conversation for the live dashboard.

Reads the tail of a session transcript (~/.claude/projects/<project>/<id>.jsonl)
and returns the recent human-facing exchange only: the person's own messages,
Claude's text replies, Claude's questions (AskUserQuestion) and the person's
answers to them. Tool calls, tool output, thinking, other sessions' messages,
system notes and attachments are left out. Never writes anything.
"""
import json
import os
import re
from pathlib import Path

TAIL_BYTES = 4_000_000
MAX_ITEMS = 40
MAX_TEXT = 6000
_REMINDER = re.compile(r"<system-reminder(?:\s[^<>]*)?>(?:(?!</?system-reminder).)*?</system-reminder>", re.S)
_CACHE = {}
_MIDTURN_PREFIX = "The user sent a new message while you were working:"


def _midturn(raw):
    """Messages the person sent while Claude was mid-task arrive inside system notes."""
    blocks = [raw] if isinstance(raw, str) else raw or []
    blocks = [block for block in blocks if isinstance(block, str) and block.strip()]
    if not blocks:
        return []
    trailing = blocks[-1].rstrip()
    opening, closing = "<system-reminder>", "</system-reminder>"
    if not trailing.endswith(closing):
        return []
    start = trailing.rfind(opening)
    if start < 0:
        return []
    body = trailing[start + len(opening):-len(closing)]
    # Every other tag fragment, even in a separate block, makes the result
    # ambiguous. Never join an incomplete tool tag to a harness reminder.
    for outside in blocks[:-1] + [trailing[:start], body]:
        if "<system-reminder" in outside or "</system-reminder" in outside:
            return []
    body = body.lstrip()
    if not body.startswith(_MIDTURN_PREFIX):
        return []
    text = body[len(_MIDTURN_PREFIX):]
    footer = text.find("This is how Claude Code surfaces")
    if footer >= 0:
        text = text[:footer]
    text = text.strip()
    return [text[:MAX_TEXT]] if _is_owner_text(text) else []


def _clean(text):
    if not isinstance(text, str):
        return ""
    text = _REMINDER.sub("", text or "").strip()
    return text[:MAX_TEXT] + (" ..." if len(text) > MAX_TEXT else "")


def _is_owner_text(text):
    t = text.lstrip()
    if not t:
        return False
    if t.startswith("<") or t.startswith("Another Claude session sent a message") or t.startswith("[SYSTEM"):
        return False
    if t.startswith("This session is being continued from a previous conversation"):
        return False
    return True


def _questions(inp):
    if not isinstance(inp, dict):
        return ""
    out = []
    questions = inp.get("questions")
    for q in questions if isinstance(questions, list) else []:
        if not isinstance(q, dict):
            continue
        options = q.get("options")
        opts = [str(o.get("label", "")) for o in (options if isinstance(options, list) else []) if isinstance(o, dict)]
        out.append(str(q.get("question", "")) + ("\nChoices: " + " / ".join(opts) if opts else ""))
    return "\n\n".join(out)


def _result_blocks(block):
    c = block.get("content")
    if isinstance(c, str):
        return [c]
    if isinstance(c, list):
        return [b["text"] for b in c if isinstance(b, dict) and b.get("type") == "text"
                and isinstance(b.get("text"), str)]
    return []


def _result_text(block):
    return "\n".join(_result_blocks(block))


def read_feed(path):
    path = Path(os.path.expanduser(path))
    try:
        st = path.stat()
    except OSError:
        return []
    key = (str(path), st.st_size, st.st_mtime_ns)
    if _CACHE.get("key") == key:
        return _CACHE["items"]
    with open(path, "rb") as f:
        f.seek(max(0, st.st_size - TAIL_BYTES))
        raw = f.read().decode("utf-8", "replace")
    lines = raw.splitlines()[1:] if st.st_size > TAIL_BYTES else raw.splitlines()
    items, asks = [], set()
    for line in lines:
        try:
            d = json.loads(line)
        except ValueError:
            continue
        if not isinstance(d, dict) or d.get("isSidechain"):
            continue
        t, ts = d.get("type"), d.get("timestamp") or ""
        if t == "attachment":
            a = d.get("attachment") or {}
            if isinstance(a, dict) and a.get("type") == "queued_command":
                prompt = a.get("prompt")
                if isinstance(prompt, list):
                    prompt = "\n".join(x["text"] for x in prompt if isinstance(x, dict)
                                       and x.get("type") == "text" and isinstance(x.get("text"), str))
                text = _clean(prompt if isinstance(prompt, str) else "")
                if _is_owner_text(text):
                    items.append({"role": "owner", "text": text, "ts": ts})
            continue
        message = d.get("message")
        content = message.get("content") if isinstance(message, dict) else None
        if t == "user":
            raws = [_result_blocks(b) for b in content
                    if isinstance(b, dict) and b.get("type") == "tool_result"] if isinstance(content, list) else []
            for raw_text in raws:
                for text in _midturn(raw_text):
                    items.append({"role": "owner", "text": text, "ts": ts})
            if isinstance(content, str):
                text = _clean(content)
                if _is_owner_text(text):
                    items.append({"role": "owner", "text": text, "ts": ts})
            elif isinstance(content, list):
                for b in content:
                    if not isinstance(b, dict):
                        continue
                    if (b.get("type") == "tool_result" and isinstance(b.get("tool_use_id"), str)
                            and b["tool_use_id"] in asks):
                        text = _clean(_result_text(b))
                        if text:
                            items.append({"role": "answer", "text": text, "ts": ts})
                    elif b.get("type") == "text":
                        text = _clean(b.get("text", ""))
                        if _is_owner_text(text):
                            items.append({"role": "owner", "text": text, "ts": ts})
        elif t == "assistant" and isinstance(content, list):
            for b in content:
                if not isinstance(b, dict):
                    continue
                if b.get("type") == "text":
                    text = _clean(b.get("text", ""))
                    if text:
                        items.append({"role": "claude", "text": text, "ts": ts})
                elif b.get("type") == "tool_use" and b.get("name") == "AskUserQuestion":
                    if isinstance(b.get("id"), str) and b["id"]:
                        asks.add(b["id"])
                    text = _clean(_questions(b.get("input")))
                    if text:
                        items.append({"role": "question", "text": text, "ts": ts})
    items = items[-MAX_ITEMS:]
    _CACHE.update(key=key, items=items)
    return items
