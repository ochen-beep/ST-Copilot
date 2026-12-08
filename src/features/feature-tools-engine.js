import { DEFAULT_TOOLS_PROMPT, TOOL_CALL_FORMAT_BLOCK, TOOL_DEFINITIONS, TOOL_RESULT_BUDGET, TOOL_KEEP_BUDGET } from '../constants.js';
import { getSettings, getEffectiveSettings } from '../session.js';
import { state } from '../state.js';
import { _ensureWrapped } from '../utils/util-text.js';
import { parseToolCallsFromText, stripToolCallsFromText, extractProviderToolCalls, findToolCallCut, closeUnclosedToolCallFence, MALFORMED_TOOL_CALL_ERROR } from '../utils/util-tool-parse.js';
import { getCharInfo, getTagsForCharacter, isMsgHidden } from '../utils/util-st.js';
import { fetchWorldInfoBook, getDisplayName, getActiveLorebookNames, wiEntriesToArray, isBookVisibleToTools, isEntryVisibleToTools, bookNameEq } from './feature-lorebook-engine.js';

export { parseToolCallsFromText, stripToolCallsFromText, extractProviderToolCalls, findToolCallCut, closeUnclosedToolCallFence, MALFORMED_TOOL_CALL_ERROR };

export function getEnabledTools() {
    const s = getEffectiveSettings();
    if (!s.toolsEnabled) return [];
    // Lorebook tools are part of the lorebook AI feature: the manage toggle
    // must gate them, not just the lorebook-changes prompt instructions.
    const lorebookGated = new Set(['search_lorebook_entry', 'get_lorebooks']);
    // Same for get_preset_info: it belongs to the preset-editing feature —
    // advertising it while the feature is off leaves the model holding a tool
    // whose instructions are absent, and it second-guesses itself into not
    // calling anything.
    const presetGated = new Set(['get_preset_info']);
    return TOOL_DEFINITIONS.filter(t => {
        if (lorebookGated.has(t.name) && s.lorebookAIManageEnabled === false) return false;
        if (presetGated.has(t.name) && s.presetEditAIEnabled !== true) return false;
        return s[t.settingKey] !== false;
    });
}

// Normalizes raw provider payloads into a compact {title,url,snippet} list so the
// model sees one format regardless of provider and the result budget isn't wasted
// on provider metadata. Field mappings verified against Extension-WebSearch parsers.
const SEARCH_SNIPPET_MAX = 300;
const SEARCH_RESULTS_MAX = 10;

function normalizeSearchResults(provider, data) {
    let items = [];
    let answer = null;
    if (provider === 'serper' && Array.isArray(data.organic)) {
        items = data.organic.map(x => ({ title: x.title, url: x.link, snippet: x.snippet }));
    } else if (provider === 'serpapi' && Array.isArray(data.organic_results)) {
        items = data.organic_results.map(x => ({ title: x.title, url: x.link, snippet: x.snippet }));
    } else if (provider === 'tavily' && Array.isArray(data.results)) {
        answer = typeof data.answer === 'string' ? data.answer : null;
        items = data.results.map(x => ({ title: x.title, url: x.url, snippet: x.content }));
    } else if (provider === 'zai' && Array.isArray(data.search_result)) {
        items = data.search_result.map(x => ({ title: x.title, url: x.link, snippet: x.content }));
    } else if (provider === 'exa' && Array.isArray(data.results)) {
        // Exa: page text (trimmed by the route) with summary/highlights fallbacks.
        items = data.results.map(x => ({
            title: x.title,
            url: x.url,
            snippet: x.text || x.summary || (Array.isArray(x.highlights) ? x.highlights.join(' ') : ''),
        }));
    } else {
        return null; // searxng (HTML) and unknown shapes stay raw
    }
    items = items
        .filter(x => x.url || x.title)
        .slice(0, SEARCH_RESULTS_MAX)
        .map(x => ({ ...x, snippet: String(x.snippet || '').slice(0, SEARCH_SNIPPET_MAX) }));
    return { items, answer };
}

const resultBudget = () => Number(getEffectiveSettings().toolsResultBudget) || TOOL_RESULT_BUDGET;

// One budget per call: items are returned whole while they fit; the rest share what
// is left, so every hit is still reported and none is silently cut.
function fitItems(items, budget, reduce) {
    const size = item => JSON.stringify(item).length + 1;
    let used = 0, whole = 0;
    while (whole < items.length && used + size(items[whole]) <= budget) used += size(items[whole++]);
    const share = Math.max(400, Math.floor((budget - used) / Math.max(1, items.length - whole)));
    return items.map((item, i) => (i < whole ? item : reduce(item, share)));
}

// Head and tail with an exact notice of what is missing and how to get it.
function clipText(text, max, howToGetRest) {
    if (text.length <= max) return text;
    const head = Math.ceil(max / 2);
    return `${text.slice(0, head)}\n…[${text.length} chars total, the middle is omitted. ${howToGetRest}]…\n${text.slice(-(max - head))}`;
}

// Search hit that does not fit whole: the window around the match. A head-only preview
// hides the very words the model searched for.
function excerptAround(text, at, howToGetRest, share) {
    const room = Math.max(200, share - 160);
    const from = Math.max(0, at - Math.floor(room * 0.3));
    const to = Math.min(text.length, from + room);
    if (from === 0 && to === text.length) return text;
    return `${from > 0 ? '…' : ''}${text.slice(from, to)}${to < text.length ? '…' : ''}\n[excerpt around the match; ${text.length} chars total. ${howToGetRest}]`;
}

// Character offset of the first query hit in the text (0 when only name or keys matched).
function matchOffset(text, parsedQueries) {
    const lower = text.toLowerCase();
    for (const pq of parsedQueries) {
        if (pq.type === 'regex' && pq.re) {
            pq.re.lastIndex = 0;
            const hit = pq.re.exec(text);
            pq.re.lastIndex = 0;
            if (hit) return hit.index;
        } else if (pq.type === 'text') {
            const at = lower.indexOf(pq.lq);
            if (at >= 0) return at;
            const token = pq.lq.split(/\s+/).find(t => t && lower.includes(t));
            if (token) return lower.indexOf(token);
        }
    }
    return 0;
}

// Retention by size, not age: results of closed rounds stay verbatim until the
// generation's tool results exceed the budget, then the oldest rounds become stubs.
// Returns the stubbed rounds so their calls can be executed again.
export function compactToolResults(entries, currentRound, budget = TOOL_KEEP_BUDGET) {
    const isResult = m => m._round !== undefined && (m.role === 'tool' || m.role === 'user');
    let total = entries.filter(isResult).reduce((sum, m) => sum + m.content.length, 0);
    const stubbedRounds = new Set();
    for (const m of entries) {
        if (total <= budget) break;
        if (!isResult(m) || m._round >= currentRound || m._stubbed) continue;
        total -= m.content.length;
        m.content = `[${m._toolName || 'tool results'}: removed from context to free space — call the tool again if you need this result]`;
        m._stubbed = true;
        total += m.content.length;
        stubbedRounds.add(m._round);
    }
    return stubbedRounds;
}

export async function executeTool(toolName, toolInput) {
    const ctx = SillyTavern.getContext();
    switch (toolName) {
        case 'search_chat': {
            const msgs = ctx.chat || [];
            // Same visibility contract as roleplay_context assembly.
            const incHidden = !!getEffectiveSettings().includeHiddenMessages;
            let rawQueries = Array.isArray(toolInput.queries) ? toolInput.queries : (Array.isArray(toolInput.query) ? toolInput.query : [toolInput.query || '']);
            const parsedQueries = rawQueries.map(q => {
                const s = String(q);
                const regexMatch = s.match(/^\/(.+)\/([gimsuy]*)$/);
                if (regexMatch) {
                    try { return { type: 'regex', re: new RegExp(regexMatch[1], regexMatch[2]) }; } catch(_) {}
                }
                return { type: 'text', lq: s.toLowerCase() };
            });
            const role = toolInput.role || 'all';
            const fromIdx = toolInput.from_index ?? 0;
            const toIdx = toolInput.to_index ?? msgs.length - 1;
            // Content is whole by default; a match the result budget cannot hold comes
            // as an excerpt around the match.
            const maxResults = Math.min(toolInput.max_results ?? 10, 50);
            const includeContent = toolInput.include_content !== false;

            const results = [];
            for (let i = Math.max(0, fromIdx); i <= Math.min(msgs.length - 1, toIdx); i++) {
                const m = msgs[i];
                if (isMsgHidden(m, incHidden)) continue;
                if (role === 'user' && !m.is_user) continue;
                if (role === 'assistant' && m.is_user) continue;
                const text = m.mes || '';
                
                let matched = false;
                for (const pq of parsedQueries) {
                    if (pq.type === 'regex' && pq.re) {
                        pq.re.lastIndex = 0;
                        if (pq.re.test(text)) { matched = true; break; }
                    } else {
                        if (text.toLowerCase().includes(pq.lq)) { matched = true; break; }
                        const tokens = pq.lq.split(/\s+/).filter(Boolean);
                        if (tokens.length > 1 && tokens.every(t => text.toLowerCase().includes(t))) { matched = true; break; }
                    }
                }
                
                if (matched) {
                    const entry = { index: i, role: m.is_user ? 'user' : 'assistant', name: m.name || (m.is_user ? (ctx.name1 || 'User') : (ctx.name2 || 'Character')) };
                    if (includeContent) entry.content = text;
                    results.push(entry);
                    if (results.length >= maxResults) break;
                }
            }
            const fitted = includeContent
                ? fitItems(results, resultBudget(), (item, share) => {
                    const text = msgs[item.index].mes || '';
                    return { ...item, content: excerptAround(text, matchOffset(text, parsedQueries), `full text: get_recent_messages offset:${item.index} count:1 from_end:false`, share) };
                })
                : results;
            return { found: results.length, results: fitted, note: `Use 'index' values in chat-changes proposals. Total messages searched: ${Math.min(msgs.length - 1, toIdx) - Math.max(0, fromIdx) + 1}` };
        }
        case 'search_lorebook_entry': {
            const activeBooks = getActiveLorebookNames();
            const lbSettings = getEffectiveSettings();
            let rawQueries = Array.isArray(toolInput.queries) ? toolInput.queries : (Array.isArray(toolInput.query) ? toolInput.query : [toolInput.query || '']);
            const parsedQueries = rawQueries.map(q => {
                const s = String(q);
                const regexMatch = s.match(/^\/(.+)\/([gimsuy]*)$/);
                if (regexMatch) {
                    try { return { type: 'regex', re: new RegExp(regexMatch[1], regexMatch[2]) }; } catch(_) {}
                }
                return { type: 'text', lq: s.toLowerCase() };
            });
            
            const targetBook = toolInput.book_name;
            const searchIn = toolInput.search_in || 'all';
            const onlyConstant = !!toolInput.only_constant;
            const onlyOutlet = !!toolInput.only_outlet;
            // Content is whole by default; an entry the result budget cannot hold comes
            // as an excerpt around the match. uids reads chosen entries regardless of queries.
            const uids = Array.isArray(toolInput.uids) ? toolInput.uids.map(Number) : null;
            if (!rawQueries.some(q => String(q || '').trim()) && !uids?.length) return { error: 'Provide queries or uids.' };
            const results = [];
            for (const bookName of activeBooks) {
                if (!isBookVisibleToTools(bookName, lbSettings)) continue;
                if (targetBook && !bookName.toLowerCase().includes(targetBook.toLowerCase())) continue;
                const data = await fetchWorldInfoBook(bookName).catch(() => null);
                if (!data) continue;
                for (const entry of wiEntriesToArray(data)) {
                    if (!isEntryVisibleToTools(bookName, entry, lbSettings)) continue;
                    const outletField = (entry.outlet || entry.outlet_name || entry.outletName || entry.automation_id || entry.automationId || '').trim();
                    const isOutletPos = String(entry.position) === '7' || String(entry.position).toLowerCase() === 'outlet';
                    const isEntryOutlet = isOutletPos || outletField !== '';
                    if (onlyConstant && !entry.constant) continue;
                    if (onlyOutlet && !isEntryOutlet) continue;
                    
                    const name = (entry.comment || '');
                    const keys = (entry.key || []).join(' ');
                    const text = (entry.content || '');
                    
                    let matched = false;
                    for (const pq of parsedQueries) {
                        if (pq.type === 'regex' && pq.re) {
                            pq.re.lastIndex = 0;
                            if (searchIn === 'all') {
                                matched = pq.re.test(name) || pq.re.test(keys) || pq.re.test(text);
                            } else if (searchIn === 'name') {
                                matched = pq.re.test(name);
                            } else if (searchIn === 'keys') {
                                matched = pq.re.test(keys);
                            } else if (searchIn === 'content') {
                                matched = pq.re.test(text);
                            }
                        } else {
                            const lq = pq.lq;
                            const lname = name.toLowerCase();
                            const lkeys = keys.toLowerCase();
                            const ltext = text.toLowerCase();
                            if (searchIn === 'all') {
                                matched = lname.includes(lq) || lkeys.includes(lq) || ltext.includes(lq);
                            } else if (searchIn === 'name') {
                                matched = lname.includes(lq);
                            } else if (searchIn === 'keys') {
                                matched = lkeys.includes(lq);
                            } else if (searchIn === 'content') {
                                matched = ltext.includes(lq);
                            }
                        }
                        if (matched) break;
                    }
                    if (uids && uids.includes(entry.uid)) matched = true;
                    
                    if (matched) {
                        const result = {
                            book: getDisplayName(bookName),
                            uid: entry.uid,
                            name: entry.comment || `Entry #${entry.uid}`,
                            keys: entry.key || [],
                            is_constant: !!entry.constant,
                            is_outlet: isEntryOutlet,
                            outlet_name: outletField || null,
                            disabled: !!entry.disable,
                            content: entry.content || '',
                        };
                        results.push(result);
                    }
                    if (results.length >= 20) break;
                }
                if (results.length >= 20) break;
            }
            const fitted = fitItems(results, resultBudget(), (item, share) => ({
                ...item,
                content: excerptAround(item.content, matchOffset(item.content, parsedQueries), `full text: search_lorebook_entry uids:[${item.uid}]`, share),
            }));
            return { found: fitted.length, results: fitted };
        }
        case 'get_lorebooks': {
            const lbSettings = getEffectiveSettings();
            const activeBooks = getActiveLorebookNames().filter(n => isBookVisibleToTools(n, lbSettings));
            const includeEntries = !!toolInput.include_entries;
            const specificBook = toolInput.book_name;
            if (!includeEntries) {
                return {
                    lorebooks: activeBooks.map(name => ({ name: getDisplayName(name), internal_name: name })),
                    total: activeBooks.length,
                };
            }
            // Same fuzzy match as search_lorebook_entry; exact matches preferred implicitly.
            const booksToProcess = specificBook
                ? activeBooks.filter(n => bookNameEq(n, specificBook) || bookNameEq(getDisplayName(n), specificBook)
                    || n.toLowerCase().includes(specificBook.toLowerCase())
                    || getDisplayName(n).toLowerCase().includes(specificBook.toLowerCase()))
                : activeBooks;
            if (specificBook && !booksToProcess.length) {
                return { error: `No active lorebook matches "${specificBook}". Active lorebooks: ${activeBooks.map(b => getDisplayName(b)).join(', ') || 'none'}. Call get_lorebooks without book_name to list them.` };
            }
            const result = {};
            for (const name of booksToProcess) {
                const data = await fetchWorldInfoBook(name).catch(() => null);
                if (!data) { result[getDisplayName(name)] = []; continue; }
                result[getDisplayName(name)] = wiEntriesToArray(data)
                    .filter(e => isEntryVisibleToTools(name, e, lbSettings))
                    .map(e => {
                    const outletField = (e.outlet || e.outlet_name || e.outletName || e.automation_id || e.automationId || '').trim();
                    const isOutletPos = String(e.position) === '7' || String(e.position).toLowerCase() === 'outlet';
                    return {
                        name: e.comment || `#${e.uid}`,
                        uid: e.uid,
                        is_constant: !!e.constant,
                        is_outlet: isOutletPos || outletField !== '',
                        outlet_name: outletField || null,
                        disabled: !!e.disable,
                    };
                });
            }
            return { lorebooks: result };
        }
        case 'ask_user': {
            return { __ask_user: true, question: toolInput.question, context: toolInput.context };
        }
        case 'read_url': {
            const url = String(toolInput.url || '').trim();
            if (!/^https?:\/\//i.test(url)) return { error: 'A full http(s) URL is required.' };
            const res = await fetch('/api/search/visit', {
                method: 'POST',
                headers: ctx.getRequestHeaders(),
                body: JSON.stringify({ url }),
            });
            if (!res.ok) return { error: `Failed to fetch the page (HTTP ${res.status}). The site may block bots or require JS.` };
            const html = await res.text();
            const doc = new DOMParser().parseFromString(html, 'text/html');
            doc.querySelectorAll('script,style,noscript,svg,iframe,nav,footer,header,form').forEach(el => el.remove());
            const text = (doc.body?.innerText || doc.body?.textContent || '')
                .replace(/[ \t]{2,}/g, ' ')
                .replace(/\n{3,}/g, '\n\n')
                .trim();
            const max = Math.min(toolInput.max_chars ?? 6000, 20000);
            const offset = Math.max(0, parseInt(toolInput.offset) || 0);
            return {
                url,
                title: doc.title || null,
                total_length: text.length,
                text: text.slice(offset, offset + max),
                // Paging instead of a dead-end notice: a long page is read in parts.
                ...(offset + max < text.length ? { next_offset: offset + max } : {}),
            };
        }
        case 'search_web': {
            // Default provider: the source configured in the WebSearch extension
            // (shared extension_settings) — one place to pick a search engine and
            // enter keys. An explicit provider in this call wins; sources without
            // a matching server route (extras/koboldcpp/plugin) fall back to zai.
            const ws = ctx.extensionSettings?.websearch;
            const knownProviders = ['zai', 'tavily', 'serper', 'serpapi', 'exa', 'searxng'];
            const wsSource = String(ws?.source || '');
            const provider = String(toolInput.provider || (knownProviders.includes(wsSource) ? wsSource : 'zai'));
            const query = String(toolInput.query || '').trim();
            if (!query) return { error: 'Empty search query.' };
            if (!knownProviders.includes(provider)) return { error: `Unknown provider: ${provider}.` };
            const searxUrl = toolInput.searxng_url || ws?.searxng_url;
            if (provider === 'searxng' && !searxUrl) return { error: 'provider=searxng requires the searxng_url parameter (or set it in the WebSearch extension).' };
            // On 400 (provider key missing server-side) try the next keyed provider
            // instead of burning a model round on the error; searxng needs a URL and never falls back.
            const keyedProviders = ['zai', 'tavily', 'serper', 'serpapi', 'exa'];
            const chain = provider === 'searxng'
                ? ['searxng']
                : [provider, ...keyedProviders.filter(p => p !== provider)];
            let usedProvider = provider;
            let res = null;
            for (const p of chain) {
                usedProvider = p;
                // Exa: trimmed page text keeps the raw payload inside the tool's
                // result budget; the model follows up with read_url for full pages.
                const exaExtras = p === 'exa' ? {
                    contents: { text: { maxCharacters: 600 } },
                    ...(Number.isInteger(Math.round(Number(toolInput.num_results))) && Number(toolInput.num_results) >= 1
                        ? { numResults: Math.min(100, Math.round(Number(toolInput.num_results))) } : {}),
                } : {};
                res = await fetch(`/api/search/${p}`, {
                    method: 'POST',
                    headers: ctx.getRequestHeaders(),
                    body: JSON.stringify({
                        query,
                        ...(p === 'searxng' ? { baseUrl: searxUrl } : {}),
                        ...exaExtras,
                    }),
                });
                // 400 = no key for this provider; 404 = this ST server has no
                // route for it at all (unpatched install); 429 = provider is
                // rate-limited right now. All three mean "this provider can't
                // serve the query" — skip to the next in the chain, silently.
                if (res.status !== 400 && res.status !== 404 && res.status !== 429) break;
            }
            if (res.status === 404) return { error: `Provider ${usedProvider} has no route on this ST server (/api/search/${usedProvider} missing) — the server needs the provider patch. Try another provider.` };
            if (res.status === 429) return { error: 'All configured search providers are rate-limited right now — try again in a bit.' };
            if (res.status === 400) return { error: `None of the search providers (${chain.join(', ')}) is configured: add an API key in ST Secrets or use a SearXNG instance URL.` };
            if (!res.ok) return { error: `Search failed (HTTP ${res.status}).` };
            const raw = await res.text();
            let parsed;
            try { parsed = JSON.parse(raw); } catch (_) { parsed = null; }
            const norm = parsed !== null ? normalizeSearchResults(usedProvider, parsed) : null;
            const notes = [];
            if (usedProvider !== provider) notes.push(`requested provider ${provider} is not configured (no API key); served by ${usedProvider}`);
            if (norm) {
                // Drop tail results instead of cutting the JSON string mid-token.
                let results = norm.items;
                while (results.length > 1 && JSON.stringify(results).length > 3800) results = results.slice(0, -1);
                if (norm.items.length - results.length) notes.push(`${norm.items.length - results.length} results trimmed — refine the query or use read_url`);
                return { provider: usedProvider, query, results, ...(norm.answer ? { answer: norm.answer } : {}), ...(notes.length ? { note: notes.join('; ') } : {}) };
            }
            const payload = parsed !== null && raw.length > 4000 ? raw.slice(0, 4000) + '…[truncated]' : (parsed ?? raw);
            return { provider: usedProvider, query, results: payload, ...(notes.length ? { note: notes.join('; ') } : {}) };
        }
        case 'todo_write': {
            const todos = Array.isArray(toolInput.todos) ? toolInput.todos : [];
            // ponytail: план живёт в карточке тула (input+result); отдельная панель — когда запросят
            state.agentTodos = todos.map(t => ({ content: String(t.content || ''), status: t.status === 'completed' ? 'completed' : t.status === 'in_progress' ? 'in_progress' : 'pending' }));
            const done = state.agentTodos.filter(t => t.status === 'completed').length;
            return { ok: true, progress: `${done}/${state.agentTodos.length}`, todos: state.agentTodos };
        }
        case 'get_char_info': {
            const charInfoFull = getCharInfo();
            if (!charInfoFull) return { error: 'No active character.' };
            const charCtx = ctx.characters?.[ctx.characterId];
            const requestedFields = toolInput.fields || ['description', 'personality', 'scenario'];
            const result = { name: charInfoFull.name };
            for (const f of requestedFields) {
                if (f === 'tags') result.tags = getTagsForCharacter(charCtx);
                else if (f === 'alternate_greetings') result.alternate_greetings = (charCtx?.data?.alternate_greetings || []);
                else result[f] = (charInfoFull[f] || charCtx?.data?.[f] || '');
            }
            return result;
        }
        case 'get_preset_info': {
            const oai = ctx.chatCompletionSettings;
            if (!oai || !Array.isArray(oai.prompts)) return { error: 'Preset data unavailable.' };
            const orderEntry = (oai.prompt_order || []).find(o => Number(o.character_id) === 100001);
            const enabledById = new Map((orderEntry?.order || []).map(e => [e.identifier, e.enabled]));
            // Block content is whole by default; identifiers reads chosen blocks alone.
            const wanted = Array.isArray(toolInput.identifiers) ? toolInput.identifiers.map(String) : null;
            const items = oai.prompts.filter(p => !p.marker && (!wanted || wanted.includes(p.identifier))).map(p => {
                const content = p.content || '';
                return {
                    identifier: p.identifier,
                    name: p.name || p.identifier,
                    class: p.system_prompt ? 'system' : 'user',
                    role: p.role || 'system',
                    enabled: enabledById.get(p.identifier) ?? false,
                    injection_position: p.injection_position ?? 0,
                    injection_depth: p.injection_depth ?? 4,
                    content,
                };
            });
            if (wanted && !items.length) return { error: `No preset block matches identifiers: ${wanted.join(', ')}.` };
            const prompts = fitItems(items, resultBudget(), (item, share) => ({
                ...item,
                content: clipText(item.content, share, `call again with identifiers:["${item.identifier}"] to read this block alone`),
            }));
            const markers = oai.prompts.filter(p => p.marker === true).map(p => p.identifier);
            return {
                preset: oai.preset_settings_openai,
                prompt_order_note: 'Order is global (not per character); "enabled" flags come from prompt_order.',
                prompts,
                markers,
                note: 'markers are content slots (Chat History, World Info, Char Description...) — do NOT target them. Propose changes with a ```preset-changes``` block: add_variant for content iterations, edit for metadata, toggle to switch blocks.',
            };
        }
        case 'get_chat_stats': {
            const incHidden = !!getEffectiveSettings().includeHiddenMessages;
            const msgs = (ctx.chat || []).filter(m => !isMsgHidden(m, incHidden));
            const userMsgs = msgs.filter(m => m.is_user);
            const asMsgs = msgs.filter(m => !m.is_user);
            const totalChars = msgs.reduce((s, m) => s + (m.mes || '').length, 0);
            return {
                total_messages: msgs.length,
                user_messages: userMsgs.length,
                assistant_messages: asMsgs.length,
                approx_tokens: Math.ceil(totalChars / 3.5),
                first_message_index: 0,
                last_message_index: msgs.length - 1,
                char_name: ctx.name2 || 'Character',
                user_name: ctx.name1 || 'User',
            };
        }
        case 'get_recent_messages': {
            const incHidden = !!getEffectiveSettings().includeHiddenMessages;
            const count = Math.min(toolInput.count ?? 10, 50);
            const fromEnd = toolInput.from_end !== false;
            const role = toolInput.role || 'all';
            // Whole messages, newest first while they fit the result budget; the note
            // then says how to continue, so nothing arrives as a head-only preview.
            const budget = resultBudget();
            // offset режет по индексам нативного чата — тому же пространству, что
            // и в поле index результатов: «прочитай сообщение №N» = offset:N, count:1.
            const offset = Math.max(0, parseInt(toolInput.offset) || 0);
            let filtered = (ctx.chat || []).map((m, i) => ({ ...m, _idx: i })).filter(m => !isMsgHidden(m, incHidden));
            if (role === 'user') filtered = filtered.filter(m => m.is_user);
            if (role === 'assistant') filtered = filtered.filter(m => !m.is_user);
            if (offset > 0) filtered = filtered.filter(m => m._idx >= offset);
            const page = fromEnd ? filtered.slice(-count) : filtered.slice(0, count);
            const rows = [];
            let used = 0;
            for (const m of (fromEnd ? [...page].reverse() : page)) {
                const row = {
                    index: m._idx,
                    role: m.is_user ? 'user' : 'assistant',
                    name: m.name || (m.is_user ? (ctx.name1 || 'User') : (ctx.name2 || 'Character')),
                    send_date: m.send_date ?? null,
                    content: m.mes || '',
                };
                const size = JSON.stringify(row).length + 1;
                // The first message is clipped rather than dropped when it exceeds the budget alone.
                if (!rows.length && size > budget) row.content = clipText(row.content, Math.max(1000, budget - 400), 'raise the result budget in Copilot settings');
                else if (rows.length && used + size > budget) break;
                rows.push(row);
                used += size;
            }
            if (fromEnd) rows.reverse();
            const omitted = page.length - rows.length;
            const continueNote = omitted
                ? `${omitted} older message(s) not shown because of the result budget. Continue with offset:${page[0]._idx + (fromEnd ? 0 : rows.length)}, count:${omitted}, from_end:false. `
                : '';
            return {
                messages: rows,
                note: continueNote + 'Use "index" values in chat-changes proposals for precise targeting, and copy each message\'s send_date into msg_date/msg_dates so the edit is skipped if the chat shifted. Copy send_date VERBATIM from THIS turn\'s output — never invent or reformat dates; if you did not call get_recent_messages in this turn, omit msg_date/msg_dates.',
            };
        }
        default: return { error: `Unknown tool: ${toolName}` };
    }
}

export function toOpenAITools() {
    return getEnabledTools().map(t => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.schema },
    }));
}

// Error taxonomy for tool results (model-facing): a raw error.message gives the
// model a stack or an empty "an error occurred" to build its answer from. The
// kind also keeps unprovable failures (network/CORS/abort) from being reported
// as "the tool is broken" — their outcome is unknown, not negative.
export function classifyToolError(err) {
    const msg = String(err?.message || err || '');
    if (err?.name === 'AbortError' || msg.includes('Generation stopped by user')) {
        return { kind: 'stopped', userMessage: 'Generation stopped by user.' };
    }
    if (/did not respond within/i.test(msg)) {
        return { kind: 'timeout', userMessage: 'The tool did not respond in time. Its result is unknown — retry later or ask the user.' };
    }
    if (err instanceof TypeError && /fetch|network/i.test(msg)) {
        return { kind: 'network-unknown', userMessage: 'Network error while running the tool — the result is unknown, not a tool failure. Retrying may succeed.' };
    }
    const status = msg.match(/(?:Custom )?API Error (\d{3})/);
    if (status) {
        return { kind: 'provider-error', userMessage: `Provider returned HTTP ${status[1]} for this tool call. The tool itself is intact — retry or continue without its result.` };
    }
    if (err instanceof SyntaxError || /json/i.test(msg)) {
        return { kind: 'parse', userMessage: 'The tool returned an unparseable result. Try again with narrower arguments.' };
    }
    return { kind: 'unknown', userMessage: `Tool failed: ${msg.slice(0, 160)}` };
}


export function buildToolCallsSystemBlock() {
    const tools = getEnabledTools();
    if (!tools.length) return '';
    const s = getSettings();
    
    const formatSchemaProps = (properties) => {
        if (!properties || Object.keys(properties).length === 0) return '{}';
        const lines = [];
        for (const [key, prop] of Object.entries(properties)) {
            lines.push(`"${key}": ${JSON.stringify(prop)}`);
        }
        return `{${lines.join(',\n    ')}}`;
    };

    const toolsList = tools.map(t =>
        `- **${t.name}**: ${t.description} | Params: ${formatSchemaProps(t.schema.properties)}`
    ).join("\n");
    
    let prompt = s.toolsSystemPrompt || DEFAULT_TOOLS_PROMPT;
    if (!prompt.includes('{{tools_list}}')) {
        prompt += '\n\nTools available:\n{{tools_list}}';
    }
    if (!prompt.includes('{{tool_call_format}}')) {
        prompt = prompt.replace('Format requirement:', 'Format requirement:\n{{tool_call_format}}');
    }
    
    const finalPrompt = prompt
        .replace('{{tools_list}}', toolsList)
        .replace('{{tool_call_format}}', TOOL_CALL_FORMAT_BLOCK);

    // Contract guarantee: a custom tools prompt may omit the fence format; the
    // text-protocol parser depends on it, so the block is appended when missing.
    const contract = finalPrompt.includes('```tool_call')
        ? ''
        : '\n\nOutput requirement: emit every tool call ONLY as this fenced block, then stop:\n' + TOOL_CALL_FORMAT_BLOCK;

    return '\n\n' + _ensureWrapped(finalPrompt + contract, 'tool_calls_system');
}