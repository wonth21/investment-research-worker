# Render에서 계속 실행하기

`render.yaml`은 투자 리서치 Site의 작업을 가져오는 **Background Worker 한 대**를 구성합니다. 웹사이트와 저장소는 기존 Site에 유지하고, Render는 수집·분석 실행 프로그램을 담당합니다. 이 파일을 저장한 것만으로 서버가 만들어지거나 실행되지는 않습니다.

## 배포 전에 필요한 것

1. 사용할 Render 작업 공간을 확정합니다. **찬희's workspace** 사용을 사용자에게 확인했습니다. 다른 작업 공간에 배포하지 마세요.
2. 이 버전의 소스를 **GitHub·GitLab·Bitbucket의 비공개 저장소**에 올립니다. 저장소 루트에 `render.yaml`, 그 아래에 `worker/resident/`가 있어야 합니다. Sites 전용 Git 주소는 Render의 Git 공급자 연결을 대신하지 않습니다.
3. Render 연결에 해당 Git 공급자의 저장소 읽기 권한을 허용합니다. 비공개 저장소 주소만으로는 Render가 소스를 읽을 수 없습니다.

저장소에는 서비스 토큰·API 키·SQLite 실행 데이터를 넣지 않습니다. 기존 웹사이트의 공개 범위도 변경하지 않습니다.

## Render 화면에서 배포

1. [Render Dashboard](https://dashboard.render.com/)에서 **New → Blueprint**를 선택합니다.
2. 위 저장소와 배포할 브랜치를 선택하고 Blueprint 파일 경로를 `render.yaml`로 둡니다.
3. `SITE_SERVICE_BEARER`에는 **동일 Site의 공식 서비스 접근값**을 Render의 비밀 환경변수 입력란에서만 전달합니다. 채팅·소스·프롬프트·로그·`.env` 파일에 붙여 넣지 않습니다. 방문자 ID를 만들어 대신 보내지 않습니다.
4. 서비스 이름이 기존 다른 서비스와 겹치지 않는지 확인합니다. 현재 구성은 싱가포르, `0.5c-512mb`, 인스턴스 한 대와 영구 디스크 1GB입니다. **서버·디스크 요금이 표시된 최종 화면을 확인한 뒤 Apply**합니다. 이 서버 비용은 OpenAI API 비용과 별도입니다.
5. 특정 배포가 `Live`가 될 때까지 확인합니다. 이후 소스 변경은 자동 배포하지 않으므로, 검토한 버전을 수동 배포합니다.

프로그램은 Node.js 22 범위(`>=22.13.0 <23`)를 사용합니다. 워커는 외부 npm 의존성이 없어 전체 웹사이트를 설치하거나 빌드하지 않고 `node main.mjs`로 시작합니다. 작업 대기열과 보고서는 기존 Site에 있으므로 Redis·Postgres를 추가할 필요가 없습니다.

## 처음에는 무료 자료 수집부터 확인

Site의 **서버에서 계속 이어가기**에서 상주 작업과 기존 무료 수집 위임을 허용합니다. `OPENAI_API_KEY`가 없고 AI 비용 승인이 없으면 워커는 허용된 무료 수집만 처리합니다. Render 서버가 실행됐다는 이유로 웹 조사·원문 해석·AI 보고서 작성까지 시작됐다고 보지 않습니다.

AI 분석을 켤 때는 다음 두 설정을 모두 마칩니다.

- Render의 해당 서비스 **Environment**에서 `OPENAI_API_KEY`를 비밀 환경변수로 추가하고 변경 사항을 배포합니다. 이 키는 ChatGPT 이용권과 별도의 OpenAI API 접근입니다.
- Site에서 실제 모델·토큰/검색 단가·요청별 최대 비용·일일 비용과 횟수·백그라운드 전송을 확인하고 명시적으로 허용합니다. 허용한도나 중지 상태를 실행 프로그램이 우회하지 않습니다.

## 실제 가동 판정

Render의 `Live` 표시와 다음 결과를 함께 확인합니다.

- Site의 최근 하트비트와 실행권이 실제로 갱신됩니다. `/api/research/resident-status`가 오래된 기록이면 계속 실행 중으로 표시하지 않습니다.
- 수집 또는 분석 작업 뒤 같은 Site의 저장 원문·보고서·과거 사례를 재조회해 변화가 확인됩니다. `cycle_verified` 로그만으로 전체 목표 완료를 판정하지 않습니다.
- 재시작해도 `/var/data/resident.sqlite`가 보존됩니다. 이 디스크에는 요청·응답 식별자와 불확실 요청 상태가 남으므로 삭제하거나 다른 워커에 공유하지 않습니다.

Background Worker는 공개 웹 주소가 없습니다. `127.0.0.1:8788/health`는 워커 내부의 프로세스 확인용이며, Render 웹서비스용 공개 포트나 HTTP 건강검사로 바꾸지 않습니다.

## 중지와 복구

Site의 **상주 작업 중지**로 새 작업을 막고, 프로세스까지 멈추려면 Render에서 해당 서비스를 중지합니다. 재배포·재시작 때도 같은 디스크와 실행 상태를 유지합니다. 제공처 응답이 불명확한 유료 요청은 자동으로 다시 제출하지 않습니다.

서비스 접근이 회수되거나 실제 인증 오류가 확인되면 공식 관리 경로로 접근을 다시 연결합니다. `get_site`의 서비스 접근값이 일정 시간이 지나면 만료된다고 단정하거나 확인 없이 회전시키지 않습니다.

## 검증 범위

현재 공개 Render JSON Schema로 `render.yaml` 구조를 검증합니다. 로컬 구조 검증은 Render 계정의 요금·저장소 권한·디스크 실제 마운트·배포 성공을 검증하지 않습니다. Render CLI를 사용할 수 있으면 저장소 루트에서 추가로 `render blueprints validate render.yaml`을 실행합니다.

공식 참고: [Blueprint](https://render.com/docs/blueprint-spec), [Background Workers](https://render.com/docs/background-workers), [영구 디스크](https://render.com/docs/disks), [Node 버전](https://render.com/docs/node-version), [환경변수](https://render.com/docs/configure-environment-variables).
