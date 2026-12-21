// 키워드 검색 점수 (위키 검색과 코드 인덱스 검색이 같이 씁니다)
const countOccurrences = (text, term) => text.split(term).length - 1;

/**
 * 검색어마다 필드별 등장 횟수(최대 5회)에 가중치를 곱해 더하고,
 * 맞힌 검색어 비율을 곱해 여러 검색어를 맞힌 항목을 우선합니다.
 * @param {[string, number][]} fields [소문자로 바꾼 텍스트, 가중치]
 * @param {string[]} terms 소문자 검색어
 */
export function scoreFields(fields, terms) {
    let score = 0;
    let matchedTerms = 0;
    for (const term of terms) {
        let termScore = 0;
        for (const [text, weight] of fields) termScore += Math.min(countOccurrences(text, term), 5) * weight;
        if (termScore > 0) matchedTerms++;
        score += termScore;
    }
    return terms.length ? score * (matchedTerms / terms.length) : 0;
}

// 코드 인덱스 검색용 점수. 위의 scoreFields와 다른 점:
// - 같은 단어가 여러 번 나와도 점수가 조금만 오릅니다. (한 단어만 반복하는 항목이 여러 검색어를 고르게 맞힌 항목을 이기지 않도록)
// - 검색어 전체가 붙어서 나오면 점수를 더 줍니다. 띄어쓰기는 무시합니다. ("세션 저장"으로 "세션저장"도 찾음)
// - 목록 필드(키워드, 심볼 이름)는 항목 단위로 봅니다. 검색어와 똑같은 항목을 더 쳐주고,
//   순서를 반영하는 필드는 앞쪽 항목을 더 쳐줍니다. (모델은 가장 중심이 되는 키워드부터 적습니다)
const REPEAT_BONUS = 0.2;   // 두 번째 등장부터 한 번마다 더하는 비율
const REPEAT_MAX = 3;       // 반복으로 인정하는 최대 횟수
const PHRASE_BONUS = 1;     // 검색어 전체가 붙어서 나올 때 더하는 비율
const EXACT_BONUS = 1.5;    // 목록의 항목이 검색어와 똑같을 때 곱하는 비율
const ORDER_DECAY = 0.04;   // 목록에서 한 칸 뒤로 갈 때마다 줄이는 비율
const ORDER_MIN = 0.6;      // 순서로 줄어드는 한도

const repeat = (count) => 1 + REPEAT_BONUS * Math.min(count - 1, REPEAT_MAX);
const squeeze = (text) => text.replace(/\s+/g, '');

/**
 * @param {{ text?: string, items?: string[], weight: number, ordered?: boolean }[]} fields
 *   text는 문장 필드, items는 목록 필드입니다. 모두 소문자로 바꿔서 넘깁니다.
 *   ordered=true면 목록의 앞쪽 항목을 더 쳐줍니다.
 * @param {string[]} terms 소문자 검색어
 */
export function scoreFieldsBalanced(fields, terms) {
    let score = 0;
    let matchedTerms = 0;
    for (const term of terms) {
        let termScore = 0;
        for (const field of fields) {
            if (field.items) {
                let best = 0;
                let count = 0;
                field.items.forEach((item, i) => {
                    if (!item.includes(term)) return;
                    count++;
                    const order = field.ordered ? Math.max(1 - ORDER_DECAY * i, ORDER_MIN) : 1;
                    best = Math.max(best, order * (item === term ? EXACT_BONUS : 1));
                });
                if (count > 0) termScore += field.weight * best * repeat(count);
            } else {
                const count = countOccurrences(field.text, term);
                if (count > 0) termScore += field.weight * repeat(count);
            }
        }
        if (termScore > 0) matchedTerms++;
        score += termScore;
    }
    if (terms.length > 1) {
        const phrase = terms.join('');
        for (const field of fields) {
            const texts = field.items ?? [field.text];
            if (texts.some(text => squeeze(text).includes(phrase))) score += field.weight * PHRASE_BONUS;
        }
    }
    return terms.length ? score * (matchedTerms / terms.length) : 0;
}

export const splitTerms = (query) => String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
