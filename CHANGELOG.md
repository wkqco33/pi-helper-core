# Changelog

All notable changes are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project follows
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.2.0] - 2026-12-15

### Added

- 응답 envelope의 `metadata.schemaVersion`에 `CORE_SCHEMA_VERSION`을 노출해 JSON만 받는 소비자도 계약 버전을 비교할 수 있습니다.
- `RunResult.stdoutTruncated`/`stderrTruncated`로 어느 스트림이 `maxBytes` 상한에 걸렸는지 구분합니다.

### Changed

- 명령 위험도 분류가 셸 인용·`$(...)`/백틱 명령 치환·git 전역 옵션을 이해하도록 셸 토크나이저 기반으로 바뀌었습니다. `--check`/`--dry-run` 같은 safe override는 명령의 옵션 위치에서만 적용되며 범용 irreversible 규칙(`rm -rf`, force push 등)을 낮추지 못합니다.
- `runCommand`/`runLocalCommand`는 `timeoutMs`가 0·음수·`NaN`·무한대면 `RangeError`로 거부하고, 생략하면 `DEFAULT_TIMEOUT_MS`(120초)를 적용합니다.
- 산출물 staleness 검사가 `maxWalkedFiles` 상한이나 읽을 수 없는 디렉터리를 만나면 부분 결과임을 `incompleteReason`으로 알립니다(`maxWalkedFiles` 경계의 off-by-one 수정 포함).
- README의 상태·버전·테스트 개수 하드코딩을 제거하고 현재 `package.json` 기준으로 정리했습니다.

### Fixed

- 명령 위험도 분류가 실행 파일·서브커맨드·옵션을 토큰 위치로 판정하도록 보완했습니다. 따옴표로 감싼 실제 옵션(`git -C repo push "--force" origin main`)은 irreversible로 분류되고, 인자 위치의 명령 이름(`echo git push --force`)은 실행 명령으로 오인하지 않습니다.

## [0.1.7] - 2026-12-05

### Added

- 도구 공용 유틸 `toolText`, `messageOf`, `readTextIfExists`, `readPackageVersion`을 추가해 각 helper에 복사돼 있던 구현을 대체합니다.

## [0.1.6] - 2026-11-23

### Added

- Git의 스테이징·미스테이징·미추적 경로를 수집하고, 변경 근거를 확보할 수 없으면 실패 상태를 반환합니다.

### Fixed

- 서브프로세스 출력이 여러 청크로 나뉘어도 UTF-8 문자를 보존하고, 문자 경계에서 바이트 상한을 적용합니다.
- OS 오류 코드로 프로세스 시작 실패를 구분하고, 이미 취소된 명령은 실행을 시작하지 않습니다.

## [0.1.5] - 2026-11-02

### Fixed

- `core/runner.ts`: the timeout and the abort signal are now a *hard* bound. The runner used to resolve only on `close`, which requires every inherited descriptor to be closed, and it only sent SIGTERM once. A daemonized descendant that calls `setsid()` — ssh's `ControlPersist` master is the real case — survives the process-group SIGTERM and keeps a copy of the caller's stdout/stderr, so a 500 ms timeout could wait forever while the calling tool call never returned. The runner now escalates to SIGKILL after `terminationGraceMs` (default 500 ms) and reports the collected output even without `close`; `RunResult.stdioHeldOpen` tells the caller the report came from that drain deadline. The kill itself stays scheduled after the result settles, because a compiler or test binary that outlived the child still has to be stopped.
- `core/runner.ts`: an already-aborted `AbortSignal` now stops the run instead of being ignored, a child that dies before reading stdin no longer crashes the process with an unhandled EPIPE, and stdio stream errors after the child exits are swallowed (`exitCode` carries the outcome).
- `test/runner.test.ts`: three regression cases where a `setsid` descendant outlives the child and holds its stdio — a successful run, a timed-out run, and an aborted run. All three previously hung until the test watchdog fired.

## [0.1.4] - 2026-10-22

### Fixed

- `core/safety.ts`: command-token matching anchored to command position (`CMD_PREFIX`) and `(?<![\w./-])`. Ephemeral flags such as `--rm`, `--force-rm`, `--remove-orphans`, `--init` (e.g. `docker run --rm`, `docker compose run --rm`, `podman run --rm`) and path segments (e.g. `/ws/src/rm/mv`) are no longer falsely matched as `rm` or `mv`.

## [0.1.3] - 2026-10-22

### Added

- `core/transport.ts`: a command-transport seam so one registration redirects every helper's subprocesses without touching a call site. `runCommand()` consults the transport once, maps `cwd` through `transport.mapCwd()`, and otherwise keeps the local path byte-identical. The registry is stored on `globalThis` under `Symbol.for('pi-helper-core.transport')`, because npm can hoist two copies of this package into one process and only a registered global key is shared between them.
- `runLocalCommand()`: the local runner extracted as a separate export, because a transport that shells out would otherwise route its own client process back into itself.
- `mapPathPrefix()`: segment-boundary path rewriting with a fail-closed contract. A plain prefix replacement turns `/app` into `/application`-style corruption, and returning a fallback directory would run a build or a test in the wrong tree, so an unmappable directory throws instead.
- `test/transport.test.ts`: routing, fail-closed mapping, local-path regression, registry identity, and the lookalike-sibling case.

### Changed

- `runCommand()` is now the only place a transport is consulted, which is what makes remote execution a one-line change for `pi-ros-helper`, `pi-python-helper`, and `pi-rust-helper` rather than a per-helper refactor.

## [0.1.2] - 2026-09-21

### Fixed

- `classifyCommand` no longer treats `--frozen`, `--locked`, or `--list` as read-only flags. They only pin inputs or request a listing, so a state-changing command they qualify (`uv sync --frozen`, `cargo build --locked`) was reported as `read`, which would let an environment mutation run without the opt-in its risk class requires. Only `--check`, `--dry-run`, and `--collect-only` remain universal safe overrides.

## [0.1.1] - 2026-09-21

### Changed

- README documents the release procedure, including the constraint that made the first attempt fail: npm trusted publishing cannot create a package's first version, because a trusted publisher can only be configured on a package that already exists (`ENEEDAUTH`, npm/cli#8544). It also records the `actions/setup-node` `registry-url` gotcha, which writes an `_authToken` line that expands to empty and silently prevents the OIDC exchange.

## [0.1.0] - 2026-09-21

### Added

- Initial extraction of the shared core from `pi-ros-helper` and `pi-python-helper`, which had each implemented the same envelope, runner, safety, validation, and staleness logic independently (`src/core/version.ts` was byte-identical; `src/core/result.ts` had already drifted).
- `core/result.ts`: the shared response envelope with the `ok`/`attention` contract, `CORE_SCHEMA_VERSION`, and an ecosystem-neutral `ToolchainInfo` that replaces per-ecosystem metadata fields (`pythonVersion`, `rosDistro`). `createResultFactory(toolVersion)` binds the envelope to a package so a helper keeps its own call sites.
- `core/runner.ts`: one bounded subprocess entry point with timeout, `AbortSignal`, output caps, process-group termination, and `isSpawnFailure` for "the command never started".
- `core/safety.ts`: risk classification from command text. Universal rules (repository history, file system, containers, destructive SQL, pipe-to-shell) always apply; adapters add only their own package-manager rules.
- `validation/evidence.ts`, `validation/tdd.ts`, `validation/bundle.ts`: the completion gates, parameterised by adapter-supplied labels and file classification. `summarizeValidation` treats a preview, an unexecuted step, and a run that executed zero tests as failures rather than as non-failures.
- `build/staleness.ts`: generic "derived artifact older than its newest source" detection with adapter-supplied artifact specs.
- `selection/select.ts`: the test-selection ranking with injected file classification and module naming. Signals shared by every candidate are discarded so a package-rooted test tree narrows instead of selecting the whole suite.
- `adapter.ts`: the `EcosystemAdapter` seam and its supporting types.
- `test/purity.test.ts`: fails the build if an ecosystem name appears in core executable code, or if the core imports anything outside itself and Node builtins.
