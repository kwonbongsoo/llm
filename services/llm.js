import { ChatOpenAI } from '@langchain/openai';
import { LLM_URL, LLM_MODEL, LLM_MAX_TOKENS } from '../config/env.js';

// llama-server 하나가 채팅, 문서 정제, 위키 가치 평가를 모두 담당합니다.
export const llm = new ChatOpenAI({
    apiKey: 'dummy',
    configuration: { baseURL: LLM_URL },
    model: LLM_MODEL,
    temperature: 0.2,
    maxTokens: LLM_MAX_TOKENS,
});
