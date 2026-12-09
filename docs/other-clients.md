# 다른 AI 도구에서 쓰기

[← README](../README.md)

이 서버는 Claude Code를 기준으로 만들었지만, Claude Code에 묶인 부분은 "대화를 받아오는 입력" 하나입니다. 이 문서는 Codex, Grok 같은 다른 도구에서 어디까지 쓸 수 있고 어떻게 연결하는지 설명합니다.

## 도구별로 되는 것

| 기능 | Claude Code | Grok CLI | Codex CLI | 그 외 MCP 클라이언트 |
|---|---|---|---|---|
| 위키 검색 (`search_wiki`, `read_wiki`) | 됨 | 됨 | 됨 | 됨 |
| 코드 인덱스 조회 (`get_overview` 등 4개) | 됨 | 됨 | 됨 | 됨 |
| 요청한 내용을 위키에 저장 (`save_to_wiki`) | 됨 | 됨 | 됨 | 됨 |
| 대화를 위키로 자동 정리 | 훅 | 훅 (Claude Code 설정을 그대로 읽음) | 세션 폴더 감시 | 공용 형식으로 기록을 남기면 됨 |
| 토큰 측정 (`indexer measure`) | 됨 | 안 됨 | 안 됨 | 안 됨 |

- **MCP 툴은 도구를 가리지 않습니다.** `mcp/wiki-server.js`는 표준 입출력(stdio) 방식의 일반 MCP 서버입니다.
- **원격 MCP만 받는 서비스에는 그대로 붙지 않습니다.** API가 인터넷 주소(HTTP)의 MCP 서버만 받는 경우입니다. 개인 위키를 인터넷에 여는 일이라 이 서버는 그 방식을 넣지 않았습니다.
- **`indexer measure`는 Claude Code 전용입니다.** 토큰 사용량 기록 형식이 도구마다 달라 다른 도구의 세션은 읽지 못합니다.

## Grok CLI

Grok CLI는 Claude Code의 설정을 읽어 오므로, Claude Code에 이미 연결해 두었다면 따로 할 일이 거의 없습니다.

| 항목 | Grok이 읽는 곳 | 할 일 |
|---|---|---|
| MCP 서버 | `~/.claude.json` | 없음. Claude Code에 등록한 `wiki` 서버가 그대로 연결됨 (실제 세션에서 툴 7개 연결 확인) |
| 훅 | `~/.claude/settings.json` | 작업 폴더를 신뢰(trust)해야 실행됨. [설치 가이드 4단계](setup.md#4단계--claude-code-훅-등록)의 훅이 Grok에서도 실행됨 |
| 탐색 규칙 | `CLAUDE.md`, `AGENTS.md` | 없음. 둘 다 읽음 |

- **훅 하나로 두 도구를 처리합니다.** `hooks/claude-stop-hook.js`는 입력을 보고 Claude Code인지 Grok인지 구분합니다. Grok이면 세션 폴더에서 `chat_history.jsonl`을 찾아 서버에 알립니다.
- **훅이 실행되지 않으면 폴더 감시를 씁니다.** 폴더를 신뢰하지 않았거나 Grok 설정에서 Claude 호환을 꺼 두었다면 `.env`에 `SESSION_WATCH_DIRS=grok=~/.grok/sessions`를 넣습니다. 이름을 `grok`으로 적어야 세션 폴더의 다른 `.jsonl` 파일을 기록으로 잘못 읽지 않습니다.
- **대화를 압축하거나 되돌리면 그 구간은 건너뜁니다.** `/compact`나 `/rewind`는 기록 파일을 다시 써서 줄 수가 줄어듭니다. 이때는 이미 정리한 내용과 겹치지 않도록 그 시점을 새 기준으로 삼고, 그 뒤의 대화부터 정리합니다.

## MCP 서버 등록

Grok CLI는 위 표대로 Claude Code의 등록을 그대로 씁니다. Codex CLI는 `~/.codex/config.toml`에 아래를 추가합니다. 경로는 이 폴더 위치에 맞게 바꿉니다. (이 설정은 Codex를 설치해 확인한 것이 아니므로, 안 되면 Codex 문서의 MCP 항목을 확인하세요)

```toml
[mcp_servers.wiki]
command = "node"
args = ["D:/langchain-coding-server/mcp/wiki-server.js"]
```

다른 클라이언트도 "명령어 `node`, 인자 `mcp/wiki-server.js`의 절대 경로"로 등록하면 됩니다.

코드 인덱스는 클라이언트가 알려주는 작업 폴더(roots)로 레포를 찾습니다. 작업 폴더를 알려주지 않는 클라이언트에서 "인덱스 없음"이 나오면 툴의 `repo` 인자로 레포 경로를 직접 넘깁니다.

## 대화를 위키로 정리하기

대화가 위키 서버에 들어오는 길은 세 가지입니다. 어느 길로 들어와도 그 뒤의 처리(조용해지면 정리, 새 대화만 읽기, 주제별 문서 작성)는 같습니다.

### 1. 세션 폴더 감시 (Codex 등 기록 파일을 남기는 도구)

`.env`에 기록 폴더를 적어 두면, 그 안의 기록 파일이 커질 때마다 세션 정리를 예약합니다.

```env
SESSION_WATCH_DIRS=codex=~/.codex/sessions
```

- **형식:** `이름=폴더`를 `;`로 구분해 여러 개 적습니다. 이름은 기록 형식(`claude`, `codex`, `grok`, `generic`)이거나 출처에 적을 도구 이름입니다. 이름을 생략하면 파일 내용으로 형식을 판별합니다.
- **10초마다 파일 크기를 확인합니다.** 파일 변경 알림이나 수정 시각은 쓰지 않습니다. Windows에서 Codex는 기록 파일을 연 채로 덧붙이는데, 이 경우 세션이 끝날 때까지 변경 알림도 오지 않고 수정 시각도 바뀌지 않기 때문입니다.
- **정리 시점:** 종료 신호가 없으므로 항상 세션이 `SESSION_IDLE_MINUTES`(기본 30분) 동안 조용해진 뒤에 정리합니다.
- **서버가 켜진 뒤의 변화만 봅니다.** 이미 있던 기록과 서버가 꺼져 있던 동안의 대화는 정리하지 않습니다. 그 세션에서 대화를 이어가면 밀린 부분까지 함께 정리됩니다.

### 2. 알림 보내기 (훅이나 알림 스크립트가 있는 도구)

Claude Code 훅이 하는 것과 같은 요청을 직접 보냅니다. `source`는 생략할 수 있습니다.

```powershell
$body = @{ session_id = '<세션 ID>'; transcript_path = '<기록 파일 경로>'; cwd = '<작업 폴더>'; source = 'codex'; ended = $true } | ConvertTo-Json
Invoke-RestMethod http://localhost:3000/wiki/session-activity -Method Post -ContentType 'application/json; charset=utf-8' -Body ([System.Text.Encoding]::UTF8.GetBytes($body))
```

### 3. 직접 저장 요청 (기록 파일이 없는 도구)

대화 중에 "이거 위키에 저장해줘"라고 하면 AI가 `save_to_wiki`를 호출합니다. 내용은 `1_Raw_Inbox`에 파일로 들어가고, 위키 서버가 메모와 같은 방식으로 정리합니다. 위키 서버가 꺼져 있으면 다음에 켤 때 정리됩니다.

## 지원하는 기록 형식

| 형식 | 대상 | 상태 |
|---|---|---|
| `claude` | Claude Code (`~/.claude/projects/`) | 실제 기록으로 확인 |
| `grok` | Grok CLI (`~/.grok/sessions/`) | Grok CLI 1.0.106의 실제 기록으로 확인 |
| `codex` | Codex CLI (`~/.codex/sessions/`) | Codex CLI 0.175.0의 실제 기록으로 확인 |
| `generic` | 그 밖의 도구 | 아래 공용 형식 |

`codex` 형식에서 알아둘 점입니다.

- **공식 문서에는 기록 형식 설명이 없습니다.** 공개 소스(`openai/codex`의 `codex-rs/history`, `protocol`, `rollout`)를 기준으로 만들었고, 이전 기록 방식과 새 기록 방식을 모두 읽습니다. 이전 기록 방식은 실제 기록 없이 소스의 정의에 맞춘 것입니다.
- **최종 답변만 남깁니다.** 작업 도중의 진행 안내("확인해볼게요" 같은 문장)는 뺍니다.
- **7일이 지난 기록은 읽지 못합니다.** Codex가 오래된 기록을 `.jsonl.zst`로 압축하기 때문입니다. 평소처럼 대화 직후에 정리되는 경우에는 영향이 없습니다.
- **형식은 버전에 따라 바뀔 수 있습니다.** 대화가 정리되지 않으면 기록 파일의 줄 구조가 `services/transcripts/codex.js` 위쪽 설명과 맞는지 확인하세요.

### 공용 형식

전용 형식이 없는 도구는 대화를 아래 JSONL로 남기면 됩니다. 한 줄에 메시지 하나 또는 대화 한 쌍을 적습니다.

```jsonl
{"role": "user", "content": "질문", "session_id": "선택", "cwd": "선택"}
{"role": "assistant", "content": "답변"}
{"question": "질문", "answer": "답변"}
```

- `role`은 `user`/`human`, `assistant`/`ai`/`model`을 받습니다.
- `content`는 문자열이거나 `[{ "type": "text", "text": "..." }]` 블록 배열입니다.
- 첫 줄의 `session_id`와 `cwd`는 세션 구분과 출처 표시에 씁니다. 없으면 파일 이름을 세션 ID로 씁니다.

### 새 형식 추가하기

`services/transcripts/`에 파일을 하나 만들고 `index.js`의 `ADAPTERS`에 등록합니다. 내보낼 것은 네 가지입니다.

| 이름 | 역할 |
|---|---|
| `label` | 위키 문서의 출처에 적을 이름 |
| `matches(entry)` | 이 형식의 줄인지 판별 |
| `toTurns(entries, fromLine)` | `fromLine` 줄부터 읽어 `[{ question, answer }]`로 변환 |
| `meta(entries, file)` | `{ sessionId, cwd }` |

## 탐색 규칙 넣기

[코드 인덱스](code-index.md)의 "코드 탐색 규칙"은 도구의 지침 파일에 넣습니다. Claude Code는 `CLAUDE.md`, Codex는 `AGENTS.md`입니다. Grok은 둘 다 읽습니다.
