# 설치 가이드

[← README](../README.md)

처음 한 번 하는 설정입니다. 설치를 마친 뒤 평소에 서버를 켜고 끄는 방법, 게임할 때의 운영, 과거 세션을 직접 정리시키는 방법은 [서버 실행 가이드](server-startup.md)에 따로 정리돼 있습니다.

## 사용 모델

| 역할 | 모델 | 실행 방식 | 담당 업무 |
|---|---|---|---|
| **공용 엔진** | Qwen4 35B-A3B (GGUF, UD-Q4_K_M) | llama.cpp `llama-server` | 대화 가치 평가, 문서 정제, 채팅 답변 |

> 모델 파일은 약 33GB입니다. VRAM을 다른 프로그램(게임 등)과 나눠 쓰면 속도가 크게 떨어집니다.

## 1단계 — 모델 서버 실행

llama.cpp 폴더의 실행 스크립트로 `llama-server`를 먼저 띄웁니다. (포트 8080, 모델 이름 `qwen4`, 컨텍스트 131072)

```powershell
D:\llama.cpp\start-qwen4.ps1
```

## 2단계 — 환경 변수 설정

루트 디렉토리에 `.env` 파일을 만들고 아래 내용을 채워 넣습니다.

```env
# 서버 포트
PORT=3000

# Obsidian Vault 경로 (절대 경로 또는 이 폴더 기준 상대 경로)
OBSIDIAN_BASE_PATH=./Obsidian_Vault

# LLM 서버 주소 (llama-server, OpenAI 호환)
LLM_BASE_URL=http://localhost:8080/v1
LLM_MODEL=qwen4

# 경로 3(채팅)의 대화를 위키로 자동 저장할지 여부
WIKI_AUTO_SAVE=false

# 깃허브 토큰 (선택. 없으면 비로그인 호출 한도로 동작)
GITHUB_TOKEN=
```

필요하면 아래 값도 조절할 수 있습니다. (괄호 안은 기본값)

| 변수 | 설명 |
|---|---|
| `LLM_MAX_TOKENS` (8192) | 응답 1회 최대 토큰 수 (모델의 추론 토큰 포함) |
| `MAX_HISTORY_CHARS` (120000) | 채팅에서 모델에 넘길 이전 대화의 최대 글자 수. 넘으면 오래된 메시지부터 제외 |
| `MAX_AGENT_STEPS` (6) | 한 질문에서 깃허브 도구를 반복 사용할 수 있는 최대 횟수 |
| `SESSION_IDLE_MINUTES` (30) | 세션이 이 시간 동안 조용하면 정리 시작. 짧을수록 문서가 잘게 나뉨 |
| `SESSION_CHUNK_CHARS` (120000) | 세션 정리 때 모델에 한 번에 넘길 대화 최대 글자 수. 넘으면 구간으로 나눠 처리 |
| `SESSION_MIN_CHARS` (400) | 새 답변이 이보다 적으면 정리하지 않고 다음 대화와 함께 처리 |
| `INDEX_FILE_MAX_CHARS` (200000) | 코드 인덱서: 파일이 이보다 길면 앞부분만 보고 요약하고, 주의할 점에 그 사실을 적음 |
| `INDEX_MAX_TOKENS` (600) | 코드 인덱서: 파일·폴더 요약 1회 최대 출력 토큰 |
| `INDEX_REFRESH_MINUTES` (10) | 코드 인덱서: 위키 서버가 밀린 요약을 확인하는 간격(분). 0이면 끔 |
| `INDEX_REFRESH_MAX_FILES` (100) | 코드 인덱서: 밀린 파일이 이보다 많으면 자동으로 요약하지 않음 |
| `INDEX_PROMPT_VERSION` (v3) | 코드 인덱서: 요약 프롬프트를 바꿨을 때 올리면 전체를 다시 요약 |

## 3단계 — 설치 및 실행

```bash
# 패키지 설치
npm install

# 서버 시작
npm start
```

## 4단계 — Claude Code 훅 등록

Claude Code 전역 설정(`~/.claude/settings.json`)에 Stop 훅과 SessionEnd 훅을 추가합니다. 두 훅은 같은 스크립트를 씁니다. 경로는 이 폴더 위치에 맞게 바꿉니다.

```json
{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node",
            "args": ["D:/langchain-coding-server/hooks/claude-stop-hook.js"],
            "async": true,
            "timeout": 15
          }
        ]
      }
    ],
    "SessionEnd": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node",
            "args": ["D:/langchain-coding-server/hooks/claude-stop-hook.js"],
            "timeout": 5
          }
        ]
      }
    ]
  }
}
```

위키 서버 주소가 기본값(`http://localhost:3000`)과 다르면 환경 변수 `WIKI_SERVER_URL`로 지정합니다.

## 5단계 — 위키 검색 등록 (MCP)

쌓인 위키를 Claude Code가 검색할 수 있도록 MCP 서버를 전역으로 등록합니다.

```bash
claude mcp add --scope user wiki -- node D:/langchain-coding-server/mcp/wiki-server.js
```

등록 후 새로 시작한 세션부터 "저번에 llama-server 어떻게 설정했지?" 같은 질문에 위키를 찾아보고 답합니다.
