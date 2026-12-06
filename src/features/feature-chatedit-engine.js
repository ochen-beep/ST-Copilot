import { EXT_DISPLAY, CHAT_EDIT_FORMAT_BLOCK, DEFAULT_CHAT_EDIT_DIRECTIVE } from '../constants.js';
import { getCurrentSession, addMessage } from '../session.js';
import { applyPatchToField, parseLooseJSON, proposalFenceBodyRegex, proposalStripRegexes } from '../utils/util-text.js';
import { escHtml } from '../utils/util-dom.js';
import { _dbgAdd } from '../utils/util-debug.js';

export function buildChatEditAIInstructions(settings) {
    if (!settings.chatEditAIEnabled) return '';
    const ctx = SillyTavern.getContext();
    const stMsgs = ctx.chat || [];
    const chatDisplayName = ctx.chatMetadata?.name || (typeof window.chat_file_name === 'string' ? window.chat_file_name : '') || 'unknown';
    const depth = Math.max(0, parseInt(settings.contextDepth) || 0);
    let slice;
    try {
        const sess = getCurrentSession();
        const picked = sess.pickedChatIndices;
        if (picked && picked.length > 0) {
            slice = picked.filter(i => i >= 0 && i < stMsgs.length);
        } else {
            slice = depth > 0 ? stMsgs.slice(-depth).map((_, i) => stMsgs.length - depth + i) : [];
        }
    } catch(_) {
        slice = depth > 0 ? stMsgs.slice(-depth).map((_, i) => stMsgs.length - depth + i) : [];
    }
    const activeChatIds = slice.map(i => `#${i}`).join(', ') || 'none';
    const base = (settings.chatEditPrompt || DEFAULT_CHAT_EDIT_DIRECTIVE.trim())
        .replace('{{chat_edit_format}}', CHAT_EDIT_FORMAT_BLOCK)
        .replace('{{active_chat_ids}}', activeChatIds);
    const chatNameNote = `\nCurrent chat name: "${chatDisplayName}"`;
    return `<chat_messages_editing>\n${base}${chatNameNote}\n</chat_messages_editing>`;
}

export function parseChatChangesFromText(text) {
    const m = text.match(proposalFenceBodyRegex('chat-changes'));
    if (!m || !m[1].trim()) return null;
    const raw = m[1].trim();
    const data = parseLooseJSON(raw);
    if (data && Array.isArray(data.changes)) return _sanitizeChatChanges(data.changes);
    return null;
}

export function _sanitizeChatChanges(changes) {
    if (!Array.isArray(changes)) return null;
    const valid = [];
    for (const c of changes) {
        if (!c || typeof c !== 'object') continue;
        if (!['replace', 'overwrite', 'prepend', 'append', 'bulk_replace', 'regex', 'delete', 'add', 'hide', 'unhide', 'rename_chat'].includes(c.action)) continue;

        if (c.action === 'rename_chat') {
            if (!c.name?.trim()) continue;
            valid.push(c);
            continue;
        }

        if (c.msg_indices !== undefined) {
            if (typeof c.msg_indices === 'string') {
                c.msg_indices = c.msg_indices.split(',').map(s => parseInt(s.trim())).filter(n => !isNaN(n));
            }
            if (!Array.isArray(c.msg_indices) || !c.msg_indices.length) delete c.msg_indices;
            else c.msg_indices = [...new Set(c.msg_indices)].sort((a, b) => a - b);
        }

        if (c.action === 'add') {
            if (!c.role) c.role = 'assistant';
            if (c.msg_index === undefined) c.msg_index = 99999;
        } else if (c.action === 'bulk_replace' || c.action === 'hide' || c.action === 'unhide') {
            if (c.action === 'bulk_replace' && (!Array.isArray(c.replacements) || (!Array.isArray(c.msg_range) && !Array.isArray(c.msg_indices)))) continue;
            if (c.action === 'bulk_replace') {
                c.replacements = c.replacements.map(r => {
                    if (typeof r === 'object') {
                        r.search = r.search || r.anchor;
                        if (r.search !== undefined) return r;
                    }
                    return null;
                }).filter(Boolean);
            }
        } else {
            if (c.msg_index === undefined && c.msg_id === undefined && c.msg_range === undefined && !c.msg_indices) continue;
        }
        if (c.action === 'replace' && Array.isArray(c.patches)) {
            c.patches = c.patches.map(p => {
                if (typeof p === 'object') {
                    p.search = p.search || p.anchor;
                    if (p.search !== undefined) return p;
                }
                return null;
            }).filter(Boolean);
        }
        valid.push(c);
    }
    return valid.length ? valid : null;
}

export function stripChatChangesBlock(text) {
    const { closed, open } = proposalStripRegexes('chat-changes');
    return text.replace(closed, '').replace(open, '').trim();
}

export function reconstructChatChangesBlock(pendingChanges) {
    if (!pendingChanges.length) return '';
    return '```chat-changes\n{"changes": ' + JSON.stringify(pendingChanges, null, 2) + '}\n```';
}

export function _resolveStMsgByIndexOrId(change) {
    const ctx = SillyTavern.getContext();
    const msgs = ctx.chat || [];
    if (typeof change.msg_index === 'number') {
        if (change.msg_index >= 0 && change.msg_index < msgs.length) {
            return { idx: change.msg_index, msg: msgs[change.msg_index] };
        }
    }
    return null;
}

// Message-updated event per change; the chat itself (serializing the whole chat
// to disk) is saved once at the end of applyChatChanges: a bulk edit of N
// messages used to run N full saveChat calls in a row.
export async function _saveChatMessage(ctx, idx, msg) {
    // Keep the active swipe slot in step with the text. ST itself does this on
    // every message change; a branch cut from a swipe is rebuilt from the slot,
    // so an edit that only touched `mes` would vanish in the new branch.
    if (Array.isArray(msg?.swipes) && Number.isInteger(msg?.swipe_id) && typeof msg.swipes[msg.swipe_id] === 'string') {
        msg.swipes[msg.swipe_id] = msg.mes;
    }
    try {
        const es = ctx.eventSource || window.eventSource;
        const et = ctx.event_types || window.event_types;
        if (es && et?.MESSAGE_UPDATED) {
            es.emit(et.MESSAGE_UPDATED, idx);
        }
    } catch(e) { console.warn('[ChatEdit] Event error:', e); }
}

export async function _saveChatAfterDelete(ctx) {
    // намеренно пусто: сохранение централизовано в конце applyChatChanges
}

async function _persistChat(ctx) {
    try {
        if (typeof ctx.saveChat === 'function') await ctx.saveChat();
        else if (typeof window.saveChat === 'function') await window.saveChat();
    } catch(e) { console.warn('[ChatEdit] Save error:', e); }
}

export function _refreshSTChatDOM(ctx) {
    try {
        const es = ctx.eventSource || window.eventSource;
        const et = ctx.event_types || window.event_types;
        if (es && et?.CHAT_CHANGED) es.emit(et.CHAT_CHANGED);
        if (typeof window.printMessages === 'function') window.printMessages();
        else if (typeof ctx.printMessages === 'function') ctx.printMessages();
    } catch(_) {}
}

export async function logChatEditHistory(changes, statusStr, afterMsgId = null) {
    if (!changes?.length) return;
    try {
        const session = getCurrentSession();
        const icon = statusStr === 'Applied' ? '✓' : (statusStr === 'Rejected' ? '✕' : '·');
        const actionText = statusStr === 'Applied' ? 'ACCEPTED' : (statusStr === 'Rejected' ? 'REJECTED' : 'DISMISSED');
        
        const newLines = changes.map(c => {
            let target = `\`#${escHtml(c.msg_index ?? c.msg_id ?? '?')}\``;
            if (c.msg_range && Array.isArray(c.msg_range)) target = `[${c.msg_range[0]}–${c.msg_range[1]}]`;
            if (Array.isArray(c.msg_indices) && c.msg_indices.length) target = `[${c.msg_indices.join(', ')}]`;
            let extras = c.affectedCount !== undefined ? ` (${c.affectedCount} affected)` : '';
            return `${icon} **${actionText}**: \`${escHtml(c.action)}\` on message ${target}${extras}`;
        });
        
        const uiChatMod = await import('../ui/ui-chat.js');
        if (afterMsgId && uiChatMod.addHistoryToSwipe(afterMsgId, newLines)) return;

        const histText = `**System Notification** — Chat message edits:\n${newLines.join('\n')}`;
        const msg = addMessage(session, 'system', histText, { isChatEditHistory: true, isLBHistory: true, appliedLines: [...newLines] });
        
        const lbUiMod = await import('./feature-lorebook-ui.js');
        if (lbUiMod.appendLBHistoryEl) {
            lbUiMod.appendLBHistoryEl(msg);
        }
    } catch(_) {}
}

// send_date identity for index-addressed changes: proposals may carry
// msg_date (single) / msg_dates (array aligned with msg_indices), copied from
// get_recent_messages output. At apply time the live message must still carry
// the same send_date — an external delete/insert between proposal and apply
// shifts indices, and without this check the mutation lands on a stranger.
// No date provided → legacy unchecked behavior (old proposals stay valid).
export function msgDateFor(change, rawIdx) {
    if (Array.isArray(change?.msg_dates) && Array.isArray(change?.msg_indices)) {
        const pos = change.msg_indices.indexOf(rawIdx);
        if (pos >= 0) return change.msg_dates[pos];
    }
    return change?.msg_date;
}

export function msgDateMatches(msg, expected) {
    if (expected === undefined || expected === null || expected === '') return true;
    return String(msg?.send_date ?? '') === String(expected);
}

export async function applyChatChanges(changes, afterMsgId = null) {
    const ctx = SillyTavern.getContext();
    const msgs = ctx.chat;
    if (!msgs) { toastr.error('[Редактор чата] Нет активного чата.', EXT_DISPLAY); return; }
    const successLog = [];
    // Changes carry indices from the pre-mutation snapshot the model saw, but
    // deletes/inserts earlier in the batch shift live positions. indexDelta
    // converts an original index to its live position at each step.
    let indexDelta = 0;
    const shifted = (i) => (typeof i === 'number' ? i + indexDelta : i);

    for (const change of changes) {
        try {
            if (change.action === 'rename_chat') {
                const newName = change.name.trim();
                const ctx2 = SillyTavern.getContext();
                const oldFileName = window.chat_file_name;
                
                try {
                    if (typeof ctx2.executeSlashCommandsWithOptions === 'function') {
                        // STscript treats top-level | as a command separator and
                        // {{...}} as macros — a model-supplied name must not
                        // carry either past /renamechat.
                        const safeName = newName.replace(/[|{}]/g, ' ').replace(/[\r\n]/g, ' ');
                        await ctx2.executeSlashCommandsWithOptions(`/renamechat ${safeName}`);
                    }
                    
                    if (window.chat_file_name && window.chat_file_name !== oldFileName) {
                        const sess = getCurrentSession();
                        if (sess && sess.stChatId === oldFileName) {
                            sess.stChatId = window.chat_file_name;
                        }
                    }
                    
                    if (ctx2.chatMetadata) {
                        ctx2.chatMetadata.name = newName;
                    }
                    successLog.push(change);
                } catch(e) {
                    console.error('[ChatEdit] Error renaming chat', e);
                }
                continue;
            }
            if (change.action === 'hide' || change.action === 'unhide') {
                const cmd = change.action === 'hide' ? '/hide' : '/unhide';
                if (Array.isArray(change.msg_indices) && change.msg_indices.length) {
                    const valid = change.msg_indices
                        .filter(i => msgDateMatches(msgs[shifted(i)], msgDateFor(change, i)))
                        .map(shifted).filter(i => i >= 0 && i < msgs.length);
                    if (typeof ctx.executeSlashCommandsWithOptions === 'function') {
                        for (const idx of valid) {
                            await ctx.executeSlashCommandsWithOptions(`${cmd} ${idx}-${idx}`);
                        }
                    }
                    successLog.push(Object.assign(change, { affectedCount: valid.length }));
                } else {
                    let startIdx = 0, endIdx = msgs.length - 1;
                    if (Array.isArray(change.msg_range)) {
                        // Range values can reach a slash command — coerce to
                        // integers (raw model strings could carry STscript separators).
                        startIdx = parseInt(shifted(change.msg_range[0]));
                        endIdx = parseInt(shifted(change.msg_range[1]));
                        if (!Number.isInteger(startIdx) || !Number.isInteger(endIdx)) continue;
                    } else if (change.msg_index !== undefined) {
                        startIdx = shifted(parseInt(change.msg_index)); endIdx = startIdx;
                    }
                    if (typeof ctx.executeSlashCommandsWithOptions === 'function') {
                        await ctx.executeSlashCommandsWithOptions(`${cmd} ${startIdx}-${endIdx}`);
                    }
                    successLog.push(Object.assign(change, { affectedCount: endIdx - startIdx + 1 }));
                }
                continue;
            }

            if (change.action === 'add') {
                const isSys = change.role === 'system';
                const isUser = change.role === 'user';
                const newMsg = {
                    name: isSys ? 'System' : (isUser ? (ctx.name1 || 'User') : (ctx.name2 || 'Character')),
                    is_user: isUser,
                    is_system: isSys,
                    send_date: Date.now(),
                    mes: change.content || '',
                    extra: {}
                };
                let insertIdx = msgs.length;
                if (typeof change.msg_index === 'number' && change.msg_index >= 0) {
                    insertIdx = Math.min(shifted(change.msg_index), msgs.length);
                }
                const appended = insertIdx >= msgs.length;
                msgs.splice(insertIdx, 0, newMsg);
                if (!appended) indexDelta += 1; // originals at/after the insert shift down
                await _saveChatAfterDelete(ctx);
                successLog.push(change);
                continue;
            }

            if (change.action === 'bulk_replace' || change.action === 'regex') {
                let targetIndices = [];
                if (Array.isArray(change.msg_indices) && change.msg_indices.length) {
                    const byDate = change.msg_indices.filter(i => msgDateMatches(msgs[shifted(i)], msgDateFor(change, i)));
                    const dateStale = change.msg_indices.length - byDate.length;
                    let includeIndices = byDate;
                    if (dateStale) {
                        // Date-stale messages are NOT auto-dropped from
                        // bulk_replace: replacement anchors prove identity better
                        // than a model-recalled date (models fabricate msg_date
                        // when no fresh get_recent_messages ran this turn). Only
                        // distinctive anchors (>= 12 chars) are trusted — a short
                        // one ('m') matches strangers just as easily. regex has
                        // no anchors, so it keeps the hard filter.
                        const anchorsSpecific = (change.replacements || []).every(rp => ((rp.search ?? '') || rp.anchor || '').trim().length >= 12);
                        if (change.action === 'regex' || !anchorsSpecific) {
                            toastr.warning(`[Редактор чата] ${dateStale} сообщ. пропущено: send_date не совпал (чат менялся с момента proposals)`, EXT_DISPLAY, { timeOut: 8000 });
                            if (!byDate.length) continue;
                        } else {
                            toastr.warning(`[Редактор чата] ${dateStale} сообщ.: send_date не совпал — применяю по совпадению якорей`, EXT_DISPLAY, { timeOut: 8000 });
                            includeIndices = change.msg_indices;
                        }
                    }
                    targetIndices = includeIndices.map(shifted).filter(i => i >= 0 && i < msgs.length);
                } else {
                    let startIdx = 0, endIdx = msgs.length - 1;
                    if (Array.isArray(change.msg_range)) {
                        // Range values can reach a slash command — coerce to
                        // integers (raw model strings could carry STscript separators).
                        startIdx = parseInt(shifted(change.msg_range[0]));
                        endIdx = parseInt(shifted(change.msg_range[1]));
                        if (!Number.isInteger(startIdx) || !Number.isInteger(endIdx)) continue;
                    } else if (change.msg_index !== undefined) {
                        startIdx = shifted(parseInt(change.msg_index)); endIdx = startIdx;
                    }
                    for (let i = Math.max(0, startIdx); i <= Math.min(msgs.length - 1, endIdx); i++) targetIndices.push(i);
                }

                let affected = 0;
                for (const i of targetIndices) {
                    const msg = msgs[i];
                    let content = msg.mes || '';
                    let changed = false;

                    if (change.action === 'bulk_replace') {
                        for (const rp of (change.replacements || [])) {
                            if (!rp.search && !rp.anchor) continue;
                            const { result, matched } = applyPatchToField(content, rp);
                            if (matched) { content = result; changed = true; }
                        }
                    } else if (change.action === 'regex') {
                        try {
                            const m = (change.regex || '').match(/^\/([\s\S]+)\/([a-z]*)$/i);
                            const re = m ? new RegExp(m[1], m[2]) : new RegExp(change.regex, 'g');
                            if (re.test(content)) {
                                content = content.replace(re, change.replace || '');
                                changed = true;
                            }
                        } catch(e) { toastr.error(`[Редактор чата] Неверное регулярное выражение: ${change.regex}`, EXT_DISPLAY); }
                    }

                    if (changed) {
                        msg.mes = content;
                        await _saveChatMessage(ctx, i, msg);
                        affected++;
                    }
                }
                successLog.push(Object.assign(change, { affectedCount: affected }));
                continue;
            }

            if (Array.isArray(change.msg_indices) && change.msg_indices.length) {
                let allSuccess = true;
                const dated = change.msg_indices.filter(i => msgDateMatches(msgs[shifted(i)], msgDateFor(change, i)));
                const dateStale = change.msg_indices.length - dated.length;
                let includeIndices = dated;
                if (dateStale) {
                    // Same policy as bulk_replace above: for 'replace' the patch
                    // anchors prove identity better than a model-recalled date
                    // (models fabricate msg_dates when no fresh snapshot ran this
                    // turn). Only distinctive anchors (>= 12 chars) are trusted —
                    // each patch is re-verified inside the target message below.
                    // Other actions mutate unconditionally, so they keep the hard
                    // date filter.
                    const anchorsSpecific = change.action === 'replace'
                        && (change.patches || []).every(p => ((p.search ?? '') || p.anchor || '').trim().length >= 12);
                    if (!anchorsSpecific) {
                        toastr.warning(`[Редактор чата] ${dateStale} сообщ. пропущено: send_date не совпал (чат менялся с момента proposals)`, EXT_DISPLAY, { timeOut: 8000, preventDuplicates: true });
                        allSuccess = false;
                        if (!dated.length) continue;
                    } else {
                        toastr.warning(`[Редактор чата] ${dateStale} сообщ.: send_date не совпал — применяю по совпадению якорей`, EXT_DISPLAY, { timeOut: 8000, preventDuplicates: true });
                        includeIndices = change.msg_indices;
                    }
                }
                if (!includeIndices.length) continue;
                const sortedIndices = includeIndices.map(shifted).sort((a, b) =>
                    change.action === 'delete' ? b - a : a - b
                );
                let deletedCount = 0;
                for (const idx of sortedIndices) {
                    if (idx < 0 || idx >= msgs.length) {
                        toastr.warning(`[Редактор чата] Сообщение #${idx} не найдено`, EXT_DISPLAY, { timeOut: 6000 });
                        allSuccess = false; continue;
                    }
                    const msg = msgs[idx];
                    if (change.action === 'delete') {
                        msgs.splice(idx, 1);
                        deletedCount++;
                        await _saveChatAfterDelete(ctx);
                        continue;
                    }
                    let content = msg.mes || '';
                    if (change.action === 'overwrite') {
                        content = change.content || '';
                    } else if (change.action === 'prepend') {
                        content = (change.content || '') + content;
                    } else if (change.action === 'append') {
                        content = content + (change.content || '');
                    } else if (change.action === 'replace') {
                        let matched = true;
                        for (const patch of (change.patches || [])) {
                            const { result, matched: m } = applyPatchToField(content, patch);
                            if (!m) { toastr.warning(`[Редактор чата] ANCHOR не найден в #${idx}: «${escHtml((patch.search || patch.anchor || '').slice(0, 60))}»`, EXT_DISPLAY, { timeOut: 8000 }); matched = false; break; }
                            content = result;
                        }
                        if (!matched) { allSuccess = false; continue; }
                    }
                    msg.mes = content;
                    await _saveChatMessage(ctx, idx, msg);
                }
                if (change.action === 'delete') indexDelta -= deletedCount;
                if (allSuccess) successLog.push(change);
                continue;
            }

            if (typeof change.msg_index === 'number') {
                // Resolve against the live position of the original index.
                change.msg_index += indexDelta;
            }
            const resolved = _resolveStMsgByIndexOrId(change);
            if (!resolved) {
                toastr.warning(`[Редактор чата] Сообщение не найдено: Индекс ${change.msg_index ?? change.msg_id}`, EXT_DISPLAY, { timeOut: 6000 });
                continue;
            }
            const { idx, msg } = resolved;

            // Identity guard: the live message must be the one the proposal was
            // made against (send_date copied from get_recent_messages). A date
            // mismatch alone no longer hard-skips 'replace' — its patch anchors
            // prove identity better than a model-recalled date (models sometimes
            // fabricate msg_date when no fresh snapshot ran this turn). Hard
            // guard stays for actions without anchors (overwrite/prepend/
            // append/delete) — those mutate unconditionally.
            const dateOk = msgDateMatches(msg, msgDateFor(change, change.msg_index));
            if (!dateOk && change.action !== 'replace') {
                toastr.warning(`[Редактор чата] Сообщение изменилось с момента proposals (send_date не совпал) — изменение #${idx} пропущено`, EXT_DISPLAY, { timeOut: 8000 });
                continue;
            }

            if (change.action === 'delete') {
                // Splice only: ctx.deleteMessage() splices ctx.chat again, which
                // removes the message that shifted into idx (same contract as the
                // msg_indices path). DOM + disk are handled by _refreshSTChatDOM
                // and _persistChat after the batch loop.
                msgs.splice(idx, 1);
                indexDelta -= 1;
                await _saveChatAfterDelete(ctx);
                successLog.push(change);
                continue;
            }

            let content = msg.mes || '';
            if (change.action === 'overwrite') {
                content = change.content || '';
            } else if (change.action === 'prepend') {
                content = (change.content || '') + content;
            } else if (change.action === 'append') {
                content = content + (change.content || '');
            } else if (change.action === 'replace') {
                let allMatched = true;
                for (const patch of (change.patches || [])) {
                    const { result, matched } = applyPatchToField(content, patch);
                    if (!matched) {
                        toastr.warning(`[Редактор чата] ANCHOR не найден в сообщении ${change.msg_index ?? change.msg_id}: «${escHtml((patch.search || patch.anchor || '').slice(0, 60))}»`, EXT_DISPLAY, { timeOut: 8000 });
                        allMatched = false; break;
                    }
                    content = result;
                }
                if (!allMatched) continue;
            }
            msg.mes = content;
            await _saveChatMessage(ctx, idx, msg);
            successLog.push(change);
        } catch (e) {
            console.error(`[ST-Copilot-Debug] ChatEdit Failed:`, e);
            toastr.error(`[Редактор чата] Ошибка изменения: ${e.message}`, EXT_DISPLAY, { timeOut: 10000 });
        }
    }

    if (successLog.length > 0) {
        await _persistChat(ctx);
        setTimeout(() => _refreshSTChatDOM(ctx), 100);
        await logChatEditHistory(successLog, 'Applied', afterMsgId);
        toastr.success(`[Редактор чата] Применено изменений: ${successLog.length}.`, EXT_DISPLAY);
    }
    _dbgAdd('CHATEDIT_APPLIED', { applied: successLog.length, total: changes.length });
    // Возвращаем фактически применённые изменения: UI сверяется с ними,
    // чтобы не помечать «применено» правки, у которых не совпал якорь.
    return successLog;
}

// Unused swipes are dead weight: only the active one is ever sent to the model
// or shown. Hidden AI messages keep their swipes too, so they are trimmed as
// well; user messages never carry swipes.
export function planSwipeTrim(chat) {
    let removed = 0;
    const messageIds = [];
    for (let i = 0; i < (chat?.length || 0); i++) {
        const m = chat[i];
        if (m.is_user || !Array.isArray(m.swipes) || m.swipes.length <= 1) continue;
        removed += m.swipes.length - 1;
        messageIds.push(i);
    }
    return { removed, messageIds };
}

// ST shows its stop button for exactly as long as its own generation writes
// into the chat. A GENERATION_STARTED/ENDED pair is not usable instead: the
// flag stays stuck on a fresh page load.
export function isStGenerating() {
    const stop = document.getElementById('mes_stop');
    return !!stop && getComputedStyle(stop).display !== 'none';
}

// Direct array edit: ST has no bulk primitive, and its single-swipe delete
// animates and saves once per swipe. swipe_info / swipe_extra are parallel to
// swipes and must shrink with it, or the kept swipe inherits a stranger's data.
export async function applySwipeTrim() {
    const ctx = SillyTavern.getContext();
    const plan = planSwipeTrim(ctx.chat);
    if (!plan.removed) return plan;
    for (const i of plan.messageIds) {
        const m = ctx.chat[i];
        const keep = Math.min(Math.max(Number(m.swipe_id) || 0, 0), m.swipes.length - 1);
        m.swipes = [m.swipes[keep]];
        for (const key of ['swipe_info', 'swipe_extra']) {
            if (Array.isArray(m[key])) m[key] = [m[key][keep] ?? {}];
        }
        m.swipe_id = 0;
        m.mes = m.swipes[0];
    }
    if (ctx.chatMetadata) ctx.chatMetadata.tainted = true;
    await _persistChat(ctx);
    setTimeout(() => _refreshSTChatDOM(ctx), 100);
    return plan;
}