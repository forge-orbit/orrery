---
name: orrery-performance
description: Measure Orrery UI responsiveness in Chromium. Use for FPS, jank, slow interactions, regression checks and changes to navigation, motion, large lists, editors or live updates.
---

# Orrery UI performance

Use [orrery-ui](../orrery-ui/SKILL.md) for Astryx-first design and layout checks.
Measure the interaction a user reported or the one the change affects.

## Run

From the repository root use Node 26, pnpm 12, Docker and a quiet machine. Install
dependencies with `pnpm install --frozen-lockfile` and Chromium with
`pnpm --filter @orrery/e2e exec playwright install --with-deps chromium` if missing.

Run `pnpm perf:ui` for a single check. It builds production web assets, starts a
temporary server and Postgres, seeds 80 issues, prints the JSON report path and
stops the instance on exit. Keep the report outside the checkout.

For a comparison, run the first command before editing and the second after.
Use the same machine, power mode, Chromium version, fixtures and actions.

```bash
ORRERY_PERF_REPORT=/tmp/orrery-before.json pnpm perf:ui
ORRERY_PERF_BASELINE=/tmp/orrery-before.json ORRERY_PERF_REPORT=/tmp/orrery-after.json pnpm perf:ui
```

The manual **UI performance** GitHub Actions workflow uploads the JSON even on a
budget failure. Routine PR and push suites skip the benchmark. Compare hosted
runner results cautiously because hardware and contention vary.

## Interpret

[The Playwright spec](../../../tests/e2e/performance.spec.ts) warms each action once
and measures three repetitions. Inspect raw samples for spikes and report medians
for each metric. Desktop covers Issues ↔ Knowledge, scrolling and issue description
typing. A phone-sized viewport covers the navigation drawer.

- Aim for 60 fps with fewer than 5% missed intervals. Frame callback gaps estimate
  missed 16.67 ms opportunities. They cannot confirm GPU presentation or physical
  device performance. Total time includes Playwright and deliberate typing delays.
- A scenario fails above 15% estimated misses or above 150 ms for its worst gap
  or longest main-thread task. A baseline comparison also fails for an increase
  above 5 percentage points in misses or a slowdown exceeding both 30% and 150 ms.
- Distinguish an existing budget failure from a new regression. Repeat noisy runs,
  report both outcomes and keep the thresholds intact. A missing scenario or
  interrupted run leaves coverage incomplete.
- To test the detector, run `ORRERY_PERF_STALL=1 ORRERY_PERF_BASELINE=/tmp/orrery-before.json pnpm perf:ui`.
  Expect nonzero exit and both scroll failures against a healthy scroll baseline.
  Never use this artificial run as a reference.

## Investigate and extend

Record the failing action separately in Chromium Performance. Identify long tasks,
React commits, repeated layout or paint, and request bursts. Use React Profiler
when render cost dominates. Change one cause at a time, then rerun without tracing.

For uncovered paths such as board dragging or live updates, add a named action
to the spec. Seed realistic data outside the measurement, assert visible progress,
restore the same starting state on every repetition and avoid idle padding.
Bump the report version when changing workloads or metrics and recapture the
baseline. Include the scenario, browser, measurements, failures and coverage
limits in the handoff.
