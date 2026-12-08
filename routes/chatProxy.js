import express from 'express';
import { HumanMessage, AIMessage } from '@langchain/core/messages';
import { runGithubAgent } from '../services/agent.js';
import { evaluateAndSaveWiki } from '../services/wikiMaker.js';
import { LLM_MODEL, WIKI_AUTO_SAVE, MAX_HISTORY_CHARS } from '../config/env.js';

const router = express.Router();

// 헬퍼 함수: 메시지에서 텍스트만 추출
const extractUserText = (content) => {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) return content.filter(c => c.type === 'text').map(c => c.text).join('\n');
    return '';
};

// 헬퍼 함수: 스트리밍 SSE 포맷팅
const writeSSE = (res, id, model, content, isTool = false) => {
    const prefix = isTool ? `\n> 🔍 [에이전트] 깃허브 도구(${content}) 사용 중...\n` : content;
    res.write(`data: ${JSON.stringify({
        id, object: 'chat.completion.chunk', model,
        choices: [{ index: 0, delta: { content: prefix }, finish_reason: null }],
    })}\n\n`);
};

// 헬퍼 함수: 컨텍스트 초과 방지. 최근 대화부터 글자 수 한도 안에서만 남깁니다.
const trimHistory = (history) => {
    let total = 0;
    let start = history.length;
    while (start > 0 && total + history[start - 1].content.length <= MAX_HISTORY_CHARS) {
        total += history[--start].content.length;
    }
    if (start > 0) console.log(`[대화 내역] 한도 초과로 오래된 메시지 ${start}개를 제외했습니다.`);
    return history.slice(start);
};

// 헬퍼 함수: 위키 자동 저장 (.env의 WIKI_AUTO_SAVE=true 일 때만 동작)
const maybeSaveWiki = (userText, answer) => {
    if (!WIKI_AUTO_SAVE) return;

    const isAgentToolCall = answer.includes('<tool_call>') ||
        answer.includes('<execute_command>') ||
        answer.includes('<read_file>');

    if (!isAgentToolCall) {
        evaluateAndSaveWiki(userText, answer);
    } else {
        console.log('[에이전트 필터] 기계적 명령(Tool Call) 루프 감지 - 위키 저장을 생략합니다.\n');
    }
};

router.post('/chat/completions', async (req, res) => {
    const { messages, stream, model } = req.body;
    const targetModel = model || LLM_MODEL;
    const id = `chatcmpl-${Date.now()}`;

    // 대화 내역 및 마지막 질문 파싱
    const fullHistory = [];
    let lastUserText = "";

    messages.forEach((m, i) => {
        const textContent = extractUserText(m.content);
        if (!textContent) return;

        if (i === messages.length - 1 && m.role === 'user') lastUserText = textContent;
        else if (m.role === 'user') fullHistory.push(new HumanMessage(textContent));
        else if (m.role === 'assistant') fullHistory.push(new AIMessage(textContent));
    });

    try {
        console.log('API 요청 (에이전트):', lastUserText.slice(0, 50).replace(/\n/g, ' '), '...');

        const chatHistory = trimHistory(fullHistory);
        const agentEvents = runGithubAgent(lastUserText, chatHistory);
        let fullAgentResponse = ""; // 💡 위키 저장을 위해 전체 응답을 모아둘 변수

        // ============================================================================
        // [A] 스트리밍 방식 응답
        // ============================================================================
        if (stream) {
            res.setHeader('Content-Type', 'text/event-stream');
            res.setHeader('Cache-Control', 'no-cache');
            res.setHeader('Connection', 'keep-alive');

            for await (const event of agentEvents) {
                if (event.type === 'text') {
                    fullAgentResponse += event.content; // 텍스트 조각 모으기
                    writeSSE(res, id, targetModel, event.content);
                } else if (event.type === 'tool') {
                    writeSSE(res, id, targetModel, event.name, true);
                }
            }

            res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', model: targetModel, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
            res.write(`data: [DONE]\n\n`);
            res.end();

            // ============================================================================
            // [B] 일반(Non-Stream) 방식 응답
            // ============================================================================
        } else {
            for await (const event of agentEvents) {
                if (event.type === 'text') fullAgentResponse += event.content;
            }

            res.json({
                id, object: 'chat.completion', model: targetModel,
                choices: [{ index: 0, message: { role: 'assistant', content: fullAgentResponse }, finish_reason: 'stop' }],
            });
        }

        maybeSaveWiki(lastUserText, fullAgentResponse);
    } catch (err) {
        console.error('라우터 에러:', err.message);
        if (!res.headersSent) res.status(500).json({ error: { message: err.message } });
        else res.end();
    }
});

export default router;
