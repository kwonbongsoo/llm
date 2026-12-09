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

export const splitTerms = (query) => String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
