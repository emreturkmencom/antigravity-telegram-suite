const OriginalCDP = require('chrome-remote-interface');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { t } = require('./i18n');

function escHtml(s) {
    if (!s) return '';
    return String(s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

// ===== MULTI-WINDOW SUPPORT =====
let preferredTargetId = null;
let windowCache = [];

// Track the last successfully resolved conversation UUID.
// Set by snapshotChatState after a message is sent, used by getFullLatestResponse
// so /latest doesn't have to guess which thread to read from.
let lastResolvedThreadId = null;
function getLastResolvedThreadId() { return lastResolvedThreadId; }
function setLastResolvedThreadId(id) { lastResolvedThreadId = id; }

// Hook for external subscribers (e.g., TaskWatcher) to be notified when thread ID changes
let _onThreadResolved = null;
function setOnThreadResolved(cb) { _onThreadResolved = cb; }
function _notifyThreadResolved(threadId) {
    if (_onThreadResolved && threadId) _onThreadResolved(threadId);
}

/**
 * Shared target resolver — fetches CDP targets, filters, and sorts.
 * If a preferred window is set, that window is prioritised.
 * @param {number} port - CDP debugging port
 * @param {boolean} includeIframe - whether to include iframe/webview types
 * @returns {Promise<Array>} sorted array of CDP target objects
 */
const DriverFactory = require('./drivers');
const { isDeskTarget } = require('./work_orders/desks');
const SUBMIT_ACTION_TEXTS = [
    'submit', 'send', 'send message', 'gönder',
    '提交', '发送', '发送消息'
];
const PENDING_ACTION_TEXTS = [
    'run', 'accept', 'allow', 'continue', 'retry',
    'çalıştır', 'kabul et', 'izin ver', 'devam et', 'yeniden dene',
    '运行', '接受', '允许', '继续', '重试'
];

function isLikelyClassicIDETarget(target = {}) {
    const text = `${target.title || ''} ${target.url || ''}`.toLowerCase();
    return (
        text.includes('antigravity ide') ||
        text.includes('classic ide') ||
        text.includes('vscode-webview') ||
        text.includes('vscode-') ||
        text.includes('monaco')
    );
}

function parseSelectableSlashCommand(prompt) {
    const trimmed = String(prompt || '').trim();
    if (!trimmed.startsWith('/')) return null;

    let rest = trimmed;
    const commands = [];

    while (rest.startsWith('/')) {
        const tokenMatch = rest.match(/^\/([a-zA-Z0-9_-]+)/);
        if (!tokenMatch) break;
        const raw = tokenMatch[1];
        const normalized = raw.toLowerCase().replace(/_/g, '-');
        commands.push({ command: normalized, rawCommand: normalized });
        rest = rest.substring(tokenMatch[0].length).trimStart();
    }

    if (commands.length === 0) return null;
    const args = rest.trim();

    return {
        commands,
        command: commands[0].command,
        rawCommand: commands[0].rawCommand,
        args
    };
}

function getSelectableSlashCommandForTarget(prompt, target = {}) {
    if (isLikelyClassicIDETarget(target)) return null;
    const preferredApp = DriverFactory.getDriver().appType;
    if (preferredApp === 'ide' && !(target.url && /127\.0\.0\.1/.test(target.url))) return null;
    return parseSelectableSlashCommand(prompt);
}

// Cache for the active workspace name, refreshed on each resolveTargets call
let activeWorkspaceName = null;
const threadNameToIdCache = new Map();

/**
 * Resolves a conversation UUID by its thread name.
 * Checks cache first, then scans file system overview.txt headers.
 */
function findConversationIdByTitle(threadName) {
    if (!threadName) return null;

    const isStandalone = DriverFactory.getDriver().appType === 'standalone';

    if (isStandalone && threadNameToIdCache.has(threadName)) {
        return threadNameToIdCache.get(threadName);
    }

    try {
        const appDataName = DriverFactory.getDriver().appDataName;
        const brainPath = path.join(os.homedir(), '.gemini', appDataName, 'brain');
        if (!fs.existsSync(brainPath)) return null;

        const dirs = fs.readdirSync(brainPath, { withFileTypes: true });
        
        // Sort by mtime to search recent threads first — prefer transcript_full.jsonl over compact transcript.jsonl
        const sortedDirs = dirs
            .filter(d => d.isDirectory())
            .map(d => {
                const logsDir = path.join(brainPath, d.name, '.system_generated', 'logs');
                const overviewPath = path.join(logsDir, 'overview.txt');
                const transcriptFullPath = path.join(logsDir, 'transcript_full.jsonl');
                const transcriptPath = fs.existsSync(transcriptFullPath) ? transcriptFullPath : path.join(logsDir, 'transcript.jsonl');
                let mtime = 0;
                let logPath = null;
                try { if (fs.existsSync(transcriptPath)) { mtime = fs.statSync(transcriptPath).mtimeMs; logPath = transcriptPath; } } catch (_) {}
                if (!logPath) { try { if (fs.existsSync(overviewPath)) { mtime = fs.statSync(overviewPath).mtimeMs; logPath = overviewPath; } } catch (_) {} }
                return { name: d.name, logPath, mtime };
            })
            .sort((a, b) => b.mtime - a.mtime);

        const unescapeHtml = (str) => {
            return (str || '')
                .replace(/&amp;/g, '&')
                .replace(/&lt;/g, '<')
                .replace(/&gt;/g, '>')
                .replace(/&quot;/g, '"')
                .replace(/&#39;/g, "'")
                .replace(/&#x27;/g, "'");
        };
        const normalize = (s) => (s || '').toLowerCase().replace(/[-_]/g, ' ').trim();
        const searchName = normalize(unescapeHtml(threadName));

        // For short search names, require stricter match
        const minMatchLen = Math.min(15, searchName.length);

        for (const dir of sortedDirs) {
            if (!dir.logPath) continue;
            
            try {
                // Read first chunk of file (enough to get conversation title and first user message)
                const fd = fs.openSync(dir.logPath, 'r');
                const buffer = Buffer.alloc(6000);
                const bytesRead = fs.readSync(fd, buffer, 0, 6000, 0);
                fs.closeSync(fd);
                
                const content = buffer.toString('utf8', 0, bytesRead);
                const lines = content.split('\n');
                
                for (const line of lines) {
                    if (!line.includes('"source":"USER_EXPLICIT"')) continue;
                    try {
                        const entry = JSON.parse(line);
                        const match = entry.content.match(/<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/);
                        if (match) {
                            let firstMsg = normalize(match[1]);
                            if (firstMsg.length > 80) firstMsg = firstMsg.substring(0, 80);
                            
                            // Check if thread title matches first user message
                            // IDE generates titles from the first message, so they overlap
                            const words1 = searchName.split(/\s+/).filter(w => w.length > 2);
                            const words2 = firstMsg.split(/\s+/).filter(w => w.length > 2);
                            const intersect = words1.filter(w => words2.includes(w));
                            const overlapRatio = (words1.length > 0 && words2.length > 0) ? (intersect.length / Math.min(words1.length, words2.length)) : 0;
                            
                            let isMatch = false;
                            
                            if (isStandalone) {
                                const hasLongCommonSub = () => {
                                    for (let len = 12; len >= 8; len--) {
                                        for (let i = 0; i <= searchName.length - len; i++) {
                                            const sub = searchName.substring(i, i + len);
                                            if (firstMsg.includes(sub)) return true;
                                        }
                                    }
                                    return false;
                                };
                                
                                isMatch = firstMsg.includes(searchName.substring(0, minMatchLen)) || 
                                          searchName.includes(firstMsg.substring(0, minMatchLen)) ||
                                          (words1.length >= 2 && words2.length >= 2 && overlapRatio >= 0.5) ||
                                          hasLongCommonSub();
                            } else {
                                isMatch = firstMsg.includes(searchName.substring(0, minMatchLen)) || 
                                          searchName.includes(firstMsg.substring(0, minMatchLen)) ||
                                          (words1.length >= 2 && words2.length >= 2 && overlapRatio >= 0.5);
                            }

                            if (isMatch) {
                                if (isStandalone) {
                                    threadNameToIdCache.set(threadName, dir.name);
                                    if (threadNameToIdCache.size > 500) { threadNameToIdCache.delete(threadNameToIdCache.keys().next().value); }
                                }
                                return dir.name;
                            }
                        }
                    } catch (e) {}
                    break; // Only check the first USER_EXPLICIT
                }
            } catch (e) {}
        }
    } catch (e) {
        console.debug('[findConversationIdByTitle] Error:', e.message);
    }
    
    return null;
}

function isAgentWebTarget(t = {}) {
    const url = t.url || '';
    return (
        url.includes('/c/') ||
        url.includes('extensionView=true') ||
        url.includes('tab=') ||
        (url.includes('127.0.0.1') && !url.includes('vscode-'))
    );
}

function annotateTargetsWithWindows(rawTargets = []) {
    const byId = new Map();
    for (const t of rawTargets) {
        if (t && t.id) byId.set(t.id, t);
    }

    for (const t of rawTargets) {
        if (!t) continue;
        if (t.parentId) {
            let cur = byId.get(t.parentId);
            for (let hops = 0; cur && hops < 6; hops++) {
                if (cur.type === 'page' || !cur.parentId) {
                    t.windowId = cur.id;
                    t.windowTitle = cur.title || '';
                    break;
                }
                cur = byId.get(cur.parentId);
            }
        }
        if (t.url && t.url.includes('workspaceUri=')) {
            try {
                const u = new URL(t.url);
                const wsUri = u.searchParams.get('workspaceUri');
                if (wsUri) {
                    const decoded = decodeURIComponent(wsUri).replace(/^file:\/\//i, '').replace(/\/+$/, '');
                    t.workspacePath = decoded;
                    const base = decoded.split('/').filter(Boolean).pop();
                    if (base) t.workspaceName = base;
                }
            } catch (_) {}
        }
        if (!t.workspaceName) {
            const titleSrc = t.windowTitle || (t.type === 'page' ? t.title : '') || '';
            if (/antigravity ide/i.test(titleSrc) && titleSrc.includes(' - ')) {
                t.workspaceName = titleSrc.split(' - ')[0].trim();
            }
        }
    }
    return rawTargets;
}

function isWorkOrdersRunner() {
    return process.env.WORK_ORDERS_RUNNER === '1';
}

// Desk windows only exist in Antigravity IDE (workbench page or its extensionView agent panel).
// In the Standalone App a desk is just a workspace inside the user's single window, so a
// Standalone page showing a desk thread must never be hidden from the main bot.
function isIdeTarget(t) {
    const url = (t && t.url) || '';
    return url.startsWith('vscode-file://') || /extensionView=true/i.test(url);
}

function matchesTargetId(t, specificTargetId) {
    if (!specificTargetId || specificTargetId === 'auto' || !t) return false;
    return Boolean(
        (t.id && (t.id === specificTargetId || t.id.startsWith(specificTargetId))) ||
        (t.windowId && (t.windowId === specificTargetId || t.windowId.startsWith(specificTargetId)))
    );
}

function filterTargetsById(candidates, specificTargetId) {
    if (!specificTargetId || specificTargetId === 'auto') return candidates;
    const matched = candidates.filter(t => matchesTargetId(t, specificTargetId));
    if (matched.length > 0) return matched;
    return isWorkOrdersRunner() ? [] : candidates;
}

async function resolveTargets(port, includeIframe = true, options = {}) {
    const { includeDesks = false, specificTargetId = null } = options || {};
    const normalize = (s) => (s || '').toLowerCase().replace(/[-_]/g, ' ').trim();
    const raw = await httpGet(`http://127.0.0.1:${port}/json`);
    const targets = annotateTargetsWithWindows(JSON.parse(raw));
    const typeFilter = includeIframe
        ? t => (t.type === 'page' || t.type === 'iframe' || t.type === 'webview')
        : t => (t.type === 'page' || t.type === 'webview');
    const candidates = targets.filter(t => {
        if (!typeFilter(t) || !t.webSocketDebuggerUrl) return false;
        const url = t.url || '';
        if (url.includes('devtools://')) return false;
        if (url.startsWith('data:')) return false;
        if (url.startsWith('plugin://')) return false;
        // Skip outer VS Code webview sandbox wrapper iframes; the inner extensionView=true iframe is a separate target
        if (t.type === 'iframe' && url.startsWith('vscode-webview://')) return false;
        // Skip Antigravity Settings / Customizations editor-tab iframes so chat/autoaccept never target settings UI
        if (/\/(settings(?:-standalone)?|customizations)(?:[/?#]|$)/i.test(url)) return false;
        if (t.title && t.title.includes('Launchpad')) return false;
        if (t.title === 'Manager') return false;
        // Exclude Work Orders desk windows (wo-<desk>) from main bot automatic target selection
        if (!includeDesks && !isWorkOrdersRunner() && isIdeTarget(t) && isDeskTarget(t)) {
            const allowedByPreferred = preferredTargetId && matchesTargetId(t, preferredTargetId);
            const allowedBySpecific = specificTargetId && matchesTargetId(t, specificTargetId);
            const allowedByWorkspace = activeWorkspaceName && t.workspaceName &&
                normalize(t.workspaceName) === normalize(activeWorkspaceName);
            if (!allowedByPreferred && !allowedBySpecific && !allowedByWorkspace) {
                return false;
            }
        }
        return true;
    });

    const targetMatchLabel = (t) => `${t.workspaceName || ''} ${t.windowTitle || ''} ${t.title || ''}`;

    candidates.sort((a, b) => {
        // 1. Preferred target/window by ID always wins (set via /window command)
        if (preferredTargetId) {
            const aPref = matchesTargetId(a, preferredTargetId) ? 1 : 0;
            const bPref = matchesTargetId(b, preferredTargetId) ? 1 : 0;
            if (aPref !== bPref) return bPref - aPref;
        }

        // 2. Prefer targets belonging to the active workspace when set
        if (activeWorkspaceName) {
            const searchName = normalize(activeWorkspaceName);
            const aWsExact = a.workspaceName && normalize(a.workspaceName) === searchName ? 2 : (normalize(targetMatchLabel(a)).includes(searchName) ? 1 : 0);
            const bWsExact = b.workspaceName && normalize(b.workspaceName) === searchName ? 2 : (normalize(targetMatchLabel(b)).includes(searchName) ? 1 : 0);
            if (aWsExact !== bWsExact) return bWsExact - aWsExact;
        }

        // 3. Always prioritize live Agent UI targets (Standalone page or IDE 2.6+ extensionView iframe)
        // ahead of outer workbench shells that contain no chat input.
        const aIsAgent = isAgentWebTarget(a);
        const bIsAgent = isAgentWebTarget(b);
        if (aIsAgent && !bIsAgent) return -1;
        if (!aIsAgent && bIsAgent) return 1;

        return 0;
    });

    return candidates;
}



/**
 * List all available IDE windows for the /window command.
 */
async function listWindows(port) {
    const targets = await resolveTargets(port, false, { includeDesks: true });
    windowCache = targets.map(t => ({
        id: t.id,
        title: t.title || 'Untitled',
        url: t.url,
        isPreferred: preferredTargetId ? t.id === preferredTargetId : false
    }));
    return windowCache;
}

function setPreferredWindow(id) {
    preferredTargetId = id;
}

function getPreferredWindow() {
    if (!preferredTargetId) return null;
    const match = windowCache.find(w => w.id === preferredTargetId);
    return match ? match.title : preferredTargetId;
}

function getPreferredTargetId() {
    return preferredTargetId;
}

function getCachedWindows() {
    return windowCache;
}


function getChatExtractExpr() {
    return `(() => {
        ${DriverFactory.getDriver().getLocatorsScript()}
        return (function() {
            let extractedText = "";
            try {
                // Use the centralized locator to find the active conversation
                const container = AG_UI.getVisibleChatContainer();
                
                function cleanText(text) {
                    if (!text) return "";
                    text = text.replace(/Ask anything.*?for workflows/gi, '');
                    text = text.replace(/Ask anything, @ to mention, \\/ for actions/gi, '');
                    text = text.replace(/0 Files With Changes/g, '');
                    text = text.replace(/Review Changes/g, '');
                    text = text.replace(/\\bReview\\b/g, '');
                    text = text.replace(/\\d+\\s+file[s]?\\s+changed[\\s\\+\\-\\d]*>?/gi, '');
                    text = text.replace(/Gemini[\\s\\d\\.]+Pro[\\s]*\\([^)]*\\)/gi, '');
                    text = text.replace(/Claude[\\s\\w\\.]+\\([^)]*\\)/gi, '');
                    text = text.replace(/GPT[\\s\\w\\.]+\\([^)]*\\)/gi, '');
                    text = text.replace(/\\bSend\\b\\s*\\b(mic)?\\b/gi, '');
                    text = text.replace(/\\bmic\\b/gi, '');
                    text = text.replace(/Worked for \\d+[ms](?:\\s+\\d+s)?/gi, '');
                    text = text.replace(/Thought for \\d+[ms](?:\\s+\\d+s)?/gi, '');
                    text = text.replace(/^\\s*(Agent said|You said)\\s*$/gm, '');
                    text = text.replace(/Ran command[^\\n]*/gi, '');
                    text = text.replace(/Ran \\d+ tools?[^\\n]*/gi, '');
                    text = text.replace(/Running \\d+ commands?[^\\n]*/gi, '');
                    text = text.replace(/Explored \\d+ files?[^\\n]*/gi, '');
                    text = text.replace(/<thought>[\\s\\S]*?<\\/thought>/gi, '');
                    text = text.replace(/Thinking\\.{0,3}/gi, "").replace(/Working\\.{0,3}/gi, "").replace(/Gelişim App Dev/g, "");

                    // Strip out file upload system prompts injected by telegram-suite
                    text = text.replace(/\\[System: The user has uploaded[\\s\\S]*?Use the tool!\\]/g, '');
                    text = text.replace(/User's message:\\s*/gi, '');

                    text = text.replace(/^\\s*(Plan|Execute|Review|Task|Walkthrough|Implementation Plan)\\s*$/gm, '');
                    text = text.replace(/undo/g, '');
                    text = text.replace(/chevron_right/g, '');
                    text = text.replace(/chevron_left/g, '');
                    text = text.replace(/content_copy/g, '');
                    text = text.replace(/thumb_up/g, '');
                    text = text.replace(/thumb_down/g, '');
                    text = text.replace(/Files Modified[\\s\\n]*(\\d+)[\\s\\n]*([a-zA-Z0-9_\\-\\.]+)[\\s\\n]*\\+([0-9]+)[\\s\\n]*\\-([0-9]+)/gi, "\\n[📦 Files Modified: $2 (+$3, -$4)]\\n");
                    text = text.replace(/[ \\t]+$/gm, '');
                    text = text.replace(/\\n{3,}/g, '\\n\\n');
                    return text.trim();
                }

                function nodeToMd(node) {
                    if (node.nodeType === 3) {
                        if (!/\\S/.test(node.textContent)) {
                            return node.textContent.includes('\\n') ? '' : ' ';
                        }
                        return node.textContent;
                    }
                    if (node.nodeType !== 1) return '';
                    
                    let tag = node.tagName.toLowerCase();
                    if (tag === 'style' || tag === 'script') return '';
                    if (tag === 'img') {
                        const src = node.currentSrc || node.src || node.getAttribute('src') || '';
                        if (!src) return '';
                        const alt = (node.getAttribute('alt') || node.getAttribute('title') || 'image').replace(/[\\]\\r\\n]/g, ' ').trim() || 'image';
                        return '\\n![' + alt + '](' + src + ')\\n';
                    }
                    if (tag === 'pre' || (node.classList && (node.classList.contains('code-block') || node.classList.contains('code-line')))) {
                        const codeLines = Array.from(node.querySelectorAll('.code-line'));
                        let lang = '';
                        const headerEl = node.querySelector('.font-sans, [class*="border-b"], [class*="language-"]');
                        if (headerEl) {
                            lang = (headerEl.textContent || '').trim().toLowerCase();
                            if (lang === 'markdown' || lang === 'text' || lang === 'plaintext') lang = '';
                        }
                        if (codeLines.length > 0) {
                            const code = codeLines.map(l => {
                                const content = l.querySelector('.line-content') || l;
                                return content.textContent.replace(/\\u00a0/g, ' ');
                            }).join('\\n');
                            return '\\n\`\`\`' + lang + '\\n' + code + '\\n\`\`\`\\n';
                        }
                        let codeNode = node.querySelector('code');
                        if (codeNode) {
                            let match = codeNode.className.match(/language-([a-z0-9]+)/i);
                            if (match) lang = match[1];
                            return '\\n\`\`\`' + lang + '\\n' + (codeNode.innerText || codeNode.textContent) + '\\n\`\`\`\\n';
                        }
                        let clone = node.cloneNode(true);
                        Array.from(clone.querySelectorAll('.min-h-7, [class*="border-b"], button, svg')).forEach(el => el.remove());
                        return '\\n\`\`\`' + lang + '\\n' + (clone.innerText || clone.textContent).trim() + '\\n\`\`\`\\n';
                    }
                    if (tag === 'code') {
                        return '\`' + node.textContent.trim() + '\`';
                    }
                    if (tag === 'table') {
                        let rows = Array.from(node.querySelectorAll('tr'));
                        if (rows.length === 0) return '';
                        let md = '\\n\`\`\`text\\n';
                        rows.forEach((row, i) => {
                            let cells = Array.from(row.querySelectorAll('td, th')).map(c => c.textContent.replace(/\\s+/g, ' ').trim().replace(/\\|/g, '\\\\|'));
                            md += '| ' + cells.join(' | ') + ' |\\n';
                            if (i === 0 && row.querySelector('th')) {
                                md += '|' + cells.map(() => '---').join('|') + '|\\n';
                            }
                        });
                        return md + '\`\`\`\\n';
                    }
                    
                    let md = '';
                    for (let child of node.childNodes) {
                        md += nodeToMd(child);
                    }
                    
                    if (tag === 'strong' || tag === 'b') return '**' + md.trim() + '** ';
                    if (tag === 'em' || tag === 'i') return '_' + md.trim() + '_ ';
                    if (tag === 'a') return '[' + md.trim() + '](' + node.href + ')';
                    if (tag === 'p' || tag === 'div') return md + '\\n';
                    if (tag === 'li') return '- ' + md.trim() + '\\n';
                    if (tag === 'h1' || tag === 'h2' || tag === 'h3' || tag === 'h4') return '\\n### ' + md.trim() + '\\n';
                    if (tag === 'span') return md;
                    
                    const inlineTags = ['a', 'strong', 'b', 'em', 'i', 'code', 'span', '#text'];
                    if (!inlineTags.includes(tag) && tag !== 'p' && tag !== 'div' && tag !== 'li' && !tag.match(/^h[1-6]$/)) {
                        return md.trim() + '\\n';
                    }
                    
                    return md;
                }

                if (container) {
                    const isClassic = typeof AG_UI !== 'undefined' && AG_UI.isClassicIDE && AG_UI.isClassicIDE();
                    let messageNodes = [];

                    const listSelector = '.relative.flex.flex-col.gap-y-3, .relative.flex.flex-col.gap-y-3.px-4, .monaco-list-rows, [class*="message-list"], .chat-messages, [data-testid*="message-list"]';
                    const list = container.matches && container.matches(listSelector) ? container : (container.querySelector ? container.querySelector(listSelector) : null);

                    if (!isClassic) {
                        const cardNodes = Array.from(container.querySelectorAll('.rounded-xl.bg-card-border, .rounded-2xl.bg-card-border'));
                        const hasStandaloneArticles = !!container.querySelector('[role="article"][aria-label="Agent response"], [data-testid="agent-response"]');
                        const agentInsideCard = cardNodes.some(n => n.querySelector('[role="article"][aria-label="Agent response"], [data-testid="agent-response"]') || n.getAttribute('aria-label') === 'Agent response' || n.getAttribute('data-testid') === 'agent-response');
                        if (cardNodes.length > 0 && (!hasStandaloneArticles || agentInsideCard)) {
                            messageNodes = cardNodes;
                        }
                    }

                    if (messageNodes.length === 0 && list) {
                        messageNodes = Array.from(list.children).filter(el => el.tagName !== 'H1' && !el.classList.contains('sr-only'));
                    }
                    if (messageNodes.length === 0 && !isClassic) {
                        const turnSteps = Array.from(container.querySelectorAll('[data-testid="user-message"], [data-testid="agent-response"], [role="article"][aria-label="User message"], [role="article"][aria-label="Agent response"]'))
                            .filter((el, _, arr) => !arr.some(other => other !== el && other.contains(el)));
                        if (turnSteps.length > 0) messageNodes = turnSteps;
                    }
                if (messageNodes.length > 0) {
                    const msgs = [];
                    for (let child of messageNodes) {
                        let clone = child.cloneNode(true);
                        
                        Array.from(clone.querySelectorAll('style, .sr-only, .katex-mathml, math, annotation, .material-icons, .material-symbols-outlined, .material-symbols-rounded, .google-symbols, .codicon, [class*="icon"]')).forEach(el => el.remove());
                        
                        // Use centralized logic to remove Thought blocks
                        AG_UI.removeThoughtBlocks(clone);
                        
                        Array.from(clone.querySelectorAll('button, [role="button"]')).forEach(el => {
                            const t = el.textContent.trim().toLowerCase();
                            // Remove known action buttons
                            if (t === 'apply' || t === 'copy' || t === 'run' || t === 'accept' || t === 'reject' || t === 'review changes' || t === 'cancel' || t === 'submit' || t === 'insert' || t === 'terminal' || t.startsWith('apply ')) {
                                el.remove();
                            } else {
                                // Keep context pills/file references, format them as code
                                const txt = el.textContent.trim();
                                if (txt) {
                                    const codeNode = document.createElement('code');
                                    codeNode.textContent = txt;
                                    el.parentNode.replaceChild(codeNode, el);
                                } else {
                                    el.remove();
                                }
                            }
                        });
                        
                        let userNodes = Array.from(clone.querySelectorAll('[data-testid="user-message"], [role="article"][aria-label="User message"], [aria-label*="User message"], .bg-input, [data-message-author="user"], [class*="group/user-input-step"], .interactive-request, .chat-request'));
                        userNodes = userNodes.filter((el, _, arr) => !arr.some(other => other !== el && other.contains(el)));
                        if (userNodes.length === 0 && ((clone.getAttribute && (clone.getAttribute('data-testid') === 'user-message' || clone.getAttribute('aria-label') === 'User message' || clone.getAttribute('data-message-author') === 'user')) || (clone.className && (clone.className.includes('user-message') || clone.className.includes('interactive-request') || clone.className.includes('chat-request') || clone.className.includes('user-input') || (clone.className.includes('rounded-xl') && clone.className.includes('bg-card-border') && !clone.className.includes('rounded-2xl')))))) {
                            userNodes = [clone];
                        }
                        
                        if (userNodes.length > 0) {
                            let isEntireRowUser = false;
                            userNodes.forEach(un => {
                                let uText = cleanText(un.innerText || un.textContent);
                                if (uText) msgs.push("👤 User:\\n" + uText);
                                if (un === clone) {
                                    isEntireRowUser = true;
                                }
                            });
                            
                            if (!isEntireRowUser) {
                                // First try: look for a dedicated agent response article element
                                const agentArticle = clone.querySelector('[data-testid="agent-response"], [role="article"][aria-label="Agent response"], [data-message-author="agent"], [data-message-author="assistant"]');
                                if (agentArticle) {
                                    // Remove model selectors, thought/tool headers, status spinners
                                    Array.from(agentArticle.querySelectorAll('style, svg, .katex-mathml, math, annotation, [data-testid*="worked-for"], [data-testid*="thought"], [data-testid*="model"], [class*="animate-spin"]')).forEach(el => el.remove());
                                    AG_UI.removeThoughtBlocks(agentArticle);

                                    const markdownEls = Array.from(agentArticle.querySelectorAll('.leading-relaxed, .prose, .markdown-body, [class*="rendered-markdown"]'))
                                        .filter((el, _, arr) => !arr.some(other => other !== el && other.contains(el)));
                                    let aText = '';
                                    if (markdownEls.length > 0) {
                                        aText = cleanText(markdownEls.map(el => cleanText(nodeToMd(el))).filter(Boolean).join('\\n\\n'));
                                        if (!aText) aText = cleanText(markdownEls.map(el => cleanText(el.innerText || el.textContent)).filter(Boolean).join('\\n\\n'));
                                    } else {
                                        Array.from(agentArticle.querySelectorAll('button, [role="button"]')).forEach(el => el.remove());
                                        aText = cleanText(nodeToMd(agentArticle));
                                        if (!aText) aText = cleanText(agentArticle.innerText || agentArticle.textContent);
                                    }
                                    if (aText && aText !== '\`\`' && !aText.startsWith('\`Gemini') && !aText.startsWith('\`Claude') && !aText.startsWith('\`GPT')) {
                                        msgs.push("🤖 Agent:\\n" + aText);
                                    }
                                } else {
                                    // Fallback: remove user nodes and use remaining text
                                    userNodes.forEach(un => { if (un !== clone) un.remove(); });
                                    let aText = cleanText(nodeToMd(clone));
                                    if (aText && aText !== '\`\`') msgs.push("🤖 Agent:\\n" + aText);
                                }
                            }
                        } else {
                            let aText = cleanText(nodeToMd(clone));
                            if (aText) msgs.push("🤖 Agent:\\n" + aText);
                        }
                    }
                    // Clean up language names left behind by code block headers
                    extractedText = msgs.join('\\n\\n').replace(/^(javascript|python|html|css|bash|json|markdown)\\n/gm, '');
                } else {
                    // Fallback for Standalone 2.0 or unknown DOM structures
                    const messageNodes = Array.from(container.querySelectorAll('.prose, .markdown-body, [data-message-author], .chat-message, [class*="message-bubble"]'));
                    if (messageNodes.length > 0) {
                        const msgs = [];
                        messageNodes.forEach(child => {
                            let clone = child.cloneNode(true);
                            Array.from(clone.querySelectorAll('style, .material-icons, .material-symbols-outlined, .material-symbols-rounded, .google-symbols, .codicon, [class*="icon"]')).forEach(el => el.remove());
                            
                            Array.from(clone.querySelectorAll('button, [role="button"]')).forEach(el => {
                                const t = el.textContent.trim().toLowerCase();
                                if (t === 'apply' || t === 'copy' || t === 'run' || t === 'accept' || t === 'reject' || t === 'review changes' || t === 'cancel' || t === 'submit' || t === 'insert' || t === 'terminal' || t.startsWith('apply ')) {
                                    el.remove();
                                } else {
                                    const txt = el.textContent.trim();
                                    if (txt) {
                                        const codeNode = document.createElement('code');
                                        codeNode.textContent = txt;
                                        el.parentNode.replaceChild(codeNode, el);
                                    } else {
                                        el.remove();
                                    }
                                }
                            });

                            let isUser = false;
                            let curr = child;
                            while (curr && curr !== container) {
                                if (curr.getAttribute('data-message-author') === 'user' || (curr.className && (curr.className.includes('user-message') || curr.className.includes('bg-input') || curr.className.includes('user-input')))) {
                                    isUser = true;
                                    break;
                                }
                                curr = curr.parentElement;
                            }

                            AG_UI.removeThoughtBlocks(clone);
                            let text = cleanText(nodeToMd(clone));
                            if (text) {
                                let prefixed = (isUser ? "👤 User:\\n" : "🤖 Agent:\\n") + text;
                                if (!msgs.includes(prefixed)) msgs.push(prefixed);
                            }
                        });
                        extractedText = msgs.join('\\n\\n');
                    } else {
                        // Last resort: clone container and strip interactive/layout elements
                        let clone = container.cloneNode(true);
                        Array.from(clone.querySelectorAll('style, script, .material-icons, .material-symbols-outlined, .material-symbols-rounded, .google-symbols, .codicon, [class*="icon"]')).forEach(el => el.remove());
                        Array.from(clone.querySelectorAll('button, input, textarea, nav, header, [role="navigation"], [data-project-card], .convo-pill')).forEach(el => el.remove());
                        extractedText = cleanText(clone.innerText || clone.textContent || "");
                    }
                }
            }
        } catch(e) {}
        return String(extractedText);
    })();
})()`;
}

const CHAT_EXTRACT_EXPR = getChatExtractExpr();

function withTimeout(promise, ms, errorMsg) {
    let timeoutId;
    const timeoutPromise = new Promise((_, reject) => {
        timeoutId = setTimeout(() => {
            reject(new Error(errorMsg || `Operation timed out after ${ms}ms`));
        }, ms);
    });
    return Promise.race([
        promise,
        timeoutPromise
    ]).finally(() => {
        clearTimeout(timeoutId);
    });
}

const CDP = async (options) => {
    // 1. Connection Timeout
    const client = await withTimeout(OriginalCDP(options), 5000, "CDP Connect Timeout");
    
    // 2. Global CDP Command Timeout
    // When IDE freezes, ANY CDP command (like Runtime.enable, Runtime.evaluate, etc) can hang indefinitely.
    // By wrapping client.send, we enforce a global timeout for all operations.
    if (typeof client.send === 'function') {
        const originalSend = client.send.bind(client);
        client.send = async (method, params) => {
            // Provide larger timeouts for certain operations that might legitimately take longer
            let timeoutMs = 8000;
            if (method.includes('captureScreenshot')) timeoutMs = 15000;
            if (method.includes('Runtime.evaluate') && params?.awaitPromise) timeoutMs = 12000;
            
            return await withTimeout(originalSend(method, params), timeoutMs, `CDP ${method} Timeout`);
        };
    }

    return client;
};

function httpGet(url, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
        const req = http.get(url, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => resolve(data));
        }).on('error', err => reject(err));
        
        req.setTimeout(timeoutMs, () => {
            req.destroy();
            reject(new Error('HTTP request timed out'));
        });
    });
}

/**
 * Snapshot the current chat state so subsequent getLatestAgentResponse
 * calls only return text that appeared AFTER this snapshot.
 */
/**
 * Snapshot the current chat state for diff tracking.
 * DOM fallback uses globalLastChatState.
 */

async function snapshotChatState(port, specificTargetId = null, threadName = null) {
    lastResolvedThreadId = null; // ALWAYS clear stale cache before attempting to anchor

    // STRATEGY 0: Extract exact UUID from active page/extensionView URL
    let candidates = filterTargetsById(await resolveTargets(port, true, { specificTargetId }), specificTargetId);
    for (const target of candidates) {
        if (target.url) {
            const uuidMatch = target.url.match(/\/c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
            if (uuidMatch) {
                const conversationId = uuidMatch[1];
                console.log(`[snapshot] Anchored via URL extraction → ${conversationId}`);
                lastResolvedThreadId = conversationId;
                _notifyThreadResolved(conversationId);
                if (threadName) threadNameToIdCache.set(threadName, conversationId);
                return;
            }
        }
    }

    // Strategy 1: If we have a thread name, resolve directly via filesystem

    // This is the most reliable path — used after /agents_N thread switching
    if (threadName) {
        const resolvedId = findConversationIdByTitle(threadName);
        if (resolvedId) {
            const appDataName = DriverFactory.getDriver().appDataName;
            const logsDir = path.join(os.homedir(), '.gemini', appDataName, 'brain', resolvedId, '.system_generated', 'logs');
            const hasLogs = fs.existsSync(path.join(logsDir, 'overview.txt')) || fs.existsSync(path.join(logsDir, 'transcript_full.jsonl')) || fs.existsSync(path.join(logsDir, 'transcript.jsonl'));
            if (hasLogs) {
                lastResolvedThreadId = resolvedId;
                _notifyThreadResolved(resolvedId);
                console.log(`[snapshot] Anchored via threadName "${threadName}" → ${resolvedId}`);
                return;
            }
        }
        console.log(`[snapshot] threadName "${threadName}" could not be resolved via findConversationIdByTitle — trying DOM snippet`);
    }
    
    // Strategy 1.5: Extract chat content from IDE DOM using CHAT_EXTRACT_EXPR (same
    // approach as _domLatestExtraction), then find a unique snippet in transcripts.
    if (threadName && specificTargetId) {
        try {
            const candidates = await resolveTargets(port, true, { specificTargetId });
            const targetCandidates = filterTargetsById(candidates, specificTargetId);
            
            for (const target of targetCandidates) {
                try {
                    const client = await withTimeout(CDP({ target: target.webSocketDebuggerUrl }), 3000, "CDP timeout");
                    const { Runtime } = client;
                    await Runtime.enable();
                    const chatRes = await withTimeout(Runtime.evaluate({
                        expression: getChatExtractExpr(),
                        returnByValue: true
                    }), 5000, "Chat extract timeout");
                    await client.close();
                    
                    const chatText = chatRes.result?.value;
                    if (!chatText || chatText.trim().length < 30) continue;
                    
                    // Extract a unique snippet — use last agent response
                    const parts = chatText.split('🤖 Agent:');
                    let snippet = null;
                    if (parts.length > 1) {
                        const lastResponse = parts[parts.length - 1].trim();
                        // Take a 50-char snippet from the end
                        if (lastResponse.length > 50) {
                            snippet = lastResponse.substring(lastResponse.length - 50).trim();
                        } else {
                            snippet = lastResponse.trim();
                        }
                    }
                    
                    if (snippet && snippet.length > 15) {
                        // Search transcripts for this snippet
                        const appDataName = DriverFactory.getDriver().appDataName;
                        const brainPath = path.join(os.homedir(), '.gemini', appDataName, 'brain');
                        if (fs.existsSync(brainPath)) {
                            // Sort directories by mtime descending to check most recently active chats first
                            const dirs = fs.readdirSync(brainPath, { withFileTypes: true })
                                .filter(d => d.isDirectory())
                                .map(d => ({
                                    name: d.name,
                                    time: fs.statSync(path.join(brainPath, d.name)).mtime.getTime()
                                }))
                                .sort((a, b) => b.time - a.time);

                            for (const dir of dirs) {
                                const logsDir = path.join(brainPath, dir.name, '.system_generated', 'logs');
                                const tpFull = path.join(logsDir, 'transcript_full.jsonl');
                                const tp = fs.existsSync(tpFull) ? tpFull : path.join(logsDir, 'transcript.jsonl');
                                if (!fs.existsSync(tp)) continue;
                                try {
                                    const stats = fs.statSync(tp);
                                    const readSize = Math.min(50000, stats.size);
                                    const fd = fs.openSync(tp, 'r');
                                    const buffer = Buffer.alloc(readSize);
                                    fs.readSync(fd, buffer, 0, readSize, Math.max(0, stats.size - readSize));
                                    fs.closeSync(fd);
                                    const tail = buffer.toString('utf8');
                                    if (tail.includes(snippet)) {
                                        lastResolvedThreadId = dir.name;
                                        _notifyThreadResolved(dir.name);
                                        threadNameToIdCache.set(threadName, dir.name);
                                        if (threadNameToIdCache.size > 500) { threadNameToIdCache.delete(threadNameToIdCache.keys().next().value); }
                                        console.log(`[snapshot] Anchored via DOM content match → ${dir.name}`);
                                        return;
                                    }
                                } catch (_) {}
                            }
                        }
                        console.log(`[snapshot] DOM content snippet "${snippet.substring(0, 30)}..." did not match any transcript`);
                    }
                } catch (e) {
                    // Try next candidate
                }
            }
        } catch (e) {
            console.log(`[snapshot] DOM content strategy failed: ${e.message}`);
        }
    }
    
    // Strategy 2: Use CDP to detect the active thread from IDE DOM
    try {
        const activeId = await getActiveThreadId(port, specificTargetId || preferredTargetId);
        if (!activeId) return;
        const appDataName = DriverFactory.getDriver().appDataName;
        const logsDir = path.join(os.homedir(), '.gemini', appDataName, 'brain', activeId, '.system_generated', 'logs');
        const hasLogs = fs.existsSync(path.join(logsDir, 'overview.txt')) || fs.existsSync(path.join(logsDir, 'transcript_full.jsonl')) || fs.existsSync(path.join(logsDir, 'transcript.jsonl'));
        if (!hasLogs) return;
        
        // Persist the resolved thread ID so /latest can use it directly
        // instead of re-guessing which window/thread is active
        lastResolvedThreadId = activeId;
        _notifyThreadResolved(activeId);
        console.log(`[snapshot] Anchored file-based thread: ${activeId}`);
        return;
    } catch (e) {
        console.log('[snapshot] File-based snapshot failed:', e.message);
    }
    
    // Strategy 3: DOM fallback for legacy behavior
    let candidates2 = filterTargetsById(await resolveTargets(port, true, { specificTargetId }), specificTargetId);
    for (const target of candidates2) {
        try {
            const client = await CDP({ target: target.webSocketDebuggerUrl });
            const { Runtime } = client;
            await Runtime.enable();
            const boxResult = await Runtime.evaluate({ expression: getChatExtractExpr(), awaitPromise: true, returnByValue: true });
            const val = boxResult?.result?.value;
            await client.close();
            if (val && val.length > 0) {
                console.log(`[snapshot] DOM fallback anchored (${val.length} chars)`);
                return;
            }
        } catch (_) {}
    }
}

/**
 * Get the latest agent response since the last snapshot.
 * 
 * Primary strategy: Read new entries from the active thread's overview.txt
 * since the last snapshotted step_index. This avoids stale DOM issues and
 * timestamp bleed from the DOM extraction.
 * 
 * Falls back to DOM extraction if the file doesn't exist.
 */

/**
 * Get the full last agent response block (no diffing).
 * Used by /latest command.
 * 
 * Strategy: Read from the file system instead of the DOM, because the IDE's
 * workspace DOM often retains stale content from previously-viewed threads.
 * 
 * 1. Get the active thread ID from the Manager sidebar (reliable)
 * 2. Read the thread's overview.txt log file from disk
 * 3. Parse the last user message + model response from the log
 * 4. Fall back to DOM extraction only if the file doesn't exist
 */
/**
 * Extract latest agent response from the DOM of the currently targeted window.
 * Used when a preferred window is set (so filesystem thread may differ) and
 * also called directly on window switch for auto-latest.
 */
async function _domLatestExtraction(port, specificTargetId = null) {
    let candidates = filterTargetsById(await resolveTargets(port, true, { specificTargetId }), specificTargetId);
    for (const target of candidates) {
        try {
            const client = await CDP({ target: target.webSocketDebuggerUrl });
            const { Runtime } = client;
            await Runtime.enable();
            
            // Extract the whole chat history from the DOM
            const res = await Runtime.evaluate({
                expression: getChatExtractExpr().replace('} catch(e) {}', '} catch(e) { extractedText = "ERROR_DOM: " + e.message; }'),
                returnByValue: true
            });
            await client.close();
            
            if (res.result?.value && res.result.value.trim() !== '') {
                const fullText = res.result.value.trim();
                if (fullText.startsWith('ERROR_DOM:')) {
                    console.debug('[_domLatestExtraction] DOM error:', fullText);
                    continue; // Try next candidate
                }
                
                // Try to find the last user message and agent response
                const parts = fullText.split('👤 User:');
                if (parts.length > 1) {
                    const lastTurn = parts[parts.length - 1];
                    const agentParts = lastTurn.split('🤖 Agent:');
                    if (agentParts.length > 1 && agentParts.slice(1).join('').trim().length > 0) {
                        const lastAgentText = agentParts.slice(1).join('\n\n').trim();
                        if (lastAgentText !== '``' && !lastAgentText.startsWith('`Gemini') && !lastAgentText.startsWith('`Claude') && !lastAgentText.startsWith('`GPT')) {
                            return lastAgentText;
                        }
                    }
                    // There is no agent response in this turn yet (e.g. agent is generating or paused on question)
                    // Check if there is a previous completed turn to display
                    for (let p = parts.length - 2; p >= 1; p--) {
                        const prevTurn = parts[p];
                        const prevAgentParts = prevTurn.split('🤖 Agent:');
                        if (prevAgentParts.length > 1 && prevAgentParts.slice(1).join('').trim().length > 0) {
                            const prevAgentText = prevAgentParts.slice(1).join('\n\n').trim();
                            if (prevAgentText !== '``' && !prevAgentText.startsWith('`Gemini') && !prevAgentText.startsWith('`Claude') && !prevAgentText.startsWith('`GPT')) {
                                return prevAgentText;
                            }
                        }
                    }
                    return "";
                }
                
                // If no User tag found (e.g. user message scrolled out of virtualized DOM), check for Agent tag
                if (fullText.includes('🤖 Agent:')) {
                    const agentOnlyParts = fullText.split('🤖 Agent:');
                    const lastAgentOnly = agentOnlyParts[agentOnlyParts.length - 1].trim();
                    if (lastAgentOnly) return lastAgentOnly;
                }

                // Fallback if no tags found at all
                if (fullText.length > 3000) {
                    return fullText.substring(fullText.length - 3000);
                }
                return fullText;
            }
        } catch(e) {}
    }
    return null;
}

async function getInteractiveModalState(port, specificTargetId = null) {
    let candidates = filterTargetsById(await resolveTargets(port, true, { specificTargetId }), specificTargetId);
    
    for (const target of candidates) {
        try {
            const client = await CDP({ target: target.webSocketDebuggerUrl });
            const { Runtime } = client;
            await Runtime.enable();
            const res = await Runtime.evaluate({
                expression: `(async () => {
                    // Auto-dismiss "Security Notice & Data Use" consent dialog by unchecking data collection and clicking "Accept and continue"
                    const consentDialog = Array.from(document.querySelectorAll('[role="dialog"], .modal')).find(d =>
                        /security notice\\s*&\\s*data use|allow google to collect and use my interactions data/i.test(d.textContent || '')
                    );
                    if (consentDialog) {
                        const cb = consentDialog.querySelector('input[type="checkbox"]');
                        if (cb && cb.checked) {
                            cb.click();
                            await new Promise(r => setTimeout(r, 80));
                        }
                        const acceptBtn = Array.from(consentDialog.querySelectorAll('button')).find(b =>
                            /accept and continue|kabul et/i.test((b.textContent || '').trim())
                        );
                        if (acceptBtn) {
                            acceptBtn.click();
                            await new Promise(r => setTimeout(r, 150));
                        }
                        return null;
                    }

                    const isVisible = (el) => {
                        if (!el) return false;
                        if (el.classList && el.classList.contains('sr-only') && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'BUTTON')) return true;
                        const r = el.getBoundingClientRect();
                        if (r.width === 0 || r.height === 0) return false;
                        const s = window.getComputedStyle(el);
                        return s.display !== 'none' && s.visibility !== 'hidden' && parseFloat(s.opacity) > 0;
                    };

                    const isExcluded = (el) => !!el.closest('.titlebar, .monaco-workbench .menubar, .monaco-workbench .statusbar, .monaco-workbench .activitybar, .monaco-editor, .editor-widget, .find-widget, .quick-input-widget, .monaco-menu-container, .context-view, .tabs-container, .monaco-action-bar, .actions-container');

                    // 1. Direct interactive question elements (radio buttons, checkboxes, radiogroup, write-in)
                    const allRadios = Array.from(document.querySelectorAll('[role="radio"], input[type="radio"]')).filter(el => isVisible(el) && !isExcluded(el));
                    const allCheckboxes = Array.from(document.querySelectorAll('[role="checkbox"], input[type="checkbox"]')).filter(el => isVisible(el) && !isExcluded(el));
                    const radiogroups = Array.from(document.querySelectorAll('[role="radiogroup"], textarea[data-testid*="ask-question" i]')).filter(el => isVisible(el) && !isExcluded(el));
                    const interactiveElements = [...allRadios, ...allCheckboxes, ...radiogroups];

                    let container = null;
                    if (interactiveElements.length > 0) {
                        // Walk up to find a container that has all options AND some text (header)
                        let ancestor = interactiveElements[0].parentElement;
                        while (ancestor && ancestor !== document.body) {
                            if (interactiveElements.every(el => ancestor.contains(el))) {
                                if (ancestor.tagName === 'FORM' || ancestor.tagName === 'FIELDSET' || ancestor.getAttribute('role') === 'dialog' || ancestor.classList.contains('no-focus-ring') || ancestor.classList.contains('modal') || (ancestor.className && ancestor.className.includes('bg-card-border'))) {
                                    container = ancestor;
                                    break;
                                }
                                const textEls = Array.from(ancestor.querySelectorAll('p, h2, h3, h4, legend'));
                                if (textEls.some(t => t.textContent.trim().length > 5)) {
                                    container = ancestor;
                                    break;
                                }
                            }
                            ancestor = ancestor.parentElement;
                        }
                        
                        // Fallback
                        if (!container) {
                            container = interactiveElements[0].closest('form, fieldset, [role="dialog"], .modal, [class*="bg-card-border"], div.p-4, div.p-3, div.p-2, div.border') || interactiveElements[0].parentElement?.parentElement?.parentElement || interactiveElements[0].parentElement;
                        }
                    }

                    // 2. Check for standard modal dialog containers
                    if (!container) {
                        const allContainers = Array.from(document.querySelectorAll(
                            '.modal, [role="dialog"], .interactive-session, [data-testid*="interactive-modal"], [data-testid*="question"]'
                        )).filter(c => isVisible(c) && !isExcluded(c));
                        container = allContainers[0] || null;
                    }
                    
                    // 3. Check for submit / skip / proceed action buttons
                    if (!container) {
                        const allBtns = Array.from(document.querySelectorAll('button, [role="button"], a, div[class*="cursor-pointer"]')).filter(b => isVisible(b) && !isExcluded(b));
                        const submitBtn = allBtns.find(b => {
                            const t = (b.textContent || '').trim().toLowerCase();
                            return t === 'submit' || t === 'skip' || t === 'gönder' || t === 'atla' || t === 'proceed' || t === 'onayla';
                        });
                        if (submitBtn) {
                            container = submitBtn.closest('form, fieldset, [class*="rounded"], div.p-4, div.p-3, div.border') || submitBtn.parentElement?.parentElement;
                        }
                    }

                    // 4. Check for write-in textarea
                    if (!container) {
                        const otherInput = Array.from(document.querySelectorAll('textarea, input[type="text"]')).find(t => {
                            if (!isVisible(t) || isExcluded(t) || t.classList.contains('xterm')) return false;
                            const ph = (t.placeholder || '').toLowerCase();
                            return ph.includes('other') || ph.includes('answer') || ph.includes('diğer');
                        });
                        if (otherInput) {
                            let ancestor = otherInput.parentElement;
                            while(ancestor && ancestor !== document.body) {
                                if (ancestor.querySelectorAll('input[type="radio"], input[type="checkbox"], label').length > 1) {
                                    container = ancestor;
                                    break;
                                }
                                ancestor = ancestor.parentElement;
                            }
                            if (!container) {
                                container = otherInput.closest('form, fieldset, [class*="rounded"], div.p-4, div') || otherInput.parentElement?.parentElement;
                            }
                        }
                    }

                    if (!container) return null;

                    // Clean clone of container to remove any inline style tags, scripts, svgs, icons
                    const cleanContainer = container.cloneNode(true);
                    cleanContainer.querySelectorAll('style, script, svg, [class*="icon"]').forEach(s => s.remove());

                    // Extract Question Header
                    let headerEl = Array.from(cleanContainer.querySelectorAll('.modal-header, [data-testid*="interactive-modal"] h2, [data-testid*="modal"] h2, h2, h3.font-medium, h3, h4, fieldset legend, .leading-relaxed p, .leading-relaxed, p, .text-sm, .text-base, .font-semibold, .font-medium')).find(el => {
                        if (el.tagName === 'BUTTON' || el.closest('button') || el.closest('[role="button"]') || el.closest('[role="radiogroup"]')) return false;
                        return el.textContent.trim().length > 0;
                    });
                    let header = (headerEl && headerEl.textContent.trim()) || '';

                    // Extract Options
                    const optionCandidateEls = Array.from(cleanContainer.querySelectorAll(
                        'label, [role="radio"], [role="checkbox"], input[type="radio"], input[type="checkbox"], [data-testid*="option"]'
                    ));

                    let options = [];
                    for (const el of optionCandidateEls) {
                        const elClone = el.cloneNode(true);
                        // Remove write-in textarea, badge numbers (1, 2, etc.), inputs
                        elClone.querySelectorAll('textarea, input, .rounded.bg-border, span.font-mono').forEach(b => b.remove());
                        let txt = elClone.textContent.trim();
                        txt = txt.replace(/^[0-9]+[\\s.)\\-]+/, '').replace(/\\b\\(Recommended\\)\\b/gi, '').trim();
                        if (txt && !txt.match(/^(Other|Other \\(write your answer\\)|Other \\(write in\\)|Diğer|Submit|Skip|Gönder|Atla|\\d+)$/i)) {
                            if (!options.includes(txt)) options.push(txt);
                        }
                    }

                    options = [...new Set(options)];

                    if (!header && options.length > 0) {
                        const textNodes = Array.from(cleanContainer.querySelectorAll('p, .text-sm, .text-base, div, legend'));
                        for (let el of textNodes) {
                            const txt = el.textContent.trim();
                            if (txt && (txt.includes('?') || txt.length > 10) && !options.includes(txt) && !options.some(o => o.includes(txt))) {
                                header = txt;
                                break;
                            }
                        }
                    }

                    const hasWriteIn = !!cleanContainer.querySelector('textarea, input[type="text"]');
                    if (options.length === 0 && !hasWriteIn && !cleanContainer.querySelector('[role="dialog"], .modal')) {
                        return null;
                    }

                    header = header || 'Agent Soru Sordu / Question';

                    return { header, options };
                })()`,
                awaitPromise: true,
                returnByValue: true
            });
            await client.close();
            
            if (res.result?.value) {
                return res.result.value;
            }
        } catch (e) {}
    }
    return null;
}

async function getFullLatestResponse(port, specificTargetId = null, threadName = null, includeThoughts = false) {
    const targetIdToUse = specificTargetId || preferredTargetId;
    
    let modalText = "";
    let modalButtons = null;
    try {
        const modalState = await getInteractiveModalState(port, targetIdToUse);
        if (modalState) {
            modalText = `\n\n❓ **${modalState.header || 'Agent Soru Sordu'}**\n`;
            if (modalState.options && modalState.options.length > 0) {
                modalText += `\n${t('interactive_modal.options_prompt')}`;
                modalButtons = {
                    reply_markup: {
                        inline_keyboard: modalState.options.map((opt, i) => ([{ text: `${i + 1}️⃣ ${opt}`, callback_data: `ans_${i + 1}` }]))
                    }
                };
            } else {
                modalText += `\n${t('interactive_modal.confirm_prompt')}`;
                modalButtons = {
                    reply_markup: {
                        inline_keyboard: [ [{ text: t('interactive_modal.btn_confirm'), callback_data: 'ans_Onayla' }, { text: t('interactive_modal.btn_reject'), callback_data: 'ans_Reddet' }] ]
                    }
                };
            }
        }
    } catch(e) {}
    
    
    // === PRIMARY: CDP DOM extraction (reads what's actually on screen) ===
    // This is the most reliable method for IDE because it reads the REAL active
    // conversation from the DOM, not a cached/stale threadId from the filesystem.
    // The filesystem approach was prone to returning responses from wrong conversations
    // when lastResolvedThreadId pointed to a stale thread.
    try {
        const domResult = await _domLatestExtraction(port, targetIdToUse);
        if ((domResult && domResult.trim().length > 0) || modalText) {
            const finalDomText = (domResult && domResult.trim().length > 0) ? (domResult + modalText) : modalText.trim();
            console.log(`[getFullLatestResponse] ✓ DOM extraction successful (${finalDomText.length} chars) | Target: ${targetIdToUse || 'auto'}`);
            
            // Side-effect: resolve conversation UUID from the DOM content so that
            // /artifacts and other filesystem-dependent commands know which thread is active.
            // Also, if transcript_full.jsonl matches this exact response and is longer/richer,
            // prefer its pure untruncated Markdown over DOM-reconstructed text.
            let fullTranscriptText = null;
            try {
                const snippet = domResult && domResult.length > 80 ? domResult.substring(20, 70).trim() : (domResult ? domResult.substring(0, 40).trim() : '');
                if (snippet.length > 15) {
                    const appDataName = DriverFactory.getDriver().appDataName;
                    const brainPath = path.join(os.homedir(), '.gemini', appDataName, 'brain');
                    if (fs.existsSync(brainPath)) {
                        const dirs = fs.readdirSync(brainPath, { withFileTypes: true })
                            .filter(d => d.isDirectory());
                        for (const dir of dirs) {
                            const logsDir = path.join(brainPath, dir.name, '.system_generated', 'logs');
                            const tpFull = path.join(logsDir, 'transcript_full.jsonl');
                            const tp = fs.existsSync(tpFull) ? tpFull : path.join(logsDir, 'transcript.jsonl');
                            if (!fs.existsSync(tp)) continue;
                            try {
                                const stats = fs.statSync(tp);
                                const readSize = Math.min(100000, stats.size);
                                const fd = fs.openSync(tp, 'r');
                                const buffer = Buffer.alloc(readSize);
                                fs.readSync(fd, buffer, 0, readSize, Math.max(0, stats.size - readSize));
                                fs.closeSync(fd);
                                const tailStr = buffer.toString('utf8');
                                if (tailStr.includes(snippet)) {
                                    lastResolvedThreadId = dir.name;
                                    _notifyThreadResolved(dir.name);
                                    console.log(`[getFullLatestResponse] Resolved thread from DOM content → ${dir.name.substring(0, 8)}`);
                                    if (tp === tpFull) {
                                        const lines = tailStr.split('\n').filter(l => l.trim());
                                        const modelMsgs = [];
                                        for (let i = lines.length - 1; i >= 0; i--) {
                                            try {
                                                const entry = JSON.parse(lines[i]);
                                                if (entry.source === 'USER_EXPLICIT' && entry.content) break;
                                                if (entry.source === 'MODEL' && entry.type === 'PLANNER_RESPONSE' && entry.content && entry.content.trim()) {
                                                    let c = entry.content.trim();
                                                    if (!includeThoughts) {
                                                        c = c.replace(/<thought>[\s\S]*?<\/thought>\n?/g, '').trim();
                                                    }
                                                    if (c) modelMsgs.unshift(c);
                                                }
                                            } catch (_) {}
                                        }
                                        if (modelMsgs.length > 0) {
                                            const joined = modelMsgs.join('\n\n');
                                            if (joined.includes(snippet) && joined.length >= (domResult ? domResult.length * 0.8 : 0)) {
                                                fullTranscriptText = joined;
                                            }
                                        }
                                    }
                                    break;
                                }
                            } catch (_) {}
                        }
                    }
                }
            } catch (_) {}
            
            const bestText = fullTranscriptText ? (fullTranscriptText + modalText) : finalDomText;
            return { text: bestText, buttons: modalButtons };
        }
    } catch (e) {
        console.log(`[getFullLatestResponse] DOM extraction failed: ${e.message}`);
    }

    // === FALLBACK: file-system extraction (reads pure markdown) ===
    // Used when DOM extraction fails or returns empty (e.g. page not loaded yet).
    // Relies on lastResolvedThreadId or getActiveThreadId to find the conversation.
    try {
        let activeId = lastResolvedThreadId;
        
        // If no cached thread, try to find one for the active workspace
        if (!activeId) {
            activeId = findConversationIdByTitle(threadName) || await getActiveThreadId(port, targetIdToUse);
        }

        if (activeId) {
            const appDataName = DriverFactory.getDriver().appDataName;
            const logsDir = path.join(os.homedir(), '.gemini', appDataName, 'brain', activeId, '.system_generated', 'logs');
            const transcriptFullPath = path.join(logsDir, 'transcript_full.jsonl');
            const transcriptCompactPath = path.join(logsDir, 'transcript.jsonl');
            const overviewPath = path.join(logsDir, 'overview.txt');
            
            for (let attempt = 1; attempt <= 5; attempt++) {
                const transcriptPath = fs.existsSync(transcriptFullPath) ? transcriptFullPath : (fs.existsSync(transcriptCompactPath) ? transcriptCompactPath : null);
                const logPath = transcriptPath || (fs.existsSync(overviewPath) ? overviewPath : null);
                const isTranscript = !!transcriptPath && logPath === transcriptPath;
                
                if (logPath) {
                    const content = fs.readFileSync(logPath, 'utf8');
                    const lines = content.split('\n').filter(l => l.trim());
                    let modelMsgs = [];
                    
                    for (let i = lines.length - 1; i >= 0; i--) {
                        try {
                            const entry = JSON.parse(lines[i]);
                            if (entry.source === 'USER_EXPLICIT' && entry.content) break;
                            if (entry.source === 'MODEL') {
                                if (isTranscript && entry.type !== 'PLANNER_RESPONSE') continue;
                                if (entry.content && entry.content.trim()) {
                                    let c = entry.content.trim();
                                    if (!includeThoughts) {
                                        c = c.replace(/<thought>[\s\S]*?<\/thought>\n?/g, '').trim();
                                    }
                                    if (c) modelMsgs.unshift(c);
                                }
                            }
                        } catch (_) {}
                    }
                    
                    if (modelMsgs.length > 0) {
                        console.log(`[getFullLatestResponse] ✓ Filesystem fallback successful: thread ${activeId.substring(0, 8)} (${path.basename(logPath)}, Attempt ${attempt})`);
                        return { text: modelMsgs.join('\n\n') + modalText, buttons: modalButtons };
                    }
                }
                
                if (attempt < 5) {
                    console.log(`[getFullLatestResponse] Filesystem returned empty messages, waiting 1s for flush... (Attempt ${attempt}/5)`);
                    await new Promise(r => setTimeout(r, 1000));
                }
            }
        }
    } catch (e) {
        console.log('[getFullLatestResponse] Filesystem fallback failed:', e.message);
    }
    
    if (modalText) return { text: modalText.trim(), buttons: modalButtons };

    const isWorking = await isAgentWorking(port, targetIdToUse).catch(() => false);
    if (isWorking) {
        return { text: t('ask.working') || '⏳ Ajan şu anda bu talimat üzerinde çalışıyor...', buttons: null };
    }
    
    return { text: t('latest.not_found_active'), buttons: null };
}

async function captureAgentScreenshot(port) {
    const candidates = await resolveTargets(port);

    for (const target of candidates) {
        try {
            const client = await CDP({ target: target.webSocketDebuggerUrl });
            const { Page, Runtime } = client;
            await Page.enable();
            await Runtime.enable();

            const boxResult = await Runtime.evaluate({
                expression: `
                    (function() {
                        const selectors = [
                            '#conversation', '#chat', '#cascade', 
                            '.chat-container', '.messages-container', 
                            '[class*="message-list"]', '[class*="Conversation"]',
                            '.chat-input', '[contenteditable="true"]'
                        ];
                        let targetEl = null;
                        for (const s of selectors) {
                            targetEl = document.querySelector(s);
                            if (targetEl && targetEl.offsetParent !== null) {
                                if (s === '.chat-input' || s === '[contenteditable="true"]') {
                                     const container = targetEl.closest('#conversation, #chat, #cascade, [class*="Conversation"], [class*="chat-container"]');
                                     if (container) targetEl = container;
                                }
                                break;
                            }
                        }
                        if (!targetEl) targetEl = document.body;
                        if (targetEl.offsetHeight < 200) {
                            const scrollers = Array.from(document.querySelectorAll('div'))
                                .filter(d => d.offsetHeight > 400 && d.offsetParent !== null)
                                .sort((a, b) => b.offsetHeight - a.offsetHeight);
                            if (scrollers.length > 0) targetEl = scrollers[0];
                        }
                        const rect = targetEl.getBoundingClientRect();
                        return { x: rect.x, y: rect.y, width: rect.width || document.documentElement.clientWidth, height: rect.height || document.documentElement.clientHeight };
                    })()
                `,
                awaitPromise: true,
                returnByValue: true
            });

            const res = boxResult?.result?.value;
            if (res) {
                let screenshotResult = null;
                try {
                    screenshotResult = await Page.captureScreenshot({
                        format: 'jpeg',
                        quality: 85,
                        clip: {
                            x: Math.max(0, res.x || 0),
                            y: Math.max(0, res.y || 0),
                            width: Math.min(2500, Math.max(10, res.width || 800)),
                            height: Math.min(2500, Math.max(10, res.height || 600)),
                            scale: 1
                        }
                    });
                } catch(e) {
                    screenshotResult = await Page.captureScreenshot({ format: 'jpeg', quality: 70 });
                }
                await client.close();
                if (screenshotResult && screenshotResult.data) {
                    return Buffer.from(screenshotResult.data, 'base64');
                }
            }
        } catch(e) {}
    }
    throw new Error("Could not capture screenshot on any target");
}

async function waitForAgentResponse(port, timeoutMs = 450000, onProgress = null, specificTargetId = null) {
    const startTime = Date.now();
    let consecutiveIdleCount = 0;
    let spinnerOnlyCount = 0;
    let lastProgressTime = 0;
    let hasStartedGenerating = false;
    const GRACE_PERIOD_MS = 5000; // Wait at least 5s before accepting idle — gives IDE time to start generating

    while (Date.now() - startTime < timeoutMs) {
        // Re-fetch targets on each iteration to avoid stale WebSocket connections
        let candidates;
        try {
            const raw = await resolveTargets(port, true, { specificTargetId });
            candidates = filterTargetsById(raw, specificTargetId);
        } catch(e) {
            await new Promise(r => setTimeout(r, 2000));
            continue;
        }

        let foundChat = false;
        let isIdle = false;
        let isGenerating = false;
        let lastEvalVal = null;

        for (const target of candidates) {
            try {
                const client = await CDP({ target: target.webSocketDebuggerUrl });
                const { Runtime } = client;
                await Runtime.enable();
                const check = await Runtime.evaluate({
                    expression: `
                        ${DriverFactory.getDriver().getLocatorsScript()}
                        (function() {
                            const isVisible = (el) => {
                                if (!el) return false;
                                // sr-only inputs (used by IDE's ask_question widget) are intentionally hidden via CSS clip
                                // but are still functionally present — treat them as visible
                                if (el.classList && el.classList.contains('sr-only') && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) return true;
                                const r = el.getBoundingClientRect();
                                if (r.width === 0 || r.height === 0) return false;
                                const s = window.getComputedStyle(el);
                                return s.display !== 'none' && s.visibility !== 'hidden';
                            };
                            // Only detect modals INSIDE the chat panel — not in editor toolbars, settings, etc.
                            const chatPanel = AG_UI.getVisibleChatContainer();
                            const isInChat = (el) => chatPanel && chatPanel.contains(el);
                            const radios = Array.from(document.querySelectorAll('[role="radio"], input[type="radio"]')).filter(el => isVisible(el) && isInChat(el));
                            const checkboxes = Array.from(document.querySelectorAll('[role="checkbox"], input[type="checkbox"]')).filter(el => isVisible(el) && isInChat(el));
                            const dialogs = Array.from(document.querySelectorAll('[data-testid*="interactive-modal"], [data-testid*="question"]')).filter(el => isVisible(el));
                            const textareas = Array.from(document.querySelectorAll('textarea')).filter(t => isVisible(t) && isInChat(t) && !t.classList.contains('xterm'));
                            const otherTa = textareas.some(t => {
                                const ph = (t.placeholder || '').toLowerCase();
                                return ph.includes('other') || ph.includes('answer') || ph.includes('diğer');
                            });
                            const isModal = radios.length > 0 || checkboxes.length > 0 || dialogs.length > 0 || otherTa;
                            
                            const isGenerating = !!AG_UI.getStopButton();
                            const editor = AG_UI.getChatInput();
                            const isInputDisabled = editor ? (editor.getAttribute('contenteditable') === 'false' || editor.disabled) : false;
                            const isSpinning = AG_UI.isLoading();
                            
                            // Check if AutoAccept is active and there is a button waiting to be clicked
                            // IMPORTANT: Only match buttons INSIDE the chat panel to avoid false positives from editor toolbars
                            const aaActive = !!window.__AA_BOT_OBSERVER_ACTIVE && !window.__AA_BOT_PAUSED;
                            let hasPendingButton = false;
                            if (aaActive && chatPanel) {
                                const texts = ${JSON.stringify(PENDING_ACTION_TEXTS)};
                                const btns = Array.from(chatPanel.querySelectorAll('button')).filter(b => b.offsetParent !== null);
                                hasPendingButton = btns.some(b => {
                                    const t = (b.textContent||'').trim().toLowerCase();
                                    return texts.some(x => t === x || t.startsWith(x + ' ') || (t.startsWith(x) && t.length <= x.length + 8));
                                });
                            }
                            
                            const isIdle = !isGenerating && (!isInputDisabled || isModal) && !isSpinning && !hasPendingButton;
                            const hasChat = !!AG_UI.getVisibleChatContainer();
                            return { hasChat, isGenerating, isIdle, isSpinning, hasPendingButton, isModal };
                        })()
                    `,
                    returnByValue: true
                });
                const val = check?.result?.value;
                await client.close();

                if (val && val.hasChat) {
                    foundChat = true;
                    lastEvalVal = val; // Store for debug logging
                    if (val.isGenerating) {
                        isGenerating = true;
                        hasStartedGenerating = true;
                    }
                    if (val.isIdle && !val.isGenerating) isIdle = true;
                    break;
                }
            } catch(e) { console.debug(`[waitForAgent] target ${target.title}: ${e.message}`); }
        }
        
        // Debug: log state every ~10 seconds
        const loopElapsed = Date.now() - startTime;
        if (Math.floor(loopElapsed / 10000) !== Math.floor((loopElapsed - 1500) / 10000)) {
            const extra = lastEvalVal ? ` spin=${lastEvalVal.isSpinning} pendBtn=${lastEvalVal.hasPendingButton}` : '';
            console.log(`[waitForAgent] ${Math.round(loopElapsed/1000)}s | foundChat=${foundChat} idle=${isIdle} gen=${isGenerating} hasGen=${hasStartedGenerating} idleCount=${consecutiveIdleCount}${extra} | candidates=${candidates?.length || 0} target=${specificTargetId || 'auto'}`);
        }
        
        if (foundChat) {
            const elapsed = Date.now() - startTime;
            if (lastEvalVal && lastEvalVal.isModal) {
                // Interactive modal (question or confirmation) is waiting for user input
                consecutiveIdleCount++;
                if (consecutiveIdleCount >= 2) {
                    console.log(`[waitForAgent] Interactive modal detected after ${Math.round(elapsed/1000)}s — returning immediately to relay options`);
                    return true;
                }
            } else if (isIdle && !isGenerating) {
                // If model has started generating and then transitioned to idle, need 3 idle checks (~4.5s)
                if (hasStartedGenerating) {
                    consecutiveIdleCount++;
                    if (consecutiveIdleCount >= 3) return true;
                } else if (elapsed > GRACE_PERIOD_MS) {
                    // Never saw generation — be very patient (5 checks ~7.5s after grace)
                    consecutiveIdleCount++;
                    if (consecutiveIdleCount >= 5) return true;
                }
            } else if (!isGenerating && lastEvalVal && lastEvalVal.isSpinning && !lastEvalVal.hasPendingButton) {
                // Spinner-only state: agent is not generating but IDE shows a spinner
                // This happens when agent sets a timer/schedule and is waiting
                // After enough consecutive checks, consider agent done
                if (elapsed > GRACE_PERIOD_MS) {
                    spinnerOnlyCount = (spinnerOnlyCount || 0) + 1;
                    if (spinnerOnlyCount >= 8) { // ~12 seconds of spinner-only
                        console.log(`[waitForAgent] Spinner-only idle detected after ${Math.round(elapsed/1000)}s — treating as done`);
                        return true;
                    }
                }
            } else {
                consecutiveIdleCount = 0;
                spinnerOnlyCount = 0;
            }
        }

        // Send typing action every 4 seconds to keep Telegram UI active
        const elapsed = Date.now() - startTime;
        if (onProgress && elapsed - lastProgressTime >= 4000) {
            lastProgressTime = elapsed;
            onProgress('typing');
        }

        await new Promise(r => setTimeout(r, 1500));
    }
    return false;
}

async function sendViaCDP(text, port, specificTargetId = null) {
    const candidates = await resolveTargets(port, true, { specificTargetId });
    let sortedCandidates = candidates;

    if (specificTargetId) {
        sortedCandidates = filterTargetsById(candidates, specificTargetId);
        if (isWorkOrdersRunner() && specificTargetId !== 'auto' && sortedCandidates.length === 0) {
            const err = new Error(`TARGET_NOT_FOUND: ${specificTargetId}`);
            err.code = 'TARGET_NOT_FOUND';
            throw err;
        }
    } else if (preferredTargetId) {
        sortedCandidates = filterTargetsById(candidates, preferredTargetId);
    } else if (activeWorkspaceName) {
        const normalize = (s) => (s || '').toLowerCase().replace(/[-_]/g, ' ');
        const searchName = normalize(activeWorkspaceName);
        sortedCandidates = candidates.filter(t => normalize(`${t.workspaceName || ''} ${t.windowTitle || ''} ${t.title || ''}`).includes(searchName));
        if (sortedCandidates.length === 0) sortedCandidates = candidates; // Fallback if none match
    }

    const errors = [];
    for (const target of sortedCandidates) {
        let client;
        try {
            client = await withTimeout(CDP({ target: target.webSocketDebuggerUrl }), 3000, "CDP connect timeout");
            const { Runtime, Input } = client;
            await Runtime.enable();

            const slashCommand = getSelectableSlashCommandForTarget(text, target);
            const focusAndClearComposer = async () => {
                const res = await Runtime.evaluate({
                    expression: `
                        ${DriverFactory.getDriver().getLocatorsScript()}
                        (() => {
                            const editor = AG_UI.getChatInput();
                            if (!editor) return false;
                            editor.focus();
                            try {
                                const sel = window.getSelection();
                                const range = document.createRange();
                                range.selectNodeContents(editor);
                                sel.removeAllRanges();
                                sel.addRange(range);
                                document.execCommand('delete', false, null);
                            } catch(e) {}
                            if (editor.textContent && editor.textContent.length > 0) {
                                editor.innerHTML = '';
                            }
                            editor.dispatchEvent(new Event('input', { bubbles: true }));
                            return true;
                        })()
                    `,
                    returnByValue: true
                });
                return !!res?.result?.value;
            };
            const preparedSlashCommand = slashCommand && await focusAndClearComposer().then(async focused => {
                if (!focused) return { slashPrefixTyped: false, chipInserted: false };
                await new Promise(r => setTimeout(r, 100));

                for (let i = 0; i < (slashCommand.commands || []).length; i++) {
                    const cmd = slashCommand.commands[i];
                    // 1. Send '/' keydown/keyup to open the typeahead menu
                    await Input.dispatchKeyEvent({ type: 'keyDown', text: '/', key: '/', code: 'Slash', windowsVirtualKeyCode: 191 });
                    await Input.dispatchKeyEvent({ type: 'keyUp', key: '/', code: 'Slash', windowsVirtualKeyCode: 191 });
                    await new Promise(r => setTimeout(r, 150));
                    // 2. Type the command name to filter the dropdown
                    await Input.insertText({ text: cmd.rawCommand });
                    await new Promise(r => setTimeout(r, 250));
                    // 3. Press Enter to select the item and generate the rich chip!
                    await Input.dispatchKeyEvent({ type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
                    await Input.dispatchKeyEvent({ type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
                    await new Promise(r => setTimeout(r, 200));
                    // 4. Space after chip to allow subsequent chips or text
                    await Input.insertText({ text: ' ' });
                    await new Promise(r => setTimeout(r, 100));
                }

                // 5. Check if decorator chip was actually created in editor
                const checkRes = await Runtime.evaluate({
                    expression: `
                        ${DriverFactory.getDriver().getLocatorsScript()}
                        (() => {
                            const editor = AG_UI.getChatInput();
                            return !!editor?.querySelector('[data-lexical-decorator="true"], [data-uri]');
                        })()
                    `,
                    returnByValue: true
                });
                const anyChipInserted = !!checkRes?.result?.value;

                if (anyChipInserted) {
                    if (slashCommand.args) {
                        await Input.insertText({ text: slashCommand.args });
                    }
                    return { slashPrefixTyped: true, chipInserted: true };
                } else {
                    // Non-existent slash command or normal text -> clean reset and fallback to normal text typing!
                    await focusAndClearComposer();
                    return { slashPrefixTyped: false, chipInserted: false };
                }
            }).catch(() => ({ slashPrefixTyped: false, chipInserted: false }));

            const focusResult = await withTimeout(Runtime.evaluate({
                expression: `
                    ${DriverFactory.getDriver().getLocatorsScript()}
                    (async function() {
                        try {
                            const escapedText = ${JSON.stringify(text)};
                            const slashCommand = ${JSON.stringify(slashCommand)};
                            const preparedSlashCommand = ${JSON.stringify(preparedSlashCommand)};
                            const rectOf = (el) => {
                                if (!el) return null;
                                const r = el.getBoundingClientRect();
                                return {
                                    x: r.x,
                                    y: r.y,
                                    width: r.width,
                                    height: r.height,
                                    centerX: r.x + r.width / 2,
                                    centerY: r.y + r.height / 2
                                };
                            };
                            
                            // Auto-dismiss "Security Notice & Data Use" consent dialog before checking interactive modals
                            if (AG_UI.dismissConsentModals && AG_UI.dismissConsentModals()) {
                                await new Promise(r => setTimeout(r, 200));
                            }

                            // Check if an interactive modal / question card is active
                            const isVisible = (el) => {
                                if (!el) return false;
                                const r = el.getBoundingClientRect();
                                if (r.width === 0 || r.height === 0) return false;
                                if (r.bottom < 0 || r.top > window.innerHeight) return false;
                                const s = window.getComputedStyle(el);
                                return s.display !== 'none' && s.visibility !== 'hidden' && parseFloat(s.opacity) > 0;
                            };
                            const isExcluded = (el) => !!el.closest('.titlebar, .monaco-workbench .menubar, .monaco-workbench .statusbar, .monaco-workbench .activitybar, .monaco-editor, .editor-widget, .find-widget, .quick-input-widget, .monaco-menu-container, .context-view, .tabs-container, .monaco-action-bar, .actions-container');

                            // 1. Direct interactive question elements (radio buttons, checkboxes)
                            const allRadios = Array.from(document.querySelectorAll('[role="radio"], input[type="radio"]')).filter(el => isVisible(el) && !isExcluded(el));
                            const allCheckboxes = Array.from(document.querySelectorAll('[role="checkbox"], input[type="checkbox"]')).filter(el => isVisible(el) && !isExcluded(el));
                            const interactiveElements = [...allRadios, ...allCheckboxes];

                            let modalContainer = null;
                            if (interactiveElements.length > 0) {
                                modalContainer = interactiveElements[0].closest('form, fieldset, [role="dialog"], .modal, [class*="rounded"], div.p-4, div.p-3, div.p-2, div.border') ||
                                                interactiveElements[0].parentElement?.parentElement?.parentElement ||
                                                interactiveElements[0].parentElement;
                            }

                            // 2. Check for standard modal dialog containers
                            if (!modalContainer) {
                                const allDialogs = Array.from(document.querySelectorAll(
                                    '.modal, [role="dialog"], .interactive-session, [data-testid*="interactive-modal"], [data-testid*="question"]'
                                )).filter(c => isVisible(c) && !isExcluded(c));
                                modalContainer = allDialogs[0] || null;
                            }

                            // 3. Check for inline question cards with action buttons (exclude file/code links and composer)
                            const isFileOrCodeChip = (el) => {
                                if (!el) return false;
                                if (el.hasAttribute('data-uri') || el.closest('a, code, pre, [data-testid="agent-input-box"], [id*="SidePanelInputBox"]')) return true;
                                const txt = (el.textContent || '').trim();
                                return /\.(js|jsx|ts|tsx|md|json|py|html|css|txt|sh|sql|yml|yaml)(:\d+|\b)/i.test(txt);
                            };
                            if (!modalContainer) {
                                const allBtns = Array.from(document.querySelectorAll('button')).filter(b => isVisible(b) && !isExcluded(b) && !isFileOrCodeChip(b));
                                const submitBtn = allBtns.find(b => {
                                    const t = (b.textContent || '').trim().toLowerCase();
                                    return t === 'submit' || t === 'gönder' || t === 'skip' || t === 'atla' || t === 'proceed' || t === 'onayla';
                                });
                                if (submitBtn) {
                                    const candModal = submitBtn.closest('form, fieldset, [role="dialog"], .modal, [data-testid*="question"], [data-testid*="interactive"]') || submitBtn.parentElement?.parentElement;
                                    if (candModal && !candModal.querySelector('[data-lexical-editor="true"]')) {
                                        modalContainer = candModal;
                                    }
                                }
                            }

                            // 4. Check for write-in textarea
                            if (!modalContainer) {
                                const otherInput = Array.from(document.querySelectorAll('textarea, input[type="text"]')).find(t => {
                                    if (!isVisible(t) || isExcluded(t) || t.classList.contains('xterm')) return false;
                                    const ph = (t.placeholder || '').toLowerCase();
                                    return ph.includes('other') || ph.includes('answer') || ph.includes('diğer');
                                });
                                if (otherInput) {
                                    modalContainer = otherInput.closest('form, fieldset, [class*="rounded"], div.p-4, div') || otherInput.parentElement?.parentElement;
                                }
                            }

                            const isModalActive = !!modalContainer;
                            const container = modalContainer || document;

                            const isConfirmAction = escapedText.toLowerCase() === 'onayla' || escapedText.toLowerCase() === 'confirm' || escapedText.toLowerCase() === 'evet' || escapedText.toLowerCase() === 'yes';
                            const isRejectAction = escapedText.toLowerCase() === 'reddet' || escapedText.toLowerCase() === 'reject' || escapedText.toLowerCase() === 'hayır' || escapedText.toLowerCase() === 'no' || escapedText.toLowerCase() === 'skip' || escapedText.toLowerCase() === 'atla' || escapedText.toLowerCase() === 'iptal' || escapedText.toLowerCase() === 'cancel' || escapedText.toLowerCase() === '/stop';

                            if (isModalActive && (isConfirmAction || isRejectAction)) {
                                const allBtns = Array.from(container.querySelectorAll('button')).filter(b => isVisible(b) && !isExcluded(b));
                                const btnTarget = isConfirmAction 
                                    ? allBtns.find(b => {
                                        const t = (b.textContent || '').trim().toLowerCase();
                                        return t.includes('submit') || t.includes('gönder') || t.includes('approve') || t.includes('allow') || t.includes('confirm') || t.includes('proceed') || t.includes('onayla');
                                    })
                                    : allBtns.find(b => {
                                        const t = (b.textContent || '').trim().toLowerCase();
                                        return t.includes('skip') || t.includes('cancel') || t.includes('iptal') || t.includes('reject') || t.includes('deny') || t.includes('dismiss') || t.includes('atla');
                                    });

                                if (btnTarget) {
                                    btnTarget.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window }));
                                    btnTarget.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window }));
                                    btnTarget.click();
                                    return { found: true, method: 'modal_button', target: '${target.title?.substring(0, 30) || 'unknown'}' };
                                }
                            }

                            if (isModalActive) {
                                const optionItems = Array.from(container.querySelectorAll(
                                    'label, [role="radio"], [role="checkbox"], input[type="radio"], input[type="checkbox"], [data-testid*="option"], div[class*="cursor-pointer"], li'
                                )).filter(el => isVisible(el) && !isExcluded(el));

                                const totalOptions = Math.max(optionItems.length, interactiveElements.length);
                                const optIndex = parseInt(escapedText) - 1;

                                // A: Selection by option number (1, 2, 3...)
                                if (!Number.isNaN(optIndex) && optIndex >= 0 && escapedText.match(/^\\d+$/) && optIndex < totalOptions) {
                                    const targetEl = interactiveElements[optIndex] || optionItems[optIndex];
                                    if (targetEl) {
                                        targetEl.scrollIntoView({ block: 'nearest' });
                                        targetEl.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window }));
                                        targetEl.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window }));
                                        targetEl.click();
                                        const innerInput = targetEl.querySelector ? targetEl.querySelector('input') : null;
                                        if (innerInput && innerInput !== targetEl) {
                                            innerInput.click();
                                            innerInput.dispatchEvent(new Event('change', { bubbles: true }));
                                        }

                                        const allBtns = Array.from(document.querySelectorAll('button')).filter(b => isVisible(b) && !isExcluded(b));
                                        const sb = allBtns.find(b => {
                                            const t = (b.textContent || '').trim().toLowerCase();
                                            return t.includes('submit') || t.includes('gönder') || t.includes('proceed') || t.includes('allow') || t.includes('onayla');
                                        });
                                        if (sb) setTimeout(() => {
                                            sb.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window }));
                                            sb.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window }));
                                            sb.click();
                                        }, 100);
                                        return { found: true, method: 'radio', target: '${target.title?.substring(0, 30) || 'unknown'}' };
                                    }
                                }

                                // B: Selection by option text match (only when real question options exist and prompt >= 2 chars)
                                const cleanPrompt = escapedText.trim().toLowerCase();
                                const matchingEl = (interactiveElements.length > 0 && cleanPrompt.length >= 2)
                                    ? optionItems.find(el => {
                                        if (isFileOrCodeChip(el)) return false;
                                        const t = (el.innerText || el.textContent || '').trim().toLowerCase();
                                        return t && (t === cleanPrompt || (cleanPrompt.length >= 4 && t.includes(cleanPrompt)));
                                    })
                                    : null;
                                if (matchingEl) {
                                    matchingEl.scrollIntoView({ block: 'nearest' });
                                    matchingEl.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window }));
                                    matchingEl.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window }));
                                    matchingEl.click();
                                    const allBtns = Array.from(document.querySelectorAll('button')).filter(b => isVisible(b) && !isExcluded(b));
                                    const sb = allBtns.find(b => {
                                        const t = (b.textContent || '').trim().toLowerCase();
                                        return t.includes('submit') || t.includes('gönder') || t.includes('proceed') || t.includes('allow') || t.includes('onayla');
                                    });
                                    if (sb) setTimeout(() => sb.click(), 100);
                                    return { found: true, method: 'option_text_match', target: '${target.title?.substring(0, 30) || 'unknown'}' };
                                }

                                // C: Check for write-in textarea or input
                                const writeIn = container.querySelector('textarea:not([disabled]), input[type="text"]:not([disabled])') ||
                                                Array.from(document.querySelectorAll('textarea, input[type="text"]')).find(t => {
                                                    if (!isVisible(t) || isExcluded(t) || t.classList.contains('xterm')) return false;
                                                    const ph = (t.placeholder || '').toLowerCase();
                                                    return ph.includes('other') || ph.includes('answer') || ph.includes('diğer');
                                                });
                                if (writeIn && isVisible(writeIn)) {
                                    writeIn.focus();
                                    const setter = Object.getOwnPropertyDescriptor(writeIn.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, 'value')?.set;
                                    if (setter) setter.call(writeIn, escapedText);
                                    else writeIn.value = escapedText;

                                    writeIn.dispatchEvent(new Event('input', { bubbles: true }));
                                    writeIn.dispatchEvent(new Event('change', { bubbles: true }));

                                    const allBtns = Array.from(document.querySelectorAll('button')).filter(b => isVisible(b) && !isExcluded(b));
                                    const sb = allBtns.find(b => {
                                        const t = (b.textContent || '').trim().toLowerCase();
                                        return t.includes('submit') || t.includes('gönder') || t.includes('proceed') || t.includes('allow') || t.includes('onayla');
                                    });
                                    if (sb) setTimeout(() => sb.click(), 100);
                                    return { found: true, method: 'write-in', target: '${target.title?.substring(0, 30) || 'unknown'}' };
                                }

                                // D: If modal is active but user wants to send a regular prompt/command and Skip button exists:
                                const allBtns = Array.from(container.querySelectorAll('button')).filter(b => isVisible(b) && !isExcluded(b));
                                const skipBtn = allBtns.find(b => {
                                    const t = (b.textContent || '').trim().toLowerCase();
                                    return t.includes('skip') || t.includes('cancel') || t.includes('atla') || t.includes('iptal') || t.includes('dismiss');
                                });
                                if (skipBtn) {
                                    skipBtn.click();
                                    await new Promise(r => setTimeout(r, 200));
                                    // Fall through to regular chat input below!
                                }
                            }
                            
                            // Use the robust centralized locator to find the actual chat input
                            const editor = AG_UI.getChatInput();
                            
                            if (!editor) return { found: false, reason: "no_editor", editorCount: 0 };

                            // Scope submit button lookup STRICTLY to the composer container around the chat input
                            // so we NEVER click file/symbol chips or buttons inside the chat message history!
                            const composerContainer =
                                editor.closest('[data-testid="agent-input-box"], [id*="SidePanelInputBox"], .interactive-input-part, .chat-input-container, .chat-input, form') ||
                                editor.parentElement?.parentElement?.parentElement ||
                                editor.parentElement ||
                                document;
                            const submitTexts = ${JSON.stringify(SUBMIT_ACTION_TEXTS)};
                            const isInvalidComposerBtn = (b) => {
                                if (!b || b.offsetParent === null || b.disabled) return true;
                                if (isFileOrCodeChip(b)) return true;
                                if (b.closest('.chat-messages, .relative.flex.flex-col.gap-y-3')) return true;
                                const meta = ((b.getAttribute('data-testid') || '') + ' ' + (b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '') + ' ' + (b.textContent || '')).toLowerCase();
                                if (/model-selector|select model|选择模型|add context|attach|new conversation|new chat|stop|cancel|durdur|iptal|voice|mic/i.test(meta)) return true;
                                if (b.querySelector('svg.lucide-square, svg.lucide-circle-stop, svg.lucide-plus, svg.lucide-paperclip, svg.lucide-mic')) return true;
                                return false;
                            };
                            const findSubmitBtn = () => {
                                const composerBtns = Array.from(composerContainer.querySelectorAll('button')).filter(b => !isInvalidComposerBtn(b));
                                let btn = composerBtns.find(b => {
                                    const ariaOrTitle = ((b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '') + ' ' + (b.getAttribute('data-testid') || '')).trim().toLowerCase();
                                    return submitTexts.some(text => ariaOrTitle === text || ariaOrTitle.includes(text));
                                });
                                if (!btn) {
                                    const iconBtn = composerContainer.querySelector(
                                        "svg.lucide-arrow-up, svg.lucide-arrow-right, svg.lucide-send, svg.lucide-corner-down-left, svg[class*='arrow-up'], svg[class*='arrow-right'], svg[class*='send']"
                                    )?.closest("button");
                                    if (iconBtn && !isInvalidComposerBtn(iconBtn)) btn = iconBtn;
                                }
                                if (!btn) {
                                    btn = composerBtns.find(b => {
                                        const text = (b.textContent || '').trim().toLowerCase();
                                        return submitTexts.some(action => text === action);
                                    });
                                }
                                return btn && !btn.disabled ? btn : null;
                            };

                            const currentEditorText = () => ((editor.value !== undefined ? editor.value : (editor.innerText || editor.textContent)) || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
                            let needsNativeInsert = false;

                            if (slashCommand && preparedSlashCommand && preparedSlashCommand.chipInserted) {
                                // The chip was already created and any args typed into the composer by preparedSlashCommand!
                            } else {
                                if (editor.__lexicalEditor && typeof editor.__lexicalEditor.focus === 'function') {
                                    try { editor.__lexicalEditor.focus(); } catch (_) {}
                                }
                                editor.focus();
                                try {
                                    const sel = window.getSelection();
                                    const range = document.createRange();
                                    range.selectNodeContents(editor);
                                    sel.removeAllRanges();
                                    sel.addRange(range);
                                    document.execCommand("delete", false, null);
                                } catch (_) {}
                                try {
                                    document.execCommand("selectAll", false, null);
                                    document.execCommand("delete", false, null);
                                } catch(e) {}
                                await new Promise(r => setTimeout(r, 30));

                                try { document.execCommand("insertText", false, escapedText); } catch(e) {}
                                // Wait for Lexical to reconcile its EditorState into the DOM (Lexical calls
                                // event.preventDefault() on beforeinput, so execCommand returns false even when it succeeded!)
                                await new Promise(r => setTimeout(r, 60));

                                if (!currentEditorText()) {
                                    if (editor.tagName === 'TEXTAREA') {
                                        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
                                        if (setter) setter.call(editor, escapedText);
                                        else editor.value = escapedText;
                                        editor.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, inputType: "insertText", data: escapedText }));
                                        editor.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: escapedText }));
                                        editor.dispatchEvent(new Event("change", { bubbles: true }));
                                    } else {
                                        // For Lexical / contenteditable: DO NOT mutate editor.textContent directly because
                                        // Lexical ignores raw DOM textContent changes and leaves the Send button disabled!
                                        // Instead, signal Node side to use native CDP Input.insertText.
                                        needsNativeInsert = true;
                                    }
                                }
                            }

                            if (needsNativeInsert) {
                                return {
                                    found: true,
                                    method: 'native_cdp_input',
                                    needsNativeInsert: true,
                                    editorRect: rectOf(editor),
                                    target: '${target.title?.substring(0, 30) || 'unknown'}'
                                };
                            }

                            // Use setTimeout instead of requestAnimationFrame so it doesn't hang when minimized!
                            await new Promise(r => setTimeout(r, 120));

                            let submit = findSubmitBtn();
                            for (let waitBtn = 0; !submit && waitBtn < 6; waitBtn++) {
                                await new Promise(r => setTimeout(r, 50));
                                submit = findSubmitBtn();
                            }
                            
                            if (submit && !submit.disabled) {
                                const submitRect = rectOf(submit);
                                setTimeout(() => submit.click(), 10);
                                return {
                                    found: true,
                                    method: 'button',
                                    submitRect,
                                    target: '${target.title?.substring(0, 30) || 'unknown'}'
                                };
                            }

                            setTimeout(() => {
                                ['keydown', 'keypress', 'keyup'].forEach(type => {
                                    editor.dispatchEvent(new KeyboardEvent(type, { bubbles: true, key: "Enter", code: "Enter", keyCode: 13, which: 13 }));
                                });
                            }, 10);
                            return { found: true, method: 'keyboard', target: '${target.title?.substring(0, 30) || 'unknown'}' };
                        } catch(err) {
                            return { found: false, reason: err.message };
                        }
                    })()
                `,
                awaitPromise: true,
                returnByValue: true
            }), 8000, "CDP evaluate timeout");
            const val = focusResult?.result?.value;
            console.log(`sendViaCDP [${target.title?.substring(0, 30)}]: result =`, JSON.stringify(val));
            
            if (val && val.found) {
                await new Promise(r => setTimeout(r, 50));
                try {
                    const dispatchNativeClick = async (rect) => {
                        if (!rect || !Number.isFinite(rect.centerX) || !Number.isFinite(rect.centerY)) return;
                        await Input.dispatchMouseEvent({ type: 'mouseMoved', x: rect.centerX, y: rect.centerY, button: 'none' });
                        await Input.dispatchMouseEvent({ type: 'mousePressed', x: rect.centerX, y: rect.centerY, button: 'left', clickCount: 1 });
                        await Input.dispatchMouseEvent({ type: 'mouseReleased', x: rect.centerX, y: rect.centerY, button: 'left', clickCount: 1 });
                    };

                    if (val.slashOptionRect) {
                        await dispatchNativeClick(val.slashOptionRect);
                        await new Promise(r => setTimeout(r, 500));
                    }

                    if (Object.prototype.hasOwnProperty.call(val, 'nativeTextAfterSelect')) {
                        await Input.insertText({ text: val.nativeTextAfterSelect || '' });
                        await new Promise(r => setTimeout(r, 200));
                    }

                    if (val.needsNativeInsert) {
                        await focusAndClearComposer();
                        if (val.editorRect) {
                            await dispatchNativeClick(val.editorRect);
                            await new Promise(r => setTimeout(r, 40));
                        }
                        await Input.insertText({ text });
                        await new Promise(r => setTimeout(r, 120));
                    }

                    let isMac = process.platform === 'darwin';
                    try {
                        const versionInfo = await client.send('Browser.getVersion');
                        if (versionInfo && versionInfo.userAgent) {
                            isMac = versionInfo.userAgent.includes('Macintosh') || versionInfo.userAgent.includes('Mac OS X');
                        }
                    } catch (_) {}
                    const nativeEnter = isMac ? 36 : 13;

                    const isModalMethod = ['modal_button', 'radio', 'option_text_match', 'write-in'].includes(val.method);
                    if (!isModalMethod) {
                        await Input.dispatchKeyEvent({ type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: nativeEnter, text: '\r' });
                        await Input.dispatchKeyEvent({ type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: nativeEnter });

                        // Verify if the composer actually cleared after Enter/click; if text is still stuck in the
                        // composer (e.g., an @file / autocomplete popup intercepted the first Enter, or the Send button
                        // just became enabled after native insertText), dismiss popup and click the composer's Send button!
                        await new Promise(r => setTimeout(r, 150));
                        const postCheck = await Runtime.evaluate({
                            expression: `
                                ${DriverFactory.getDriver().getLocatorsScript()}
                                (() => {
                                    const editor = AG_UI.getChatInput();
                                    if (!editor) return { remainingLen: 0, clickedSubmit: false };
                                    const remaining = ((editor.value !== undefined ? editor.value : (editor.innerText || editor.textContent)) || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
                                    if (!remaining) return { remainingLen: 0, clickedSubmit: false };

                                    const composerContainer =
                                        editor.closest('[data-testid="agent-input-box"], [id*="SidePanelInputBox"], .interactive-input-part, .chat-input-container, .chat-input, form') ||
                                        editor.parentElement?.parentElement?.parentElement ||
                                        editor.parentElement;
                                    if (!composerContainer) return { remainingLen: remaining.length, clickedSubmit: false };

                                    const submitTexts = ${JSON.stringify(SUBMIT_ACTION_TEXTS)};
                                    const isInvalidBtn = (b) => {
                                        if (!b || b.offsetParent === null || b.disabled) return true;
                                        if (b.hasAttribute('data-uri') || b.closest('a, code, pre, .chat-messages, .relative.flex.flex-col.gap-y-3')) return true;
                                        const meta = ((b.getAttribute('data-testid') || '') + ' ' + (b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '') + ' ' + (b.textContent || '')).toLowerCase();
                                        if (/model-selector|select model|选择模型|add context|attach|new conversation|new chat|stop|cancel|durdur|iptal|voice|mic/i.test(meta)) return true;
                                        if (b.querySelector('svg.lucide-square, svg.lucide-circle-stop, svg.lucide-plus, svg.lucide-paperclip, svg.lucide-mic')) return true;
                                        return false;
                                    };
                                    const btns = Array.from(composerContainer.querySelectorAll('button')).filter(b => !isInvalidBtn(b));
                                    let btn = btns.find(b => {
                                        const ariaOrTitle = ((b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '') + ' ' + (b.getAttribute('data-testid') || '')).trim().toLowerCase();
                                        return submitTexts.some(t => ariaOrTitle === t || ariaOrTitle.includes(t));
                                    });
                                    if (!btn) {
                                        const iconBtn = composerContainer.querySelector(
                                            "svg.lucide-arrow-up, svg.lucide-arrow-right, svg.lucide-send, svg.lucide-corner-down-left, svg[class*='arrow-up'], svg[class*='arrow-right'], svg[class*='send']"
                                        )?.closest('button');
                                        if (iconBtn && !isInvalidBtn(iconBtn)) btn = iconBtn;
                                    }
                                    if (btn && !btn.disabled) {
                                        const r = btn.getBoundingClientRect();
                                        btn.click();
                                        return {
                                            remainingLen: remaining.length,
                                            clickedSubmit: true,
                                            submitRect: { centerX: r.x + r.width / 2, centerY: r.y + r.height / 2 }
                                        };
                                    }
                                    return { remainingLen: remaining.length, clickedSubmit: false };
                                })()
                            `,
                            returnByValue: true
                        }).catch(() => null);

                        const postVal = postCheck?.result?.value;
                        if (postVal && postVal.remainingLen > 0) {
                            await Input.dispatchKeyEvent({ type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
                            await Input.dispatchKeyEvent({ type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
                            await new Promise(r => setTimeout(r, 60));
                            if (postVal.submitRect) {
                                await dispatchNativeClick(postVal.submitRect);
                            }
                            await Input.dispatchKeyEvent({ type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: nativeEnter, text: '\r' });
                            await Input.dispatchKeyEvent({ type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: nativeEnter });
                        }
                    }
                } catch(e) {}
                await client.close();
                console.log(`sendViaCDP: Successfully sent via ${val.method} on "${(target.windowTitle || target.title || '').substring(0, 40)}"`);
                return (specificTargetId && target.windowId && target.windowId.startsWith(specificTargetId))
                    ? target.windowId
                    : target.id;
            } else if (val && val.reason === "invalid_modal_option") {
                await client.close();
                return "INVALID_MODAL_OPTION";
            }
            
            if (val) errors.push(`${(target.windowTitle || target.title || '').substring(0, 25)}: ${val.reason || 'no_editor'}`);
            await client.close();
        } catch(e) {
            if (e.message.includes('Promise was collected')) {
                console.log(`[sendViaCDP] Ignoring Promise was collected for ${target.windowTitle || target.title}, assuming success!`);
                try { if (client) await client.close(); } catch(_) {}
                return (specificTargetId && target.windowId && target.windowId.startsWith(specificTargetId))
                    ? target.windowId
                    : target.id;
            }
            errors.push(`${target.title?.substring(0, 25)}: ${e.message}`);
            try { if (client) await client.close(); } catch(_) {}
        }
    }
    console.log("sendViaCDP: Failed on all targets:", errors.join(' | '));
    throw new Error("no_chat_input");
}

async function triggerNewChat(port, wsName = null, specificTargetId = null) {
    let candidates = filterTargetsById(await resolveTargets(port, true, { specificTargetId: specificTargetId || preferredTargetId }), specificTargetId || preferredTargetId);
    const effectiveWs = wsName || activeWorkspaceName;
    if (effectiveWs && !specificTargetId) {
        const normWs = (s) => (s || '').toLowerCase().replace(/[-_]/g, ' ').trim();
        const targetWsNorm = normWs(effectiveWs);
        const wsMatches = candidates.filter(t => t.workspaceName && normWs(t.workspaceName) === targetWsNorm);
        if (wsMatches.length > 0) candidates = [...wsMatches, ...candidates.filter(t => !wsMatches.includes(t))];
    }
    const activeWsStr = effectiveWs ? JSON.stringify(effectiveWs.toLowerCase()) : 'null';

    for (const target of candidates) {
        try {
            const client = await CDP({ target: target.webSocketDebuggerUrl });
            const { Runtime } = client;
            await Runtime.enable();
            const res = await Runtime.evaluate({
                expression: `
                    ${DriverFactory.getDriver().getLocatorsScript()}
                    (async () => {
                        const isExtensionView = /extensionView=true/i.test(window.location.search || '');
                        let activeWs = ${activeWsStr};
                        if (!activeWs && !isExtensionView) {
                            const crumbs = Array.from(document.querySelectorAll('[data-testid="breadcrumb-segment"]'));
                            if (crumbs.length >= 1) {
                                const candidateWs = crumbs[0].textContent.trim().toLowerCase();
                                if (candidateWs && candidateWs !== 'antigravity') activeWs = candidateWs;
                            }
                        }

                        // In IDE 2.6+ extensionView, each window is already bound to its workspaceUri;
                        // click the pane's New Conversation button directly rather than searching Standalone project headers.
                        if (!isExtensionView && activeWs) {
                            const normalize = s => (s || '').toLowerCase().replace(/[^\\p{L}\\p{N}]/gu, '');
                            const targetNorm = normalize(activeWs);
                            const baseNorm = normalize(activeWs.split('/').filter(Boolean).pop() || activeWs);
                            const isMatch = (text) => {
                                if (!text) return false;
                                const norm = normalize(text.trim().replace(/\\s+\\d+$/, ''));
                                return norm && (norm === targetNorm || norm === baseNorm || norm.includes(targetNorm) || targetNorm.includes(norm) || norm.includes(baseNorm) || baseNorm.includes(norm));
                            };

                            const tryClickVisibleWorkspace = () => {
                                const cards = Array.from(document.querySelectorAll('[data-project-card="true"], [data-testid="project-header"], button[class*="headerbtn"], [data-workspace-card="true"]'));
                                const targetCard = cards.find(card => {
                                    const label = card.getAttribute('data-project-label') || '';
                                    if (isMatch(label)) return true;
                                    const cloned = card.cloneNode(true);
                                    cloned.querySelectorAll('svg').forEach(el => el.remove());
                                    return isMatch(cloned.textContent);
                                });
                                if (!targetCard) return null;

                                const headerWrapper = targetCard.closest('.group\\\\/header') || targetCard.parentElement?.parentElement || targetCard.parentElement;
                                const newConvLink = headerWrapper ? headerWrapper.querySelector('a[aria-label*="New Conversation" i], a[href*="project="], a[href*="section="]') : null;
                                if (newConvLink && typeof newConvLink.click === 'function') {
                                    newConvLink.click();
                                    return { clicked: true, tag: newConvLink.tagName, type: 'workspace-specific-link', href: newConvLink.getAttribute('href') };
                                }

                                const plusIcon = (headerWrapper || targetCard).querySelector('button[aria-label*="New" i], svg.lucide-plus, svg.lucide-message-square-plus, svg[class*="plus"]') || 
                                                 (headerWrapper || targetCard).querySelector('path[d="M450-450H220v-60H450V-740h60v230H740v60H510v230H450V-450Z"]');
                                const plusBtn = plusIcon?.closest('button, [role="button"], a') || (plusIcon && plusIcon.parentElement);
                                if (plusBtn && typeof plusBtn.click === 'function') {
                                    plusBtn.click();
                                    return { clicked: true, tag: plusBtn.tagName, type: 'workspace-specific' };
                                }
                                return null;
                            };

                            let clickedRes = tryClickVisibleWorkspace();
                            if (clickedRes) {
                                await new Promise(r => setTimeout(r, 350));
                                return clickedRes;
                            }

                            const scrollEl = document.querySelector(".relative.w-full.h-full.overflow-y-auto.overscroll-none.px-2") ||
                                             Array.from(document.querySelectorAll("*")).find(el => {
                                                 const s = window.getComputedStyle(el);
                                                 return (s.overflowY === "auto" || s.overflowY === "scroll") && el.scrollHeight > el.clientHeight;
                                             });
                            if (scrollEl) {
                                const origScroll = scrollEl.scrollTop;
                                const totalHeight = scrollEl.scrollHeight;
                                const step = Math.max(250, Math.floor((scrollEl.clientHeight || 0) * 0.85));
                                scrollEl.scrollTop = 0;
                                await new Promise(r => setTimeout(r, 60));
                                for (let pos = 0; pos <= totalHeight + step; pos += step) {
                                    if (pos > 0) {
                                        scrollEl.scrollTop = pos;
                                        await new Promise(r => setTimeout(r, 60));
                                    }
                                    clickedRes = tryClickVisibleWorkspace();
                                    if (clickedRes) {
                                        scrollEl.scrollTop = origScroll;
                                        await new Promise(r => setTimeout(r, 350));
                                        return clickedRes;
                                    }
                                }
                                scrollEl.scrollTop = origScroll;
                            }
                        }

                        const btn = AG_UI.getNewChatButton();
                        if (btn && typeof btn.click === 'function') {
                            btn.click();
                            await new Promise(r => setTimeout(r, 350));
                            return { clicked: true, tag: btn.tagName, type: 'generic', href: btn.getAttribute('href') };
                        }
                        if (!window.location.pathname.includes('/c/') && AG_UI.getChatInput()) {
                            return { clicked: true, tag: 'COMPOSER', type: 'already-new-chat', href: window.location.pathname + window.location.search };
                        }
                        return { clicked: false };
                    })()
                `,
                awaitPromise: true,
                returnByValue: true
            });
            await client.close();
            const val = res.result?.value;
            if (val) {
                console.log('[triggerNewChat] Result:', JSON.stringify(val));
                if (val.clicked) return true;
            }
        } catch(e) {
            console.log('[triggerNewChat] Error on target:', e.message);
        }
    }
    return false;
}

async function verifyChatMessageSent(port, snippet, expectedThreadId = null, specificTargetId = null) {
    const cleanSnippet = String(snippet || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!cleanSnippet) return false;

    const candidates = filterTargetsById(await resolveTargets(port, true, { specificTargetId }), specificTargetId);
    const snippetStr = JSON.stringify(cleanSnippet);
    const expectedIdStr = JSON.stringify(expectedThreadId || null);

    for (const target of candidates) {
        let client;
        try {
            client = await withTimeout(CDP({ target: target.webSocketDebuggerUrl }), 2000, "CDP timeout");
            const { Runtime } = client;
            await Runtime.enable();
            const res = await withTimeout(Runtime.evaluate({
                expression: `
                    ${DriverFactory.getDriver().getLocatorsScript()}
                    (() => {
                        const needle = ${snippetStr};
                        const expectedId = ${expectedIdStr};
                        const norm = (s) => (s || '').replace(/\\s+/g, ' ').trim();

                        const urlMatch = window.location.pathname.match(/\\/c\\/([0-9a-f-]{36})/i);
                        const selectedCascadeId = document.querySelector('[data-testid="conversation-row-sidebar"][data-selected="true"]')?.getAttribute('data-cascade-id') || null;
                        const urlThreadId = urlMatch ? urlMatch[1] : selectedCascadeId;
                        if (expectedId && urlThreadId && urlThreadId !== expectedId) {
                            return { verified: false, reason: 'thread_mismatch', urlThreadId };
                        }

                        // 1. Check explicit user message elements first
                        const userBubbles = Array.from(document.querySelectorAll(
                            '[role="article"][aria-label*="User" i], [data-testid*="user-message" i], [data-message-author="user"], .user-message'
                        ));
                        for (const b of userBubbles) {
                            if (norm(b.textContent).includes(needle)) {
                                return { verified: true, source: 'user_bubble', urlThreadId };
                            }
                        }

                        // 2. Check visible chat container excluding composer input and sidebar
                        const chatRoot = AG_UI.getVisibleChatContainer() || document.querySelector('main') || document.body;
                        if (chatRoot) {
                            const clone = chatRoot.cloneNode(true);
                            clone.querySelectorAll(
                                '[data-testid="agent-input-box"], [contenteditable="true"], textarea, input, aside, nav, [role="navigation"]'
                            ).forEach(el => el.remove());
                            if (norm(clone.textContent).includes(needle)) {
                                return { verified: true, source: 'chat_container', urlThreadId };
                            }
                        }

                        return { verified: false, reason: 'not_found_in_dom', urlThreadId };
                    })()
                `,
                returnByValue: true
            }), 3000, "Evaluate timeout");
            await client.close();
            if (res?.result?.value?.verified) {
                return true;
            }
        } catch (e) {
            try { if (client) await client.close(); } catch (_) {}
        }
    }

    // Fallback: check transcript file for expectedThreadId if it was just created
    if (expectedThreadId) {
        try {
            const appDataName = DriverFactory.getDriver().appDataName;
            const logsDir = path.join(os.homedir(), '.gemini', appDataName, 'brain', expectedThreadId, '.system_generated', 'logs');
            for (const fname of ['transcript_full.jsonl', 'transcript.jsonl']) {
                const fpath = path.join(logsDir, fname);
                if (!fs.existsSync(fpath)) continue;
                const content = fs.readFileSync(fpath, 'utf8');
                const normContent = content.replace(/\s+/g, ' ');
                if (normContent.includes(cleanSnippet)) {
                    return true;
                }
            }
        } catch (_) {}
    }

    return false;
}



async function triggerModelMenu(port) {
    const candidates = await resolveTargets(port, true);

    for (const target of candidates) {
        try {
            const client = await CDP({ target: target.webSocketDebuggerUrl });
            const { Runtime, Input } = client;
            await Runtime.enable();
            const res = await Runtime.evaluate({
                expression: `
                    ${DriverFactory.getDriver().getLocatorsScript()}
                    (() => {
                        const btn = AG_UI.getModelSelectorButton();
                        if (btn) {
                            const ariaControls = btn.getAttribute('aria-controls');
                            const popoverEl = ariaControls ? document.getElementById(ariaControls) : null;
                            const isExpanded = btn.getAttribute('aria-expanded') === 'true' || (popoverEl && AG_UI.isVisible(popoverEl)) || AG_UI.getModelOptions().filter(AG_UI.isVisible).length > 1;
                            if (!isExpanded) {
                                btn.focus();
                                const rect = btn.getBoundingClientRect();
                                const clientX = rect.left + rect.width / 2;
                                const clientY = rect.top + rect.height / 2;
                                const screenX = window.screenX + clientX;
                                const screenY = window.screenY + clientY;

                                const pDown = new PointerEvent('pointerdown', {
                                    bubbles: true, cancelable: true, composed: true, view: window,
                                    detail: 1, screenX, screenY, clientX, clientY,
                                    button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', isPrimary: true
                                });
                                const mDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true, composed: true, view: window, detail: 1, screenX, screenY, clientX, clientY, button: 0 });
                                const pUp = new PointerEvent('pointerup', {
                                    bubbles: true, cancelable: true, composed: true, view: window,
                                    detail: 1, screenX, screenY, clientX, clientY,
                                    button: 0, buttons: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true
                                });
                                const mUp = new MouseEvent('mouseup', { bubbles: true, cancelable: true, composed: true, view: window, detail: 1, screenX, screenY, clientX, clientY, button: 0 });
                                const click = new MouseEvent('click', { bubbles: true, cancelable: true, composed: true, view: window, detail: 1, screenX, screenY, clientX, clientY, button: 0 });

                                btn.dispatchEvent(pDown);
                                btn.dispatchEvent(mDown);
                                btn.dispatchEvent(pUp);
                                btn.dispatchEvent(mUp);
                                btn.dispatchEvent(click);
                            }
                            return true;
                        }
                        return false;
                    })()
                `, returnByValue: true
            });

            let isOpen = false;
            for (let i = 0; i < 6; i++) {
                await new Promise(r => setTimeout(r, 50));
                const pollRes = await Runtime.evaluate({
                    expression: `
                        ${DriverFactory.getDriver().getLocatorsScript()}
                        (() => AG_UI.getModelOptions().filter(AG_UI.isVisible).length > 1)()
                    `, returnByValue: true
                });
                if (pollRes.result?.value) {
                    isOpen = true;
                    break;
                }
            }

            if (!isOpen && Input) {
                await Input.dispatchKeyEvent({ type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
                await Input.dispatchKeyEvent({ type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
                await new Promise(r => setTimeout(r, 150));
            }

            await client.close();
            if (res.result?.value) return true;
        } catch(e) {}
    }
    return false;
}

async function listAgentThreads(port) {
    const candidates = await resolveTargets(port, true);
    const normalize = (s) => (s || '').toLowerCase().replace(/[-_]/g, ' ');
    const allWorkspaces = [];
    const driver = DriverFactory.getDriver();
    
    let popupCollected = false;

    for (const target of candidates) {
        try {
            const client = await CDP({ target: target.webSocketDebuggerUrl });
            const { Runtime } = client;
            await Runtime.enable();
            
            const isModernWebUI = driver.appType === 'agent' || isAgentWebTarget(target);
            if (!isModernWebUI) {
                if (!popupCollected) {
                    const openRes = await Runtime.evaluate({
                        expression: `(() => {
                            const existing = document.querySelector('input[placeholder*="Search all"], input[placeholder="Select a conversation"], input[placeholder*="convo"]');
                            if (existing) return "already-open";
                            const icon = document.querySelector('[data-past-conversations-toggle="true"], [data-tooltip-id="history-tooltip"], [data-tooltip-id*="history" i], button[aria-label*="history" i], a[aria-label*="history" i], [role="button"][aria-label*="history" i], button[aria-label*="conversation" i], a[aria-label*="conversation" i], button[title*="Recent Sessions" i], a[title*="Recent Sessions" i], svg.lucide-history, .codicon-history');
                            if (!icon) return "no-icon";
                            (icon.closest("button") || icon.closest("a") || icon.parentElement || icon).click();
                            return "opened";
                        })()`
                    });
                    
                    if (openRes.result?.value !== 'no-icon') {
                        await new Promise(r => setTimeout(r, openRes.result?.value === 'opened' ? 800 : 200));
                        
                        // Expand all "show more" buttons (e.g. fastpick-show-more-Recent, fastpick-show-more-Running)
                        await Runtime.evaluate({
                            expression: `(() => {
                                const showMoreEls = Array.from(document.querySelectorAll('[id^="fastpick-show-more-"], [id*="show-more"]'));
                                if (showMoreEls.length === 0) {
                                    const textMatches = Array.from(document.querySelectorAll('div')).filter(d => /^show\\s+\\d+\\s+more/i.test(d.textContent.trim()));
                                    textMatches.forEach(el => el.click());
                                } else {
                                    showMoreEls.forEach(el => el.click());
                                }
                            })()`
                        });
                        await new Promise(r => setTimeout(r, 600));

                        const popupRes = await Runtime.evaluate({
                            expression: driver.getListAgentThreadsScript(),
                            awaitPromise: true,
                            returnByValue: true
                        });
                        
                        // Close popup
                        await Runtime.evaluate({
                            expression: `(() => {
                                document.body.click();
                                const esc = new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true });
                                document.activeElement.dispatchEvent(esc);
                                document.dispatchEvent(esc);
                            })()`
                        });
                        
                        const popupWorkspaces = JSON.parse(popupRes.result?.value || '[]');
                        if (popupWorkspaces && popupWorkspaces.length > 0) {
                            for (const pw of popupWorkspaces) {
                                const existing = allWorkspaces.find(w => normalize(w.workspace) === normalize(pw.workspace));
                                if (existing) {
                                    for (const t of pw.threads) {
                                        if (!existing.threads.some(et => et.name === t.name)) existing.threads.push(t);
                                    }
                                } else {
                                    allWorkspaces.push(pw);
                                }
                            }
                            popupCollected = true;
                        }
                    }
                }
            } else {
                // Standalone 2.0 & IDE 2.6+ extensionView extraction
                const homeRes = await Runtime.evaluate({
                    expression: driver.getListAgentThreadsScript(),
                    awaitPromise: true,
                    returnByValue: true
                });
                
                const homeWorkspaces = JSON.parse(homeRes.result?.value || '[]');
                for (const hw of homeWorkspaces) {
                    const existing = allWorkspaces.find(w => normalize(w.workspace) === normalize(hw.workspace));
                    if (existing) {
                        for (const t of hw.threads) {
                            const dup = existing.threads.some(et =>
                                (t.threadId && et.threadId && et.threadId === t.threadId) ||
                                (!t.threadId && et.name === t.name)
                            );
                            if (!dup) existing.threads.push(t);
                        }
                    } else {
                        allWorkspaces.push(hw);
                    }
                }
                
                if (homeWorkspaces.length > 0) {
                    // Both Standalone and IDE 2.6+ extensionView expose the full shared conversation list in a single sidebar
                    popupCollected = true; 
                }
            }
            
            await client.close();
            
            if (popupCollected && isModernWebUI) {
                break;
            }
        } catch(e) { console.debug(`[listAgentThreads] window error: ${e.message}`); }
    }
    
    return allWorkspaces;
}

function setActiveWorkspace(name) {
    activeWorkspaceName = name ? name.toLowerCase() : null;
    lastResolvedThreadId = null;
    preferredTargetId = null;
}

async function switchAgentThread(port, threadName, targetWorkspaceName = null, targetThreadId = null) {
    let candidates = await resolveTargets(port, true);
    if (targetWorkspaceName) {
        const normWs = (s) => (s || '').toLowerCase().replace(/[-_]/g, ' ').trim();
        const desired = normWs(targetWorkspaceName);
        const wsMatches = candidates.filter(t => t.workspaceName && normWs(t.workspaceName) === desired);
        if (wsMatches.length > 0) candidates = [...wsMatches, ...candidates.filter(t => !wsMatches.includes(t))];
    }
    for (const target of candidates) {
        try {
            const client = await CDP({ target: target.webSocketDebuggerUrl });
            const { Runtime } = client;
            await Runtime.enable();
            
            const driver = DriverFactory.getDriver();
            const threadNameStr = JSON.stringify(threadName);
            const targetWsNameStr = targetWorkspaceName ? JSON.stringify(targetWorkspaceName.toLowerCase()) : 'null';
            
            if (driver.appType === 'agent' || isAgentWebTarget(target)) {
                let threadId = targetThreadId;
                if (!threadId && threadNameToIdCache.has(threadName)) {
                    threadId = threadNameToIdCache.get(threadName);
                }

                if (threadId) {
                    const directRes = await Runtime.evaluate({
                        expression: `(async () => {
                            const targetId = ${JSON.stringify(threadId)};
                            let link = document.querySelector('[data-testid="conversation-row-sidebar"][data-cascade-id="' + targetId + '"] a') ||
                                       document.querySelector('a[href*="' + targetId + '"]');
                            if (link) {
                                link.click();
                                return 'clicked';
                            }
                            // Fast SPA navigation via TanStack Router on #root fiber (switches any of 500+ threads in ~2ms without scrolling)
                            try {
                                const root = document.getElementById("root");
                                const fk = root && Object.keys(root).find(k => k.startsWith("__reactContainer") || k.startsWith("__reactFiber"));
                                const seen = new Set();
                                const q = [root && fk ? root[fk] : null];
                                let steps = 0;
                                while (q.length && steps++ < 6000) {
                                    const n = q.shift();
                                    if (!n || seen.has(n)) continue;
                                    seen.add(n);
                                    const v = n.memoizedProps && n.memoizedProps.value;
                                    if (v && typeof v === "object" && typeof v.navigate === "function" && typeof v.buildLocation === "function") {
                                        await v.navigate({ to: "/c/" + targetId });
                                        return 'clicked';
                                    }
                                    if (n.child) q.push(n.child);
                                    if (n.sibling) q.push(n.sibling);
                                }
                            } catch (_) {}
                            const scrollEl = document.querySelector(".relative.w-full.h-full.overflow-y-auto.overscroll-none.px-2") ||
                                             Array.from(document.querySelectorAll("*")).find(el => {
                                                 const s = window.getComputedStyle(el);
                                                 return (s.overflowY === "auto" || s.overflowY === "scroll") && el.scrollHeight > el.clientHeight;
                                             });
                            if (scrollEl) {
                                const origScroll = scrollEl.scrollTop;
                                const totalHeight = scrollEl.scrollHeight || 0;
                                const step = Math.max(250, Math.floor((scrollEl.clientHeight || 0) * 0.9));
                                scrollEl.scrollTop = 0;
                                await new Promise(r => setTimeout(r, 60));
                                for (let pos = 0; pos <= totalHeight + step; pos += step) {
                                    if (pos > 0) {
                                        scrollEl.scrollTop = pos;
                                        await new Promise(r => setTimeout(r, 60));
                                    }
                                    link = document.querySelector('[data-testid="conversation-row-sidebar"][data-cascade-id="' + targetId + '"] a') ||
                                           document.querySelector('a[href*="' + targetId + '"]');
                                    if (link) {
                                        link.click();
                                        scrollEl.scrollTop = origScroll;
                                        return 'clicked';
                                    }
                                }
                                scrollEl.scrollTop = origScroll;
                            }
                            window.location.href = window.location.origin + '/c/' + targetId + (window.location.search || '');
                            return 'clicked';
                        })()`,
                        awaitPromise: true,
                        returnByValue: true
                    });

                    await client.close();
                    if (directRes.result?.value === 'clicked') {
                        console.log(`[switchAgentThread] Direct switched to thread ID "${threadId}", waiting 1200ms...`);
                        await new Promise(r => setTimeout(r, 1200));
                        lastResolvedThreadId = threadId;
                        _notifyThreadResolved(threadId);
                        threadNameToIdCache.set(threadName, threadId);
                        return target.windowId || target.id;
                    }
                }

                const clickRes = await Runtime.evaluate({
                    expression: driver.getSwitchThreadScript(threadNameStr, targetWsNameStr),
                    awaitPromise: true,
                    returnByValue: true
                });
                
                await client.close();
                
                if (clickRes.result?.value === 'clicked') {
                    console.log(`[switchAgentThread] Clicked thread "${threadName}", waiting 2500ms...`);
                    await new Promise(r => setTimeout(r, 2500));
                    
                    // Read the new URL or selected cascade row from the page to extract conversation ID directly
                    try {
                        const client2 = await CDP({ target: target.webSocketDebuggerUrl });
                        const { Runtime: Runtime2 } = client2;
                        await Runtime2.enable();
                        const urlRes = await Runtime2.evaluate({
                            expression: `(() => ({
                                href: window.location.href,
                                cascadeId: document.querySelector('[data-testid="conversation-row-sidebar"][data-selected="true"]')?.getAttribute('data-cascade-id') || null
                            }))()`,
                            returnByValue: true
                        });
                        await client2.close();
                        
                        const href = urlRes.result?.value?.href || '';
                        const cascadeId = urlRes.result?.value?.cascadeId || '';
                        const uuidMatch = href.match(/\/c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i) ||
                                          cascadeId.match(/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
                        if (uuidMatch) {
                            const conversationId = uuidMatch[1];
                            console.log(`[switchAgentThread] Extracted conversation ID: ${conversationId}`);
                            lastResolvedThreadId = conversationId;
                            _notifyThreadResolved(conversationId);
                            threadNameToIdCache.set(threadName, conversationId);
                        }
                    } catch (urlErr) {
                        console.log(`[switchAgentThread] Could not read URL after click: ${urlErr.message}`);
                    }
                    
                    return target.windowId || target.id;
                } else if (clickRes.result?.value === 'already-active') {
                    console.log(`[switchAgentThread] Thread "${threadName}" is already active.`);
                    return target.windowId || target.id;
                }
                console.log(`[switchAgentThread] Thread "${threadName}" not found. Result: ${clickRes.result?.value}`);
                continue;
            }
            
            // Fallback for Classic IDE:
            const openRes = await Runtime.evaluate({
                expression: driver.getSwitchThreadScript()
            });
            if (openRes.result?.value === 'no-icon') { await client.close(); continue; }
            await new Promise(r => setTimeout(r, openRes.result?.value === 'opened' ? 800 : 200));
            
            // Filter the quickpick list by typing the thread name to handle virtualization
            await Runtime.evaluate({
                expression: `(() => {
                    const input = document.querySelector('input[placeholder*="Search all"], input[placeholder="Select a conversation"], input[placeholder*="convo"]');
                    if (input) {
                        input.focus();
                        input.value = '';
                        try { document.execCommand("insertText", false, ${threadNameStr}); } catch(e) {}
                        if (!input.value) {
                            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
                            if (setter) setter.call(input, ${threadNameStr});
                            else input.value = ${threadNameStr};
                        }
                        input.dispatchEvent(new Event('input', { bubbles: true }));
                    }
                })()`
            });
            
            await new Promise(r => setTimeout(r, 600)); // Wait for filtering animation
            
            const res = await Runtime.evaluate({
                expression: driver.getSwitchThreadQuickpickScript(threadNameStr),
                awaitPromise: true,
                returnByValue: true
            });
            await client.close();
            if (res.result?.value) {
                // Step 4: Handle "Select where to open the conversation" popup
                // When selecting a thread from a different workspace, the IDE shows
                // a quickpick asking where to open it. We prefer "Open in workspace".
                await new Promise(r => setTimeout(r, 500));
                let didClickWorkspace = false;
                try {
                    const client2 = await CDP({ target: target.webSocketDebuggerUrl });
                    const { Runtime: Runtime2 } = client2;
                    await Runtime2.enable();
                    const qRes = await Runtime2.evaluate({
                        expression: `(() => {
                            const items = Array.from(document.querySelectorAll('[role="option"], .quick-input-list-entry, .monaco-list-row'));
                            const wsOption = items.find(el => {
                                const text = (el.textContent || '').toLowerCase();
                                return text.includes('open in workspace') || text.includes('workspace:');
                            });
                            const currentOption = items.find(el => {
                                const text = (el.textContent || '').toLowerCase();
                                return text.includes('open in current window') || text.includes('current window');
                            });
                            
                            const targetOption = wsOption || currentOption;
                            if (targetOption) {
                                targetOption.scrollIntoView();
                                targetOption.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window }));
                                targetOption.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window }));
                                targetOption.click();
                                return targetOption === wsOption ? 'workspace' : 'current';
                            }
                            return null;
                        })()`,
                        returnByValue: true
                    });
                    didClickWorkspace = qRes.result?.value === 'workspace';
                    await client2.close();
                } catch(_) { /* popup may not appear for same-workspace threads */ }
                
                let finalTargetId = target.id;
                let finalWsUrl = target.webSocketDebuggerUrl;

                if (didClickWorkspace && targetWorkspaceName) {
                    console.log(`[switchAgentThread] Clicked 'Open in workspace'. Waiting for new window for: ${targetWorkspaceName}`);
                    const normalize = (s) => (s || '').toLowerCase().replace(/[-_]/g, ' ');
                    const searchName = normalize(targetWorkspaceName);
                    
                    let foundNewTarget = null;
                    for (let i = 0; i < 15; i++) {
                        await new Promise(r => setTimeout(r, 1000));
                        try {
                            // Fetch raw targets without activeWorkspaceName filter bias
                            const raw = await httpGet(`http://127.0.0.1:${port}/json`);
                            const targets = JSON.parse(raw);
                            foundNewTarget = targets.find(t => 
                                (t.type === 'page' || t.type === 'webview') &&
                                t.webSocketDebuggerUrl &&
                                !t.url.includes('devtools://') &&
                                normalize(t.title).includes(searchName)
                            );
                            if (foundNewTarget) break;
                        } catch(e) {}
                    }
                    if (foundNewTarget) {
                        console.log(`[switchAgentThread] Found new window target: ${foundNewTarget.id}`);
                        finalTargetId = foundNewTarget.id;
                        finalWsUrl = foundNewTarget.webSocketDebuggerUrl;
                    }
                }

                // Step 5: Wait for the new thread's chat input to become ready.
                // Without this, the first message after switching gets lost because
                // the editor hasn't loaded yet.
                for (let waitAttempt = 0; waitAttempt < 10; waitAttempt++) {
                    await new Promise(r => setTimeout(r, 500));
                    try {
                        const client3 = await CDP({ target: finalWsUrl });
                        const { Runtime: Runtime3 } = client3;
                        await Runtime3.enable();
                        const readyCheck = await Runtime3.evaluate({
                            expression: `(() => {
                                const editors = [...document.querySelectorAll('[contenteditable="true"]')]
                                    .filter(el => !el.className.includes('xterm') && el.offsetParent !== null);
                                return editors.length > 0;
                            })()`,
                            returnByValue: true
                        });
                        await client3.close();
                        if (readyCheck.result?.value) {
                            console.log(`[switchAgentThread] Chat input ready after ${(waitAttempt + 1) * 500}ms`);
                            break;
                        }
                    } catch(_) {}
                }
                
                return finalTargetId;
            }
        } catch(e) { console.debug(`[switchAgentThread] error: ${e.message}`); }
    }
    return null;
}

async function getActiveThreadInfo(port, specificTargetId = null) {
    let threadId = null;
    let threadName = null;
    let workspaceName = null;
    let standaloneTargetResponded = false;
    const driver = DriverFactory.getDriver();

    let candidates = filterTargetsById(await resolveTargets(port, true, { specificTargetId }), specificTargetId);
    // 1. Try to get Name, Workspace, and Thread ID from the DOM
    for (const target of candidates) {
        try {
            const client = await withTimeout(CDP({ target: target.webSocketDebuggerUrl }), 2000, "CDP timeout");
            const { Runtime } = client;
            await Runtime.enable();
            const res = await withTimeout(Runtime.evaluate({
                expression: driver.getActiveThreadInfoScript(),
                awaitPromise: true,
                returnByValue: true
            }), 3000, "Evaluate timeout");
            await client.close();
            if (res.result?.value) {
                if (/127\.0\.0\.1/.test(target.url || '')) {
                    standaloneTargetResponded = true;
                }
                if (res.result.value.name && !threadName) threadName = res.result.value.name;
                if (res.result.value.threadId && !threadId) threadId = res.result.value.threadId;
                
                let wsName = res.result.value.workspace;
                if (wsName && wsName.includes(' - ')) wsName = wsName.split(' - ')[0].trim();
                if (wsName && wsName !== 'undefined' && wsName !== 'Launchpad') {
                    if (!workspaceName) workspaceName = wsName;
                }
                if (threadName) {
                    threadName = threadName.replace(/\s+-\s+Antigravity$/i, '').replace(/^Antigravity$/i, '').trim();
                    if (workspaceName && threadName.toLowerCase().endsWith(' - ' + workspaceName.toLowerCase())) {
                        threadName = threadName.slice(0, -(' - ' + workspaceName).length).trim();
                    }
                    if (!threadName || (workspaceName && threadName.toLowerCase() === workspaceName.toLowerCase())) {
                        threadName = null;
                    }
                }
                
                // Only break if we got a REAL thread name (not just workspace/title fallback)
                // If threadId was found directly from DOM, that's authoritative — break immediately
                if (threadId) break;
                if (threadName && res.result.value.nameSource !== 'document-title') break;
            }
        } catch(e) { console.debug(`[getActiveThreadInfo] target error: ${e.message}`); }
    }

    // In Standalone App, open conversations always have /c/<uuid> in the URL.
    // When on the New Conversation composer screen (/?project=...), threadId is null
    // and we must NOT fall back to matching old conversations on disk.
    if (!standaloneTargetResponded) {
        if (!threadId && threadName) {
            threadId = findConversationIdByTitle(threadName);
        }

        // 2. Fallback: Get Thread ID via file-system logs of the app (Classic IDE)
        // New IDE uses transcript.jsonl, legacy used overview.txt — check both
        // If activeWorkspaceName is set or specificTargetId provides a workspace, filter by it.
        if (!threadId) {
            try {
                const appDataName = driver.appDataName;
                const brainPath = path.join(os.homedir(), '.gemini', appDataName, 'brain');
                if (fs.existsSync(brainPath)) {
                    const dirs = fs.readdirSync(brainPath, { withFileTypes: true });
                    let latestTime = 0;
                    
                    let filterWorkspace = null;
                    if (specificTargetId) {
                        const c = candidates.find(t => t.id === specificTargetId);
                        if (c && c.title) filterWorkspace = c.title.split(' - ')[0].trim();
                    } else if (activeWorkspaceName) {
                        filterWorkspace = activeWorkspaceName;
                    }
                    
                    for (const dir of dirs) {
                        if (!dir.isDirectory()) continue;
                        const logsDir = path.join(brainPath, dir.name, '.system_generated', 'logs');
                        const transcriptPath = path.join(logsDir, 'transcript.jsonl');
                        const overviewPath = path.join(logsDir, 'overview.txt');
                        
                        let bestMtime = 0;
                        try { if (fs.existsSync(transcriptPath)) bestMtime = Math.max(bestMtime, fs.statSync(transcriptPath).mtimeMs); } catch (_) {}
                        try { if (fs.existsSync(overviewPath)) bestMtime = Math.max(bestMtime, fs.statSync(overviewPath).mtimeMs); } catch (_) {}
                        
                        if (bestMtime > latestTime) {
                            // Apply workspace filtering if required
                            let match = true;
                            if (filterWorkspace) {
                                match = false;
                                const logPath = fs.existsSync(transcriptPath) ? transcriptPath : (fs.existsSync(overviewPath) ? overviewPath : null);
                                if (logPath) {
                                    try {
                                        const stats = fs.statSync(logPath);
                                        const head = fs.readFileSync(logPath, 'utf8').substring(0, 8000);
                                        
                                        let foundInUserInfo = false;
                                        const userInfoMatch = head.match(/<user_information>([\s\S]*?)<\/user_information>/);
                                        if (userInfoMatch) {
                                            const userInfo = userInfoMatch[1];
                                            // Match format: /path/to/workspace -> workspaceName
                                            foundInUserInfo = userInfo.includes(`/${filterWorkspace} ->`) || 
                                                              userInfo.includes(`\\\\${filterWorkspace} ->`) ||
                                                              userInfo.includes(`/${filterWorkspace}`) ||
                                                              userInfo.includes(`-> ${filterWorkspace}`);
                                        }

                                        if (foundInUserInfo) {
                                            match = true;
                                        } else {
                                            // Allow extremely recent new threads (modified within last 90 seconds, size under 8KB)
                                            // since new threads won't contain workspace path references yet in their first user step.
                                            const ageMs = Date.now() - stats.mtimeMs;
                                            if (ageMs < 90000 && stats.size < 8000) {
                                                match = true;
                                            }
                                        }
                                    } catch (_) {}
                                }
                            }
                            
                            if (match) {
                                latestTime = bestMtime;
                                threadId = dir.name;
                            }
                        }
                    }
                }
            } catch(e) { console.debug(`[getActiveThreadInfo] fallback error: ${e.message}`); }
        }
    }

    if (!workspaceName && activeWorkspaceName) {
        workspaceName = activeWorkspaceName;
    }

    if (threadId || workspaceName) {
        return { id: threadId, name: threadName, workspace: workspaceName };
    }
    return null;
}

async function getActiveThreadId(port, specificTargetId = null) {
    const info = await getActiveThreadInfo(port, specificTargetId);
    return info ? info.id : null;
}
async function isAgentWorking(port, specificTargetId = null) {
    let candidates = filterTargetsById(await resolveTargets(port, true, { specificTargetId }), specificTargetId);
    for (const target of candidates) {
        try {
            const client = await withTimeout(CDP({ target: target.webSocketDebuggerUrl }), 2000, "CDP timeout");
            const { Runtime } = client;
            await Runtime.enable();
            const check = await withTimeout(Runtime.evaluate({
                expression: `
                    ${DriverFactory.getDriver().getLocatorsScript()}
                    (function() {
                        const container = document.querySelector('.antigravity-agent-side-panel, .modal, [role="dialog"], .interactive-session') || document;
                        const isModal = !!container.querySelector('textarea[placeholder*="Other" i], textarea[placeholder*="answer" i], input[type="radio"], input[type="checkbox"], [role="radio"], [role="checkbox"], select, [data-testid="interactive-modal"]');

                        const isGenerating = !!AG_UI.getStopButton();
                        const editor = AG_UI.getChatInput();
                        const isInputDisabled = editor ? (editor.getAttribute('contenteditable') === 'false' || editor.disabled) : false;
                        const isSpinning = AG_UI.isLoading();
                        
                        const aaActive = !!window.__AA_BOT_OBSERVER_ACTIVE && !window.__AA_BOT_PAUSED;
                        let hasPendingButton = false;
                        if (aaActive) {
                            const texts = ['run', 'accept', 'allow', 'continue', 'retry', 'çalıştır', 'kabul et', 'izin ver', 'devam et', 'yeniden dene'];
                            const btns = Array.from(document.querySelectorAll('button')).filter(b => b.offsetParent !== null);
                            hasPendingButton = btns.some(b => {
                                const t = (b.textContent||'').trim().toLowerCase();
                                return texts.some(x => t === x || t.startsWith(x + ' ') || (t.startsWith(x) && t.length <= x.length + 8));
                            });
                        }
                        
                        return isGenerating || (!isModal && isInputDisabled) || isSpinning || hasPendingButton;
                    })()
                `,
                returnByValue: true
            }), 3000, "Evaluate timeout");
            await client.close();
            if (check && check.result && check.result.value !== undefined) {
                return check.result.value;
            }
        } catch(e) { console.debug(`[isAgentWorking] target error: ${e.message}`); }
    }
    return false;
}

let lastKnownModel = null;

async function getCurrentModel(port) {
    const candidates = await resolveTargets(port, true);
    for (const target of candidates) {
        try {
            const client = await CDP({ target: target.webSocketDebuggerUrl });
            const { Runtime } = client;
            await Runtime.enable();
            const check = await Runtime.evaluate({
                expression: `
                    ${DriverFactory.getDriver().getLocatorsScript()}
                    (function() {
                        const btn = AG_UI.getModelSelectorButton();
                        if (btn) {
                            const label = btn.getAttribute('aria-label') || '';
                            const current = label.match(/(?:current|当前)[：:]\\s*(.+)$/i);
                            if (current && current[1]) return current[1].trim();
                            const leafSpans = Array.from(btn.querySelectorAll('span'))
                                .filter(s => s.children.length === 0)
                                .map(s => (s.textContent || '').trim())
                                .filter(t => t && !/^(new|beta|notice|unavailable)$/i.test(t));
                            if (leafSpans.length >= 2) {
                                const lastSpan = leafSpans[leafSpans.length - 1];
                                if (lastSpan.length <= 24) {
                                    return leafSpans.slice(0, -1).join(' ') + ' (' + lastSpan + ')';
                                }
                            }
                            const txt = btn.textContent.trim();
                            if (txt) return txt;
                        }
                        return null;
                    })()
                `, returnByValue: true
            });
            await client.close();
            if (check?.result?.value) {
                lastKnownModel = check.result.value;
                return check.result.value;
            }
        } catch(e) {}
    }
    return lastKnownModel || null;
}

let lastKnownPermissionMode = null;

function normalizePermissionMode(rawText) {
    const txt = (rawText || '').trim();
    if (!txt) return null;
    if (/turbo/i.test(txt)) {
        return { id: 'turbo', label: 'Turbo', shortLabel: '🚀 Turbo' };
    }
    if (/auto/i.test(txt)) {
        return { id: 'auto', label: 'Auto (Preview)', shortLabel: '⚡ Auto' };
    }
    if (/request\s*review|review/i.test(txt)) {
        return { id: 'request_review', label: 'Request Review', shortLabel: '🔒 Review' };
    }
    if (/default/i.test(txt)) {
        return { id: 'default', label: 'Default', shortLabel: '🛡️ Default' };
    }
    return { id: txt.toLowerCase().replace(/\s+/g, '_'), label: txt, shortLabel: `⚙️ ${txt}` };
}

async function getCurrentPermissionMode(port) {
    const candidates = await resolveTargets(port, true);
    for (const target of candidates) {
        try {
            const client = await withTimeout(CDP({ target: target.webSocketDebuggerUrl }), 2000, "CDP timeout");
            const { Runtime } = client;
            await Runtime.enable();
            const check = await withTimeout(Runtime.evaluate({
                expression: `(function() {
                    const btn = document.querySelector('[data-testid="permissions-selector-trigger"]');
                    if (!btn) return null;
                    return (btn.textContent || '').trim() || null;
                })()`,
                returnByValue: true
            }), 2500, "Evaluate timeout");
            await client.close();
            if (check?.result?.value) {
                const parsed = normalizePermissionMode(check.result.value);
                if (parsed) {
                    lastKnownPermissionMode = parsed;
                    return parsed;
                }
            }
        } catch (e) {}
    }
    return lastKnownPermissionMode || null;
}

async function selectPermissionMode(port, modeInput) {
    const raw = (modeInput || '').trim().toLowerCase();
    let modeKey = 'default';
    if (raw === 'turbo' || raw.includes('turbo')) modeKey = 'turbo';
    else if (raw === 'auto' || raw.includes('auto')) modeKey = 'auto';
    else if (raw === 'request_review' || raw === 'review' || raw.includes('review')) modeKey = 'request_review';
    else if (raw === 'default' || raw.includes('default')) modeKey = 'default';
    else return { ok: false, reason: 'invalid_mode' };

    const candidates = await resolveTargets(port, true);
    for (const target of candidates) {
        let client;
        try {
            client = await withTimeout(CDP({ target: target.webSocketDebuggerUrl }), 2500, "CDP timeout");
            const { Runtime } = client;
            await Runtime.enable();
            const res = await withTimeout(Runtime.evaluate({
                expression: `(async () => {
                    const btn = document.querySelector('[data-testid="permissions-selector-trigger"]');
                    if (!btn) return { ok: false, reason: 'no_trigger' };
                    if (btn.getAttribute('aria-expanded') !== 'true') {
                        btn.click();
                        await new Promise(r => setTimeout(r, 200));
                    }
                    const opt = document.querySelector('[data-testid="permissions-preset-option-' + ${JSON.stringify(modeKey)} + '"]');
                    if (!opt) return { ok: false, reason: 'no_option_' + ${JSON.stringify(modeKey)} };
                    opt.click();
                    await new Promise(r => setTimeout(r, 200));
                    return { ok: true, current: (btn.textContent || '').trim() };
                })()`,
                awaitPromise: true,
                returnByValue: true
            }), 4000, "Evaluate timeout");
            await client.close();
            const val = res?.result?.value;
            if (val && val.ok) {
                const parsed = normalizePermissionMode(val.current) || normalizePermissionMode(modeKey);
                if (parsed) lastKnownPermissionMode = parsed;
                return { ok: true, mode: parsed };
            }
        } catch (e) {
            try { if (client) await client.close(); } catch (_) {}
        }
    }
    return { ok: false, reason: 'target_not_found' };
}

async function switchStandaloneWorkspace(port, wsName, wsPath = null) {
    if (!wsName) return false;
    const candidates = await resolveTargets(port, true);
    const targetFolder = wsPath || (wsName.startsWith('/') ? wsName : null);
    for (const target of candidates) {
        try {
            const client = await CDP({ target: target.webSocketDebuggerUrl });
            const { Runtime, Page } = client;
            await Runtime.enable();
            await Page.enable();
            
            const rawTargetStr = JSON.stringify(wsName);
            const targetFolderStr = JSON.stringify(targetFolder);
            const clickRes = await Runtime.evaluate({
                expression: `(async () => {
                    const rawTarget = ${rawTargetStr};
                    const targetFolder = ${targetFolderStr};
                    const normalize = s => (s || '').toLowerCase().replace(/[^\\p{L}\\p{N}]/gu, '');
                    const targetNorm = normalize(rawTarget);
                    const baseNorm = normalize(rawTarget.split('/').filter(Boolean).pop() || rawTarget);

                    const isMatch = (text) => {
                        if (!text) return false;
                        const norm = normalize(text.trim().replace(/\\s+\\d+$/, ''));
                        return norm && (norm === targetNorm || norm === baseNorm || norm.includes(targetNorm) || targetNorm.includes(norm) || norm.includes(baseNorm) || baseNorm.includes(norm));
                    };

                    const findAndClickProjectInSidebar = (projectId = null) => {
                        if (projectId) {
                            const byId = document.querySelector('a[href*="project=' + projectId + '"], a[href*="section=' + projectId + '"]');
                            if (byId) {
                                byId.click();
                                return true;
                            }
                        }
                        const headers = Array.from(document.querySelectorAll('button[data-testid="project-header"], [data-project-card="true"], button[class*="headerbtn"]'));
                        for (const h of headers) {
                            const label = h.getAttribute('data-project-label') || h.textContent;
                            if (isMatch(label)) {
                                const container = h.closest('.group\\\\/header') || h.parentElement?.parentElement || h.parentElement;
                                const newConvBtn = container ? container.querySelector('a[aria-label*="New Conversation" i], a[href*="project="], a[href*="section="]') : null;
                                if (newConvBtn) {
                                    newConvBtn.click();
                                    return true;
                                }
                            }
                        }
                        return false;
                    };

                    const scrollAndClickInSidebar = async (projectId = null) => {
                        if (findAndClickProjectInSidebar(projectId)) {
                            await new Promise(r => setTimeout(r, 400));
                            return true;
                        }

                        const scrollEl = document.querySelector(".relative.w-full.h-full.overflow-y-auto.overscroll-none.px-2") ||
                                         Array.from(document.querySelectorAll("*")).find(el => {
                                             const s = window.getComputedStyle(el);
                                             return (s.overflowY === "auto" || s.overflowY === "scroll") && el.scrollHeight > el.clientHeight;
                                         });

                        if (scrollEl) {
                            const origScroll = scrollEl.scrollTop;
                            const totalHeight = scrollEl.scrollHeight || 0;
                            const step = Math.max(250, Math.floor((scrollEl.clientHeight || 0) * 0.85));

                            scrollEl.scrollTop = 0;
                            await new Promise(r => setTimeout(r, 60));

                            for (let pos = 0; pos <= totalHeight + step; pos += step) {
                                if (pos > 0) {
                                    scrollEl.scrollTop = pos;
                                    await new Promise(r => setTimeout(r, 60));
                                }

                                if (findAndClickProjectInSidebar(projectId)) {
                                    scrollEl.scrollTop = origScroll;
                                    await new Promise(r => setTimeout(r, 400));
                                    return true;
                                }
                            }
                            scrollEl.scrollTop = origScroll;
                        }
                        return false;
                    };

                    // Strategy 1: Sidebar Virtualized List (Header -> New Conversation in Project)
                    try {
                        if (await scrollAndClickInSidebar()) return true;
                    } catch (e) {}

                    // Strategy 2: Standalone 2.23+ projectManagementService lookup / auto-registration
                    try {
                        const root = document.getElementById('root');
                        const key = root ? Object.keys(root).find(k => k.startsWith('__reactContainer$') || k.startsWith('__reactFiber$')) : null;
                        let pms = null;
                        let router = null;
                        if (key && root[key]) {
                            const q = [root[key]];
                            let visited = 0;
                            while (q.length > 0 && visited++ < 800) {
                                const n = q.shift();
                                if (!n) continue;
                                const p = n.memoizedProps;
                                if (!pms && p?.value?.core?.projectManagementService) {
                                    pms = p.value.core.projectManagementService;
                                }
                                if (!router && p?.value && typeof p.value.buildAndCommitLocation === 'function' && typeof p.value.navigate === 'function') {
                                    router = p.value;
                                }
                                if (pms && router) break;
                                if (n.child) q.push(n.child);
                                if (n.sibling) q.push(n.sibling);
                            }
                        }

                        if (pms && pms.projectsStateProvider) {
                            const state = pms.projectsStateProvider.getState() || [];
                            const targetUri = targetFolder ? (targetFolder.startsWith('file://') ? targetFolder : ('file://' + targetFolder)) : null;
                            let entry = state.find(x => {
                                const p = x.project;
                                if (!p) return false;
                                if (isMatch(p.name)) return true;
                                if (targetUri) {
                                    const res = p.projectResources?.resources || [];
                                    return res.some(r => r.type?.value === targetUri || r.type?.value?.folderUri === targetUri);
                                }
                                return false;
                            });

                            let projectId = entry?.project?.id || null;
                            if (entry?.project?.archived && typeof pms.updateProject === 'function') {
                                try { await pms.updateProject({ ...entry.project, archived: false }); } catch (_) {}
                            }

                            if (!projectId && targetUri && typeof pms.createProject === 'function') {
                                const template = state.find(x => x.project?.projectResources?.resources?.[0]?.type?.case === 'folderUri')?.project ||
                                                 state.find(x => x.project)?.project || {};
                                projectId = (typeof crypto !== 'undefined' && crypto.randomUUID)
                                    ? crypto.randomUUID()
                                    : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
                                        const r = Math.random() * 16 | 0;
                                        return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
                                    });
                                const newProj = {
                                    $typeName: 'exa.project_pb.Project',
                                    ...JSON.parse(JSON.stringify(template)),
                                    id: projectId,
                                    name: rawTarget,
                                    archived: false,
                                    backendType: 0,
                                    isWorkspaceOnly: false,
                                    projectResources: {
                                        $typeName: 'exa.project_pb.Resources',
                                        resources: [{
                                            $typeName: 'exa.project_pb.Resource',
                                            type: {
                                                case: 'folderUri',
                                                value: targetUri
                                            }
                                        }]
                                    }
                                };
                                await pms.createProject(newProj);
                                await new Promise(r => setTimeout(r, 400));
                            }

                            if (projectId) {
                                if (await scrollAndClickInSidebar(projectId)) return true;
                                if (router && typeof router.navigate === 'function') {
                                    await router.navigate({ to: '/', search: { project: projectId } });
                                    await new Promise(r => setTimeout(r, 400));
                                    return true;
                                }
                                window.location.href = window.location.origin + '/?project=' + encodeURIComponent(projectId);
                                await new Promise(r => setTimeout(r, 600));
                                return true;
                            }
                        }
                    } catch (e) {}

                    // Strategy 3: Top Project Pill Menu (when on new conversation root screen)
                    try {
                        const pillBtn = Array.from(document.querySelectorAll('button[data-testid*="project-selector"], button[aria-label*="Select project" i]'))[0] ||
                                        Array.from(document.querySelectorAll('button')).find(b => 
                                            b.className && typeof b.className === 'string' && b.className.includes('rounded-full') &&
                                            b.parentElement?.querySelector('button[aria-label*="context" i], button[aria-label*="model" i], [data-testid*="model-selector"]') &&
                                            !b.closest('[data-testid="agent-input-box"]')
                                        );

                        if (pillBtn) {
                            pillBtn.click();
                            await new Promise(r => setTimeout(r, 350));

                            const menu = document.querySelector('[role="menu"], [data-base-ui-focusable]');
                            if (menu) {
                                const items = Array.from(menu.querySelectorAll('[role="menuitem"], div[data-base-ui-focusable], div.cursor-pointer, .main-row-trigger'));
                                const match = items.find(i => isMatch(i.textContent));

                                if (match) {
                                    match.click();
                                    await new Promise(r => setTimeout(r, 400));
                                    return true;
                                }
                                const esc = new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true });
                                document.activeElement?.dispatchEvent(esc);
                                document.dispatchEvent(esc);
                                await new Promise(r => setTimeout(r, 150));
                            }
                        }
                    } catch (e) {}

                    return false;
                })()`,
                awaitPromise: true,
                returnByValue: true
            });
            
            if (clickRes.result?.value) {
                activeWorkspaceName = wsName;
                await client.close();
                console.log(`[switchStandaloneWorkspace] Successfully switched workspace for: ${wsName}`);
                return true;
            }

            // Strategy 4: Legacy URL Navigation via ?ws=
            if (targetFolder) {
                const evalRes = await Runtime.evaluate({ expression: "window.location.origin", returnByValue: true });
                const origin = evalRes.result?.value;
                if (origin) {
                    const targetUrl = `${origin}/?ws=${encodeURIComponent(targetFolder)}`;
                    console.log(`[switchStandaloneWorkspace] Registering/navigating project in Standalone App: ${targetUrl}`);
                    await Page.navigate({ url: targetUrl });
                    await new Promise(r => setTimeout(r, 1500));
                    activeWorkspaceName = wsName;
                    await client.close();
                    return true;
                }
            }

            await client.close();
        } catch (e) {
            console.debug(`[switchStandaloneWorkspace] Error focusing workspace ${wsName}: ${e.message}`);
        }
    }
    return false;
}

async function listStandaloneWorkspaces(port) {
    const candidates = await resolveTargets(port, true);
    for (const target of candidates) {
        try {
            const client = await CDP({ target: target.webSocketDebuggerUrl });
            const { Runtime } = client;
            await Runtime.enable();
            const res = await Runtime.evaluate({
                expression: `(async () => {
                    const scrollEl = document.querySelector(".relative.w-full.h-full.overflow-y-auto.overscroll-none.px-2") ||
                                     Array.from(document.querySelectorAll("*")).find(el => {
                                         const s = window.getComputedStyle(el);
                                         return (s.overflowY === "auto" || s.overflowY === "scroll") && el.scrollHeight > el.clientHeight;
                                     });
                    const totalHeight = scrollEl ? scrollEl.scrollHeight : 0;
                    const step = 250;
                    const origScroll = scrollEl ? scrollEl.scrollTop : 0;
                    const allProjects = new Set();

                    if (scrollEl) {
                        scrollEl.scrollTop = 0;
                        await new Promise(r => setTimeout(r, 60));
                    }

                    for (let pos = 0; pos <= totalHeight + step; pos += step) {
                        if (scrollEl && pos > 0) {
                            scrollEl.scrollTop = pos;
                            await new Promise(r => setTimeout(r, 50));
                        }
                        const headers = Array.from(document.querySelectorAll("button")).filter(b => (b.className || "").includes("headerbtn"));
                        headers.forEach(h => {
                            const name = h.textContent.trim().replace(/\\s+\\d+$/, "");
                            if (name && !allProjects.has(name)) {
                                allProjects.add(name);
                            }
                        });
                    }

                    if (scrollEl) scrollEl.scrollTop = origScroll;
                    return Array.from(allProjects);
                })()`,
                awaitPromise: true,
                returnByValue: true
            });
            await client.close();
            if (Array.isArray(res.result?.value) && res.result.value.length > 0) {
                return res.result.value;
            }
        } catch (e) {}
    }
    return [];
}

/**
 * Click an artifact feedback button (Proceed/Cancel) in the IDE via CDP.
 * Searches for buttons in the chat panel that match the given label text.
 * 
 * @param {string} buttonLabel - The button text to find (e.g., 'Proceed', 'Cancel')
 * @param {number} port - CDP debugging port
 * @param {string|null} specificTargetId - Optional specific target window
 * @returns {Promise<boolean>} true if the button was found and clicked
 */
async function clickArtifactButton(buttonLabel, port, specificTargetId = null) {
    const candidates = await resolveTargets(port, true, { specificTargetId: specificTargetId || preferredTargetId });
    let targets = filterTargetsById(candidates, specificTargetId || preferredTargetId);

    const labelLower = buttonLabel.toLowerCase();

    for (const target of targets) {
        let client;
        try {
            client = await withTimeout(CDP({ target: target.webSocketDebuggerUrl }), 3000, "CDP connect timeout");
            const { Runtime } = client;
            await Runtime.enable();

            const result = await withTimeout(Runtime.evaluate({
                expression: `
                    (function() {
                        // Search for the artifact feedback button by its text content
                        var label = ${JSON.stringify(labelLower)};
                        var allButtons = Array.from(document.querySelectorAll('button'));
                        
                        // Also search inside shadow roots
                        document.querySelectorAll('*').forEach(function(el) {
                            if (el.shadowRoot) {
                                allButtons.push.apply(allButtons, Array.from(el.shadowRoot.querySelectorAll('button')));
                            }
                        });
                        
                        // Find buttons matching the label
                        var candidates = allButtons.filter(function(btn) {
                            var text = (btn.textContent || '').trim().toLowerCase();
                            return text === label || text.startsWith(label);
                        });
                        
                        if (candidates.length === 0) {
                            return { found: false, error: 'No button found with text: ' + label };
                        }
                        
                        // Prefer the LAST matching button (most recent artifact)
                        var btn = candidates[candidates.length - 1];
                        
                        // Check if button is actually clickable
                        if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') {
                            return { found: true, clicked: false, error: 'Button is disabled' };
                        }
                        
                        btn.click();
                        try {
                            btn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window }));
                            btn.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window }));
                        } catch(e) {}
                        
                        return { found: true, clicked: true, text: btn.textContent.trim() };
                    })()
                `,
                returnByValue: true
            }), 8000, "clickArtifactButton timeout");

            await client.close();

            const val = result?.result?.value;
            if (val && val.clicked) {
                console.log(`[clickArtifactButton] Clicked "${val.text}" in target ${target.id.substring(0, 8)}`);
                return true;
            }
            if (val && val.found && !val.clicked) {
                console.log(`[clickArtifactButton] Button found but not clickable: ${val.error}`);
            }
        } catch (e) {
            try { if (client) await client.close(); } catch (_) {}
            console.log(`[clickArtifactButton] Error in target ${target.id?.substring(0, 8)}: ${e.message}`);
        }
    }

    throw new Error(`Could not find or click "${buttonLabel}" button in any IDE target`);
}

// Announcement/tip cards and first-run panels pile up after every app update and
// block clicks. Sweep them on all app windows (see AG_UI.dismissTipCards).
async function dismissPopups(port, specificTargetId = null) {
    let total = 0;
    let candidates = [];
    try { candidates = filterTargetsById(await resolveTargets(port, true, { specificTargetId }), specificTargetId); } catch (_) { return 0; }
    const script = DriverFactory.getDriver().getLocatorsScript();
    for (const t of candidates) {
        if (!/127\.0\.0\.1/.test(t.url || '')) continue;
        try {
            const client = await CDP({ target: t.webSocketDebuggerUrl });
            const r = await client.Runtime.evaluate({
                expression: `(() => { ${script}; try { AG_UI.dismissConsentModals && AG_UI.dismissConsentModals(); } catch (_) {} return AG_UI.dismissTipCards ? AG_UI.dismissTipCards() : 0; })()`,
                returnByValue: true,
            });
            total += Number(r.result && r.result.value) || 0;
            await client.close();
        } catch (_) { /* window busy or gone */ }
    }
    return total;
}

module.exports = {
    dismissPopups,
    PENDING_ACTION_TEXTS,
    SUBMIT_ACTION_TEXTS,
    getSelectableSlashCommandForTarget,
    findConversationIdByTitle,
    isAgentWorking,
    getFullLatestResponse,
    snapshotChatState,
    captureAgentScreenshot,
    captureFullIDEScreenshot,
    waitForAgentResponse,
    sendViaCDP,
    verifyChatMessageSent,
    clickArtifactButton,
    triggerNewChat,
    triggerModelMenu,
    getAvailableModels,
    selectModel,
    getCurrentModel,
    getCurrentPermissionMode,
    selectPermissionMode,
    stopAgent,
    getQuota,
    getQuotaStructured,
    filterTargetsById,
    resolveTargets,
    listWindows,
    setPreferredWindow,
    getPreferredWindow,
    getPreferredTargetId,
    getCachedWindows,
    closeWindow,
    closeAllEditors,
    listAgentThreads,
    switchAgentThread,
    renameAgentThread,
    setAgentThreadPinned,
    get CHAT_EXTRACT_EXPR() { return getChatExtractExpr(); },
    getChatExtractExpr,
    getActiveThreadId,
    getActiveThreadInfo,
    setActiveWorkspace,
    switchStandaloneWorkspace,
    listStandaloneWorkspaces,
    getLastResolvedThreadId, setLastResolvedThreadId,
    setOnThreadResolved
};

async function renameAgentThread(port, targetThreadId = null, newTitle = '', specificTargetId = null) {
    const cleanTitle = String(newTitle || '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
    if (!cleanTitle) return { ok: false, reason: 'empty_title' };

    const candidates = filterTargetsById(await resolveTargets(port, true, { specificTargetId: specificTargetId || preferredTargetId }), specificTargetId || preferredTargetId);
    for (const target of candidates) {
        let client;
        try {
            client = await CDP({ target: target.webSocketDebuggerUrl });
            const { Runtime } = client;
            await Runtime.enable();

            const evalRes = await Runtime.evaluate({
                expression: `(async () => {
                    try {
                        const requestedId = ${JSON.stringify(targetThreadId || null)};
                        const cleanTitle = ${JSON.stringify(cleanTitle)};
                        const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

                        const root = document.getElementById("root");
                        const fk = root && Object.keys(root).find(k => k.startsWith("__reactContainer") || k.startsWith("__reactFiber"));
                        let ctxVal = null, agentSvc = null, reduxStore = null;
                        const seen = new Set();
                        const q = [root && fk ? root[fk] : null];
                        let steps = 0;
                        while (q.length && steps++ < 8000) {
                            const n = q.shift();
                            if (!n || seen.has(n)) continue;
                            seen.add(n);
                            const v = n.memoizedProps && n.memoizedProps.value;
                            if (v && typeof v === "object") {
                                if (v.core && !ctxVal) ctxVal = v;
                                if (typeof v.updateConversationAnnotations === "function" && !agentSvc) agentSvc = v;
                                if (v.store && typeof v.store.getState === "function" && !reduxStore) reduxStore = v.store;
                            }
                            if (n.child) q.push(n.child);
                            if (n.sibling) q.push(n.sibling);
                        }

                        const st = reduxStore ? reduxStore.getState() : null;
                        const activeCascadeId = (() => {
                            const um = (window.location.href || "").match(/\\/c\\/([0-9a-f-]{36})/i);
                            if (um && uuidRe.test(um[1])) return um[1];
                            const sel = document.querySelector('[data-testid="conversation-row-sidebar"][data-selected="true"]')?.getAttribute("data-cascade-id");
                            if (sel && uuidRe.test(sel)) return sel;
                            const stId = st?.conversation?.convoState?.cascadeId;
                            if (stId && uuidRe.test(stId)) return stId;
                            return null;
                        })();

                        const cascadeId = (requestedId && uuidRe.test(requestedId)) ? requestedId : activeCascadeId;
                        if (!cascadeId) {
                            return { ok: false, reason: "no_active_thread" };
                        }

                        const existingSummary = st?.trajectorySummaries?.summaries?.[cascadeId] || null;
                        const oldTitle = (existingSummary?.annotations?.title || existingSummary?.summary || "").trim() || null;

                        // 1. If renaming the currently active conversation and titlebar breadcrumb exposes onRename, call it directly
                        if (cascadeId === activeCascadeId) {
                            const crumbs = Array.from(document.querySelectorAll('[data-testid="breadcrumb-segment"]'));
                            const lastCrumb = crumbs[crumbs.length - 1];
                            const cfk = lastCrumb && Object.keys(lastCrumb).find(k => k.startsWith("__reactFiber"));
                            let cf = cfk ? lastCrumb[cfk] : null;
                            for (let i = 0; cf && i < 15; i++, cf = cf.return) {
                                if (cf.memoizedProps && typeof cf.memoizedProps.onRename === "function") {
                                    await cf.memoizedProps.onRename(cleanTitle);
                                    return { ok: true, method: "breadcrumb_onRename", threadId: cascadeId, oldTitle, newTitle: cleanTitle };
                                }
                            }
                        }

                        // 2. Direct gRPC / agentService annotation update (works for ANY conversation, active or off-screen)
                        const ann = existingSummary?.annotations
                            ? { ...existingSummary.annotations, title: cleanTitle }
                            : {
                                $typeName: "exa.jetski_cortex_pb.ConversationAnnotations",
                                tags: [],
                                cls: [],
                                sideQuestionCascadeIds: [],
                                sideQuestionTitles: {},
                                title: cleanTitle,
                            };

                        if (agentSvc && typeof agentSvc.updateConversationAnnotations === "function") {
                            await agentSvc.updateConversationAnnotations([cascadeId], ann, true);
                            if (reduxStore && typeof reduxStore.dispatch === "function") {
                                try {
                                    reduxStore.dispatch({
                                        type: "trajectorySummaries/applyOptimisticAnnotation",
                                        payload: { cascadeId, annotations: { title: cleanTitle } },
                                    });
                                } catch (_) {}
                            }
                            return { ok: true, method: "agentService", threadId: cascadeId, oldTitle, newTitle: cleanTitle };
                        }

                        const ls = ctxVal?.core?.projectManagementService?.lsClient;
                        if (ls && typeof ls.updateConversationAnnotations === "function") {
                            await ls.updateConversationAnnotations({
                                cascadeIds: [cascadeId],
                                annotations: ann,
                                mergeAnnotations: true,
                            });
                            if (reduxStore && typeof reduxStore.dispatch === "function") {
                                try {
                                    reduxStore.dispatch({
                                        type: "trajectorySummaries/applyOptimisticAnnotation",
                                        payload: { cascadeId, annotations: { title: cleanTitle } },
                                    });
                                } catch (_) {}
                            }
                            return { ok: true, method: "lsClient", threadId: cascadeId, oldTitle, newTitle: cleanTitle };
                        }

                        return { ok: false, reason: "unsupported_target" };
                    } catch (err) {
                        return { ok: false, reason: err.message || String(err) };
                    }
                })()`,
                awaitPromise: true,
                returnByValue: true,
            });

            await client.close();
            const val = evalRes && evalRes.result && evalRes.result.value;
            if (val && val.ok) {
                threadNameToIdCache.set(cleanTitle, val.threadId);
                return val;
            }
            if (val && val.reason && val.reason !== 'unsupported_target') {
                return val;
            }
        } catch (_) {
            try { if (client) await client.close(); } catch (__) {}
        }
    }

    return { ok: false, reason: 'window_not_found' };
}

async function setAgentThreadPinned(port, targetThreadId = null, pinned = null, specificTargetId = null) {
    const candidates = filterTargetsById(await resolveTargets(port, true, { specificTargetId: specificTargetId || preferredTargetId }), specificTargetId || preferredTargetId);
    for (const target of candidates) {
        let client;
        try {
            client = await CDP({ target: target.webSocketDebuggerUrl });
            const { Runtime } = client;
            await Runtime.enable();

            const evalRes = await Runtime.evaluate({
                expression: `(async () => {
                    try {
                        const requestedId = ${JSON.stringify(targetThreadId || null)};
                        const requestedPinned = ${JSON.stringify(typeof pinned === 'boolean' ? pinned : null)};
                        const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

                        const root = document.getElementById("root");
                        const fk = root && Object.keys(root).find(k => k.startsWith("__reactContainer") || k.startsWith("__reactFiber"));
                        let ctxVal = null, agentSvc = null, reduxStore = null;
                        const seen = new Set();
                        const q = [root && fk ? root[fk] : null];
                        let steps = 0;
                        while (q.length && steps++ < 8000) {
                            const n = q.shift();
                            if (!n || seen.has(n)) continue;
                            seen.add(n);
                            const v = n.memoizedProps && n.memoizedProps.value;
                            if (v && typeof v === "object") {
                                if (v.core && !ctxVal) ctxVal = v;
                                if (typeof v.updateConversationAnnotations === "function" && !agentSvc) agentSvc = v;
                                if (v.store && typeof v.store.getState === "function" && !reduxStore) reduxStore = v.store;
                            }
                            if (n.child) q.push(n.child);
                            if (n.sibling) q.push(n.sibling);
                        }

                        const st = reduxStore ? reduxStore.getState() : null;
                        const activeCascadeId = (() => {
                            const um = (window.location.href || "").match(/\\/c\\/([0-9a-f-]{36})/i);
                            if (um && uuidRe.test(um[1])) return um[1];
                            const sel = document.querySelector('[data-testid="conversation-row-sidebar"][data-selected="true"]')?.getAttribute("data-cascade-id");
                            if (sel && uuidRe.test(sel)) return sel;
                            const stId = st?.conversation?.convoState?.cascadeId;
                            if (stId && uuidRe.test(stId)) return stId;
                            return null;
                        })();

                        const cascadeId = (requestedId && uuidRe.test(requestedId)) ? requestedId : activeCascadeId;
                        if (!cascadeId) {
                            return { ok: false, reason: "no_active_thread" };
                        }

                        const existingSummary = st?.trajectorySummaries?.summaries?.[cascadeId] || null;
                        const currentPinned = Boolean(existingSummary?.annotations?.pinned);
                        const nextPinned = typeof requestedPinned === "boolean" ? requestedPinned : !currentPinned;
                        const title = (existingSummary?.annotations?.title || existingSummary?.summary || "").trim() || "Untitled Conversation";

                        const patch = (nextPinned && existingSummary?.annotations?.conversationGroupId)
                            ? { pinned: true, conversationGroupId: "" }
                            : { pinned: nextPinned };

                        const ann = existingSummary?.annotations
                            ? { ...existingSummary.annotations, ...patch }
                            : {
                                $typeName: "exa.jetski_cortex_pb.ConversationAnnotations",
                                tags: [],
                                cls: [],
                                sideQuestionCascadeIds: [],
                                sideQuestionTitles: {},
                                ...patch,
                            };

                        if (agentSvc && typeof agentSvc.updateConversationAnnotations === "function") {
                            await agentSvc.updateConversationAnnotations([cascadeId], ann, true);
                            if (reduxStore && typeof reduxStore.dispatch === "function") {
                                try {
                                    reduxStore.dispatch({
                                        type: "trajectorySummaries/applyOptimisticAnnotation",
                                        payload: { cascadeId, annotations: patch },
                                    });
                                } catch (_) {}
                            }
                            return { ok: true, method: "agentService", threadId: cascadeId, pinned: nextPinned, title };
                        }

                        const ls = ctxVal?.core?.projectManagementService?.lsClient;
                        if (ls && typeof ls.updateConversationAnnotations === "function") {
                            await ls.updateConversationAnnotations({
                                cascadeIds: [cascadeId],
                                annotations: ann,
                                mergeAnnotations: true,
                            });
                            if (reduxStore && typeof reduxStore.dispatch === "function") {
                                try {
                                    reduxStore.dispatch({
                                        type: "trajectorySummaries/applyOptimisticAnnotation",
                                        payload: { cascadeId, annotations: patch },
                                    });
                                } catch (_) {}
                            }
                            return { ok: true, method: "lsClient", threadId: cascadeId, pinned: nextPinned, title };
                        }

                        return { ok: false, reason: "unsupported_target" };
                    } catch (err) {
                        return { ok: false, reason: err.message || String(err) };
                    }
                })()`,
                awaitPromise: true,
                returnByValue: true,
            });

            await client.close();
            const val = evalRes && evalRes.result && evalRes.result.value;
            if (val && val.ok) return val;
            if (val && val.reason && val.reason !== 'unsupported_target') return val;
        } catch (_) {
            try { if (client) await client.close(); } catch (__) {}
        }
    }

    return { ok: false, reason: 'window_not_found' };
}

async function captureFullIDEScreenshot(port) {
    const candidates = await resolveTargets(port, false);

    for (const target of candidates) {
        try {
            const client = await CDP({ target: target.webSocketDebuggerUrl });
            const { Page } = client;
            await Page.enable();

            const screenshotResult = await Page.captureScreenshot({
                format: 'jpeg',
                quality: 80
            });
            await client.close();
            if (screenshotResult && screenshotResult.data) {
                return Buffer.from(screenshotResult.data, 'base64');
            }
        } catch(e) {}
    }
    throw new Error("Could not capture full screenshot via CDP");
}

async function getAvailableModels(port) {
    const candidates = await resolveTargets(port, true);

    for (const target of candidates) {
        try {
            const client = await CDP({ target: target.webSocketDebuggerUrl });
            const { Runtime, Input } = client;
            await Runtime.enable();

            // Step 1: Check if panel is already open or click trigger button
            const openRes = await Runtime.evaluate({
                expression: `
                    ${DriverFactory.getDriver().getLocatorsScript()}
                    (() => {
                        const panel = document.querySelector('[data-testid="model-selector-panel"]');
                        if (panel && AG_UI.isVisible(panel)) return { alreadyOpen: true };
                        const existingOptions = AG_UI.getModelOptions().filter(AG_UI.isVisible);
                        if (existingOptions.length > 1) return { alreadyOpen: true };
                        const btn = AG_UI.getModelSelectorButton();
                        if (btn) {
                            const rect = btn.getBoundingClientRect();
                            const clientX = rect.left + rect.width / 2;
                            const clientY = rect.top + rect.height / 2;
                            const screenX = window.screenX + clientX;
                            const screenY = window.screenY + clientY;
                            btn.focus();
                            btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, composed: true, view: window, screenX, screenY, clientX, clientY, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
                            btn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, composed: true, view: window, screenX, screenY, clientX, clientY, button: 0 }));
                            btn.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, composed: true, view: window, screenX, screenY, clientX, clientY, button: 0, buttons: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
                            btn.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, composed: true, view: window, screenX, screenY, clientX, clientY, button: 0 }));
                            btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true, view: window, screenX, screenY, clientX, clientY, button: 0 }));
                            return {
                                clicked: true,
                                x: clientX,
                                y: clientY
                            };
                        }
                        return { clicked: false };
                    })()
                `, returnByValue: true
            });

            if (openRes.result?.value?.clicked) {
                await new Promise(r => setTimeout(r, 350));
            }

            const res = await Runtime.evaluate({
                expression: `
                    ${DriverFactory.getDriver().getLocatorsScript()}
                    (async () => {
                        const stripPunct = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
                        const effortDisplayAliases = {
                            xhigh: 'Extra',
                            'x-high': 'Extra',
                            extrahigh: 'Extra',
                            'extra-high': 'Extra',
                            'extra high': 'Extra',
                            extra_high: 'Extra',
                        };
                        const effortRank = {
                            off: 0, none: 0, minimal: 10, min: 10, low: 20,
                            medium: 30, med: 30, standard: 30, balanced: 30, default: 30,
                            high: 40, extra: 50, xhigh: 50, max: 60, maximum: 60, ultra: 70, extreme: 80
                        };
                        const normEffortDisplay = (raw) => {
                            const t = String(raw || '').trim();
                            if (!t) return '';
                            const lower = t.toLowerCase();
                            const compact = stripPunct(t);
                            if (effortDisplayAliases[lower]) return effortDisplayAliases[lower];
                            if (effortDisplayAliases[compact]) return effortDisplayAliases[compact];
                            return t === lower ? (t.charAt(0).toUpperCase() + t.slice(1)) : t;
                        };
                        const cleanModelText = (text) => (text || '')
                            .replace(/Fla\\s*h/g, 'Flash')
                            .replace(/Fa\\s*t/g, 'Fast')
                            .replace(/\\bopus?\\b/gi, 'Opus')
                            .replace(/Fa\\s*t$/i, '')
                            .replace(/(Notice|New|Unavailable)$/i, '')
                            .replace(/\\s+/g, ' ')
                            .trim();

                        const isDisabledEl = (el) => !el || el.getAttribute('aria-disabled') === 'true' || el.hasAttribute('data-disabled');

                        // Read active trigger model text so we can mark isCurrent accurately
                        let activeTriggerText = '';
                        try {
                            const trig = AG_UI.getModelSelectorButton();
                            if (trig) {
                                const aria = trig.getAttribute('aria-label') || '';
                                const cm = aria.match(/(?:current|当前)[：:]\\s*(.+)$/i);
                                activeTriggerText = (cm && cm[1] ? cm[1] : trig.textContent || '').trim();
                            }
                        } catch (_) {}
                        const activeTriggerLower = activeTriggerText.toLowerCase();
                        const activeTriggerNorm = stripPunct(activeTriggerText);
                        const isModelActive = (baseName, isDirect) => {
                            if (!activeTriggerLower || !baseName) return false;
                            const bl = baseName.toLowerCase();
                            if (isDirect) return activeTriggerNorm === stripPunct(baseName) || activeTriggerLower === bl;
                            return activeTriggerLower === bl ||
                                activeTriggerLower.startsWith(bl + ' ') ||
                                activeTriggerLower.startsWith(bl + '(');
                        };

                        // Layer 3 helper: read Redux cascadeModelConfigData.clientModelConfigs if available
                        let reduxConfigs = [];
                        try {
                            const root = document.getElementById('root') || document.body;
                            const fk = Object.keys(root).find(k => k.startsWith('__reactContainer') || k.startsWith('__reactFiber'));
                            if (fk) {
                                const q = [root[fk]];
                                const visited = new Set();
                                let steps = 0;
                                while (q.length && steps < 3000) {
                                    steps++;
                                    const f = q.shift();
                                    if (!f || visited.has(f)) continue;
                                    visited.add(f);
                                    if (f.memoizedProps && f.memoizedProps.store && typeof f.memoizedProps.store.getState === 'function') {
                                        const st = f.memoizedProps.store.getState();
                                        const cfgs = st && st.userStatus && st.userStatus.cascadeModelConfigData && st.userStatus.cascadeModelConfigData.clientModelConfigs;
                                        if (Array.isArray(cfgs)) {
                                            reduxConfigs = cfgs.map(c => ({ label: c.label || '', disabled: !!c.disabled }));
                                        }
                                        break;
                                    }
                                    if (f.child) q.push(f.child);
                                    if (f.sibling) q.push(f.sibling);
                                }
                            }
                        } catch (_) {}

                        // Layer 1: Instant extraction of effort options from React SubmenuRoot element tree (0ms, no hover)
                        const extractSubmenuFromFiber = (rowEl) => {
                            try {
                                const fk = Object.keys(rowEl).find(k => k.startsWith('__reactFiber'));
                                if (!fk) return null;
                                let cur = rowEl[fk];
                                for (let d = 0; d < 10 && cur; d++) {
                                    const p = cur.memoizedProps;
                                    if (d >= 2 && p && p.children) {
                                        const opts = [];
                                        const seenOpt = new Set();
                                        let activeEffortId = null;

                                        const extractText = (node, depth) => {
                                            if (!node || depth > 6) return '';
                                            if (typeof node === 'string' || typeof node === 'number') return String(node);
                                            if (Array.isArray(node)) return node.map(n => extractText(n, depth + 1)).join('');
                                            if (typeof node === 'object' && node.props) return extractText(node.props.children, depth + 1);
                                            return '';
                                        };

                                        const walkEl = (el, depth, radioVal) => {
                                            if (!el || depth > 12) return;
                                            if (Array.isArray(el)) {
                                                for (const child of el) walkEl(child, depth + 1, radioVal);
                                                return;
                                            }
                                            if (typeof el !== 'object' || !el.props) return;
                                            const pr = el.props;
                                            const nextRadioVal = (typeof pr.value === 'string' && pr.children && Array.isArray(pr.children))
                                                ? pr.value
                                                : radioVal;

                                            const isEffortOpt = pr['data-testid'] === 'model-selector-effort-option' ||
                                                typeof pr['data-effort'] === 'string' ||
                                                typeof pr['data-tier'] === 'string';
                                            if (isEffortOpt && !pr.disabled) {
                                                const rawLabel = extractText(pr.children, 0).trim();
                                                const rawId = String(pr['data-effort'] || pr['data-tier'] || stripPunct(rawLabel)).trim().toLowerCase();
                                                const label = rawLabel || normEffortDisplay(rawId);
                                                const key = rawId || stripPunct(label);
                                                if (label && key && !seenOpt.has(key)) {
                                                    seenOpt.add(key);
                                                    opts.push({ id: rawId || key, label });
                                                    if (nextRadioVal && !activeEffortId) activeEffortId = nextRadioVal;
                                                }
                                                return;
                                            }
                                            if (pr.children) walkEl(pr.children, depth + 1, nextRadioVal);
                                        };

                                        walkEl(p.children, 0, null);
                                        if (opts.length > 0) {
                                            return { options: opts, activeEffortId };
                                        }
                                    }
                                    cur = cur.return;
                                }
                            } catch (_) {}
                            return null;
                        };

                        // Layer 2: Live submenu hover fallback (if React internals ever change)
                        const extractSubmenuViaHover = async (rowEl, mainPanel) => {
                            try {
                                const rect = rowEl.getBoundingClientRect();
                                const cx = rect.left + rect.width / 2;
                                const cy = rect.top + rect.height / 2;
                                rowEl.focus();
                                rowEl.dispatchEvent(new PointerEvent('pointerenter', { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
                                rowEl.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
                                rowEl.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true, cancelable: true, clientX: cx, clientY: cy }));
                                rowEl.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true, clientX: cx, clientY: cy }));
                                rowEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39, bubbles: true }));
                                rowEl.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39, bubbles: true }));

                                const mainId = mainPanel ? mainPanel.id : '';
                                let opts = [];
                                let activeEffortId = null;
                                for (let i = 0; i < 8; i++) {
                                    await new Promise(r => setTimeout(r, 30));
                                    const subMenus = Array.from(document.querySelectorAll('[role="menu"][data-nested], [role="menu"], [data-radix-popper-content-wrapper], [data-radix-menu-content]'))
                                        .filter(el => el.offsetWidth > 0 && el.offsetHeight > 0 && el !== mainPanel && (!mainId || el.id !== mainId));
                                    for (const sm of subMenus) {
                                        const items = Array.from(sm.querySelectorAll('[role="menuitemradio"], [role="menuitem"], [role="menuitemcheckbox"]'))
                                            .filter(el => el.offsetWidth > 0 && !isDisabledEl(el));
                                        if (items.length > 0) {
                                            const seen = new Set();
                                            for (const item of items) {
                                                const innerOpt = item.querySelector('[data-testid="model-selector-effort-option"], [data-effort], [data-tier]') || item;
                                                const label = (innerOpt.textContent || item.textContent || '').trim();
                                                const id = (innerOpt.getAttribute('data-effort') || innerOpt.getAttribute('data-tier') || stripPunct(label)).trim().toLowerCase();
                                                if (label && !seen.has(id)) {
                                                    seen.add(id);
                                                    opts.push({ id, label });
                                                    if (item.getAttribute('aria-checked') === 'true' || item.hasAttribute('data-checked')) {
                                                        activeEffortId = id;
                                                    }
                                                }
                                            }
                                            break;
                                        }
                                    }
                                    if (opts.length > 0) break;
                                }
                                rowEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37, bubbles: true }));
                                if (opts.length > 0) return { options: opts, activeEffortId };
                            } catch (_) {}
                            return null;
                        };

                        // Layer 3: Redux clientModelConfigs fallback
                        const extractFromReduxConfigs = (baseName) => {
                            if (!baseName || reduxConfigs.length === 0) return [];
                            const esc = baseName.replace(/[.*+?^$()|[\\]\\\\]/g, '\\\\$&');
                            const re = new RegExp('^' + esc + '\\\\s*\\\\(([^()]+)\\\\)$', 'i');
                            const seen = new Set();
                            const found = [];
                            for (const cfg of reduxConfigs) {
                                if (cfg.disabled || !cfg.label) continue;
                                const m = cfg.label.trim().match(re);
                                if (!m) continue;
                                const rawCode = m[1].trim();
                                const id = stripPunct(rawCode);
                                const label = normEffortDisplay(rawCode);
                                if (!id || seen.has(id)) continue;
                                seen.add(id);
                                found.push({ id, label, order: found.length });
                            }
                            found.sort((a, b) => {
                                const ra = effortRank[a.id] ?? effortRank[stripPunct(a.label)] ?? 45;
                                const rb = effortRank[b.id] ?? effortRank[stripPunct(b.label)] ?? 45;
                                return ra !== rb ? ra - rb : a.order - b.order;
                            });
                            return found.map(({ id, label }) => ({ id, label }));
                        };

                        const seen = new Set();
                        const models = [];

                        // 1. Standalone / IDE 2.6+ model panel — preserve exact visual DOM order
                        const panel = document.querySelector('[data-testid="model-selector-panel"]');
                        if (panel) {
                            const menuRows = Array.from(panel.querySelectorAll('[role="menuitem"]'));
                            for (const row of menuRows) {
                                if (isDisabledEl(row)) continue;

                                const eg = row.querySelector('[data-testid="model-selector-effort-group"]');
                                const isDirect = row.matches('[data-testid="model-selector-item"]');
                                if (!eg && !isDirect) continue; // skip utility rows like "View Usage"

                                if (eg) {
                                    const baseName = (eg.getAttribute('data-model-base') || eg.textContent || '').trim();
                                    if (!baseName || seen.has(baseName)) continue;
                                    seen.add(baseName);

                                    let discovered = extractSubmenuFromFiber(row);
                                    if (!discovered || discovered.options.length === 0) {
                                        discovered = await extractSubmenuViaHover(row, panel);
                                    }
                                    let tierOptions = (discovered && discovered.options && discovered.options.length > 0)
                                        ? discovered.options
                                        : extractFromReduxConfigs(baseName);
                                    if (tierOptions.length === 0) {
                                        tierOptions = baseName.includes('3.1 Pro')
                                            ? [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }]
                                            : [{ id: 'low', label: 'Low' }, { id: 'medium', label: 'Medium' }, { id: 'high', label: 'High' }];
                                    }

                                    // Determine current tier label dynamically (no hardcoded Low|Medium|High regex!)
                                    let currentTier = null;
                                    if (discovered && discovered.activeEffortId) {
                                        const activeIdNorm = stripPunct(discovered.activeEffortId);
                                        const matchedOpt = tierOptions.find(o => stripPunct(o.id) === activeIdNorm || stripPunct(o.label) === activeIdNorm);
                                        if (matchedOpt) currentTier = matchedOpt.label;
                                    }
                                    if (!currentTier) {
                                        const sibText = (eg.nextElementSibling?.textContent || '').trim();
                                        if (sibText && sibText.length <= 24 && !/^(new|beta|notice|unavailable)$/i.test(sibText)) {
                                            currentTier = sibText;
                                        }
                                    }
                                    if (!currentTier) {
                                        currentTier = tierOptions[0] ? tierOptions[0].label : 'Medium';
                                    }

                                    models.push({
                                        name: baseName,
                                        baseName: baseName,
                                        hasTiers: true,
                                        tiers: tierOptions.map(o => o.label),
                                        tierOptions: tierOptions,
                                        currentTier: currentTier,
                                        isCurrent: isModelActive(baseName, false),
                                    });
                                } else if (isDirect) {
                                    const labelAttr = (row.getAttribute('data-model-label') || '').trim();
                                    const rawText = (row.textContent || '').replace(/(Notice|New|Unavailable)$/i, '').trim();
                                    const name = labelAttr || rawText;
                                    if (name && !seen.has(name)) {
                                        seen.add(name);
                                        models.push({
                                            name: name,
                                            baseName: name,
                                            hasTiers: false,
                                            tiers: [],
                                            tierOptions: [],
                                            isCurrent: isModelActive(name, true),
                                        });
                                    }
                                }
                            }

                            if (models.length > 0) return models;
                        }

                        // 2. Generic / legacy IDE options
                        const agItems = AG_UI.getModelOptions().filter(el => AG_UI.isVisible(el) && !isDisabledEl(el));
                        if (agItems.length > 0) {
                            for (const item of agItems) {
                                const baseAttr = item.querySelector('[data-model-base]')?.getAttribute('data-model-base') || item.getAttribute('data-model-base');
                                const labelAttr = item.getAttribute('data-model-label');
                                const name = labelAttr || baseAttr || cleanModelText(item.textContent.trim().split(/\\r?\\n/)[0]);
                                if (name && !seen.has(name)) {
                                    seen.add(name);
                                    const isSubmenuGroup = !!baseAttr || item.getAttribute('aria-haspopup') === 'menu' || !!item.querySelector('[data-testid="model-selector-effort-group"]');
                                    const hasTiers = isSubmenuGroup || ((name.includes('Gemini') || name.includes('Flash') || name.includes('Pro') || name.includes('Claude')) && !name.includes('Thinking') && !name.includes('GPT-OSS') && !name.includes('Orchestrator'));
                                    let tierOptions = [];
                                    let currentTier = null;
                                    if (hasTiers) {
                                        const rowEl = item.closest('[role="menuitem"]') || item;
                                        const discovered = extractSubmenuFromFiber(rowEl);
                                        tierOptions = (discovered && discovered.options && discovered.options.length > 0)
                                            ? discovered.options
                                            : extractFromReduxConfigs(name);
                                        if (tierOptions.length === 0) {
                                            tierOptions = [{ id: 'low', label: 'Low' }, { id: 'medium', label: 'Medium' }, { id: 'high', label: 'High' }];
                                        }
                                        if (discovered && discovered.activeEffortId) {
                                            const activeIdNorm = stripPunct(discovered.activeEffortId);
                                            const mOpt = tierOptions.find(o => stripPunct(o.id) === activeIdNorm || stripPunct(o.label) === activeIdNorm);
                                            if (mOpt) currentTier = mOpt.label;
                                        }
                                    }
                                    models.push({
                                        name: name,
                                        baseName: name,
                                        hasTiers: hasTiers,
                                        tiers: tierOptions.map(o => o.label),
                                        tierOptions: tierOptions,
                                        currentTier: currentTier || (hasTiers ? 'Medium' : null),
                                        isCurrent: isModelActive(name, !hasTiers),
                                    });
                                }
                            }
                        }

                        return models;
                    })()
                `, returnByValue: true, awaitPromise: true
            });

            // Close model popup (and any nested submenu) by pressing Escape
            if (Input) {
                await Input.dispatchKeyEvent({ type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
                await Input.dispatchKeyEvent({ type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
                await new Promise(r => setTimeout(r, 60));
                await Input.dispatchKeyEvent({ type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
                await Input.dispatchKeyEvent({ type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
            }

            await client.close();
            const modelsFound = res.result?.value || [];
            if (modelsFound.length > 1) {
                return modelsFound;
            }
        } catch(e) {}
    }
    return [];
}

async function selectModel(port, modelName, specificTargetId = null) {
    const candidates = filterTargetsById(await resolveTargets(port, true, { specificTargetId }), specificTargetId);

    for (const target of candidates) {
        try {
            const client = await CDP({ target: target.webSocketDebuggerUrl });
            const { Runtime, Input } = client;
            await Runtime.enable();

            const evaluateScript = `
                ${DriverFactory.getDriver().getLocatorsScript()}
                (async () => {
                    const rawTarget = ${JSON.stringify(modelName)}.trim();
                    const stripPunct = (s) => (s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
                    const isDisabledEl = (el) => !el || el.getAttribute('aria-disabled') === 'true' || el.hasAttribute('data-disabled');

                    const effortAliasGroups = [
                        ['extra', 'xhigh', 'x-high', 'extrahigh', 'extra-high', 'extra high', 'extra_high'],
                        ['minimal', 'min'],
                        ['medium', 'med'],
                        ['maximum', 'max'],
                    ];
                    const getEffortAliases = (raw) => {
                        const lower = String(raw || '').trim().toLowerCase();
                        const compact = stripPunct(raw);
                        if (!compact) return [];
                        const set = new Set([lower, compact]);
                        for (const grp of effortAliasGroups) {
                            if (grp.some(g => g === lower || stripPunct(g) === compact)) {
                                for (const a of grp) {
                                    set.add(a);
                                    set.add(stripPunct(a));
                                }
                            }
                        }
                        return Array.from(set).filter(Boolean);
                    };

                    const dispatchClick = (el) => {
                        if (!el) return false;
                        const rect = el.getBoundingClientRect();
                        const clientX = rect.left + rect.width / 2;
                        const clientY = rect.top + rect.height / 2;
                        const screenX = window.screenX + clientX;
                        const screenY = window.screenY + clientY;

                        el.focus();
                        el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, composed: true, view: window, screenX, screenY, clientX, clientY, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
                        el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, composed: true, view: window, screenX, screenY, clientX, clientY, button: 0 }));
                        el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, composed: true, view: window, screenX, screenY, clientX, clientY, button: 0, buttons: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
                        el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, composed: true, view: window, screenX, screenY, clientX, clientY, button: 0 }));
                        el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true, view: window, screenX, screenY, clientX, clientY, button: 0 }));
                        try { el.click(); } catch(e) {}
                        return true;
                    };

                    const dispatchHover = (el) => {
                        if (!el) return false;
                        const rect = el.getBoundingClientRect();
                        const clientX = rect.left + rect.width / 2;
                        const clientY = rect.top + rect.height / 2;
                        const screenX = window.screenX + clientX;
                        const screenY = window.screenY + clientY;
                        el.focus();
                        el.dispatchEvent(new PointerEvent('pointerenter', { bubbles: true, cancelable: true, composed: true, view: window, clientX, clientY, screenX, screenY, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
                        el.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, cancelable: true, composed: true, view: window, clientX, clientY, screenX, screenY, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
                        el.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, composed: true, view: window, clientX, clientY, screenX, screenY, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
                        el.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true, cancelable: true, clientX, clientY, screenX, screenY }));
                        el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true, clientX, clientY, screenX, screenY }));
                        el.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, clientX, clientY, screenX, screenY }));
                        el.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39, bubbles: true }));
                        el.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39, bubbles: true }));
                        return true;
                    };

                    // Step 1: Ensure main model menu is open
                    let btn = AG_UI.getModelSelectorButton();
                    if (!btn) return { selected: false, reason: "no_selector_button" };

                    let isAlreadyOpen = btn.getAttribute('aria-expanded') === 'true' || AG_UI.getModelOptions().filter(AG_UI.isVisible).length > 1;
                    if (!isAlreadyOpen) {
                        btn.focus();
                        dispatchClick(btn);
                        for (let i = 0; i < 10; i++) {
                            await new Promise(r => setTimeout(r, 50));
                            if (AG_UI.getModelOptions().filter(AG_UI.isVisible).length > 1) break;
                        }
                    }

                    let candidateList = AG_UI.getModelOptions().filter(el => AG_UI.isVisible(el) && !isDisabledEl(el));
                    if (candidateList.length === 0) {
                        return { needCdpOpen: true };
                    }

                    const normalizeToRow = (el) => (el && el.getAttribute('role') !== 'menuitem' && el.closest('[role="menuitem"]'))
                        ? el.closest('[role="menuitem"]')
                        : el;

                    const isSubmenuRow = (row) => !!(row && (row.getAttribute('aria-haspopup') === 'menu' || row.querySelector('[data-testid="model-selector-effort-group"]')));

                    const rawTargetNorm = stripPunct(rawTarget);

                    // Step 2A: Check exact match against direct (non-submenu) items first (e.g. "Orchestrator (Neon)", "GPT-OSS 120B (Medium)")
                    const directRow = candidateList
                        .map(normalizeToRow)
                        .find(row => {
                            if (!row || isDisabledEl(row) || isSubmenuRow(row)) return false;
                            const labelAttr = row.getAttribute('data-model-label') || '';
                            const cleanTxt = (row.textContent || '').replace(/(Notice|New|Unavailable)$/i, '').trim();
                            return (labelAttr && stripPunct(labelAttr) === rawTargetNorm) || stripPunct(cleanTxt) === rawTargetNorm;
                        });

                    if (directRow) {
                        dispatchClick(directRow);
                        await new Promise(r => setTimeout(r, 150));
                        return { selected: true, method: "direct_click", model: directRow.getAttribute('data-model-label') || directRow.textContent.trim() };
                    }

                    // Step 2B: Dynamically match effort-group base names (supports ANY effort tier now or in the future!)
                    let targetBase = rawTarget;
                    let targetEffort = null;
                    let matchedItem = null;

                    const effortEntries = [];
                    const seenRows = new Set();
                    for (const el of candidateList) {
                        const row = normalizeToRow(el);
                        if (!row || seenRows.has(row) || isDisabledEl(row)) continue;
                        seenRows.add(row);
                        const baseEl = row.querySelector('[data-model-base]') || (row.hasAttribute('data-model-base') ? row : null);
                        const baseAttr = baseEl ? (baseEl.getAttribute('data-model-base') || '').trim() : '';
                        if (baseAttr) {
                            effortEntries.push({ row, baseAttr });
                        }
                    }
                    // Longest base name first so "Gemini 4 Neon" matches cleanly before shorter prefixes
                    effortEntries.sort((a, b) => b.baseAttr.length - a.baseAttr.length);

                    for (const entry of effortEntries) {
                        const esc = entry.baseAttr.replace(/[.*+?^$()|[\\]\\\\]/g, '\\\\$&');
                        const re = new RegExp('^' + esc + '(?:\\\\s*\\\\(([^()]+)\\\\)|\\\\s+(.+))?$', 'i');
                        const m = rawTarget.match(re);
                        if (m) {
                            matchedItem = entry.row;
                            targetBase = entry.baseAttr;
                            const extracted = (m[1] || m[2] || '').trim();
                            targetEffort = extracted || null;
                            break;
                        }
                    }

                    // Step 2C: Generic fallback parsing for legacy / non-data-model-base menus
                    if (!matchedItem) {
                        if (!/^(?:gpt-oss|orchestrator)\\b/i.test(rawTarget)) {
                            const parenMatch = rawTarget.match(/^(.+?)\\s*\\(([^()]+)\\)\\s*$/);
                            if (parenMatch) {
                                targetBase = parenMatch[1].trim();
                                targetEffort = parenMatch[2].trim();
                            } else {
                                const wordMatch = rawTarget.match(/^(.+?)\\s+(minimal|min|low|medium|med|high|extra|xhigh|x-high|max|maximum|ultra|extreme|off|none)\\s*$/i);
                                if (wordMatch) {
                                    targetBase = wordMatch[1].trim();
                                    targetEffort = wordMatch[2].trim();
                                }
                            }
                        }

                        const targetBaseNorm = stripPunct(targetBase);
                        matchedItem = candidateList.find(el => {
                            const row = normalizeToRow(el);
                            if (isDisabledEl(row)) return false;
                            const baseAttr = el.querySelector('[data-model-base]')?.getAttribute('data-model-base') || el.getAttribute('data-model-base');
                            if (baseAttr && (stripPunct(baseAttr) === targetBaseNorm || stripPunct(baseAttr).includes(targetBaseNorm) || targetBaseNorm.includes(stripPunct(baseAttr)))) return true;
                            const labelAttr = el.getAttribute('data-model-label');
                            if (labelAttr && (stripPunct(labelAttr) === targetBaseNorm || stripPunct(labelAttr).includes(targetBaseNorm))) return true;

                            const innerSpan = el.querySelector('span.truncate span, span[data-model-base], span span') || el;
                            const innerNorm = stripPunct(innerSpan.textContent);
                            const fullNorm = stripPunct(el.textContent);

                            return innerNorm === targetBaseNorm ||
                                   innerNorm.startsWith(targetBaseNorm) ||
                                   fullNorm === targetBaseNorm ||
                                   fullNorm.startsWith(targetBaseNorm);
                        });
                    }

                    if (!matchedItem) {
                        return { selected: false, reason: "base_model_not_found", targetBase, available: candidateList.map(i => i.textContent.trim()) };
                    }

                    matchedItem = normalizeToRow(matchedItem);
                    const isSubmenuItem = isSubmenuRow(matchedItem);
                    const effectiveEffort = targetEffort || (isSubmenuItem ? 'high' : null);

                    // Models with effort submenu (Gemini 4 Neon, Argon, Hydrogen, Flash, Claude Opus/Sonnet, or any future tiered model)
                    if (effectiveEffort) {
                        const targetAliases = new Set(getEffortAliases(effectiveEffort));
                        const matchesEffortEl = (opt, allowPrefix = false) => {
                            const innerOpt = opt.querySelector('[data-testid="model-selector-effort-option"], [data-effort], [data-tier]') || opt;
                            const texts = [
                                (innerOpt.textContent || '').trim(),
                                (opt.textContent || '').trim(),
                                (innerOpt.getAttribute('data-effort') || '').trim(),
                                (innerOpt.getAttribute('data-tier') || '').trim(),
                                (opt.getAttribute('data-effort') || '').trim(),
                                (opt.getAttribute('data-tier') || '').trim(),
                                (opt.getAttribute('aria-label') || '').trim(),
                            ].filter(Boolean);

                            for (const t of texts) {
                                const tl = t.toLowerCase();
                                const tc = stripPunct(t);
                                if (targetAliases.has(tl) || targetAliases.has(tc)) return true;
                                if (allowPrefix) {
                                    for (const alias of targetAliases) {
                                        if (alias.length >= 2 && (tl.startsWith(alias) || tc.startsWith(alias))) return true;
                                    }
                                }
                            }
                            return false;
                        };

                        // Check if direct effort button exists inside item
                        const directEffortBtn = Array.from(matchedItem.querySelectorAll('button, [role="button"], [role="menuitem"], [role="radio"], div[class*="cursor-pointer"], span[class*="cursor-pointer"]'))
                            .find(el => !isDisabledEl(el) && matchesEffortEl(el, false));

                        if (directEffortBtn) {
                            dispatchClick(directEffortBtn);
                            await new Promise(r => setTimeout(r, 150));
                            return { selected: true, method: "direct_effort_child", base: targetBase, effort: effectiveEffort };
                        }

                        // Open submenu by hovering
                        dispatchHover(matchedItem);

                        // Wait for nested submenu
                        let subOptions = [];
                        const mainParent = matchedItem.closest('[role="menu"]') || matchedItem.closest('[data-testid="model-selector-panel"]');
                        const mainId = mainParent ? mainParent.id : '';
                        for (let i = 0; i < 12; i++) {
                            await new Promise(r => setTimeout(r, 40));
                            const subMenus = Array.from(document.querySelectorAll('[role="menu"][data-nested], [role="menu"], [data-radix-popper-content-wrapper], [data-radix-menu-content]'))
                                .filter(el => el.offsetWidth > 0 && el.offsetHeight > 0 && el !== mainParent && (!mainId || el.id !== mainId));
                            if (subMenus.length > 0) {
                                for (const sm of subMenus) {
                                    const items = Array.from(sm.querySelectorAll('[role="menuitemradio"], [role="menuitem"], [role="menuitemcheckbox"], [data-radix-collection-item], div[data-base-ui-focusable], div[class*="cursor-pointer"], button'))
                                        .filter(el => el.offsetWidth > 0 && !isDisabledEl(el) && (el.textContent || '').trim().length > 0 && !candidateList.includes(el));
                                    if (items.length > 0) {
                                        subOptions.push(...items);
                                    }
                                }
                                if (subOptions.length > 0) break;
                            }
                        }

                        if (subOptions.length > 0) {
                            let effortOption = subOptions.find(opt => matchesEffortEl(opt, false))
                                || subOptions.find(opt => matchesEffortEl(opt, true));

                            if (!effortOption && !targetEffort) {
                                effortOption = subOptions[subOptions.length - 1];
                            }

                            if (effortOption) {
                                dispatchClick(effortOption);
                                await new Promise(r => setTimeout(r, 150));
                                return { selected: true, method: "effort_submenu", base: targetBase, effort: effectiveEffort };
                            }
                            return { selected: false, reason: "effort_not_found", base: targetBase, effort: effectiveEffort };
                        }
                    }

                    // Direct model click (GPT-OSS or non-tiered model)
                    dispatchClick(matchedItem);
                    await new Promise(r => setTimeout(r, 150));
                    return { selected: true, method: "direct_click", model: matchedItem.textContent.trim() };
                })()
            `;

            const selectRes = await Runtime.evaluate({ expression: evaluateScript, returnByValue: true, awaitPromise: true });
            let selectVal = selectRes.result?.value;

            // Fallback retry if menu was not opened
            if (selectVal && selectVal.needCdpOpen && Input) {
                await Input.dispatchKeyEvent({ type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
                await Input.dispatchKeyEvent({ type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
                await new Promise(r => setTimeout(r, 150));

                const retryRes = await Runtime.evaluate({ expression: evaluateScript, returnByValue: true, awaitPromise: true });
                selectVal = retryRes.result?.value;
            }

            if ((!selectVal || !selectVal.selected) && Input) {
                await Input.dispatchKeyEvent({ type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
                await Input.dispatchKeyEvent({ type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
                await new Promise(r => setTimeout(r, 50));
                await Input.dispatchKeyEvent({ type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
                await Input.dispatchKeyEvent({ type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
            }

            await client.close();
            if (selectVal && selectVal.selected) {
                return true;
            }
        } catch(e) {}
    }
    return false;
}

async function stopAgent(port, specificTargetId = null) {
    const candidates = filterTargetsById(await resolveTargets(port, true, { specificTargetId }), specificTargetId);

    for (const target of candidates) {
        try {
            const client = await CDP({ target: target.webSocketDebuggerUrl });
            const { Runtime } = client;
            await Runtime.enable();

            const res = await Runtime.evaluate({
                expression: `
                    ${DriverFactory.getDriver().getLocatorsScript()}
                    (() => {
                        // First try the real stop button (agent generating)
                        const btn = AG_UI.getStopButton();
                        if (btn) {
                            btn.click();
                            return { stopped: true, method: 'stop' };
                        }
                        // Fallback: if an interactive modal is open, click Skip/Atla
                        const chatArea = AG_UI.getVisibleChatContainer() || document;
                        const allBtns = Array.from(chatArea.querySelectorAll('button')).filter(b => b.offsetParent !== null);
                        const skipBtn = allBtns.find(b => {
                            const t = (b.textContent || '').trim().toLowerCase();
                            return t === 'skip' || t === 'atla';
                        });
                        if (skipBtn) {
                            skipBtn.click();
                            return { stopped: true, method: 'skip' };
                        }
                        return { stopped: false };
                    })()
                `, returnByValue: true
            });

            await client.close();
            if (res.result?.value?.stopped) return true;
        } catch(e) {}
    }
    return false;
}

async function getQuotaStructured(port) {
    const {
        normalizeQuotaGroups,
        extractCreditsInfo,
        normalizeResetTime,
        extractRemainingFraction,
    } = require('./quota_formatter');

    let userStatus = null;
    let quotaSummaryResp = null;
    let reduxCredits = null;

    // ── Layer 1: Live CDP evaluation via lsClient + Redux store (Standalone 2.36+ & IDE 2.6+) ──
    if (port) {
        try {
            const candidates = await resolveTargets(port);
            for (const target of candidates) {
                let client;
                try {
                    client = await CDP({ target: target.webSocketDebuggerUrl });
                    await client.Runtime.enable();
                    const evalRes = await client.Runtime.evaluate({
                        expression: `(async () => {
                            const withTimeout = (promise, ms) => Promise.race([
                                promise,
                                new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms)),
                            ]);
                            const safeSerialize = (obj) => {
                                const seen = new WeakSet();
                                return JSON.stringify(obj, (k, v) => {
                                    if (typeof v === 'bigint') return v.toString();
                                    if (k === 'profilePictureUrl' || k === 'supportedMimeTypes') return undefined;
                                    if (v && typeof v === 'object') {
                                        if (seen.has(v)) return undefined;
                                        seen.add(v);
                                    }
                                    return v;
                                });
                            };

                            const root = document.getElementById('root') || document.body;
                            if (!root) return null;
                            const fk = Object.keys(root).find(k => k.startsWith('__reactContainer') || k.startsWith('__reactFiber'));
                            if (!fk) return null;

                            const q = [root[fk]];
                            const visited = new Set();
                            let store = null;
                            let ls = null;
                            let steps = 0;

                            while (q.length && steps < 6000) {
                                steps++;
                                const f = q.shift();
                                if (!f || visited.has(f)) continue;
                                visited.add(f);
                                const p = f.memoizedProps;
                                if (p && p.store && typeof p.store.getState === 'function' && !store) {
                                    store = p.store;
                                }
                                const val = p && p.value;
                                const candLs = val?.core?.projectManagementService?.lsClient || val?.core?.authService?._lsClient || val?.core?.lsClient;
                                if (candLs && !ls) {
                                    ls = candLs;
                                }
                                if (store && ls) break;
                                if (f.child) q.push(f.child);
                                if (f.sibling) q.push(f.sibling);
                            }

                            let liveStatus = null;
                            let liveSummary = null;

                            if (ls) {
                                const tasks = [];
                                if (typeof ls.getUserStatus === 'function') {
                                    tasks.push(
                                        withTimeout(
                                            ls.getUserStatus({ metadata: { ideName: 'antigravity', extensionName: 'antigravity', locale: 'en' } }),
                                            4000
                                        ).then(r => { liveStatus = r?.userStatus || r || null; }).catch(() => {})
                                    );
                                }
                                if (typeof ls.retrieveUserQuotaSummary === 'function') {
                                    tasks.push(
                                        withTimeout(
                                            ls.retrieveUserQuotaSummary({ forceRefresh: true, bypassCache: true })
                                                .catch(() => ls.retrieveUserQuotaSummary({})),
                                            4000
                                        ).then(r => { liveSummary = r?.response || r || null; }).catch(() => {})
                                    );
                                }
                                if (tasks.length > 0) {
                                    await Promise.all(tasks);
                                }
                            }

                            const st = store ? store.getState() : null;
                            const finalUserStatus = liveStatus || st?.userStatus || null;
                            const reduxSummary = st?.modelQuotaApi?.queries?.all?.data || null;
                            const finalSummary = (liveSummary && Array.isArray(liveSummary.groups) && liveSummary.groups.length > 0)
                                ? liveSummary
                                : (reduxSummary || liveSummary);
                            const creditsSlice = st?.credits || null;

                            if (!finalUserStatus && !finalSummary) return null;
                            return safeSerialize({
                                userStatus: finalUserStatus,
                                quotaSummary: finalSummary,
                                credits: creditsSlice,
                            });
                        })()`,
                        awaitPromise: true,
                        returnByValue: true,
                    });
                    await client.close();
                    client = null;

                    const rawJson = evalRes?.result?.value;
                    if (typeof rawJson === 'string' && rawJson) {
                        const parsed = JSON.parse(rawJson);
                        if (parsed && (parsed.userStatus || parsed.quotaSummary)) {
                            userStatus = parsed.userStatus || null;
                            quotaSummaryResp = parsed.quotaSummary || null;
                            reduxCredits = parsed.credits || null;
                            break;
                        }
                    }
                } catch (evalErr) {
                    if (client) {
                        try { await client.close(); } catch (_) {}
                    }
                }
            }
        } catch (_) {}
    }

    // ── Layer 2: Legacy Connect-RPC fallback via language_server --csrf_token ──
    if (!userStatus && !quotaSummaryResp) {
        const { exec } = require('child_process');
        const { promisify } = require('util');
        const https = require('https');
        const execAsync = promisify(exec);

        try {
            const { stdout } = await execAsync('ps aux');
            const psLines = stdout.split('\n');
            let csrfToken = null;
            let lsPid = null;

            for (const line of psLines) {
                if (!line.toLowerCase().includes('antigravity') && !line.includes('--csrf_token') && !line.includes('--csrf-token')) continue;
                if (line.includes('grep')) continue;
                const csrfMatch = line.match(/--csrf_token\s+([^\s]+)/) || line.match(/--csrf-token\s+([^\s]+)/);
                if (csrfMatch) csrfToken = csrfMatch[1];
                const parts = line.trim().split(/\s+/);
                if (parts.length >= 2) lsPid = parseInt(parts[1], 10);
                if (csrfToken) break;
            }

            if (csrfToken && lsPid) {
                let ports = [];
                try {
                    const { stdout: ssOut } = await execAsync(`ss -tlnp | grep "pid=${lsPid},"`);
                    for (const l of ssOut.split('\n')) {
                        const m = l.match(/:(\d+)\s/);
                        if (m) { const p = parseInt(m[1], 10); if (!isNaN(p) && !ports.includes(p)) ports.push(p); }
                    }
                } catch (_) {
                    try {
                        const { stdout: lsofOut } = await execAsync(`lsof -nP -iTCP -sTCP:LISTEN -a -p ${lsPid}`);
                        for (const l of lsofOut.split('\n')) {
                            const m = l.match(/:(\d+)\s+\(LISTEN\)/);
                            if (m) { const p = parseInt(m[1], 10); if (!isNaN(p) && !ports.includes(p)) ports.push(p); }
                        }
                    } catch (_) {}
                }

                const probeRpc = (p, protocol, rpcPath, payloadObj) => new Promise((resolve) => {
                    const mod = protocol === 'https' ? https : http;
                    const body = JSON.stringify(payloadObj);
                    const req = mod.request({
                        hostname: '127.0.0.1', port: p, path: rpcPath, method: 'POST',
                        timeout: 3000, rejectUnauthorized: false,
                        headers: {
                            'Content-Type': 'application/json',
                            'Connect-Protocol-Version': '1',
                            'X-Codeium-Csrf-Token': csrfToken,
                        },
                    }, (res) => {
                        let d = '';
                        res.on('data', c => d += c);
                        res.on('end', () => {
                            if (res.statusCode >= 200 && res.statusCode < 300) {
                                try { resolve(JSON.parse(d)); } catch (_) { resolve(null); }
                            } else { resolve(null); }
                        });
                    });
                    req.on('error', () => resolve(null));
                    req.on('timeout', () => { req.destroy(); resolve(null); });
                    req.write(body);
                    req.end();
                });

                const STATUS_PATH = '/exa.language_server_pb.LanguageServerService/GetUserStatus';
                const SUMMARY_PATH = '/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary';
                const statusPayload = { metadata: { ideName: 'antigravity', extensionName: 'antigravity', locale: 'en' } };

                for (const p of ports) {
                    for (const proto of ['https', 'http']) {
                        const stData = await probeRpc(p, proto, STATUS_PATH, statusPayload);
                        if (stData) {
                            userStatus = stData.userStatus || stData;
                            const sumData = await probeRpc(p, proto, SUMMARY_PATH, { forceRefresh: true, bypassCache: true })
                                || await probeRpc(p, proto, SUMMARY_PATH, {});
                            if (sumData) {
                                quotaSummaryResp = sumData.response || sumData;
                            }
                            break;
                        }
                    }
                    if (userStatus) break;
                }
            }
        } catch (_) {}
    }

    if (!userStatus && !quotaSummaryResp) {
        return null;
    }

    // ── Normalize into unified account + quotaData shape ──
    const account = {
        name: userStatus?.name || userStatus?.email || '',
        email: userStatus?.email || '',
    };

    const userTier = userStatus?.userTier;
    const subscriptionTier = userTier?.name
        || userStatus?.planStatus?.planInfo?.planName
        || '';

    const aiCredits = extractCreditsInfo(userTier?.availableCredits, reduxCredits);
    const quotaGroups = normalizeQuotaGroups(quotaSummaryResp?.groups);
    const bankedResets = Array.isArray(quotaSummaryResp?.bankedResets)
        ? quotaSummaryResp.bankedResets.length
        : 0;

    const models = {};
    const configs = userStatus?.cascadeModelConfigData?.clientModelConfigs;
    if (Array.isArray(configs)) {
        for (const m of configs) {
            if (!m || m.disabled) continue;
            const rawId = String(m.modelId || m.modelOrAlias?.model || m.label || 'unknown');
            const label = m.label || rawId;
            if (m.quotaInfo) {
                models[rawId] = {
                    quotaInfo: {
                        remainingFraction: extractRemainingFraction(m.quotaInfo),
                        resetTime: normalizeResetTime(m.quotaInfo.resetTime),
                    },
                    displayName: label,
                    recommended: Boolean(m.isRecommended),
                    unlimited: false,
                };
            } else {
                models[rawId] = {
                    quotaInfo: null,
                    displayName: label,
                    recommended: Boolean(m.isRecommended),
                    unlimited: true,
                };
            }
        }
    }

    const quotaData = {
        subscription_tier: subscriptionTier || undefined,
        ai_credits: aiCredits,
        quota_groups: quotaGroups,
        banked_resets: bankedResets,
        models,
    };

    return {
        account,
        quotaData,
        userStatus,
        quotaSummary: quotaSummaryResp,
    };
}

async function getQuota(port, t, returnRaw = false) {
    try {
        const structured = await getQuotaStructured(port);
        if (!structured) {
            return null;
        }
        if (returnRaw) {
            return structured;
        }
        const { formatQuotaCardHtml } = require('./quota_formatter');
        const translate = typeof t === 'function' ? t : (k) => k;
        return formatQuotaCardHtml(structured.account, structured.quotaData, translate, { source: 'live' });
    } catch (e) {
        console.error('[Quota] Error:', e.message);
        return null;
    }
}

async function closeWindow(port) {
    const candidates = await resolveTargets(port, false);
    if (candidates.length === 0) return false;

    const target = candidates[0]; // first candidate is the preferred window if set
    const targetId = target.id;

    // Stage 1: Graceful close via window.close()
    // This triggers Electron's beforeunload/close event handlers,
    // which flush state.vscdb (chat history, settings) to disk.
    // Without this, Target.closeTarget kills the window instantly
    // and Electron may not persist its internal state.
    let gracefulOk = false;
    try {
        const client = await CDP({ target: target.webSocketDebuggerUrl });
        const { Runtime } = client;
        await Runtime.enable();
        await Runtime.evaluate({ expression: 'window.close()' });
        await client.close();
        gracefulOk = true;
        console.log(`[closeWindow] Stage 1: window.close() sent to ${targetId.substring(0, 8)}`);
    } catch (e) {
        console.log(`[closeWindow] Stage 1 failed (${e.message}), proceeding to fallback`);
    }

    // Wait for Electron to flush state to disk (state.vscdb write)
    // 2 seconds is generous — typical flush takes <500ms
    if (gracefulOk) {
        await new Promise(r => setTimeout(r, 2000));
    }

    // Stage 2: Verify the window is gone, force-close if still alive
    try {
        const currentTargets = await resolveTargets(port, false).catch(() => []);
        const stillAlive = currentTargets.some(t => t.id === targetId);

        if (stillAlive) {
            console.log(`[closeWindow] Stage 2: window still alive, force-closing via Target.closeTarget`);
            try {
                const client2 = await CDP({ port });
                const { Target } = client2;
                await Target.closeTarget({ targetId });
                await client2.close();
            } catch (e2) {
                console.log(`[closeWindow] Target.closeTarget fallback failed: ${e2.message}`);
            }
        } else {
            console.log(`[closeWindow] Window closed gracefully`);
        }
    } catch (_) {}

    if (preferredTargetId === targetId) {
        preferredTargetId = null;
    }
    return true;
}

async function closeAllEditors(port) {
    const candidates = await resolveTargets(port, false);
    const activeTarget = candidates[0];
    if (!activeTarget) throw new Error("No active workspace found.");
    
    const client = await CDP({ port, target: activeTarget.webSocketDebuggerUrl });
    const { Runtime } = client;
    await Runtime.enable();
    
    const count = await Runtime.evaluate({
        expression: `
            (function() {
                const tabs = document.querySelectorAll('.tab [title^="Close"], .tab [aria-label^="Close"]');
                let c = 0;
                tabs.forEach(t => { t.click(); c++; });
                return c;
            })()
        `, returnByValue: true
    });
    await client.close();
    return count?.result?.value || 0;
}
