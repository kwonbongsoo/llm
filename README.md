# Local AI Second Brain Server

> Claude Code와 나눈 대화, 쌓아둔 메모를 **로컬 LLM이 Obsidian 위키로 정리**해 주는 서버입니다.
> 모델은 내 PC의 `llama-server`(Qwen4) 하나만 쓰고, 대화 내용은 밖으로 나가지 않습니다.

## 문제

개발하면서 이런 일이 반복됩니다.

- Claude Code에게서 얻은 유용한 답변이 세션을 닫으면 사라진다.
- 웹에서 모은 자료를 Obsidian에 넣어두고 정리는 미룬다.
- 같은 내용을 AI에게 여러 번 다시 물어본다.

## 핵심 기능

평소처럼 Claude Code를 쓰거나 메모를 폴더에 넣어두면, 나머지는 로컬 모델이 백그라운드에서 처리합니다.

### 1. Claude Code 대화를 위키로 정리

세션이 끝나거나 30분간 조용해지면, 그 세션의 새 대화만 읽어 주제별 문서를 만듭니다.

- 인사나 진행 상황 보고 같은 대화는 넣지 않고, 보관할 주제만 고릅니다.
- 문서 아래에 해당 대화의 질문과 답변 원문을 접이식으로 붙입니다.
- 훅은 알림만 보내므로 Claude Code를 막지 않습니다. 서버가 꺼져 있어도 Claude Code는 그대로 동작합니다.

### 2. 메모와 스크랩 정제

`1_Raw_Inbox` 폴더에 `.txt`, `.md` 파일을 넣으면 목차와 요약이 갖춰진 문서로 바꿉니다.

- 완성된 문서는 `2_Wiki_Auto`로, 원본은 `3_Raw_Archive`로 옮깁니다.
- 서버가 꺼져 있던 동안 쌓인 파일은 다음 시작 때 처리합니다.

### 3. 쌓인 위키 검색 (MCP)

Claude Code가 "저번에 llama-server 어떻게 설정했지?" 같은 질문에 위키를 찾아보고 답합니다.

- 검색은 제목, 태그, 핵심 요약만 돌려주고 본문은 필요한 문서만 읽어 토큰을 아낍니다.
- 폴더의 파일을 직접 읽으므로 서버가 꺼져 있어도 동작합니다.

### 4. 코드 인덱스 (개발 중)

`indexer build`로 레포를 미리 요약해 두면, Claude Code가 요약을 조회해 볼 파일을 좁힌 뒤 필요한 코드만 읽습니다.

- 선언과 줄 번호, import 관계는 코드에서 직접 뽑고, 역할과 키워드는 로컬 모델이 씁니다.
- 바뀐 파일만 다시 요약하고, 인덱스 유무에 따른 토큰 사용량을 비교하는 명령이 있습니다.

**Serena와 함께 쓸 때**

[Serena](https://github.com/oraios/serena)는 언어 서버로 심볼을 찾고 고치는 MCP 서버입니다. 코드 인덱스와 일부만 겹치고 주로 하는 일이 달라서, 단계를 나눠 함께 씁니다.

| | 코드 인덱스 | Serena |
|---|---|---|
| 맡는 단계 | 어느 파일을 볼지 고르기 | 고른 파일을 정확히 읽고 고치기 |
| 찾는 기준 | 기능을 부르는 말 ("재연결", "가격 계산") | 심볼 이름, 정규식 |
| 근거 | 로컬 모델이 미리 써 둔 요약 | 언어 서버가 분석한 현재 코드 |

- **겹치는 부분:** 파일의 선언 목록과 레포 전체 구조는 양쪽 모두 줍니다. 선언과 참조를 정확히 봐야 할 때는 Serena를 씁니다.
- **인덱스만 하는 일:** 이름을 모르는 상태에서 역할과 키워드로 파일을 찾는 것입니다. 함께 쓸 때 인덱스의 가치는 여기에 있습니다.
- **아직 검증하지 않았습니다.** 요약이 실제로 탐색을 줄이는지는 "Serena만"과 "Serena + 인덱스"를 `indexer measure`로 비교해 확인할 예정입니다.

1~3은 [동작 방식](docs/how-it-works.md), 4는 [코드 인덱스](docs/code-index.md)에 자세히 있습니다.

## 구조

```
                        ┌─ Claude Code, Continue, Cline 등 (모델을 직접 사용)
llama-server :8080 ─────┤
   (Qwen4)              └─ 이 서버 :3000 ──→ Obsidian Vault
                              ▲   ▲   ▲
        Claude Code Stop 훅 ──┘   │   └── VSCode Continue (채팅)
                    1_Raw_Inbox 폴더 감시
```

`llama-server`는 공용 모델 서버이고, 이 서버는 그 모델로 저장할 가치를 판단하고 위키 문서를 만드는 역할만 합니다.

## 빠른 시작

```powershell
# 1. 모델 서버 실행 (포트 8080, 모델 이름 qwen4)
D:\llama.cpp\start-qwen4.ps1

# 2. .env 작성 (아래 참고) 후 위키 서버 실행
npm install
npm start

# 3. 위키 검색을 Claude Code에 등록
claude mcp add --scope user wiki -- node D:/langchain-coding-server/mcp/wiki-server.js
```

`.env`에는 최소한 아래 네 값이 필요합니다.

```env
PORT=3000
OBSIDIAN_BASE_PATH=./Obsidian_Vault
LLM_BASE_URL=http://localhost:8080/v1
LLM_MODEL=qwen4
```

Claude Code 대화를 위키로 쌓으려면 훅 등록이 한 번 더 필요합니다. [설치 가이드 4단계](docs/setup.md#4단계--claude-code-훅-등록)를 따라 하세요.

## 문서

| 문서 | 내용 |
|---|---|
| [설치 가이드](docs/setup.md) | 사용 모델, 환경 변수 전체, 훅 등록, MCP 등록 |
| [서버 실행 가이드](docs/server-startup.md) | 서버 켜고 끄기, 게임할 때의 운영, 과거 세션 정리, 문제 해결 |
| [동작 방식](docs/how-it-works.md) | 입력 경로 세 가지, 위키 작성 규칙, MCP 검색, 사용 시나리오 |
| [코드 인덱스](docs/code-index.md) | 인덱스 생성, 저장 형식, 조회 툴, 효과 측정 |
| [참조](docs/reference.md) | API, 프로젝트 폴더 구조 |
