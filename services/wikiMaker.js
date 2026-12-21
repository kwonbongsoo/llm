import fs from 'fs';
import path from 'path';
import { AIMessage, HumanMessage, SystemMessage } from '@langchain/core/messages';
import { wikiLlm } from './llm.js';
import { HANJA_OR_KANA } from './grammar.js';
import { DIR_WIKI, DIR_ARCHIVE } from '../config/env.js';
import { GATEKEEPER_PROMPT, WIKI_FORMATTER_PROMPT } from '../config/prompts.js';

// 위키 작성 요청. 한자와 일본어 문자는 문법으로 막습니다.
// 문법을 무시하는 모델 서버라서 결과에 섞여 나오면 한 번만 다시 쓰게 합니다.
export async function writeWiki(systemPrompt, userContent) {
    const messages = [new SystemMessage(systemPrompt), new HumanMessage(userContent)];
    const output = (await wikiLlm.invoke(messages)).content.trim();
    if (!HANJA_OR_KANA.test(output)) return output;

    console.log('[사서] 한자/일본어가 섞여 있어 한 번 다시 작성합니다.');
    const retry = (await wikiLlm.invoke([
        ...messages,
        new AIMessage(output),
        new HumanMessage('방금 출력에 한자 또는 일본어 문자가 섞여 있습니다. 같은 내용을 한글로만(필요한 기술 용어는 영어 허용) 다시 작성하세요. 형식과 출력 규칙은 그대로 지키세요.'),
    ])).content.trim();
    if (HANJA_OR_KANA.test(retry)) console.log('[사서] 다시 작성한 결과에도 한자/일본어가 남아 있습니다.');
    return retry;
}

/**
 * 문서 맨 위 속성(frontmatter)에 source(어느 도구에서 나온 내용인지)를 넣습니다.
 * 모델이 쓰는 값이 아니라 서버가 아는 값이므로 코드에서 직접 넣습니다.
 */
export function withSource(content, source) {
    const value = String(source || '').replace(/\s+/g, ' ').trim();
    if (!value) return content;
    // YAML에서 따옴표가 필요한 문자가 있으면 따옴표로 감쌉니다.
    const line = `source: ${/^[\w가-힣][\w가-힣 .\-]*$/.test(value) ? value : JSON.stringify(value)}`;

    const frontmatter = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!frontmatter) return `---\n${line}\n---\n${content}`;
    const body = frontmatter[1].split(/\r?\n/).filter(l => !/^source:/.test(l)).join('\n');
    return `---\n${body}\n${line}\n---${content.slice(frontmatter[0].length)}`;
}

// 원문을 Obsidian 접이식 인용 블록으로 감쌉니다. (원문 안의 제목이 문서 목차에 섞이지 않도록)
const asFoldedQuote = (title, text) =>
    `> [!quote]- ${title}\n` + text.split('\n').map(line => `> ${line}`).join('\n');

/**
 * 정리본 아래에 대화 원문을 붙여 위키 폴더에 저장합니다.
 * (정리 과정의 오류를 원문으로 확인할 수 있도록 원문은 모델을 거치지 않고 그대로 붙입니다)
 * @param {string} wikiContent - 모델이 작성한 정리본 마크다운
 * @param {{question: string, answer: string}[]} exchanges - 원문 대화
 * @param {string} [sourceNote] - 원문 위에 적을 출처 한 줄 (선택)
 * @param {string} [source] - 문서 속성에 넣을 도구 이름 (선택. 예: "Codex")
 * @returns {string} 저장된 문서 제목
 */
export function saveConversationWiki(wikiContent, exchanges, sourceNote = '', source = '') {
    let content = withSource(wikiContent.replace('{{DATE}}', new Date().toISOString().split('T')[0]), source);

    const titleMatch = content.match(/# (.*)/);
    const safeTitle = titleMatch ? titleMatch[1].replace(/[/\\?%*:|"<>]/g, '').trim() : 'Uncategorized';
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');

    const single = exchanges.length === 1;
    const originals = exchanges.map((e, i) =>
        `${asFoldedQuote(single ? '질문' : `질문 ${i + 1}`, e.question)}\n\n${asFoldedQuote(single ? '답변' : `답변 ${i + 1}`, e.answer)}`
    ).join('\n\n');

    content += `\n\n---\n\n## 원문\n\n${sourceNote ? `${sourceNote}\n\n` : ''}${originals}\n`;

    fs.writeFileSync(path.join(DIR_WIKI, `${safeTitle}_${timestamp}.md`), content, 'utf-8');
    return safeTitle;
}

// (1) 채팅 기록 평가 및 위키 저장
export async function evaluateAndSaveWiki(userText, aiResponse, source = '채팅') {
    try {
        console.log('[사서] 대화 내용 위키 저장 가치 평가 중...');
        const evaluationContent = `[사용자 질문]\n${userText}\n\n[AI 답변]\n${aiResponse}`;

        // [SAVE] 표시가 있을 때만 저장합니다. (본문에 'SKIP'이라는 단어가 들어간 문서도 저장되도록 표시 기준으로만 판단)
        const output = await writeWiki(GATEKEEPER_PROMPT, evaluationContent);
        const saveIndex = output.indexOf('[SAVE]');
        if (saveIndex === -1) {
            console.log('[사서] 일회성 대화로 판단하여 저장을 생략합니다.\n');
            return;
        }

        const wikiContent = output.slice(saveIndex + '[SAVE]'.length).trim();
        const safeTitle = saveConversationWiki(wikiContent, [{ question: userText, answer: aiResponse }], '', source);
        console.log(`[사서] 실시간 대화 위키 저장 완료: ${safeTitle}\n`);
    } catch (err) {
        console.error('위키 가치 평가 실패:', err.message);
    }
}

// (2) Raw 파일 위키 변환 및 아카이브 이동
export async function processSingleFile(filePath, fileName) {
    const archiveFilePath = path.join(DIR_ARCHIVE, fileName);

    try {
        console.log(`AI 변환 중... : ${fileName}`);
        const rawContent = fs.readFileSync(filePath, 'utf-8');

        let finalMarkdown = await writeWiki(WIKI_FORMATTER_PROMPT, `[사용자 수집 Raw 데이터]\n\n${rawContent}`);
        finalMarkdown = finalMarkdown.replace('{{DATE}}', new Date().toISOString().split('T')[0]);
        // save_to_wiki 로 들어온 파일은 앞부분에 "출처: 도구 이름" 줄이 있습니다. 없으면 직접 넣은 메모입니다.
        const rawSource = rawContent.slice(0, 500).match(/^출처:\s*(.+)$/m)?.[1];
        finalMarkdown = withSource(finalMarkdown, rawSource || '메모');

        const safeTitleMatch = finalMarkdown.match(/# (.*)/);
        let safeTitle = safeTitleMatch ? safeTitleMatch[1].replace(/[/\\?%*:|"<>]/g, '').trim() : path.parse(fileName).name;

        fs.writeFileSync(path.join(DIR_WIKI, `${safeTitle}.md`), finalMarkdown, 'utf-8');
        fs.renameSync(filePath, archiveFilePath);

        console.log(`위키 저장 완료: ${safeTitle}.md\n`);
    } catch (err) {
        console.error(`처리 실패 [${fileName}]:`, err.message);
    }
}