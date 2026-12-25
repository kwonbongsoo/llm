# 참조

[← README](../README.md)

## API

| 메서드 | 경로 | 설명 |
|---|---|---|
| `POST` | `/wiki/session-activity` | `{ session_id, transcript_path, cwd?, source?, ended? }`를 받아 세션 정리를 예약. `source`는 기록 형식 또는 도구 이름. 접수 즉시 `202` 응답 |
| `POST` | `/wiki/evaluate` | `{ question, answer, source? }` 대화 한 쌍을 직접 넘겨 위키 저장 가치를 평가. 접수 즉시 `202` 응답 |
| `POST` | `/v1/chat/completions` | OpenAI 호환 채팅 (스트리밍 지원, 깃허브 검색 도구 포함) |
| `GET` | `/health` | 서버 상태 확인 |

## 프로젝트 폴더 구조

```
/
├── config/       환경 변수 및 AI 프롬프트 설정
├── hooks/        세션 알림 훅 스크립트 (Claude Code, Codex CLI, Grok CLI 공용)
├── routes/       위키 평가 API, OpenAI 호환 채팅 API
├── services/     파일 감시자, LLM 연동, 깃허브 에이전트, 위키 생성 로직
│   └── transcripts/  세션 기록 형식별 해석 (claude, codex, grok, generic)
├── data/         세션별 정리 진행 상태 (자동 생성)
├── logs/         훅 실패 로그 (자동 생성)
├── mcp/          위키 검색·저장 + 코드 인덱스 조회 MCP 서버
├── indexer/      코드 인덱서 CLI (인덱스 생성, git 훅, 검색 평가, 세션 토큰 측정)
├── eval/         검색 평가 질문, 반복 측정 스크립트
├── test/         자동 테스트 (npm test)
├── server.js     서버 진입점
└── .env          설정 파일
```

Obsidian Vault 안에는 아래 폴더가 자동으로 만들어집니다.

| 폴더 | 용도 |
|---|---|
| `1_Raw_Inbox` | 정리할 원본 메모를 넣는 곳 |
| `2_Wiki_Auto` | 완성된 위키 문서가 쌓이는 곳 |
| `3_Raw_Archive` | 처리가 끝난 원본 보관 |
