# 투자 리서치 상주 워커

기존 투자 리서치 Site의 허용된 수집·분석 작업을 별도 서버에서 이어 실행하는 프로그램입니다. 이 저장소 생성과 코드 업로드는 실제 서버 가동을 뜻하지 않습니다.

## Render 배포

- 작업공간: 찬희's workspace (사용자 확인 완료)
- New → Blueprint에서 이 저장소의 main과 render.yaml을 선택합니다.
- Background Worker 1대, Singapore, 0.5c-512mb와 영구 디스크 1GB를 사용합니다.
- 최종 비용을 확인하고 승인한 뒤 배포합니다.
- SITE_SERVICE_BEARER는 같은 Site의 공식 서비스 접근값을 Render 비밀 환경변수로만 전달합니다. 저장소와 채팅에 키를 넣지 마세요.
- OPENAI_API_KEY는 AI를 사용할 때만 추가합니다. 별도로 Site에 모델·단가·요청 횟수·비용 허용이 필요합니다.
- 배포 후 Site의 실제 하트비트와 결과 저장·재조회로 동작을 확인합니다.

세부 설명: [Render 안내](worker-deploy/Render.ko.md), [운영·복구 안내](worker-deploy/README.ko.md).

## 검증

Node.js >=22.13.0 <23에서 다음을 실행합니다.

```sh
node --test worker/resident/tests/*.test.mjs
```

외부 npm 의존성은 없습니다. 실제 워커는 `node worker/resident/main.mjs`로 실행하며 비밀값은 호스팅 환경에서 주입합니다.

원본 Site 소스 커밋: 63bb3360c299088594795906a6e3911eba49f9e9.
