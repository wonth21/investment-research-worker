# 투자 리서치 상주 워커 실행

이 구성은 채팅창 대신 컴퓨터·서버의 프로세스가 Site 작업을 가져오고, 필요한 AI를 호출하고, 결과를 저장·재조회한 다음 다음 작업을 이어가게 합니다. 이 파일이나 사이트 설정이 존재한다는 사실만으로 서버가 가동 중인 것은 아닙니다. 실제 실행 후 사이트의 **서버에서 계속 이어가기**에서 최근 하트비트를 확인하세요.

## 먼저 준비할 것

- 계속 켜 둘 컴퓨터 또는 이용 권한이 있는 Linux 서버. Docker 실행 방식은 Windows의 Docker Desktop에서도 사용할 수 있습니다.
- 이 저장소의 같은 버전 소스와 Docker 또는 Node.js 22 이상.
- **같은 비공개 Site의 공식 서비스 접근**. Site 관리 권한으로 지원되는 공식 연결 경로에서 받아 서버의 비밀 환경변수 `SITE_SERVICE_BEARER`에 전달해야 합니다. 방문자 ID를 만들거나 Site를 공개로 바꾸지 않습니다. 워커가 ChatGPT 로그인 세션을 대신 사용하거나 스스로 Sites 관리 토큰을 발급할 수 있다고 가정하지 않습니다. 접근이 만료·회수되면 정지하고 공식 경로에서 갱신해야 합니다.
- AI 분석을 사용할 때만 본인의 OpenAI API 키를 서버의 `OPENAI_API_KEY`에 주입합니다. ChatGPT 이용권과 별도의 API 사용 권한·비용 설정입니다. 키를 채팅, 보고서, 프롬프트, 소스, `.env` 파일, 실행 명령의 인자에 넣지 마세요.
- 사이트에서 모델, 일일/요청별 최대 비용, 최대 요청 횟수와 실제 토큰·검색 단가를 확인하고 백그라운드 AI 전송·비용을 명시적으로 승인합니다. 승인이 없으면 유료 AI 요청은 시작하지 않습니다. 단가를 임의로 0으로 입력해 예산을 우회하지 마세요.

## Windows에서 압축 해제 후 바로 실행

1. [Node.js](https://nodejs.org/) 22.13 이상을 설치합니다.
2. 압축을 푼 폴더의 `worker-deploy/Start-Worker.cmd`를 더블클릭합니다. Docker나 PowerShell 실행 정책 변경은 필요하지 않습니다.
3. Site 주소를 확인하고, 터미널의 숨김 입력에 같은 Site의 공식 서비스 접근값을 입력합니다. 무료 작업만 할 때는 OpenAI API 키 입력에서 Enter를 누릅니다. 접근값을 채팅에 보내지 않습니다.
4. 창을 열어 두고 컴퓨터 절전을 끕니다. 브라우저·Site 화면은 닫아도 됩니다. 종료는 `Ctrl+C`입니다.

macOS·Linux 또는 기존 터미널에서는 압축을 푼 최상위 폴더에서 `node worker/resident/start-local.mjs`를 실행합니다. 추가 npm 패키지를 설치하지 않습니다. 보안 입력은 화면에 표시되지 않으며 파일·실행 인자에 저장하지 않습니다. 이미 승인된 런타임 환경변수로 접근값을 전달한 경우 다시 입력하지 않습니다.

실행 기록은 같은 폴더의 `resident-data/resident.sqlite`에 보존됩니다. 이 파일에는 자격정보를 기록하지 않으며, 불확실한 AI 요청의 재제출 방지에 필요하므로 재시작 때 유지합니다. 키를 입력한 것만으로 유료 분석이 시작되지는 않습니다. Site의 모델·실제 단가·요청별/일일 예산·전송 승인이 함께 있어야 합니다.

정상 실행은 한 번으로 끝나지 않습니다. 실행 가능한 작업을 처리한 뒤 다음 실행권을 얻어 반복합니다. 무료 모드에서는 공개 자료 수집, 허용된 실제 가격 조회, 기존 저장 근거의 결정적 보고서 계산과 점검을 진행합니다. 원문을 의미적으로 해석해 새 판단을 만드는 AI 작업은 API 키와 비용 승인 전까지 대기합니다. 컴퓨터가 꺼지거나 절전 상태면 로컬 워커도 멈춥니다.

## Docker로 실행

아래 명령은 저장소 최상위 디렉터리에서 실행합니다. 이미지에는 비밀값을 포함하지 않습니다.

```sh
docker build -f worker-deploy/Dockerfile -t investment-research-worker:local .
```

Linux/macOS의 Bash에서는 값이 화면과 명령 이력에 남지 않도록 현재 프로세스 메모리에 입력합니다. 실제 운영은 호스팅 서비스의 Secret Manager나 승인된 비밀 환경변수 주입 기능을 권장합니다.

```sh
export SITE_URL='https://investment-research-lab-chanhee.foggyolive2048.chatgpt.site'
read -r -s -p 'Site official service access: ' SITE_SERVICE_BEARER; printf '\n'
export SITE_SERVICE_BEARER
# AI를 사용할 때만 입력합니다. 무료 수집만 실행할 때는 생략합니다.
read -r -s -p 'OpenAI API key: ' OPENAI_API_KEY; printf '\n'
export OPENAI_API_KEY

docker run -d --name investment-research-worker \
  --restart unless-stopped --init \
  --read-only --tmpfs /tmp:size=16m,mode=1777 \
  --security-opt no-new-privileges --cap-drop ALL \
  --env SITE_URL --env SITE_SERVICE_BEARER --env OPENAI_API_KEY \
  --mount type=volume,source=investment-research-state,target=/data \
  investment-research-worker:local

unset SITE_SERVICE_BEARER OPENAI_API_KEY
```

동일 디렉터리에서 환경변수 이름만 전달하는 Compose 구성도 사용할 수 있습니다. 비밀값을 파일에 저장하거나 `docker compose config` 결과를 로그에 남기지 마세요.

```sh
docker compose -f worker-deploy/compose.yaml up -d --build
```

Windows PowerShell에서는 Docker Desktop을 실행하고 같은 저장소에서 빌드합니다. 키를 명령에 직접 쓰지 않고 보안 입력 후 현재 프로세스 환경에 전달합니다.

```powershell
$env:SITE_URL = 'https://investment-research-lab-chanhee.foggyolive2048.chatgpt.site'
$siteSecret = Read-Host 'Site official service access' -AsSecureString
$env:SITE_SERVICE_BEARER = [System.Net.NetworkCredential]::new('', $siteSecret).Password
$aiSecret = Read-Host 'OpenAI API key (AI 사용할 때만)' -AsSecureString
$env:OPENAI_API_KEY = [System.Net.NetworkCredential]::new('', $aiSecret).Password

docker run -d --name investment-research-worker --restart unless-stopped --init --read-only --tmpfs /tmp:size=16m,mode=1777 --security-opt no-new-privileges --cap-drop ALL --env SITE_URL --env SITE_SERVICE_BEARER --env OPENAI_API_KEY --mount type=volume,source=investment-research-state,target=/data investment-research-worker:local

Remove-Item Env:SITE_SERVICE_BEARER, Env:OPENAI_API_KEY
$siteSecret.Dispose(); $aiSecret.Dispose()
```

Docker Desktop과 컴퓨터가 꺼져 있으면 워커도 실행되지 않습니다. 재부팅 후 자동 시작 여부는 실제 Docker/서버 설정으로 확인해야 합니다.

## 연결·정지 확인

```sh
docker ps --filter name=investment-research-worker
docker exec investment-research-worker node -e "fetch('http://127.0.0.1:8788/health').then(async r=>{console.log(await r.text());process.exit(r.ok?0:1)})"
```

건강 상태 응답은 프로세스 상태 확인입니다. 사이트의 최근 하트비트, 실행권, 저장된 원문·보고서·학습 결과의 재조회까지 확인해야 실제 작업 진전을 판단할 수 있습니다. `connected` 기록이 오래되면 실행 중으로 간주하지 않습니다.

사이트에서 **상주 작업 중지**를 누르면 새로운 작업과 AI 예약을 중지하도록 서버 정책이 바뀝니다. 실행 프로세스까지 중지하려면 다음 명령을 사용합니다.

```sh
docker stop investment-research-worker
```

정지한 컨테이너를 다시 시작하기 전에는 사이트의 허용·모델·예산 상태를 확인하세요.

```sh
docker start investment-research-worker
```

컨테이너를 새 이미지로 교체해도 같은 상태 볼륨을 연결합니다. SQLite에는 요청 식별자·실행 상태·AI 응답 ID를 보존하며 자격정보를 저장하지 않습니다. 볼륨을 삭제하면 불명확한 유료 요청의 안전한 복구 판단에 필요한 기록을 잃을 수 있습니다.

## Linux systemd 실행 대안

`research-worker.service`는 `/opt/investment-research`와 전용 사용자 `research-worker`를 사용하는 템플릿입니다. 해당 경로와 Node 위치를 서버에 맞게 조정하고, 소스에는 실행 사용자의 읽기 권한만 부여합니다.

```sh
sudo useradd --system --home-dir /nonexistent --shell /usr/sbin/nologin research-worker
sudo install -m 0644 worker-deploy/research-worker.service /etc/systemd/system/research-worker.service
sudo systemctl daemon-reload
# 위와 동일하게 현재 셸에 비밀 환경변수를 먼저 준비합니다.
sudo --preserve-env=SITE_URL,SITE_SERVICE_BEARER,OPENAI_API_KEY systemctl import-environment SITE_URL SITE_SERVICE_BEARER OPENAI_API_KEY
sudo systemctl enable --now research-worker.service
sudo systemctl status research-worker.service --no-pager
```

`PassEnvironment`로 전달한 비밀은 서비스 관리자 메모리에만 있으며 재부팅 후에는 사라질 수 있습니다. 완전한 자동 재부팅 복구를 원하면 서버의 승인된 Secret Manager가 부팅 시 환경변수를 주입하도록 연결해야 합니다. 비밀을 `Environment=`나 `EnvironmentFile=`로 파일에 직접 기록하는 구성으로 바꾸지 마세요. 비밀 관리자 연결 없이 재부팅 후 AI가 계속 실행된다고 표시하지 않습니다.

## 안전한 재개와 비용 확인

- 동일 Site 주소만 인증 헤더를 받습니다. 원문을 읽는 외부 웹 요청에는 Site·OpenAI 자격정보를 보내지 않습니다.
- 실행권을 얻은 한 워커만 작업하고, 서버의 중지·제공처 대기·자료 권한을 매 단계 다시 확인합니다.
- AI 요청 전에 일일·요청별 비용과 횟수를 예약합니다. 확인되지 않은 유료 제출을 자동 재제출하지 않습니다.
- 응답 ID가 있으면 해당 응답을 조회해 이어갑니다. 제출 결과가 불명확하고 응답 ID가 없으면 사용자 확인이 필요한 상태로 남깁니다.
- 작업 성공 문구 대신 저장 결과를 다시 읽고 다음 작업을 선택합니다. 한 보고서나 한 과거 사례의 저장을 전체 기업 조사·모델 검증 완료로 처리하지 않습니다.
- 토큰·키가 만료 또는 회수됐을 때만 공식 관리 경로로 교체합니다. 재시도 반복이나 인증 우회로 해결하지 않습니다.

외부 서버의 계정·접속 권한과 비밀값이 연결되기 전에는 이 구성이 **가동 준비 상태**입니다. 실제 서버 구축·가동을 완료했다고 주장하지 않습니다.
