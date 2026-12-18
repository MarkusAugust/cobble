/**
 * Measures how much longer a call takes on 10 times the input, for the growth tests. Linear
 * growth gives a ratio near 10, quadratic about 100, and the tests allow at most `MAX_RATIO`.
 *
 * Each sample repeats the call until it takes at least `SAMPLE_MS` of processor time, so a
 * garbage collection or a timer tick is a small part of it, and other processes on a busy machine
 * do not count. The large input is called a tenth as many times, so its sample takes about as
 * long when growth is linear, and the ratio compares the time per call. The two take turns for
 * at least `MIN_ROUNDS` rounds and the fastest sample of each counts, so a first sample taken
 * before the code is fully optimised does not decide it. While the ratio is close
 * to the limit, or so low that a sample must have been slowed down, more rounds are taken, up to
 * `MAX_ROUNDS`: noise passes, but quadratic growth stays far above the limit in every round.
 *
 * Set `GROWTH_LOG=1` to print every ratio.
 */
export const MAX_RATIO = 30
const SAMPLE_MS = 20
const MIN_ROUNDS = 2
const MAX_ROUNDS = 6
/** From this ratio on, the measurement is repeated to tell noise from growth. */
const RECHECK_RATIO = 20
/** Below this a ratio for 10 times the input is not believable, so it is measured again. */
const LOW_RATIO = 4

type Run = () => unknown

/**
 * The processor time in milliseconds that `times` calls take. Processor time rather than time
 * on the clock, so that the time other processes have the processor does not count.
 */
async function sample(run: Run, times: number): Promise<number> {
  const started = process.cpuUsage()
  for (let i = 0; i < times; i++) {
    const result = run()
    if (result instanceof Promise) await result
  }
  const used = process.cpuUsage(started)
  return (used.user + used.system) / 1000
}

export interface Growth {
  ratio: number
  /** A readable account of the measurement, for the failure message. */
  summary: string
}

export async function growth(name: string, small: Run, large: Run): Promise<Growth> {
  // A short run says roughly how many calls a sample takes.
  let times = 1
  let took = await sample(small, times)
  while (took < SAMPLE_MS / 10) {
    times *= 2
    took = await sample(small, times)
  }
  times = Math.ceil((times * 1.2 * SAMPLE_MS) / took)
  let largeTimes = Math.max(1, Math.round(times / 10))
  let base = Number.POSITIVE_INFINITY
  let grown = Number.POSITIVE_INFINITY
  let rounds = 0
  const ratio = () => grown / largeTimes / (base / times)
  while (
    rounds < MIN_ROUNDS ||
    (rounds < MAX_ROUNDS && (ratio() >= RECHECK_RATIO || ratio() < LOW_RATIO))
  ) {
    rounds++
    base = Math.min(base, await sample(small, times))
    grown = Math.min(grown, await sample(large, largeTimes))
    // A calibration slowed down by load gives samples that are too short: start over longer.
    if (base < SAMPLE_MS && times < 1_000_000) {
      times = Math.ceil((times * 1.2 * SAMPLE_MS) / base)
      largeTimes = Math.max(1, Math.round(times / 10))
      base = Number.POSITIVE_INFINITY
      grown = Number.POSITIVE_INFINITY
      rounds = 0
    }
  }
  const summary = `${name}: ${(base / times).toFixed(3)} ms -> ${(grown / largeTimes).toFixed(3)} ms a call, ${ratio().toFixed(1)} times, ${rounds} rounds`
  if (process.env.GROWTH_LOG) console.log(summary)
  return { ratio: ratio(), summary }
}
