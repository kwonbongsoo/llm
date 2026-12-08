import fs from 'fs';

// 메시지 content(문자열 또는 블록 배열)에서 사람이 읽는 텍스트만 추출
function textOf(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) return content.filter(b => b?.type === 'text').map(b => b.text).join('\n');
    return '';
}

// 사용자가 직접 입력한 글만 남깁니다. (시스템이 끼워 넣은 블록과 알림은 제외)
function cleanUserText(text) {
    const cleaned = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
    return cleaned.startsWith('<') ? '' : cleaned;
}

/**
 * Claude Code 세션 기록(JSONL)을 fromLine 줄부터 읽어 "질문 + 답변" 단위로 묶습니다.
 * 도구 호출과 도구 출력, 내부 기록은 모두 제외하고 사람이 읽는 텍스트만 남깁니다.
 * @returns {{ turns: {question: string, answer: string}[], totalLines: number }}
 */
export function readTurns(transcriptPath, fromLine = 0) {
    const raw = fs.readFileSync(transcriptPath, 'utf-8');
    const lines = raw.split('\n');
    lines.pop(); // 마지막 조각은 빈 문자열이거나 아직 쓰는 중인 줄이므로 제외
    const totalLines = lines.length;

    const turns = [];
    let current = null;

    for (let i = fromLine; i < totalLines; i++) {
        if (!lines[i]) continue;
        let entry;
        try { entry = JSON.parse(lines[i]); } catch { continue; }
        if (entry.isSidechain || entry.isMeta || entry.isCompactSummary) continue;

        if (entry.type === 'user') {
            const question = cleanUserText(textOf(entry.message?.content));
            if (!question) continue; // 도구 결과나 시스템 알림
            current = { question, answer: '' };
            turns.push(current);
        } else if (entry.type === 'assistant' && current) {
            const text = textOf(entry.message?.content).trim();
            if (text) current.answer += (current.answer ? '\n\n' : '') + text;
        }
    }

    return { turns: turns.filter(t => t.answer), totalLines };
}
