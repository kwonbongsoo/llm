// Claude Code 세션 기록 (~/.claude/projects/<폴더>/<세션ID>.jsonl)
import path from 'path';
import { textOf, createTurnBuilder } from './util.js';

export const label = 'Claude Code';

export const matches = (e) => (e.type === 'user' || e.type === 'assistant') && typeof e.message === 'object' && e.message !== null;

// 사용자가 직접 입력한 글만 남깁니다. (시스템이 끼워 넣은 블록과 알림은 제외)
function cleanUserText(text) {
    const cleaned = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
    return cleaned.startsWith('<') ? '' : cleaned;
}

/** 도구 호출과 도구 출력, 내부 기록은 모두 제외하고 사람이 읽는 텍스트만 남깁니다. */
export function toTurns(entries, fromLine) {
    const builder = createTurnBuilder();
    for (let i = fromLine; i < entries.length; i++) {
        const entry = entries[i];
        if (!entry || entry.isSidechain || entry.isMeta || entry.isCompactSummary) continue;

        if (entry.type === 'user') {
            const question = cleanUserText(textOf(entry.message?.content));
            if (question) builder.question(question); // 비어 있으면 도구 결과나 시스템 알림
        } else if (entry.type === 'assistant') {
            builder.answer(textOf(entry.message?.content).trim());
        }
    }
    return builder.result();
}

export function meta(entries, file) {
    const withId = entries.find(e => e?.sessionId);
    const withCwd = entries.find(e => e?.cwd);
    return { sessionId: withId?.sessionId || path.basename(file, '.jsonl'), cwd: withCwd?.cwd || '' };
}
