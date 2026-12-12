# AGENTS.md — pi-helper-core 개발 가이드

글로벌 지침이나 루트 `AGENTS.md`보다 이 문서가 우선합니다(현재 세션의 사용자 직접 지시는 최우선). 패키지 매니저는 `npm`을 사용합니다.

## 적용 범위

`pi-helper-core`는 `pi-python-helper`, `pi-rust-helper`, `pi-ros-helper`, `pi-ssh-helper`가 공유하는 **생태계 중립 코어**입니다.
응답 envelope, 범위 제한 실행기, 명령 위험도 분류, 완료 게이트, 아티팩트 staleness, 테스트 선별 알고리즘의 단일 진실입니다.

## 구조

- `src/core/result.ts` — 응답 envelope, `ok`/`attention` 계약, `ToolchainInfo`
- `src/core/runner.ts` — 타임아웃·`AbortSignal`·출력 상한이 걸린 단일 서브프로세스 진입점
- `src/core/safety.ts` — 명령 위험도 분류 (범용 규칙 + 어댑터 규칙 주입)
- `src/core/transport.ts` — 원격/로컬 실행 `CommandTransport` seam, fail-closed `mapCwd`
- `src/validation/` — `evidence.ts`, `tdd.ts`, `bundle.ts` 완료·검증 게이트
- `src/build/staleness.ts` — 파생 산출물 staleness 판정
- `src/selection/select.ts` — 테스트 선별 랭킹 알고리즘
- `src/tool/`, `src/adapter.ts` — `EcosystemAdapter` 계약 및 도구 공용 유틸

## 반드시 지킬 계약

1. **생태계 중립성**: `src/`에 특정 언어·도구 이름(Python/Rust/ROS 등)이나 생태계 고유 명령을 넣지 마세요(`test/purity.test.ts`가 강제).
2. **도구 등록 금지**: 코어에서 `registerTool`을 호출하지 마세요.
3. **`ok`/`attention` 계약**: `ok`는 도구의 판정입니다. `preview: true`는 실행하지 않았으므로 항상 `ok: false`입니다. `ok: false`에는 항상 설명하는 진단이 따라옵니다.
4. **Hard deadline 실행기**: `runLocalCommand`는 자식 종료 후 `STDIO_DRAIN_MS` 내 stdio가 닫히지 않아도 결과를 반환하고, 타임아웃·abort 시 `terminationGraceMs` 후 `SIGKILL`을 보냅니다.
5. **Transport fail-closed**: `mapCwd`가 throw하면 명령을 실행하지 않습니다. 레지스트리는 `Symbol.for('pi-helper-core.transport')`로 `globalThis`에 유지합니다.
6. **빌드 단계 없음**: TypeScript 소스를 그대로 export(`exports: "./src/index.ts"`)합니다.

## 검증 및 릴리스

```bash
npm install
npm run check   # test + typecheck + format:check + pack-check
```

- 커밋 전 반드시 `npm run check`를 통과해야 합니다.
- 커밋 메시지는 영어 Conventional Commits 접두사(`feat:`, `fix:`, `refactor:`, `test:`, `docs:`, `chore:`) + 한국어 설명을 사용합니다.
- 릴리스는 `package.json` 버전과 `CHANGELOG.md`를 갱신하고 커밋한 뒤 `vX.Y.Z` 태그를 푸시하면 `.github/workflows/publish.yml`이 OIDC(Trusted Publishing)로 npm에 발행합니다.
