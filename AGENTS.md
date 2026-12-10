# 저장소 운영 지침

## 착지·배포
- `npm test` 통과 후 `pwsh ~/.claude/bin/review-cascade.ps1 -Author codex -Ref origin/main..HEAD -RepoDir <저장소>`로 BLOCKER/HIGH 0을 확인하고 PR을 squash 병합한다. `pr-land.mjs`가 이 저장소를 지원하지 않으면 전역 폴백을 따른다.
- Apify Actor Source는 `GonyLand/hangul-parse`의 기본 브랜치를 사용한다. 자동 빌드 여부와 운영 영향은 병합 전에 콘솔과 GitHub 연결 설정에서 다시 확인한다. 공개 Actor 배포는 해당 작업에 대한 명시적 권한이 있을 때만 진행한다.
- 배포 뒤 Apify 콘솔에서 빌드 버전과 소스 커밋을 대조하고 https://apify.com/kordata-labs/hangul-parse 및 https://kordata-labs--hangul-parse.apify.actor 의 실제 동작을 확인한다. 실결제 시험은 별도 승인한다.
- 표시 문구나 화면이 바뀌면 전역 시각검증 규칙에 따라 데스크탑과 모바일 실물 PNG를 남긴다.
