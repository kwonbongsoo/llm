// 한자와 일본어 문자를 모델이 아예 고르지 못하게 막는 llama-server 문법(GBNF)을 만듭니다.
// 문법은 요청의 grammar 필드로 보내며, 추론(thinking) 부분에도 똑같이 적용됩니다.

// 막을 문자 범위 [시작, 끝]. 감지용 정규식과 문법을 이 목록 하나에서 만듭니다.
const BANNED_RANGES = [
    [0x3040, 0x30FF],   // 히라가나, 가타카나
    [0x31F0, 0x31FF],   // 가타카나 확장
    [0x3400, 0x4DBF],   // 한자 확장 A
    [0x4E00, 0x9FFF],   // 한자
    [0xF900, 0xFAFF],   // 호환용 한자
    [0xFF66, 0xFF9F],   // 반각 가타카나
    [0x20000, 0x2FA1F], // 한자 확장 B 이후
];

const hex = (code, width) => code.toString(16).toUpperCase().padStart(width, '0');
const gbnfChar = (code) => (code > 0xFFFF ? `\\U${hex(code, 8)}` : `\\u${hex(code, 4)}`);
const BANNED_GBNF = BANNED_RANGES.map(([from, to]) => `${gbnfChar(from)}-${gbnfChar(to)}`).join('');

/** 한자, 히라가나, 가타카나 감지용. 문법을 무시하는 모델 서버를 쓸 때의 확인용입니다. */
export const HANJA_OR_KANA = new RegExp(
    `[${BANNED_RANGES.map(([from, to]) => `\\u{${hex(from, 4)}}-\\u{${hex(to, 4)}}`).join('')}]`, 'u');

/** 자유 형식 글(마크다운 등)용 문법. 막은 문자만 빼고 무엇이든 쓸 수 있습니다. */
export const NO_HANJA_KANA_GRAMMAR = `root ::= [^${BANNED_GBNF}]*`;

/**
 * JSON 스키마를 문법으로 바꿉니다. 형식을 강제하면서 문자열 안의 한자와 일본어도 막습니다.
 * (llama-server는 json_schema와 grammar를 함께 받지 않으므로 스키마를 문법으로 직접 옮깁니다)
 * 지원: object(모든 속성 필수, 적힌 순서대로), array(minItems, maxItems), string, integer
 */
export function jsonGrammar(schema) {
    const rules = [
        // \uXXXX 이스케이프는 막은 문자를 돌려 쓸 수 있으므로 허용하지 않습니다.
        `char ::= [^"\\\\\\x00-\\x1F${BANNED_GBNF}] | "\\\\" ["\\\\/bfnrt]`,
        'string ::= "\\"" char* "\\""',
        'integer ::= "-"? ("0" | [1-9] [0-9]{0,15})',
        'ws ::= [ \\n\\t]{0,8}',
    ];

    const visit = (node, name) => {
        if (node.type === 'string') return 'string';
        if (node.type === 'integer') return 'integer';
        if (node.type === 'array') {
            const item = visit(node.items, `${name}-item`);
            const min = node.minItems ?? 0;
            const rest = `("," ws ${item} ws){${Math.max(min - 1, 0)},${node.maxItems == null ? '' : node.maxItems - 1}}`;
            const filled = `${item} ws ${rest}`;
            rules.push(`${name} ::= "[" ws ${min > 0 ? filled : `(${filled})?`} "]"`);
            return name;
        }
        if (node.type === 'object') {
            const members = Object.entries(node.properties).map(([key, child]) =>
                `${JSON.stringify(JSON.stringify(key))} ws ":" ws ${visit(child, `${name}-${key.replace(/[^A-Za-z0-9]/g, '-')}`)}`);
            rules.push(`${name} ::= "{" ws ${members.join(' ws "," ws ')} ws "}"`);
            return name;
        }
        throw new Error(`jsonGrammar: 지원하지 않는 스키마 타입 (${node.type})`);
    };

    const top = visit(schema, 'value');
    return [`root ::= ${top}`, ...rules].join('\n');
}
