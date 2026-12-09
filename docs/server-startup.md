# 서버 실행 가이드

[← README](../README.md)

로컬 LLM 서버(llama-server)와 위키 서버(Node)를 켜고, 확인하고, 끄는 방법입니다.

## 한눈에 보기

| 서버 | 포트 | 실행 명령 | 역할 | 자원 |
|---|---|---|---|---|
| 모델 서버 | 8080 | `D:\llama.cpp\start-qwen4.ps1` | Qwen4 모델 제공 | VRAM 약 28~29GB |
| 위키 서버 | 3000 | `npm start` (`D:\langchain-coding-server`) | 대화·메모를 위키로 정리 | RAM 약 0.1GB |

- 두 서버는 각각 별도의 터미널 창에서 실행합니다. 창을 닫으면 그 서버가 꺼집니다.
- 켜는 순서는 상관없습니다. 위키 서버는 모델 서버가 없으면 정리를 미뤘다가 다시 시도합니다.
- 위키 검색(MCP)과 Claude Code 훅은 따로 켤 필요가 없습니다. Claude Code가 필요할 때 알아서 실행합니다.

## 켜기

### 1. 모델 서버 (터미널 1)

```powershell
D:\llama.cpp\start-qwen4.ps1
```

로그에 `listening on http://127.0.0.1:8080` 이 나오면 준비된 것입니다. 모델을 읽는 데 수십 초가 걸립니다.

스크립트 실행이 정책 때문에 막히면 아래처럼 실행합니다.

```powershell
pwsh -ExecutionPolicy Bypass -File D:\llama.cpp\start-qwen4.ps1
```

### 2. 위키 서버 (터미널 2)

```powershell
cd D:\langchain-coding-server
npm start
```

`AI 프록시 & 자동화 위키 서버 작동 중: http://localhost:3000` 이 나오면 준비된 것입니다.

### 한 번에 켜기

터미널 하나에서 아래 두 줄을 실행하면 각각 새 창으로 뜹니다.

```powershell
Start-Process pwsh -ArgumentList '-NoExit','-ExecutionPolicy','Bypass','-File','D:\llama.cpp\start-qwen4.ps1' -WorkingDirectory 'D:\llama.cpp'
Start-Process pwsh -ArgumentList '-NoExit','-Command','npm start' -WorkingDirectory 'D:\langchain-coding-server'
```

## 확인하기

```powershell
Invoke-RestMethod http://localhost:8080/health   # 모델 서버: status = ok
Invoke-RestMethod http://localhost:3000/health   # 위키 서버: status = ok
```

- 모델 서버 웹 UI: 브라우저에서 http://localhost:8080
- VRAM 사용량: `nvidia-smi`

## 끄기

각 서버의 터미널 창에서 `Ctrl+C`를 누르거나 창을 닫습니다.

창을 찾기 어려우면 포트로 찾아 종료합니다.

```powershell
$conn = Get-NetTCPConnection -LocalPort 8080 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
if ($conn) { Stop-Process -Id $conn.OwningProcess -Force }
```

위키 서버는 `8080`을 `3000`으로 바꿔 실행합니다.

## 모델 서버 옵션

`start-qwen4.ps1`은 아래 값을 바꿔 실행할 수 있습니다.

| 옵션 | 기본값 | 설명 |
|---|---|---|
| `-Ctx` | 131072 | 전체 컨텍스트 크기(토큰). 클수록 VRAM을 더 씁니다 |
| `-Parallel` | 1 | 동시 처리 슬롯 수. 컨텍스트가 슬롯 수만큼 나뉩니다 |
| `-Port` | 8080 | 포트. 바꾸면 위키 서버 `.env`의 `LLM_BASE_URL`도 같이 바꿔야 합니다 |

```powershell
D:\llama.cpp\start-qwen4.ps1 -Ctx 65536 -Parallel 2
```

- 모델 이름(별칭)은 `qwen4`로 고정돼 있습니다. 위키 서버 `.env`의 `LLM_MODEL`과 같아야 합니다.
- 다른 에이전트는 OpenAI 호환 주소 `http://localhost:8080/v1`, Claude Code는 Anthropic 호환 주소 `http://localhost:8080`으로 연결합니다.

## 상황별 운영

### 게임을 할 때

모델 서버만 끄고 위키 서버는 켜둡니다.

- 모델 서버는 VRAM을 28GB 넘게 쓰므로 게임과 같이 켜면 양쪽 다 느려집니다. 실측으로 생성 속도가 초당 약 180토큰에서 6~108토큰으로 떨어졌습니다.
- 위키 서버는 VRAM을 쓰지 않습니다. 켜두면 Claude Code의 알림을 받아뒀다가, 모델 서버가 다시 켜진 뒤 밀린 대화를 정리합니다.

### 둘 다 꺼져 있을 때

Claude Code는 영향 없이 그대로 동작합니다. 위키 저장만 멈춥니다.

- 위키 서버가 꺼진 동안의 대화는, 같은 세션에서 다음 대화를 할 때 함께 정리됩니다. 그 세션을 다시 열지 않으면 정리되지 않습니다.
- 위키 검색은 폴더의 파일을 직접 읽으므로 서버가 꺼져 있어도 됩니다.

### 특정 세션을 지금 바로 정리하고 싶을 때

세션이 30분간 조용해지기를 기다리지 않고 바로 정리시키려면, 위키 서버에 종료 알림을 직접 보냅니다.

```powershell
$body = @{
    session_id      = '<세션 ID>'
    transcript_path = "$env:USERPROFILE\.claude\projects\<프로젝트 폴더>\<세션 ID>.jsonl"
    cwd             = '<작업 폴더>'
    ended           = $true
} | ConvertTo-Json
Invoke-RestMethod http://localhost:3000/wiki/session-activity -Method Post -ContentType 'application/json; charset=utf-8' -Body ([System.Text.Encoding]::UTF8.GetBytes($body))
```

- 세션 ID는 `~/.claude/projects/<프로젝트 폴더>/` 안의 `.jsonl` 파일 이름입니다. Codex나 Grok의 기록 파일 경로를 넣어도 됩니다 (형식은 자동으로 판별).
- 훅을 등록하기 전에 진행한 과거 세션도 이 방법으로 위키에 넣을 수 있습니다.
- 진행 상황은 위키 서버 창의 `[세션 정리]` 줄로 확인합니다.

## 문제가 생겼을 때

| 증상 | 확인할 것 |
|---|---|
| 모델 서버가 안 뜸 | 8080 포트를 이미 쓰는 프로세스가 있는지, 모델 파일이 `D:\llama.cpp\models\Qwen4-35B-A3B-UD-Q4_K_M\`에 있는지 |
| 위키 서버가 바로 종료됨 | `.env`에 `PORT`, `OBSIDIAN_BASE_PATH`, `LLM_BASE_URL`, `LLM_MODEL`이 모두 있는지 |
| 응답이 갑자기 느려짐 | `nvidia-smi`로 다른 프로그램이 VRAM을 쓰고 있는지 |
| 위키 서버 창에 `[세션 정리] 실패`가 반복됨 | 모델 서버가 켜져 있는지. 켜지면 다음 재시도 때 정리됩니다 |
| Claude Code 대화가 위키에 안 쌓임 | 두 서버(8080, 3000)가 켜져 있는지, 세션이 조용해진 지 30분이 지났는지, `logs/claude-hook.log`에 실패 기록이 있는지 |
| 서버 로그에 `[세션 정리]`가 안 찍힘 | 세션이 조용해진 지 30분이 지났는지, `~/.claude/settings.json`의 훅 경로가 맞는지 |
| 같은 세션을 처음부터 다시 정리하고 싶음 | `data/session-state.json`에서 해당 세션 항목을 지우고 서버 재시작 |
| 쓸모없는 문서가 많이 쌓임 | `config/prompts.js`의 `SESSION_TOPIC_PROMPT` 판단 기준 |
| Codex 대화가 위키에 안 쌓임 | `.env`에 `SESSION_WATCH_DIRS`가 있는지, 서버 로그에 `[세션 감시] ... 폴더 감시 시작`이 나왔는지. 서버가 켜진 뒤의 대화만 감지합니다 |
| Grok 대화가 위키에 안 쌓임 | Grok에서 작업 폴더를 신뢰(trust)했는지. 안 되면 `SESSION_WATCH_DIRS`에 `grok=~/.grok/sessions` 추가 |
| `.env`나 코드를 바꿨는데 반영이 안 됨 | 위키 서버를 껐다 켰는지 |
