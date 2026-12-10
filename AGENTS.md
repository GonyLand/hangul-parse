# 저장소 운영 지침

## 위임 범위 (Standing Mandate · Y:\income\PLAN.md §5)
- `Y:\income\PLAN.md` `## 5. 확정 결정`(2026-12-08 고니 일괄 승인)에 따라 `SKU 1 HangulParse`의 코드 수정·테스트·PR 병합·Apify 빌드/배포·운영 샘플/MCP 검증(소액 플랫폼 시작비·사용료 포함, `Y:\income\src\ledger.mjs` $100 시드·1차 $45 총액 및 `PLAN.md` §2의 `HangulParse` 개별 예산 상한 **$20** 이내)은 이미 승인된 범위다. 같은 건의 후속 보완·배포·운영 확인을 `고니 몫`으로 되묻지 않는다.
- **과금 안전성 실용 기준**: Apify Pay-Per-Event(`Actor.charge` + 3분 `idempotencyKey` / Standby `X-Actor-Request-ID`)의 공식 플랫폼 계약을 따른다. Apify가 제공하지 않는 3분 이후 개별 영수증 조회 API·별도 ACID 분산 원장 DB·지원팀 공식 답변을 전제로 유료 기능을 무기한 중단(`BILLING_TEMPORARILY_DISABLED`)하거나 정지하지 않는다. 단, `extra-page` 추정 페이지 과금 여부는 코드·`.actor/pay_per_event.json`·공개 가격표를 하나로 일치시킨다.
- **고니 승인 필요(Hard Gate) 한정**: 별도 고객 계정 실결제 시험, 고객 실발송(SMS·이메일·캠페인), 시크릿 교체, 신규 브랜드·유료 약관 체결, 개별 예산 상한($20) 또는 $100 시드 초과.
- **Codex 바통 모델**: 기본 `gpt-6.1-terra` (`high`/`medium`)를 사용한다(`gpt-6-astra` 과잉 보류 방지).

## 착지·배포
- `npm test` 통과 후 `pwsh ~/.claude/bin/review-cascade.ps1 -Author codex -Ref origin/main..HEAD -RepoDir <저장소>`(AGY 작성 시 `-Author agy`, Claude 작성 시 `-Author claude`)로 BLOCKER/HIGH 0을 확인하고 PR을 squash 병합한다. `pr-land.mjs`가 이 저장소를 지원하지 않으면 전역 폴백을 따른다.
- Apify Actor Source는 `GonyLand/hangul-parse`의 기본 브랜치를 사용한다. 병합 뒤 자동 빌드되지 않으면 Standing Mandate 범위 안에서 Apify 콘솔 빌드를 실행하고 빌드 버전·소스 커밋을 대조한다.
- 배포 뒤 https://apify.com/kordata-labs/hangul-parse 및 https://kordata-labs--hangul-parse.apify.actor 의 실제 동작(`/health`·샘플·MCP)을 확인한다. 실결제 시험은 별도 승인한다.
- 표시 문구나 화면이 바뀌면 전역 시각검증 규칙에 따라 데스크탑(1280×900)·모바일(390×844) 실물 PNG를 남긴다.
