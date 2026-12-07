## Unreleased

### Fixed

- Support DSH 0.2.3-alpha.4 alongside 0.2.2-rc.5.
- Port the harness-projection import for the 0.2.3 line, where
  `@deepseek-ai/dsh-session` became a library without a `/surface` subpath and
  `foldSurface` moved to `@deepseek-ai/dsh-session-store`.
- Link `@deepseek-ai/dsh-error` into the upstream-verifier sandbox, which the
  0.2.3 message re-export chain now reaches.
