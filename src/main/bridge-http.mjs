export const ORCA_ATSPI_SNAPSHOT_SCRIPT = String.raw`
import json, sys
title = sys.argv[1] if len(sys.argv) > 1 else ""

try:
    import pyatspi
except Exception:
    print(json.dumps({"available": False, "error": "pyatspi_unavailable"}))
    raise SystemExit(0)

def children(node):
    try:
        count = min(max(int(node.childCount), 0), 200)
    except Exception:
        return []
    result = []
    for index in range(count):
        try:
            child = node.getChildAtIndex(index)
            if child is not None:
                result.append(child)
        except Exception:
            pass
    return result

def role_name(node):
    try:
        return str(node.getRoleName() or "")
    except Exception:
        return ""

def node_name(node, field):
    try:
        return str(getattr(node, field, "") or "")
    except Exception:
        return ""

root = pyatspi.Registry.getDesktop(0)
app = None
try:
    app_count = int(root.childCount)
except Exception:
    app_count = 0
for index in range(min(max(app_count, 0), 200)):
    try:
        candidate = root.getChildAtIndex(index)
        if candidate is not None and "mcf-dual-browser" in node_name(candidate, "name").lower():
            app = candidate
            break
    except Exception:
        pass

if app is None:
    print(json.dumps({"available": True, "matched": False, "error": "dual_browser_app_not_found", "frameCandidates": [], "nodes": []}))
    raise SystemExit(0)

frame_candidates = []
target = None
stack = [(app, 0)]
visited = 0
while stack and visited < 5000:
    node, depth = stack.pop()
    visited += 1
    role = role_name(node)
    name = node_name(node, "name")
    if role == "frame":
        if len(frame_candidates) < 30:
            frame_candidates.append(name[:200])
        if name == title:
            target = node
            break
    if depth < 50:
        for child in reversed(children(node)):
            stack.append((child, depth + 1))

if target is None:
    print(json.dumps({"available": True, "matched": False, "error": "browser_frame_not_found", "frameCandidates": frame_candidates, "nodes": []}))
    raise SystemExit(0)

nodes = []
stack = [(target, None, 0)]
while stack and len(nodes) < 1500:
    node, parent_id, depth = stack.pop()
    node_id = len(nodes) + 1
    nodes.append({
        "id": node_id,
        "parentId": parent_id,
        "role": role_name(node)[:100],
        "name": node_name(node, "name")[:1000],
        "description": node_name(node, "description")[:400],
        "depth": depth,
    })
    if depth < 50:
        for child in reversed(children(node)):
            stack.append((child, node_id, depth + 1))

print(json.dumps({
    "available": True,
    "matched": True,
    "frameName": title,
    "nodes": nodes,
    "count": len(nodes),
    "truncated": bool(stack),
    "frameCandidates": frame_candidates,
}, ensure_ascii=False))
`;

export const MAX_BODY = 1024 * 1024;
export const MAX_MESSAGE = 16000;

export function normalizePaneTarget(value) {
  const key = typeof value === 'string' ? value.trim().toLowerCase() : '';
  // P0 #629: sem aliases sofia/emily para paineis core legados.
  if (key === 'chat') return 'chat';
  if (key === 'workspace') return 'workspace';
  return /^[a-z0-9][a-z0-9-]{0,47}$/.test(key) ? key : null;
}

export function providerDomPane(provider, fallbackPane = 'chat') {
  return provider === 'gemini' ? 'workspace'
    : provider === 'chatgpt' ? 'chat'
      : fallbackPane;
}

export function messageInput(body) {
  const message = typeof body?.message === 'string' ? body.message.trim() : '';
  if (!message || message.length > MAX_MESSAGE) return null;
  return message;
}

export function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
}

export function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('request_too_large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('invalid_json'));
      }
    });
    req.on('error', reject);
  });
}

export function pageSelectorScript() {
  return `(() => {
    const esc = (v) => (globalThis.CSS?.escape ? CSS.escape(v) : String(v).replace(/[^a-zA-Z0-9_-]/g, '\\$&'));
    const makeSelector = (el) => {
      if (!(el instanceof Element)) return null;
      if (el.id) return '#' + esc(el.id);
      const parts = [];
      let node = el;
      for (let depth = 0; node && node.nodeType === 1 && depth < 5; depth += 1) {
        let part = node.tagName.toLowerCase();
        const stableClasses = [...node.classList].filter(c => c && c.length < 48 && !/^(css-|sc-|jsx-)/.test(c)).slice(0,2);
        if (stableClasses.length) part += '.' + stableClasses.map(esc).join('.');
        const parent = node.parentElement;
        if (parent) {
          const siblings = [...parent.children].filter(x => x.tagName === node.tagName);
          if (siblings.length > 1) part += ':nth-of-type(' + (siblings.indexOf(node) + 1) + ')';
        }
        parts.unshift(part);
        const candidate = parts.join(' > ');
        try { if (document.querySelectorAll(candidate).length === 1) return candidate; } catch {}
        node = parent;
      }
      return parts.join(' > ');
    };
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
    };
    const nodes = [...document.querySelectorAll('a,button,input,textarea,select,[role="button"],[role="link"],[contenteditable="true"]')]
      .filter(visible)
      .slice(0, 250)
      .map((el, index) => {
        const r = el.getBoundingClientRect();
        return {
          index,
          tag: el.tagName.toLowerCase(),
          type: el.getAttribute('type') || null,
          role: el.getAttribute('role') || null,
          text: (['INPUT','TEXTAREA','SELECT'].includes(el.tagName) || el.isContentEditable ? '' : (el.innerText || '')).trim().slice(0, 240),
          ariaLabel: el.getAttribute('aria-label'),
          placeholder: el.getAttribute('placeholder'),
          href: el.href || null,
          selector: makeSelector(el),
          rect: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) }
        };
      });
    return { url: location.href, title: document.title, nodes };
  })()`;
}
