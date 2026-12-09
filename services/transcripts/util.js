// 기록 형식마다 공통으로 쓰는 도우미

const TEXT_BLOCK_TYPES = new Set(['text', 'input_text', 'output_text']);

/** 메시지 content(문자열 또는 블록 배열)에서 사람이 읽는 텍스트만 추출합니다. */
export function textOf(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content.filter(b => TEXT_BLOCK_TYPES.has(b?.type) && typeof b.text === 'string').map(b => b.text).join('\n');
    }
    return '';
}

/**
 * "질문 하나 + 그 뒤의 답변들"로 묶는 누적기입니다.
 * 질문 없이 시작된 답변(이미 정리한 질문의 뒷부분)은 버립니다.
 */
export function createTurnBuilder() {
    const turns = [];
    let current = null;
    return {
        question(text) {
            current = { question: text, answer: '' };
            turns.push(current);
        },
        answer(text) {
            if (current && text) current.answer += (current.answer ? '\n\n' : '') + text;
        },
        result: () => turns.filter(t => t.answer),
    };
}
