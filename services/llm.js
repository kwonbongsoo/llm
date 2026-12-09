import { ChatOpenAI } from '@langchain/openai';
import { LLM_URL, LLM_MODEL, LLM_MAX_TOKENS, INDEX_MAX_TOKENS } from '../config/env.js';

// llama-server 하나가 채팅, 문서 정제, 위키 가치 평가를 모두 담당합니다.
export const llm = new ChatOpenAI({
    apiKey: 'dummy',
    configuration: { baseURL: LLM_URL },
    model: LLM_MODEL,
    temperature: 0.2,
    maxTokens: LLM_MAX_TOKENS,
});

// 코드 인덱서의 파일/디렉터리 요약용. 파일 수가 많으므로 추론을 끄고 출력을 짧게 제한합니다.
// (llama-server는 chat_template_kwargs.enable_thinking=false 로 추론을 끕니다. reasoning_budget은 효과 없음)
export const indexLlm = new ChatOpenAI({
    apiKey: 'dummy',
    configuration: { baseURL: LLM_URL },
    model: LLM_MODEL,
    temperature: 0.2,
    maxTokens: INDEX_MAX_TOKENS,
    modelKwargs: { chat_template_kwargs: { enable_thinking: false } },
});
